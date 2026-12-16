/**
 * The send path of the iroh-live carrier. `decideLivePublishing` is the one
 * decision of what we publish. `LiveCapture` executes it: it pushes the
 * microphone output and the camera into the live session
 * (`LiveSession.pushAudio` / `pushVideo`), and `LiveLinks` (live-links.ts)
 * calls `reconcile` on every presence tick.
 *
 * Audio is the heartbeat of a live link. The receiving side tears a
 * connected link down when no audio block arrived for about two polls
 * (`LiveLinks.checkHealth`), whatever the microphone state of this seat. So
 * audio is published whenever a link attempts live. With no usable
 * microphone output, one silent block goes out each `LIVE_AUDIO_HEARTBEAT_MS`.
 *
 * Capture uses the signals-media paths: `VoiceCapture` (an AudioWorklet, 960
 * sample blocks) and `FilmstripSampler` (a `<video>` sampled into bitmaps).
 * Everything ambient comes in through `LiveCaptureDeps`, so the node suites
 * drive it with fakes (`__tests__/live-capture.test.ts`). Timers are the
 * injected ones only (`__tests__/no-ambient-clock.test.ts` pins this file).
 */
import { FilmstripSampler, VoiceCapture } from '@lightningrodlabs/signals-media';
import type { LiveSession } from './host/live-media';
import { i420Bytes, rgbaToI420 } from './live-frames';
import { LIVE_VIDEO } from './live-link-policy';
import { isLiveTrack } from './mic-output-policy';
import { trackSettingsText } from './camera-source';

/**
 * How often a silent audio block goes out while no microphone block was
 * pushed. It serves the live frozen-link predicate (`decideLiveFrozen`, read
 * by `LiveLinks.checkHealth`) and must stay under `MEDIA_LIVE_WINDOW_MS`
 * (pinned in `__tests__/live-capture.test.ts`). It is not a liveness window
 * of its own.
 */
export const LIVE_AUDIO_HEARTBEAT_MS = 1000;

/** What we publish, as `LiveSender.reconcile` takes it. */
export type LiveWant = {
  audio: boolean;
  /** `'mic'`: the microphone output. `'silence'`: only the heartbeat. */
  audioSource: 'mic' | 'silence';
  video: boolean;
};

export type LiveSender = {
  /** Idempotent: the same want again changes nothing. */
  reconcile(want: LiveWant, session: LiveSession): void;
  stop(): void;
};

/** The sender of a store with no live seam: does nothing. */
export const noLiveSender: LiveSender = { reconcile() {}, stop() {} };

export type LivePublishing = LiveWant & {
  reason: 'no-session' | 'no-live-attempt' | 'publishing';
};

/**
 * Do we publish, and what. Audio whenever a session is open and any link
 * attempts live. `micOutputWanted` chooses only the audio source. Video
 * needs the camera wanted and live, and the same publishing condition.
 */
export function decideLivePublishing(s: {
  sessionOpen: boolean;
  anyLiveAttempt: boolean;
  micOutputWanted: boolean;
  cameraWantedAndLive: boolean;
}): LivePublishing {
  const audioSource = s.micOutputWanted ? 'mic' : 'silence';
  if (!s.sessionOpen) return { audio: false, audioSource, video: false, reason: 'no-session' };
  if (!s.anyLiveAttempt) {
    return { audio: false, audioSource, video: false, reason: 'no-live-attempt' };
  }
  return { audio: true, audioSource, video: s.cameraWantedAndLive, reason: 'publishing' };
}

/**
 * Where a source of `srcW` x `srcH` is drawn so it covers a `dstW` x
 * `dstH` canvas, centred. The overflow is cropped.
 */
export function coverRect(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): { dx: number; dy: number; dw: number; dh: number } {
  const scale = Math.max(dstW / srcW, dstH / srcH);
  const dw = srcW * scale;
  const dh = srcH * scale;
  return { dx: (dstW - dw) / 2, dy: (dstH - dh) / 2, dw, dh };
}

/** A track and the way to give it back. Both capture sources return this. */
export type LiveTrackHandle = { track: MediaStreamTrack; release: () => void };

/** The timers the sampler and the heartbeat run on. The page's own in
 *  production, a `ManualClock` in tests. */
export interface CaptureTimers {
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** The part of `VoiceCapture` this file uses. */
export interface VoiceCaptureLike {
  start(
    ctx: AudioContext,
    track: MediaStreamTrack,
    onFrame: (pcm: Float32Array, timestampUs: number) => void,
    moduleUrl: string,
  ): Promise<boolean>;
  replaceTrack(ctx: AudioContext, track: MediaStreamTrack): void;
  stop(): void;
}

/** The part of `FilmstripSampler` this file uses. */
export interface SamplerLike {
  start(
    track: MediaStreamTrack,
    periodMs: number,
    onSample: (bitmap: ImageBitmap, t0: number) => void,
    timers: CaptureTimers,
  ): Promise<boolean>;
  replaceTrack(track: MediaStreamTrack): void;
  stop(timers: CaptureTimers): void;
  /** Why the last `start` resolved false, with the element's
   *  `readyState` then; null after a start that played. */
  readonly lastStartFailure?: {
    why: string;
    readyState: number | null;
    track?: string;
    muted?: boolean;
    page?: string;
    focused?: boolean;
  } | null;
}

export type LiveCaptureDeps = {
  /** `MicSource.acquire({ id: 'live', outputOnly: true, onTrackChanged })`. */
  acquireMic: (
    onTrackChanged: (t: MediaStreamTrack | null) => void,
  ) => Promise<LiveTrackHandle | null>;
  /** `CameraSource.acquire({ id: 'live', onTrackChanged })`. */
  acquireCamera: (
    onTrackChanged: (t: MediaStreamTrack | null) => void,
  ) => Promise<LiveTrackHandle | null>;
  audioContext: () => AudioContext | null;
  /** Resumes the shared audio context if it is suspended. Called on every
   *  reconcile while the source is the microphone, because a context can
   *  suspend after the capture graph was built (the signals path does the
   *  same each tick, `MicSource.resumeAudioContextIfSuspended`). */
  resumeAudioContext: () => void;
  workletModuleUrl: string;
  /** The exported log (PresenceLogger custom lines). Gets a failure the
   *  send path recovered from and the `LiveCapture …` lines, once per event,
   *  never per frame (formats on the `LiveLink` note in `logging.ts`). */
  log: (message: string) => void;
  /** Milliseconds, for how long a capture start took. The store's clock in
   *  production; `performance.now` when absent. */
  now?: () => number;
  /** A canvas of this size. `drawImage` draws one bitmap with the centred
   *  cover fit (`coverRect`), `rgba` reads the pixels. */
  makeCanvas: (w: number, h: number) => { drawImage(b: ImageBitmap): void; rgba(): Uint8ClampedArray };
  timers: CaptureTimers;
  /** Tests only: the production default is the signals-media class. */
  makeVoiceCapture?: () => VoiceCaptureLike;
  makeSampler?: () => SamplerLike;
};

const SILENT_BLOCK = new Float32Array(960);

type AudioState = {
  source: 'mic' | 'silence';
  handle: LiveTrackHandle | null;
  track: MediaStreamTrack | null;
  ctx: AudioContext | null;
  capture: VoiceCaptureLike | null;
  heartbeat: number | undefined;
  /** Microphone blocks pushed since the last heartbeat tick. */
  micBlocks: number;
  /** The microphone path is being set up. */
  starting: boolean;
};

type VideoState = {
  handle: LiveTrackHandle | null;
  sampler: SamplerLike | null;
  starting: boolean;
};

export class LiveCapture implements LiveSender {
  private session: LiveSession | undefined;
  private audio: AudioState | null = null;
  private video: VideoState | null = null;
  /** One reused I420 buffer: this runs 15 times a second. */
  private readonly i420 = new Uint8Array(i420Bytes(LIVE_VIDEO.width, LIVE_VIDEO.height));
  private canvas: ReturnType<LiveCaptureDeps['makeCanvas']> | null = null;
  /** Each start waits for the one before it, so one consumer id is never
   *  acquired twice at once (the source refuses a duplicate id). */
  private micChain: Promise<void> = Promise.resolve();
  private cameraChain: Promise<void> = Promise.resolve();
  /** Lines written since the kind last started or was turned off, without
   *  their `ms=` field. A retry on every tick that goes the same way writes
   *  nothing more. */
  private readonly failuresWritten = { mic: new Set<string>(), video: new Set<string>() };
  /** Failed video starts since video last started or was turned off, and
   *  when the first of them began. Written on the next `start=ok` and on a
   *  stop the user or the room asked for, so a retry loop shows its length. */
  private videoFailures: { count: number; firstAt: number } | null = null;

  private videoFailuresText(): string {
    const f = this.videoFailures;
    return f ? ` failed=${f.count} since=${Math.round(this.now() - f.firstAt)}` : '';
  }

  private countVideoFailure(startedAt: number): void {
    if (this.videoFailures) this.videoFailures.count++;
    else this.videoFailures = { count: 1, firstAt: startedAt };
  }

  constructor(private readonly deps: LiveCaptureDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : globalThis.performance.now();
  }

  /** Writes a `LiveCapture …` line. `repeatable` false: the kind started,
   *  or was turned off; the memory of written lines is cleared. `true`: a
   *  line already written since then is not written again, so a start
   *  retried on each tick (after a failure) writes its lines once. */
  private line(kind: 'mic' | 'video', text: string, repeatable: boolean): void {
    const seen = this.failuresWritten[kind];
    if (repeatable) {
      const key = text.replace(/ ms=\S+/, '');
      if (seen.has(key)) return;
      seen.add(key);
    } else {
      seen.clear();
    }
    this.safely(() => this.deps.log(`LiveCapture ${text}`));
  }

  reconcile(want: LiveWant, session: LiveSession): void {
    this.session = session;
    this.reconcileAudio(want);
    this.reconcileVideo(want.video);
  }

  stop(): void {
    this.stopAudio();
    this.stopVideo('teardown');
    this.session = undefined;
  }

  // -- audio ----------------------------------------------------------------

  private reconcileAudio(want: LiveWant): void {
    if (!want.audio) {
      this.stopAudio();
      return;
    }
    if (this.audio && this.audio.source !== want.audioSource) this.stopAudio();
    if (!this.audio) {
      this.audio = {
        source: want.audioSource,
        handle: null,
        track: null,
        ctx: null,
        capture: null,
        heartbeat: this.deps.timers.setInterval(() => this.heartbeat(), LIVE_AUDIO_HEARTBEAT_MS) as unknown as number,
        micBlocks: 0,
        starting: false,
      };
    }
    const a = this.audio;
    if (a.source !== 'mic') return;
    this.safely(() => this.deps.resumeAudioContext());
    // Also retries a microphone path that did not come up.
    if (!a.capture && !a.starting) {
      a.starting = true;
      this.micChain = this.micChain.then(() => this.startMic(a));
    }
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.deps.log(`Live capture: ${errorText(e)}`);
    }
  }

  private async startMic(a: AudioState): Promise<void> {
    let capture: VoiceCaptureLike | null = null;
    let startedAt: number | undefined;
    try {
      if (this.audio !== a) return;
      // A retry (no audio context yet, a graph that failed) keeps the handle.
      let handle: LiveTrackHandle | null = a.handle;
      if (!handle) {
        let acquireError: unknown = undefined;
        try {
          handle = await this.deps.acquireMic(t => this.onMicTrack(a, t));
        } catch (e) {
          acquireError = e;
        }
        if (this.audio !== a) {
          releaseQuietly(handle);
          return;
        }
        if (!handle) {
          this.line(
            'mic',
            acquireError === undefined
              ? 'mic acquire=null'
              : `mic acquire=error err=${errorText(acquireError)}`,
            true,
          );
          return;
        }
        a.handle = handle;
        a.track = handle.track;
      }
      const ctx = this.deps.audioContext();
      if (!ctx || !isLiveTrack(handle.track)) return;
      capture = (this.deps.makeVoiceCapture ?? (() => new VoiceCapture()))();
      startedAt = this.now();
      const ok = await capture.start(
        ctx,
        handle.track,
        pcm => this.onMicBlock(a, pcm),
        this.deps.workletModuleUrl,
      );
      if (this.audio !== a) {
        capture.stop();
        return;
      }
      const ms = Math.round(this.now() - startedAt);
      if (!ok) {
        this.line('mic', `mic capture start=failed ms=${ms}`, true);
        capture.stop();
        return;
      }
      this.line('mic', `mic capture start=ok ms=${ms}`, false);
      a.ctx = ctx;
      a.capture = capture;
      // A swap that arrived while the graph was being built found no graph.
      if (a.track && a.track !== handle.track) rebind(a, a.track);
    } catch (e) {
      // Leave nothing held: the next reconcile starts again, and the
      // heartbeat keeps going meanwhile.
      const ms = startedAt === undefined ? '-' : String(Math.round(this.now() - startedAt));
      this.line('mic', `mic capture start=failed ms=${ms} err=${errorText(e)}`, true);
      try {
        capture?.stop();
      } catch {
        // Already down.
      }
      a.capture = null;
      a.ctx = null;
      releaseQuietly(a.handle);
      a.handle = null;
      a.track = null;
    } finally {
      a.starting = false;
    }
  }

  private onMicTrack(a: AudioState, t: MediaStreamTrack | null): void {
    if (this.audio !== a) return;
    a.track = t;
    if (t && a.capture && a.ctx) rebind(a, t);
  }

  private onMicBlock(a: AudioState, pcm: Float32Array): void {
    if (this.audio !== a) return;
    // After its track ends the graph delivers silence: that is the
    // heartbeat's to send, not the microphone's.
    if (!isLiveTrack(a.track)) return;
    a.micBlocks++;
    this.pushAudio(pcm);
  }

  private heartbeat(): void {
    const a = this.audio;
    if (!a) return;
    if (a.micBlocks > 0) {
      a.micBlocks = 0;
      return;
    }
    this.pushAudio(SILENT_BLOCK);
  }

  private pushAudio(pcm: Float32Array): void {
    try {
      this.session?.pushAudio(pcm);
    } catch (e) {
      // A closed session. The loop goes on: the session is replaced or
      // `stop()` follows.
      console.error('live: pushAudio failed', e);
    }
  }

  private stopAudio(): void {
    const a = this.audio;
    if (!a) return;
    this.audio = null;
    this.failuresWritten.mic.clear();
    if (a.heartbeat !== undefined) this.deps.timers.clearInterval(a.heartbeat as never);
    try {
      a.capture?.stop();
    } catch (e) {
      console.error('live: voice capture stop failed', e);
    }
    releaseQuietly(a.handle);
  }

  // -- video ----------------------------------------------------------------

  private reconcileVideo(want: boolean): void {
    if (!want) {
      this.stopVideo('want-off');
      return;
    }
    if (this.video) return;
    const v: VideoState = { handle: null, sampler: null, starting: true };
    this.video = v;
    this.cameraChain = this.cameraChain.then(() => this.startVideo(v));
  }

  private async startVideo(v: VideoState): Promise<void> {
    try {
      if (this.video !== v) return;
      let handle: LiveTrackHandle | null = null;
      let acquireError: unknown = undefined;
      try {
        handle = await this.deps.acquireCamera(t => {
          if (this.video === v && t) v.sampler?.replaceTrack(t);
        });
      } catch (e) {
        acquireError = e;
      }
      if (this.video !== v) {
        releaseQuietly(handle);
        return;
      }
      if (!handle) {
        this.line(
          'video',
          acquireError === undefined
            ? 'camera acquire=null'
            : `camera acquire=error err=${errorText(acquireError)}`,
          true,
        );
        this.stopVideo('start-failed');
        return;
      }
      this.line('video', `camera acquire=ok ${trackSettingsText(handle.track)}`, true);
      v.handle = handle;
      try {
        this.canvas = this.deps.makeCanvas(LIVE_VIDEO.width, LIVE_VIDEO.height);
      } catch (e) {
        this.line('video', `camera canvas=failed err=${errorText(e)}`, true);
        this.stopVideo('start-failed');
        return;
      }
      const sampler = (this.deps.makeSampler ?? (() => new FilmstripSampler()))();
      v.sampler = sampler;
      const startedAt = this.now();
      let ok: boolean;
      try {
        ok = await sampler.start(
          handle.track,
          1000 / LIVE_VIDEO.fps,
          bitmap => this.onBitmap(v, bitmap),
          this.deps.timers,
        );
      } catch (e) {
        const ms = Math.round(this.now() - startedAt);
        this.countVideoFailure(startedAt);
        this.line('video', `sampler start=failed ms=${ms} err=${errorText(e)}`, true);
        if (this.video === v) this.stopVideo('start-failed');
        else releaseQuietly(v.handle);
        v.handle = null;
        return;
      }
      const ms = Math.round(this.now() - startedAt);
      if (ok) {
        this.line('video', `sampler start=ok ms=${ms}${this.videoFailuresText()}`, false);
        this.videoFailures = null;
      } else {
        this.countVideoFailure(startedAt);
        const f = sampler.lastStartFailure;
        const why = f ? failureText(f) : '';
        this.line('video', `sampler start=failed ms=${ms}${why}`, true);
      }
      if (!ok && this.video === v) this.stopVideo('start-failed');
    } catch (e) {
      // Nothing stays held and the kind is idle, so the next reconcile
      // starts it again.
      this.line('video', `camera start=failed err=${errorText(e)}`, true);
      if (this.video === v) this.stopVideo('start-failed');
      else releaseQuietly(v.handle);
      v.handle = null;
    } finally {
      v.starting = false;
    }
  }

  /** The bitmap is closed on every path: pushed, skipped or thrown. */
  private onBitmap(v: VideoState, bitmap: ImageBitmap): void {
    try {
      const session = this.session;
      const canvas = this.canvas;
      if (this.video !== v || !session || !canvas) return;
      canvas.drawImage(bitmap);
      rgbaToI420(canvas.rgba(), LIVE_VIDEO.width, LIVE_VIDEO.height, this.i420);
      session.pushVideo({ width: LIVE_VIDEO.width, height: LIVE_VIDEO.height, data: this.i420 });
    } catch (e) {
      console.error('live: video frame failed', e);
    } finally {
      try {
        bitmap.close();
      } catch {
        // Already closed.
      }
    }
  }

  private stopVideo(reason: 'want-off' | 'start-failed' | 'teardown'): void {
    const v = this.video;
    if (!v) {
      // A failed start already stopped the kind; a turn-off after it still
      // ends the retry loop, and its line carries the loop's length.
      if (reason !== 'start-failed' && this.videoFailures) {
        this.line('video', `video stop reason=${reason}${this.videoFailuresText()}`, false);
        this.videoFailures = null;
      }
      return;
    }
    this.video = null;
    this.canvas = null;
    // A stop the user or the room asked for starts the failure memory
    // afresh; a failed start keeps it, so a retry each tick stays quiet.
    if (reason === 'start-failed') {
      this.line('video', `video stop reason=${reason}`, true);
    } else {
      this.line('video', `video stop reason=${reason}${this.videoFailuresText()}`, false);
      this.videoFailures = null;
    }
    try {
      v.sampler?.stop(this.deps.timers);
    } catch (e) {
      console.error('live: sampler stop failed', e);
    }
    releaseQuietly(v.handle);
    v.handle = null;
  }
}

function rebind(a: AudioState, track: MediaStreamTrack): void {
  try {
    if (a.capture && a.ctx) a.capture.replaceTrack(a.ctx, track);
  } catch (e) {
    console.error('live: failed to rebind the capture graph', e);
  }
}

/** ` why=… ready=…` and, where the sampler reported them, the track state
 *  and the page's visibility and focus. */
function failureText(f: NonNullable<SamplerLike['lastStartFailure']>): string {
  const flag = (b: boolean | undefined) => (b === undefined ? '-' : b ? '1' : '0');
  let out = ` why=${f.why} ready=${f.readyState ?? '-'}`;
  if (f.track !== undefined) out += ` track=${f.track} muted=${flag(f.muted)}`;
  if (f.page !== undefined) out += ` page=${f.page} focus=${flag(f.focused)}`;
  return out;
}

function releaseQuietly(handle: LiveTrackHandle | null): void {
  try {
    handle?.release();
  } catch (e) {
    console.error('live: release failed', e);
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
