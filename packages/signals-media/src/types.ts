/**
 * Host interfaces — the seam between this library and whatever application
 * embeds it. The library owns encode/decode, pacing and admission; the host
 * owns the message channel, the devices, the clock and the log sink.
 *
 * Constrains: `src/index.ts` (the public barrel) and every carrier/playback
 * class added in Tasks 2 and 3.
 */

import type { SignalsMediaCadence } from './signals-cadence-policy.js';
import type { SendTimings } from './send-timing.js';

export type PeerId = string;

export interface MediaClock {
  now(): number;
  /**
   * Optional timers. A clock that supplies both owns every carrier timer;
   * without them the carriers use the platform timers (`timersOf`). The
   * carriers call them detached, so plain functions such as the platform
   * globals are accepted.
   */
  setTimeout?(fn: () => void, ms: number): number;
  clearTimeout?(id: number | undefined): void;
}

export interface TrackHandle {
  track: MediaStreamTrack;
  release(): void;
}

export type MediaKind = 'voice' | 'voice-ack' | 'filmstrip' | 'filmstrip-feedback';

// One authority for the cadence union: `signals-cadence-policy.ts`, whose
// `decideSignalsMediaCadence` produces it. Re-exported, never redeclared.
export type { SignalsMediaCadence } from './signals-cadence-policy.js';

export interface MediaHost {
  /** Read at every encode; empty = drop. */
  targets(): ReadonlySet<PeerId>;
  /** Host evaluates `decideSignalsMediaCadence`, or returns `'full'`. */
  cadence(): SignalsMediaCadence['mode'];
  send(kind: MediaKind, payload: string, targets: ReadonlySet<PeerId>): Promise<void>;
  clock: MediaClock;
  log(line: string): void;
  /**
   * Milliseconds since anything at all arrived from `peer`, or null if
   * nothing has. Send pacing only, not presence. Absent = unknown, and the voice send
   * window then reads the oldest unacknowledged packet's age as the silence
   * (no `acks-delayed` arm past 1 s; an ack delay over 5 s cuts voice to probes).
   */
  heardFromAgoMs?(peer: PeerId): number | null;
  /**
   * One `SendTimings` shared by both carriers, so the filmstrip rate policy
   * sees voice sends too. Absent = each carrier keeps its own.
   */
  sendTimings?(): SendTimings;
}

export interface VoiceHost extends MediaHost {
  acquireMic(onTrackChanged: (track: MediaStreamTrack) => void): Promise<TrackHandle | null>;
  /** Shared, user-gesture unlocked; capture AND playout use it. */
  audioContext(): AudioContext | null;
  batchEligible(): boolean;
  /** Override: where `voice-capture-worklet.js` lives. */
  workletModuleUrl?(): string;
  /** Override: the Opus codec backend. Default is WebCodecs when available. */
  codec?(): OpusCodec;
}

/** What a clip source is asked to produce. */
export interface ClipSourceSpec {
  periodMs: number;
  side: number;
  geometry: 'square' | 'fit';
  jpegQuality: number;
}

/** One JPEG clip from a clip source. Edges are checked by the carrier. */
export interface SourceClip {
  bytes: ArrayBuffer;
  w: number;
  h: number;
}

/**
 * A producer of finished JPEG clips (a host that captures and encodes
 * natively). The carrier then runs no sampler and no worker: it asks for a
 * rate and size, and sends what arrives.
 *
 * One source object may be reused across captures: `start` may be called
 * again after `stop`, and a conforming source invokes only the `onClip` of
 * its latest `start` (the carrier also ignores clips of a superseded start,
 * by generation). `setRate` may be called while `start` is pending.
 */
export interface ClipSource {
  /** Resolves true once the source runs; clips then arrive on `onClip`. */
  start(spec: ClipSourceSpec, onClip: (clip: SourceClip) => void): Promise<boolean>;
  setRate(periodMs: number, side: number): void;
  stop(): void;
}

export interface FilmstripHost extends MediaHost {
  /**
   * Optional. When it resolves a source, `startCapture` uses it and calls
   * neither `acquireVideo`, the sampler nor the worker. Null, or a
   * rejection, falls back to `acquireVideo`.
   */
  acquireClipSource?(): Promise<ClipSource | null>;
  acquireVideo(onTrackChanged: (track: MediaStreamTrack) => void): Promise<TrackHandle | null>;
  createWorker?(): Worker;
  /**
   * Is video still expected from this peer? True keeps the last frame on
   * screen when clips stop. Paint, NOT liveness.
   */
  videoExpected?(peer: PeerId): boolean;
}

export interface VoiceRxStats {
  jitterMs: number | null;
  lossPercent: number | null;
}

/**
 * Codec seam (design spec decision 5b). The library speaks raw Opus packets;
 * a backend is either WebCodecs (`name: 'webcodecs'`) or the WASM fallback
 * (`name: 'wasm'`). Encoders are configured 48 kHz mono, 20 ms frames, with a
 * 24 kbps target. The 48 kHz rate and the 960-sample (20 ms) frame live in
 * `voice-capture.ts` (`VOICE_SAMPLE_RATE`, `VOICE_FRAME_SAMPLES`); the bitrate
 * is each backend's own — `opus-webcodecs.ts` and `opus-wasm.ts`.
 */
export interface OpusPacket {
  type: 'key' | 'delta';
  timestampUs: number;
  data: Uint8Array;
}

export interface OpusEncoder {
  encode(pcm: Float32Array, timestampUs: number): void;
  flush(): Promise<void>;
  close(): void;
}

export interface OpusDecoder {
  decode(packet: OpusPacket): void;
  close(): void;
}

/**
 * Both factories are SYNCHRONOUS and may throw. The receive path is
 * synchronous end to end — `VoiceCarrier.receiveFrame` opens a peer and
 * decodes its frames in the same tick, and `openPeer` returns null (frame
 * dropped) when the decoder cannot be configured, exactly as Presence's
 * `voice.ts` did. Anything genuinely asynchronous belongs in acquiring the
 * BACKEND (`wasmOpus(): Promise<OpusCodec>` instantiates its WASM module),
 * not in creating an encoder or decoder from an acquired one.
 */
export interface OpusCodec {
  name: 'webcodecs' | 'wasm' | string;
  createEncoder(
    onPacket: (p: OpusPacket) => void,
    onError: (e: unknown) => void
  ): OpusEncoder;
  createDecoder(
    onPcm: (pcm: Float32Array, timestampUs: number) => void,
    onError: (e: unknown) => void
  ): OpusDecoder;
}
