/** A shared area, as fractions of the video frame, each 0 to 1. */
export interface ShareArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the host's screen picker returned: a capture source, and the part
 *  of it to share (null = all of it). Same shape as `@theweave/api`'s
 *  `ScreenSelection`. */
export interface ScreenSelection {
  sourceId: string;
  area: ShareArea | null;
}

/** The two picker members of the host seam (`WeaveClient`). */
export interface ScreenPickerHost {
  userSelectScreen: () => Promise<string>;
  userSelectScreenArea?: () => Promise<ScreenSelection>;
}

/**
 * The ONE choice of host picker. A host with `userSelectScreenArea` offers
 * "Portion of screen" in its own picker, before the share starts; it is used
 * only when this browser can crop (`canCrop`), so the user is never offered
 * an area the share would then refuse. Otherwise the plain picker, whose
 * selection always shares the whole source.
 */
export function screenSelectionFor(
  host: ScreenPickerHost,
  canCrop: boolean,
): () => Promise<ScreenSelection> {
  const selectArea = host.userSelectScreenArea;
  if (canCrop && selectArea) return () => selectArea.call(host);
  return async () => ({ sourceId: await host.userSelectScreen(), area: null });
}

/** A rectangle in frame pixels. */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Smallest side, in frame pixels, a crop may have. Serves crop geometry
 * (encoders reject tiny frames); declared NOT liveness and not a timer.
 */
export const MIN_SHARE_AREA_PX = 32;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const even = (v: number) => Math.floor(v / 2) * 2;

/** Grow `[start, start+size)` to at least `min` around its centre, then
 *  shift it back inside `[lo, lo+limit)`. */
function growWithin(start: number, size: number, min: number, lo: number, limit: number) {
  if (size >= min) return { start, size };
  const grown = min;
  const s = clamp(start + (size - grown) / 2, lo, lo + limit - grown);
  return { start: s, size: grown };
}

/**
 * The pixel rectangle of `frame` that `area` selects. Null (the frame is
 * smaller than `MIN_SHARE_AREA_PX` on a side, or no rect of the minimum
 * fits) means the frame cannot be cropped, and the cropper drops it. The result is even-aligned, at least the minimum on each side, and
 * inside the frame.
 */
export function cropRectForFrame(
  area: ShareArea,
  frame: PixelRect,
): PixelRect | null {
  if (frame.width < MIN_SHARE_AREA_PX || frame.height < MIN_SHARE_AREA_PX) return null;
  const fx = clamp(area.x, 0, 1);
  const fy = clamp(area.y, 0, 1);
  const rawX = frame.x + fx * frame.width;
  const rawY = frame.y + fy * frame.height;
  const rawW = clamp(area.width, 0, 1 - fx) * frame.width;
  const rawH = clamp(area.height, 0, 1 - fy) * frame.height;
  let w = even(rawW);
  let h = even(rawH);
  let x = even(rawX);
  let y = even(rawY);
  const gx = growWithin(x, w, MIN_SHARE_AREA_PX, frame.x, frame.width);
  const gy = growWithin(y, h, MIN_SHARE_AREA_PX, frame.y, frame.height);
  w = gx.size;
  h = gy.size;
  x = even(gx.start);
  y = even(gy.start);
  // Even flooring can move a rect left of the frame origin or push its
  // far edge out when the frame's own origin or size is odd.
  x = Math.max(x, frame.x);
  y = Math.max(y, frame.y);
  w = Math.min(w, even(frame.x + frame.width - x));
  h = Math.min(h, even(frame.y + frame.height - y));
  if (w < MIN_SHARE_AREA_PX || h < MIN_SHARE_AREA_PX) return null;
  return { x, y, width: w, height: h };
}

/** The part of a `VideoFrame` the cropper reads. */
export interface CropFrame {
  visibleRect: PixelRect | null;
  close(): void;
}

/** The browser seams the cropper needs; injected so node tests can fake them. */
export interface ScreenCropDeps {
  /** Readable stream of the track's frames. */
  createProcessor(track: MediaStreamTrack): { readable: ReadableStream<CropFrame> };
  /** A track and the writable that feeds it; the generator closes written frames. */
  createGenerator(): { track: MediaStreamTrack; writable: WritableStream<CropFrame> };
  /** A new frame showing `rect` of `frame`. Does not close `frame`. */
  cropFrame(frame: CropFrame, rect: PixelRect): CropFrame;
  /** A stream holding `tracks`. */
  createStream(tracks: MediaStreamTrack[]): MediaStream;
}

/**
 * The production deps, or null where insertable streams or `VideoFrame`
 * are missing. Reads `globalThis` at call time, never at import.
 */
export function browserScreenCropDeps(): ScreenCropDeps | null {
  const g = globalThis as any;
  if (!g.MediaStreamTrackProcessor || !g.MediaStreamTrackGenerator || !g.VideoFrame) {
    return null;
  }
  return {
    createProcessor: (track) => new g.MediaStreamTrackProcessor({ track }),
    createGenerator: () => {
      const generator = new g.MediaStreamTrackGenerator({ kind: 'video' });
      return { track: generator, writable: generator.writable };
    },
    cropFrame: (frame, rect) => new g.VideoFrame(frame, { visibleRect: rect }),
    createStream: (tracks) => new g.MediaStream(tracks),
  };
}

/**
 * Crops a screen-capture track to a `ShareArea` and exposes the result as a
 * stream holding only the generated track. The area is fixed for the
 * cropper's life (chosen in the host picker before the share starts). A
 * frame that cannot be cropped is dropped, never sent whole (privacy).
 */
export class ScreenShareCropper {
  /** The cropped stream; holds the generator track only. */
  readonly stream: MediaStream;
  private _stopped = false;
  private _failureReported = false;
  private readonly _generatorTrack: MediaStreamTrack;

  constructor(
    /** The capture track this cropper reads. */
    readonly rawTrack: MediaStreamTrack,
    /** The part of each frame to send. */
    readonly area: ShareArea,
    deps: ScreenCropDeps,
    /** Forensic hook: called at most once when a frame is dropped uncropped. */
    private readonly onCropFailure?: (reason: string) => void,
  ) {
    const { readable } = deps.createProcessor(rawTrack);
    const gen = deps.createGenerator();
    this._generatorTrack = gen.track;
    // The generator's track is encoded as generic video unless told
    // otherwise, and under pressure that lowers resolution and blurs text.
    // Keep the capture's own hint, or ask for screen-content encoding.
    gen.track.contentHint = rawTrack.contentHint || 'detail';
    this.stream = deps.createStream([gen.track]);
    const transform = new TransformStream<CropFrame, CropFrame>({
      transform: (frame, controller) => {
        if (this._stopped) {
          frame.close();
          return;
        }
        const v = frame.visibleRect;
        // Fail closed: an uncroppable frame is never sent whole.
        const rect = v
          ? cropRectForFrame(this.area, { x: v.x, y: v.y, width: v.width, height: v.height })
          : null;
        if (!rect) {
          frame.close();
          this._failed(v ? `frame-too-small ${v.width}x${v.height}` : 'no-visible-rect');
          return;
        }
        let cropped: CropFrame;
        try {
          cropped = deps.cropFrame(frame, rect);
        } catch (e) {
          frame.close();
          this._failed(`crop-threw: ${e instanceof Error ? e.message : String(e)}`);
          return;
        }
        frame.close();
        controller.enqueue(cropped);
      },
    });
    readable
      .pipeThrough(transform)
      .pipeTo(gen.writable)
      .catch(() => {
        // After stop() the tracks end and the pipe rejects; that is expected.
        // Before stop() the share is already dead; nothing to recover here.
      });
  }

  private _failed(reason: string): void {
    if (this._failureReported) return;
    this._failureReported = true;
    this.onCropFailure?.(reason);
  }

  /** Stop the capture and generated tracks; later frames are closed, not written. */
  stop(): void {
    this._stopped = true;
    this.rawTrack.stop();
    this._generatorTrack.stop();
  }
}
