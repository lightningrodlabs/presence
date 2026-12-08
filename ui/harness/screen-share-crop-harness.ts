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

export type CropRunResult = {
  ok: boolean;
  error?: string;
  whole: Size | null;
  cropped: Size | null;
  rawEnded: boolean;
  outputEnded: boolean;
};

export type CropRunOptions = {
  /** Negative control: a cropFrame that ignores the rect. */
  cropFrameOverride?: 'ignore-rect';
};

/** Size of the next frame read, or null if none arrives in time. All frames read are closed. */
async function readSize(reader: ReadableStreamDefaultReader<any>, skip: number): Promise<Size | null> {
  let last: Size | null = null;
  for (let i = 0; i <= skip; i++) {
    const timeout = new Promise<{ done: true; value: undefined }>((res) =>
      setTimeout(() => res({ done: true, value: undefined }), 5000),
    );
    const r: any = await Promise.race([reader.read(), timeout]);
    if (r.done || !r.value) return last;
    last = { width: r.value.displayWidth, height: r.value.displayHeight };
    r.value.close();
  }
  return last;
}

async function run(opts: CropRunOptions = {}): Promise<CropRunResult> {
  const out: CropRunResult = { ok: false, whole: null, cropped: null, rawEnded: false, outputEnded: false };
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
      ctx.fillStyle = n % 2 ? '#246' : '#642';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#fff';
      ctx.fillRect((n * 7) % W, (n * 3) % H, 40, 40);
      n++;
      requestAnimationFrame(draw);
    };
    draw();
    const raw = canvas.captureStream(30).getVideoTracks()[0];

    const cropper = new ScreenShareCropper(raw, deps);
    const outTrack = cropper.stream.getVideoTracks()[0];
    const reader = new G.MediaStreamTrackProcessor({ track: outTrack }).readable.getReader();

    out.whole = await readSize(reader, 2);
    cropper.setArea({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
    // Frames already in flight were cropped under the old area; skip some.
    out.cropped = await readSize(reader, 15);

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
