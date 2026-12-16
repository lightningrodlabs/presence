/**
 * The live media seam: what a host offers a page that wants to send and
 * receive media through the iroh-live carrier. `PresenceHost.liveMedia`
 * (`host.ts`) carries it.
 *
 * This file is the home of the seam until the Moss binding moves the
 * interface to `@theweave/api` (spec
 * `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Stage 4).
 *
 * The seam speaks about broadcasts and origins, not about connections. A
 * session is one room visit. The page pushes raw media and plays the raw
 * media it gets back.
 */

/** A seat whose broadcast can be read, as that seat announces itself. */
export interface LiveOrigin {
  endpointId: string;
  /** The origin's relay. A reader on another relay cannot subscribe: it gets `failed`. */
  relayUrl?: string;
  /** `ip:port` strings. */
  directAddrs: string[];
}

export interface LiveVideoConfig {
  width: number;
  height: number;
  fps: number;
}

/** One I420 frame: `width * height * 3 / 2` bytes. */
export interface RawVideoFrame {
  width: number;
  height: number;
  data: Uint8Array;
}

export type LiveState =
  | { state: 'connecting' }
  | { state: 'connected' }
  | { state: 'closed' }
  | { state: 'failed'; reason: string };

export interface LivePublishStats {
  videoFramesPushed: number;
  audioBlocksPushed: number;
  encoder?: string;
  sourceFps?: number;
  /** Pushed media that the session refused, such as a frame of another size. */
  pushErrors: number;
  /** Binary messages that were not media. */
  badMessages: number;
  /** Received media that the host dropped because the page read slowly. */
  mediaDropped: number;
  /** Binary messages the page could not decode as media. Counted by the page. */
  pageBadMessages: number;
  /** Media for a subscription the page no longer holds. Counted by the page. */
  pageUnknownSub: number;
  /** Video pushes the page skipped because its send queue was full. Counted by the page. */
  pageSkippedPushes: number;
}

export interface LiveSubscriptionStats {
  path: 'direct' | 'relay' | 'unknown';
  rendition?: string;
  decoder?: string;
  videoFrames: number;
  videoFramesDropped: number;
  videoFramesFailed: number;
  audioBlocks: number;
  audioBlocksDropped: number;
  playoutDelayMs?: number;
  /** iroh's round-trip estimate, in ms, for the selected path of the
   *  connection the broadcast is read over (`SubscriptionStats::rtt_ms`,
   *  crates/weave-live). `null` when the bridge reports none: before its
   *  first read, while a media relay serves the broadcast, or from a bridge
   *  that predates the field. No jitter is reported for a live link. */
  rttMs?: number | null;
}

/** One origin's broadcast, as it is read. */
export interface LiveSubscription {
  /** `connecting` first. `failed` and `closed` are final. A subscription that
   *  failed is not retried: subscribe again. `closed` comes only from the
   *  session's `close()`. After its own `close()` a subscription reports nothing. */
  on(event: 'state', cb: (state: LiveState) => void): void;
  /** A frame at or under the height limit. The data is valid only during the call. */
  on(event: 'video', cb: (frame: RawVideoFrame) => void): void;
  /** 960 samples of 48 kHz mono. The data is valid only during the call. */
  on(event: 'audio', cb: (samples: Float32Array) => void): void;
  /** The tallest picture the page wants. It picks the rendition. */
  setMaxHeight(height: number): void;
  stats(): Promise<LiveSubscriptionStats>;
  close(): void;
}

export interface LiveSession {
  readonly endpointId: string;
  /** Two seats use the carrier with each other only if these are equal. */
  readonly protocol: string;
  /** This seat as others address it. A snapshot: read it again after a network change. */
  origin(): Promise<LiveOrigin>;
  /** Who can read our broadcast. Replaces the previous list. Nobody at
   *  first. The host skips an id it cannot parse, admits the rest, and
   *  answers the skipped ids. */
  setAudience(endpointIds: string[]): Promise<{ skipped: string[] }>;
  setPublishing(kinds: { audio: boolean; video: boolean }): Promise<void>;
  /** 960 samples of 48 kHz mono. Never throws. */
  pushAudio(samples: Float32Array): void;
  /** A frame of the size given at `open`. Never throws. */
  pushVideo(frame: RawVideoFrame): void;
  subscribe(origin: LiveOrigin, opts: { maxHeight: number }): LiveSubscription;
  stats(): Promise<LivePublishStats>;
  close(): Promise<void>;
  /** Called once if the session ends for a reason other than `close()`. */
  onLost(cb: (reason: string) => void): void;
}

export interface LiveMediaApi {
  /** One session for each room visit. */
  open(opts: { roomKey: string; video: LiveVideoConfig }): Promise<LiveSession>;
}

/** A request that the host refused. `code` is the host's, such as `bad-id`,
 *  or `closed` if the session ended. */
export class LiveError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LiveError';
  }
}
