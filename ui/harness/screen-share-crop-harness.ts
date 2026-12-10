/**
 * Screen-share crop harness — page side.
 *
 * The node suites fake the insertable-streams APIs. This page runs the
 * PRODUCTION `ScreenShareCropper` with `browserScreenCropDeps()` in real
 * Chromium: a 1280x720 canvas `captureStream` is the raw track, and the
 * cropper's output track is read back through a second
 * `MediaStreamTrackProcessor`, taking each frame's displayed size.
 *
 * Stand-in, declared: the canvas replaces a display capture (Electron-only).
 *
 * The canvas paints the centre quadrant (the area the spec selects,
 * `{x:0.25,y:0.25,width:0.5,height:0.5}`) one colour and the rest another,
 * so a cropped frame's centre AND corner pixels both show the centre
 * colour only when the crop honours the rect's offset, not just its size.
 * Pixels are read by drawing the output `VideoFrame` to an `OffscreenCanvas`.
 *
 * `cropFrameOverride` replaces the deps' `cropFrame`; it exists so the
 * negative control (a crop that ignores the rect) can be run by hand.
 *
 * Exposes `window.runScreenShareCrop(opts)`.
 */
import {
  ScreenShareCropper,
  browserScreenCropDeps,
  type CropFrame,
  type PixelRect,
} from '../src/screen-share-crop';

const G: any = globalThis as any;
const W = 1280;
const H = 720;

export type Size = { width: number; height: number };
export type Rgb = [number, number, number];

/** Inside the selected centre quadrant. */
export const CENTRE_RGB: Rgb = [0, 200, 0];
/** Everywhere outside it. */
export const OUTSIDE_RGB: Rgb = [200, 0, 0];

export type CropRunResult = {
  ok: boolean;
  error?: string;
  whole: Size | null;
  cropped: Size | null;
  /** Pixel near the centre of a cropped output frame. */
  croppedCentre: Rgb | null;
  /** Pixel near the top-left corner of a cropped output frame. */
  croppedCorner: Rgb | null;
  rawHint: string | null;
  outputHint: string | null;
  rawEnded: boolean;
  outputEnded: boolean;
};

export type CropRunOptions = {
  /** Negative control: a cropFrame that ignores the rect. */
  cropFrameOverride?: 'ignore-rect';
};

type Sample = { size: Size; centre: Rgb; corner: Rgb };

const rgbAt = (d: Uint8ClampedArray, w: number, x: number, y: number): Rgb => {
  const i = (y * w + x) * 4;
  return [d[i], d[i + 1], d[i + 2]];
};

/** Size and two probe pixels of a frame; does not close it. */
function sample(frame: any): Sample {
  const w = frame.displayWidth;
  const h = frame.displayHeight;
  const oc = new G.OffscreenCanvas(w, h);
  const ctx = oc.getContext('2d')!;
  ctx.drawImage(frame, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  return {
    size: { width: w, height: h },
    centre: rgbAt(d, w, Math.floor(w / 2), Math.floor(h / 2)),
    corner: rgbAt(d, w, 8, 8),
  };
}

/** Sample of the last of `skip + 1` frames read, or null if none arrives in time. All frames read are closed. */
async function readSample(reader: ReadableStreamDefaultReader<any>, skip: number): Promise<Sample | null> {
  let last: Sample | null = null;
  for (let i = 0; i <= skip; i++) {
    const timeout = new Promise<{ done: true; value: undefined }>((res) =>
      setTimeout(() => res({ done: true, value: undefined }), 5000),
    );
    const r: any = await Promise.race([reader.read(), timeout]);
    if (r.done || !r.value) return last;
    try {
      last = sample(r.value);
    } finally {
      r.value.close();
    }
  }
  return last;
}

async function run(opts: CropRunOptions = {}): Promise<CropRunResult> {
  const out: CropRunResult = {
    ok: false,
    whole: null,
    cropped: null,
    croppedCentre: null,
    croppedCorner: null,
    rawHint: null,
    outputHint: null,
    rawEnded: false,
    outputEnded: false,
  };
  try {
    const deps = browserScreenCropDeps();
    if (!deps) throw new Error('insertable streams unavailable');
    if (opts.cropFrameOverride === 'ignore-rect') {
      deps.cropFrame = (frame: CropFrame, _rect: PixelRect) =>
        new G.VideoFrame(frame, { visibleRect: frame.visibleRect });
    }

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d')!;
    let n = 0;
    let running = true;
    const draw = () => {
      if (!running) return;
      const rgb = (c: Rgb) => `rgb(${c[0]},${c[1]},${c[2]})`;
      ctx.fillStyle = rgb(OUTSIDE_RGB);
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = rgb(CENTRE_RGB);
      ctx.fillRect(W / 4, H / 4, W / 2, H / 2);
      // A moving marker keeps frames coming; it stays in the top strip,
      // outside the centre quadrant.
      ctx.fillStyle = '#00f';
      ctx.fillRect((n * 7) % (W / 4 - 40), 0, 40, 40);
      n++;
      requestAnimationFrame(draw);
    };
    draw();
    const raw = canvas.captureStream(30).getVideoTracks()[0];

    // `whole` is read from a clone of the capture; the cropper reads the original.
    const wholeReader = new G.MediaStreamTrackProcessor({ track: raw.clone() }).readable.getReader();
    out.whole = (await readSample(wholeReader, 2))?.size ?? null;
    await wholeReader.cancel().catch(() => {});

    const cropper = new ScreenShareCropper(raw, { x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, deps);
    const outTrack = cropper.stream.getVideoTracks()[0];
    const reader = new G.MediaStreamTrackProcessor({ track: outTrack }).readable.getReader();

    out.rawHint = raw.contentHint;
    out.outputHint = outTrack.contentHint;

    const cropped = await readSample(reader, 2);
    out.cropped = cropped?.size ?? null;
    out.croppedCentre = cropped?.centre ?? null;
    out.croppedCorner = cropped?.corner ?? null;

    cropper.stop();
    running = false;
    out.rawEnded = raw.readyState === 'ended';
    out.outputEnded = outTrack.readyState === 'ended';
    try {
      await reader.cancel();
    } catch {
      /* the track is already ended */
    }
    out.ok = true;
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e);
  }
  return out;
}

G.runScreenShareCrop = run;
document.getElementById('out')!.textContent = 'ready: window.runScreenShareCrop()';
