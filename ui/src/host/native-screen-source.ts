/**
 * The stand-alone app's native screen source: one capture session in the
 * Rust side (`screen_capture_*` commands) that produces finished JPEG
 * frames. It serves two consumers: the own tile (`subscribe`/`latest`,
 * painted at the preview spec) and the signals carrier (`ClipSource`, which
 * sets the carrier's rate and size). The session runs at the carrier's spec
 * while a carrier is attached and at the preview spec otherwise
 * (`effectiveSpec`). Only `close()` and an `ended` answer end the session;
 * a carrier `stop` never does.
 *
 * Frame wire: a 10-byte little-endian header, then the JPEG (see
 * `parseFrameHeader`). Time reads go through the injected clock.
 */
import {
  FILMSTRIP_PLAY_TIMEOUT_MS,
  SCREEN_FILMSTRIP_PROFILE,
  type ClipSource,
  type ClipSourceSpec,
  type SourceClip,
} from '@lightningrodlabs/signals-media';
import type { Clock } from '../clock';
import type { StandaloneBridge } from './standalone-host';

/** Paint cadence of the own tile; declared NOT liveness. */
export const NATIVE_PREVIEW_PERIOD_MS = 1000;
export const NATIVE_PREVIEW_SIDE = 640;

export interface NativeSpec {
  periodMs: number;
  maxSide: number;
  jpegQuality: number;
}

export const NATIVE_PREVIEW_SPEC: NativeSpec = {
  periodMs: NATIVE_PREVIEW_PERIOD_MS,
  maxSide: NATIVE_PREVIEW_SIDE,
  jpegQuality: SCREEN_FILMSTRIP_PROFILE.jpegQuality,
};

/** The spec the session runs at: the carrier's while attached, else the preview's. */
export function effectiveSpec(preview: NativeSpec, carrier: NativeSpec | null): NativeSpec {
  return carrier ?? preview;
}

const FRAME_HEADER_BYTES = 10;
const FRAME_VERSION = 1;

/** Reads the frame header; null for a short buffer or another version. */
export function parseFrameHeader(
  bytes: ArrayBuffer
): { w: number; h: number; seq: number; repeat: boolean; jpeg: ArrayBuffer } | null {
  if (bytes.byteLength < FRAME_HEADER_BYTES) return null;
  const v = new DataView(bytes);
  if (v.getUint8(0) !== FRAME_VERSION) return null;
  return {
    repeat: (v.getUint8(1) & 1) === 1,
    w: v.getUint16(2, true),
    h: v.getUint16(4, true),
    seq: v.getUint32(6, true),
    jpeg: bytes.slice(FRAME_HEADER_BYTES),
  };
}

export type NativeFrame = SourceClip & { repeat: boolean };

/** The `detail` of a start that got no first frame within
 *  `FILMSTRIP_PLAY_TIMEOUT_MS`. */
export const NATIVE_NO_FRAME_DETAIL = 'no frame arrived';
/** The `detail` of a start whose session ended before its first frame. */
export const NATIVE_ENDED_BEFORE_FIRST_DETAIL = 'the capture ended before the first frame';

const BUSY_COPY = 'Screen capture is still closing. Try again in a few seconds.';
const ENDED_BEFORE_FIRST_COPY = 'The screen capture stopped before its first picture. Try sharing again.';

/**
 * The one copy of a refused native start (`NativeScreenSource.open`, the
 * `screen_capture_start` command): null for the user's own Cancel, which
 * shows nothing; undefined for anything that is not a native `{ reason }`
 * rejection (the caller keeps its own copy). A detail is named only where
 * it is one of ours (`busy` from the session table, the two start details
 * above); any other detail is the portal's or GStreamer's text and is not
 * shown, so no window title or source name reaches the copy.
 */
export function describeNativeCaptureError(e: unknown): string | null | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const { reason, detail } = e as { reason?: unknown; detail?: unknown };
  if (typeof reason !== 'string') return undefined;
  switch (reason) {
    case 'cancelled':
      return null;
    case 'busy':
      return BUSY_COPY;
    case 'unavailable':
      return 'Screen capture is not available on this desktop.';
    case 'ended':
      return ENDED_BEFORE_FIRST_COPY;
    default:
      if (detail === 'busy') return BUSY_COPY;
      if (detail === NATIVE_NO_FRAME_DETAIL) return 'No picture arrived from the screen. Try sharing again.';
      if (detail === NATIVE_ENDED_BEFORE_FIRST_DETAIL) return ENDED_BEFORE_FIRST_COPY;
      return 'Screen capture failed. Try sharing again.';
  }
}


interface StartAnswer {
  id: number | string;
  width: number;
  height: number;
  format: string;
  sourceType: 'monitor' | 'window';
}

const sameSpec = (a: NativeSpec, b: NativeSpec) =>
  a.periodMs === b.periodMs && a.maxSide === b.maxSide && a.jpegQuality === b.jpegQuality;

export class NativeScreenSource implements ClipSource {
  readonly sourceType: 'monitor' | 'window';
  readonly width: number;
  readonly height: number;
  readonly format: string;
  /** Called once when the session ends without `close()`. */
  onEnded: (() => void) | null = null;

  private readonly id: number | string;
  private carrierSpec: NativeSpec | null = null;
  private carrierCb: ((clip: SourceClip) => void) | null = null;
  private applied: NativeSpec = NATIVE_PREVIEW_SPEC;
  private lastSeq = 0;
  private closed = false;
  private ended = false;
  private last: NativeFrame | null = null;
  private readonly subs = new Set<(clip: NativeFrame) => void>();
  private firstFrame: { ok: () => void; fail: () => void } | null = null;
  private specChain: Promise<void> = Promise.resolve();

  private constructor(
    private readonly bridge: StandaloneBridge,
    info: StartAnswer
  ) {
    this.id = info.id;
    this.width = info.width;
    this.height = info.height;
    this.format = info.format;
    this.sourceType = info.sourceType;
  }

  /** Starts a session at the preview spec and resolves on its first frame. */
  static async open(bridge: StandaloneBridge, clock: Clock): Promise<NativeScreenSource> {
    const info = (await bridge.invoke('screen_capture_start', {
      spec: NATIVE_PREVIEW_SPEC,
    })) as StartAnswer;
    const source = new NativeScreenSource(bridge, info);
    await new Promise<void>((resolve, reject) => {
      const timer = clock.setTimeout(() => {
        source.firstFrame = null;
        source.close();
        reject({ reason: 'failed', detail: NATIVE_NO_FRAME_DETAIL });
      }, FILMSTRIP_PLAY_TIMEOUT_MS);
      source.firstFrame = {
        ok: () => {
          clock.clearTimeout(timer);
          resolve();
        },
        fail: () => {
          clock.clearTimeout(timer);
          reject({ reason: 'failed', detail: NATIVE_ENDED_BEFORE_FIRST_DETAIL });
        },
      };
      void source.pump();
    });
    return source;
  }

  subscribe(fn: (clip: NativeFrame) => void): () => void {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  }

  latest(): NativeFrame | null {
    return this.last;
  }

  // ---- ClipSource: sets or clears the carrier's spec only ----

  async start(spec: ClipSourceSpec, onClip: (clip: SourceClip) => void): Promise<boolean> {
    this.carrierCb = onClip;
    this.carrierSpec = {
      periodMs: spec.periodMs,
      maxSide: spec.side,
      jpegQuality: spec.jpegQuality,
    };
    try {
      await this.apply();
    } catch {
      this.carrierCb = null;
      this.carrierSpec = null;
      return false;
    }
    return !this.closed && !this.ended;
  }

  setRate(periodMs: number, side: number): void {
    if (!this.carrierSpec) return;
    this.carrierSpec = { ...this.carrierSpec, periodMs, maxSide: side };
    void this.apply().catch(() => {});
  }

  stop(): void {
    this.carrierCb = null;
    this.carrierSpec = null;
    void this.apply().catch(() => {});
  }

  /** Ends the session. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.carrierCb = null;
    this.subs.clear();
    if (this.ended) return;
    void this.bridge.invoke('screen_capture_stop', { id: this.id }).catch(() => {});
  }

  /** `set_spec` invokes run one at a time (Tauri async commands are not
   *  ordered); the spec is read when its turn comes, and `applied` moves
   *  only after the invoke succeeded, so a failed spec is retried. */
  private apply(): Promise<void> {
    const run = async () => {
      if (this.closed || this.ended) return;
      const next = effectiveSpec(NATIVE_PREVIEW_SPEC, this.carrierSpec);
      if (sameSpec(next, this.applied)) return;
      await this.bridge.invoke('screen_capture_set_spec', { id: this.id, spec: next });
      this.applied = next;
    };
    const p = this.specChain.then(run);
    this.specChain = p.catch(() => {});
    return p;
  }

  /** The loop ended without `close()`. `ended` means the Rust side already
   *  ended the session; any other reason leaves it running, so stop it. */
  private endSession(reason: 'ended' | 'error' | 'bad-header'): void {
    if (this.closed || this.ended) return;
    this.ended = true;
    this.carrierCb = null;
    if (reason !== 'ended') {
      void this.bridge.invoke('screen_capture_stop', { id: this.id }).catch(() => {});
    }
    const pending = this.firstFrame;
    this.firstFrame = null;
    pending?.fail();
    this.onEnded?.();
  }

  /** One `next_frame` call open at a time, until close or the end. */
  private async pump(): Promise<void> {
    while (!this.closed && !this.ended) {
      let raw: ArrayBuffer;
      try {
        raw = (await this.bridge.invoke('screen_capture_next_frame', {
          id: this.id,
          afterSeq: this.lastSeq,
        })) as ArrayBuffer;
      } catch (e) {
        const reason = (e as { reason?: string } | null)?.reason === 'ended' ? 'ended' : 'error';
        this.endSession(reason);
        return;
      }
      if (this.closed) return;
      const f = parseFrameHeader(raw);
      if (!f) {
        // Page and app ship together, so an unparseable header is a bug.
        this.endSession('bad-header');
        return;
      }
      this.lastSeq = f.seq;
      const frame: NativeFrame = { bytes: f.jpeg, w: f.w, h: f.h, repeat: f.repeat };
      this.last = frame;
      this.carrierCb?.({ bytes: f.jpeg, w: f.w, h: f.h });
      for (const fn of [...this.subs]) fn(frame);
      const first = this.firstFrame;
      this.firstFrame = null;
      first?.ok();
    }
  }
}
