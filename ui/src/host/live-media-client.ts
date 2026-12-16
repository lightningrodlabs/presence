/**
 * `LiveMediaApi` over one WebSocket to the live media bridge
 * (`crates/weave-live-bridge`). JSON text messages carry control and binary
 * messages carry media (`live-wire.ts`). One socket for each session: the
 * session ends when its socket does, and the bridge closes the session when
 * the socket ends.
 *
 * `crates/weave-live-bridge/fixtures/control.json` pins the JSON for this
 * file and for the bridge's `src/control.rs`.
 */
import {
  LiveError,
  type LiveMediaApi,
  type LiveOrigin,
  type LivePublishStats,
  type LiveSession,
  type LiveState,
  type LiveSubscription,
  type LiveSubscriptionStats,
  type LiveVideoConfig,
  type RawVideoFrame,
} from './live-media';
import { decodeMedia, encodeAudio, encodeVideo } from './live-wire';

/** The part of a WebSocket that the client uses. */
export type LiveSocket = {
  binaryType: string;
  readonly readyState: number;
  /** Bytes queued and not yet sent. */
  readonly bufferedAmount: number;
  send(data: string | ArrayBuffer): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
};

/**
 * The most bytes the page lets wait in the socket's send queue before it skips
 * a video push. About three 640x360 frames. It bounds memory and delay on the
 * page side and is not liveness. Audio is always sent.
 */
export const LIVE_SEND_BUFFER_MAX_BYTES = 1_048_576;

/**
 * How long `LiveSession.close()` waits for the bridge's reply. A teardown
 * budget, not liveness.
 */
export const LIVE_CLOSE_TIMEOUT_MS = 2000;

/** The timer functions the client uses. */
export type LiveTimers = Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;

/** Runs a callback that belongs to the page. A throw is logged and goes no further. */
function safely<A extends unknown[]>(cb: (...args: A) => void, ...args: A): void {
  try {
    cb(...args);
  } catch (e) {
    console.error('live media: a callback threw', e);
  }
}

/** The reason every party is given when the socket ended under the session. */
const ENDED = 'the session ended';

export function liveMediaOver(args: {
  url: string;
  token: string;
  openSocket: (url: string) => LiveSocket;
  timers?: LiveTimers;
}): LiveMediaApi {
  const timers = args.timers ?? globalThis;
  return {
    async open(opts) {
      const video = videoOf(opts.video);
      const link = new Link(args.openSocket(args.url), timers);
      try {
        await link.opened;
        await link.call('hello', { token: args.token });
        const opened = (await link.call('open', { roomKey: opts.roomKey, video })) as {
          endpointId: string;
          protocol: string;
        };
        return sessionOver(link, opened.endpointId, opened.protocol);
      } catch (e) {
        link.abandon();
        throw e;
      }
    },
  };
}

/**
 * The bridge reads sizes, rates and heights as unsigned integers and refuses
 * a request that holds any other number. A camera reports 29.97 fps, and a
 * tile's height times the pixel ratio is seldom whole, so the client rounds.
 */
function videoOf(v: LiveVideoConfig): LiveVideoConfig {
  const video = { width: Math.round(v.width), height: Math.round(v.height), fps: Math.round(v.fps) };
  for (const [name, value] of Object.entries(video)) {
    if (!Number.isFinite(value) || value < 1) throw new LiveError('bad-request', `video ${name} is not a size or rate`);
  }
  return video;
}

/** A height limit as the bridge reads it: whole, from 1 to 65535. */
function heightOf(maxHeight: number): number {
  const whole = Math.round(maxHeight);
  return Number.isNaN(whole) ? 1 : Math.min(0xffff, Math.max(1, whole));
}

type Waiting = { resolve: (value: unknown) => void; reject: (error: LiveError) => void };

class Sub implements LiveSubscription {
  private states: ((s: LiveState) => void)[] = [];
  private videos: ((f: RawVideoFrame) => void)[] = [];
  private audios: ((a: Float32Array) => void)[] = [];
  /** No callback runs after a final state or after `close()`. */
  private final = false;

  constructor(
    private readonly link: Link,
    private readonly id: number,
  ) {}

  on(event: 'state' | 'video' | 'audio', cb: (arg: any) => void): void {
    if (event === 'state') this.states.push(cb);
    else if (event === 'video') this.videos.push(cb);
    else this.audios.push(cb);
  }

  setMaxHeight(height: number): void {
    if (this.final) return;
    this.link.call('setMaxHeight', { sub: this.id, maxHeight: heightOf(height) }).catch(() => {});
  }

  stats(): Promise<LiveSubscriptionStats> {
    return this.link.call('subStats', { sub: this.id }).then(raw => {
      const st = raw as LiveSubscriptionStats;
      // Absent or not a finite number: unknown.
      const rtt = st.rttMs;
      return { ...st, rttMs: typeof rtt === 'number' && Number.isFinite(rtt) ? rtt : null };
    });
  }

  close(): void {
    if (this.final) return;
    this.final = true;
    this.link.subs.delete(this.id);
    this.link.call('unsubscribe', { sub: this.id }).catch(() => {});
  }

  state(state: LiveState): void {
    if (this.final) return;
    if (state.state === 'failed' || state.state === 'closed') {
      this.final = true;
      this.link.subs.delete(this.id);
    }
    for (const cb of this.states) safely(cb, state);
  }

  video(frame: RawVideoFrame): void {
    if (!this.final) for (const cb of this.videos) safely(cb, frame);
  }

  audio(samples: Float32Array): void {
    if (!this.final) for (const cb of this.audios) safely(cb, samples);
  }
}

/** One socket: the requests in flight, the subscriptions, and the one end. */
class Link {
  readonly opened: Promise<void>;
  readonly subs = new Map<number, Sub>();
  readonly lost: ((reason: string) => void)[] = [];
  ended = false;
  /** Set by `close()`: the end that follows is ours and is not a loss. */
  closing = false;
  /** Pushes that never reached the socket. */
  unsent = 0;
  /** What the page dropped, merged into the answer of `stats()`. */
  pageBadMessages = 0;
  pageUnknownSub = 0;
  pageSkippedPushes = 0;
  /** Why the session was lost, once it was. A late `onLost` callback gets it. */
  lostReason: string | null = null;
  private nextId = 1;
  private nextSub = 1;
  private waiting = new Map<number, Waiting>();

  constructor(
    private readonly socket: LiveSocket,
    private readonly timers: LiveTimers,
  ) {
    socket.binaryType = 'arraybuffer';
    this.opened = new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onclose = () => {
        reject(new LiveError('closed', ENDED));
        this.end();
      };
    });
    // A socket that never opens rejects `opened` with no reader yet.
    this.opened.catch(() => {});
    socket.onerror = () => {};
    socket.onmessage = e => this.receive(e.data);
  }

  call(op: string, body: Record<string, unknown> = {}): Promise<unknown> {
    if (this.ended) return Promise.reject(new LiveError('closed', ENDED));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      try {
        this.socket.send(JSON.stringify({ id, op, ...body }));
      } catch {
        this.waiting.delete(id);
        reject(new LiveError('closed', ENDED));
      }
    });
  }

  /** A video push is skipped while the send queue is over its limit. */
  push(encode: () => ArrayBuffer, skippable = false): void {
    if (this.ended) return;
    if (skippable && this.socket.bufferedAmount > LIVE_SEND_BUFFER_MAX_BYTES) {
      this.pageSkippedPushes += 1;
      return;
    }
    try {
      this.socket.send(encode());
    } catch {
      this.unsent += 1;
    }
  }

  subscribe(origin: LiveOrigin, maxHeight: number): Sub {
    const id = this.nextSub++;
    const sub = new Sub(this, id);
    this.subs.set(id, sub);
    // The state is reported after the caller attached its callbacks.
    this.call('subscribe', { sub: id, origin, maxHeight: heightOf(maxHeight) }).catch((e: LiveError) =>
      sub.state({ state: 'failed', reason: e.message }),
    );
    return sub;
  }

  async close(): Promise<void> {
    if (this.closing || this.ended) return;
    this.closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>(resolve => {
      timer = this.timers.setTimeout(resolve, LIVE_CLOSE_TIMEOUT_MS);
    });
    await Promise.race([this.call('close').catch(() => {}), budget]);
    this.timers.clearTimeout(timer);
    this.abandon();
  }

  /** Closes the socket and ends the session now, without a loss report. */
  abandon(): void {
    if (this.ended) return;
    this.closing = true;
    this.socket.close();
    this.end();
  }

  private receive(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') {
      const media = decodeMedia(data);
      if (media.kind === 'bad') {
        this.pageBadMessages += 1;
        return;
      }
      const sub = this.subs.get(media.sub);
      if (!sub) this.pageUnknownSub += 1;
      else if (media.kind === 'video') sub.video(media.frame);
      else sub.audio(media.samples);
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof msg?.id === 'number') {
      const waiting = this.waiting.get(msg.id);
      if (!waiting) return;
      this.waiting.delete(msg.id);
      if (msg.err) waiting.reject(new LiveError(String(msg.err.code), String(msg.err.message)));
      else waiting.resolve(msg.ok);
    } else if (msg?.ev === 'state') {
      this.subs.get(msg.sub)?.state(stateOf(msg));
    }
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of waiting) w.reject(new LiveError('closed', ENDED));
    const state: LiveState = this.closing ? { state: 'closed' } : { state: 'failed', reason: ENDED };
    for (const sub of [...this.subs.values()]) sub.state(state);
    if (!this.closing) {
      this.lostReason = ENDED;
      for (const cb of this.lost) safely(cb, ENDED);
    }
  }
}

function stateOf(msg: { state?: string; reason?: string }): LiveState {
  switch (msg.state) {
    case 'connecting':
    case 'connected':
    case 'closed':
      return { state: msg.state };
    default:
      // `failed`, and any state this build does not know, ends the subscription.
      return { state: 'failed', reason: msg.reason ?? `state ${String(msg.state)}` };
  }
}

/** The ids a `setAudience` reply names as skipped. A bridge that names
 *  none skipped none. Strings only. */
function skippedOf(reply: unknown): { skipped: string[] } {
  const list = (reply as { skipped?: unknown } | null)?.skipped;
  return { skipped: Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [] };
}

/** What the bridge answers: the page adds its own counts. */
type BridgePublishStats = Omit<LivePublishStats, 'pageBadMessages' | 'pageUnknownSub' | 'pageSkippedPushes'>;

function sessionOver(link: Link, endpointId: string, protocol: string): LiveSession {
  return {
    endpointId,
    protocol,
    origin: () => link.call('origin') as Promise<LiveOrigin>,
    setAudience: async endpointIds =>
      skippedOf(await link.call('setAudience', { endpointIds })),
    setPublishing: async kinds => void (await link.call('setPublishing', { audio: kinds.audio, video: kinds.video })),
    pushAudio: samples => link.push(() => encodeAudio(samples)),
    pushVideo: frame => link.push(() => encodeVideo(frame), true),
    subscribe: (origin, opts) => link.subscribe(origin, opts.maxHeight),
    stats: async () => {
      const stats = (await link.call('stats')) as BridgePublishStats;
      return {
        ...stats,
        pushErrors: stats.pushErrors + link.unsent,
        pageBadMessages: link.pageBadMessages,
        pageUnknownSub: link.pageUnknownSub,
        pageSkippedPushes: link.pageSkippedPushes,
      };
    },
    close: () => link.close(),
    onLost: cb => {
      if (link.lostReason !== null) safely(cb, link.lostReason);
      else link.lost.push(cb);
    },
  };
}
