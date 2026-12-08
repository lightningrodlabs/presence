import type { SurfaceBox } from './room/annotation-geometry';

/** A shared area, as fractions of the video frame, each 0 to 1. */
export interface ShareArea {
  x: number;
  y: number;
  width: number;
  height: number;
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

/** Drags smaller than this fraction of the box on either side are clicks. */
const MIN_DRAG_FRACTION = 0.01;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const even = (v: number) => Math.floor(v / 2) * 2;

/**
 * Turn a drag, in overlay pixels, into an area of the video. `box` is the
 * video's content box (`containedVideoBox`). The drag is clamped to the box
 * and may run in any direction. Null when it is under 1% of the box on
 * either side (a click, not a selection).
 */
export function selectionToArea(
  box: SurfaceBox,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): ShareArea | null {
  if (!(box.width > 0 && box.height > 0)) return null;
  const left = clamp(Math.min(x0, x1), box.left, box.left + box.width);
  const right = clamp(Math.max(x0, x1), box.left, box.left + box.width);
  const top = clamp(Math.min(y0, y1), box.top, box.top + box.height);
  const bottom = clamp(Math.max(y0, y1), box.top, box.top + box.height);
  const width = (right - left) / box.width;
  const height = (bottom - top) / box.height;
  if (width < MIN_DRAG_FRACTION || height < MIN_DRAG_FRACTION) return null;
  return {
    x: (left - box.left) / box.width,
    y: (top - box.top) / box.height,
    width,
    height,
  };
}

/** True when both areas are null, or both select the same fractions. */
export function sameShareArea(a: ShareArea | null, b: ShareArea | null): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Grow `[start, start+size)` to at least `min` around its centre, then
 *  shift it back inside `[lo, lo+limit)`. */
function growWithin(start: number, size: number, min: number, lo: number, limit: number) {
  if (size >= min) return { start, size };
  const grown = min;
  const s = clamp(start + (size - grown) / 2, lo, lo + limit - grown);
  return { start: s, size: grown };
}

/**
 * The pixel rectangle of `frame` that `area` selects. Null for a null
 * area means pass the whole frame through. Null for a non-null area (the
 * frame is smaller than `MIN_SHARE_AREA_PX` on a side, or no rect of the
 * minimum fits) means the frame cannot be cropped, and the cropper drops
 * it. The result is even-aligned, at least the minimum on each side, and
 * inside the frame.
 */
export function cropRectForFrame(
  area: ShareArea | null,
  frame: PixelRect,
): PixelRect | null {
  if (!area) return null;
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
 * stream holding only the generated track. The area can change at any time;
 * with no area, frames pass through untouched. With an area set, a frame
 * that cannot be cropped is dropped, never sent whole (privacy).
 */
export class ScreenShareCropper {
  /** The cropped stream; holds the generator track only. */
  readonly stream: MediaStream;
  private _area: ShareArea | null = null;
  private _stopped = false;
  private _failureReported = false;
  private readonly _generatorTrack: MediaStreamTrack;

  constructor(
    /** The capture track this cropper reads. */
    readonly rawTrack: MediaStreamTrack,
    deps: ScreenCropDeps,
    /** Forensic hook: called at most once per area when a frame is dropped uncropped. */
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
        if (!this._area) {
          controller.enqueue(frame);
          return;
        }
        // Fail closed: with an area set, an uncroppable frame is never sent whole.
        const rect = v
          ? cropRectForFrame(this._area, { x: v.x, y: v.y, width: v.width, height: v.height })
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

  /** The area now cropped to, or null for the whole frame. */
  get area(): ShareArea | null {
    return this._area;
  }

  /** Change the cropped area; applies from the next frame. Null shows it all. */
  setArea(area: ShareArea | null): void {
    this._area = area;
    this._failureReported = false;
  }

  /** Stop the capture and generated tracks; later frames are closed, not written. */
  stop(): void {
    this._stopped = true;
    this.rawTrack.stop();
    this._generatorTrack.stop();
  }
}
