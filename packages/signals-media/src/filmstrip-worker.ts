// Copied from presence ui/src/room/modules/filmstrip-worker.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.

/**
 * Filmstrip JPEG encoder, in a Web Worker.
 *
 * The reason for the Worker is unchanged from the origin: main-thread JS
 * event-loop congestion (voice's 50/sec encode, the message channel, UI
 * render) starves the capture pipeline, and `convertToBlob` off the main
 * thread keeps the JPEG encode out of that contention.
 *
 * What DID change: the origin received a transferred
 * `MediaStreamTrackProcessor` readable and ran the sample loop itself.
 * WebKitGTK has no `MediaStreamTrackProcessor`, so the sample loop now lives
 * on the main thread (`filmstrip-sampler.ts`, a `<video>` +
 * `createImageBitmap`) and this worker receives one already-sampled
 * `ImageBitmap` per frame. `ImageBitmap` is transferable everywhere the rest
 * of this package runs.
 *
 * Wire (postMessage) protocol with the main thread:
 *
 *   main → worker:
 *     { type: 'frame', bitmap, t0, capturePeriodMs, captureSide, geometry, jpegQuality }  transfer: [bitmap]
 *     { type: 'stop' }
 *
 *   worker → main:
 *     { type: 'clip', bytes, w, h, n, p, t0, capturedAt }   transfer: [bytes]
 *     { type: 'stats', clipsPerSec, kbps, cycleMs, maxGapMs, windowMs }
 *     { type: 'error', message }
 *
 * The worker hands off raw JPEG bytes; the main thread does the base64 +
 * JSON envelope + `host.send` (the message channel is the host's, on the
 * main thread).
 *
 * Presence's `decideSample` (`filmstrip-sampling-policy.ts`) is not ported:
 * it schedules samples on frame arrivals inside the worker's read loop, and
 * here the sampler is a main-thread timer (`filmstrip-sampler.ts`), so the
 * frame-arrival defect it fixes does not arise.
 *
 * No imports: this file is built to a standalone `dist/filmstrip-worker.js`
 * that is also inlined verbatim as a Blob URL (`inline-sources.ts`).
 */

const DEFAULT_CAPTURE_SIDE = 192;
const JPEG_QUALITY = 0.6;

interface FrameMessage {
  type: 'frame';
  bitmap: ImageBitmap;
  /** Sender wall-clock ms at sample time; see FilmstripClipPayload.t0. */
  t0: number;
  capturePeriodMs: number;
  captureSide: number;
  /** 'square' center-crops to side x side; 'fit' keeps the aspect ratio with the long edge at side. Absent reads as 'square'. */
  geometry?: 'square' | 'fit';
  /** JPEG quality 0..1. Absent reads as JPEG_QUALITY. */
  jpegQuality?: number;
}
interface StopMessage {
  type: 'stop';
}
type WorkerInputMessage = FrameMessage | StopMessage;

// Types use `any` because the DOM lib doesn't fully cover OffscreenCanvas /
// convertToBlob; runtime is fine.
let canvas: any = null;
let cctx: any = null;
let canvasW = 0;
let canvasH = 0;

/**
 * Size of a frame that keeps the bitmap's aspect ratio with its long edge at
 * `side`, never larger than the bitmap: a source smaller than `side` keeps
 * its own size (scaling it up adds bytes and no detail). When it scales
 * down, the long edge is exactly `side` (rounded down to even), not the
 * product's floor. Each edge is rounded down to even and at least 2.
 */
export function fitDimensions(
  bw: number,
  bh: number,
  side: number
): { w: number; h: number } {
  const even = (v: number) => Math.max(2, Math.floor(v / 2) * 2);
  const long = Math.max(bw, bh);
  if (long <= side) return { w: even(bw), h: even(bh) };
  const scale = side / long;
  return {
    w: bw === long ? even(side) : even(bw * scale),
    h: bw === long ? even(bh * scale) : even(side),
  };
}

// Rolling-window stats. "frames" here = sent 1-frame clips; the message
// field names keep the historical clip terminology so the main thread's
// logger doesn't need to change. The origin's read-gap fields went with the
// reader that produced them; `maxGapMs` is now the longest gap between
// frames reaching this worker (the sampler's ticks), the same question the
// origin's read gap answered for the carrier's stats log.
let framesThisWindow = 0;
let bytesThisWindow = 0;
let encodeSumMs = 0;
let windowStart = performance.now();
let lastFrameAt: number | null = null;
let maxGapMs = 0;

self.onmessage = (e: MessageEvent<WorkerInputMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'frame':
      encodeFrame(msg).catch((err: any) => {
        (self as any).postMessage({
          type: 'error',
          message: `encode error: ${err?.message ?? err}`,
        });
      });
      break;
    case 'stop':
      stopCapture();
      break;
  }
};

/**
 * Encode one sampled bitmap and post it as a 1-frame clip (n=1) — no
 * batching. Clip assembly was the largest structural source of
 * video-behind-audio skew: a frame waited up to a full clip length before it
 * was even sent, and the receiver's startup buffer was denominated in clips.
 * Per-frame send costs ~fps signals/sec (≤7/s, trivial next to voice's 50/s)
 * and loses JPEG-strip header amortization (~a few hundred bytes/frame). The
 * wire format is unchanged — receivers already handle any n, so legacy
 * receivers play n=1 clips as-is.
 */
async function encodeFrame(msg: FrameMessage): Promise<void> {
  const start = performance.now();
  if (lastFrameAt !== null) maxGapMs = Math.max(maxGapMs, start - lastFrameAt);
  lastFrameAt = start;
  const wanted = msg.captureSide || DEFAULT_CAPTURE_SIDE;
  const fit = msg.geometry === 'fit';
  const bw = msg.bitmap.width || wanted;
  const bh = msg.bitmap.height || wanted;
  // Re-read the size each frame so a rate change on the main thread
  // applies to the next frame.
  const { w, h } = fit ? fitDimensions(bw, bh, wanted) : { w: wanted, h: wanted };
  if (!canvas || canvasW !== w || canvasH !== h) {
    canvasW = w;
    canvasH = h;
    canvas = new (self as any).OffscreenCanvas(w, h);
    cctx = canvas.getContext('2d');
  }
  if (!cctx) {
    try {
      msg.bitmap.close();
    } catch {}
    return;
  }

  try {
    if (fit) {
      cctx.drawImage(msg.bitmap, 0, 0, w, h);
    } else {
      const s = Math.min(bw, bh);
      const sx = (bw - s) / 2;
      const sy = (bh - s) / 2;
      cctx.drawImage(msg.bitmap, sx, sy, s, s, 0, 0, w, h);
    }
  } finally {
    try {
      msg.bitmap.close();
    } catch {}
  }

  const blob = await canvas.convertToBlob({
    type: 'image/jpeg',
    quality: msg.jpegQuality ?? JPEG_QUALITY,
  });
  const encodeEnd = performance.now();
  if (!blob) return;

  const buf = await blob.arrayBuffer();
  // Read before the postMessage below: transferring `buf` detaches it, and
  // a detached buffer's byteLength is 0, which is why the sent bytes always
  // counted 0 (Presence `828bdc0`).
  const byteLength = buf.byteLength;
  // Transfer the ArrayBuffer to the main thread (zero-copy).
  (self as any).postMessage(
    {
      type: 'clip',
      bytes: buf,
      w: canvasW,
      h: canvasH,
      n: 1,
      p: msg.capturePeriodMs,
      t0: msg.t0,
      capturedAt: Date.now(),
    },
    [buf]
  );
  framesThisWindow += 1;
  bytesThisWindow += byteLength;
  encodeSumMs += encodeEnd - start;

  // Stats once per second.
  const checkNow = performance.now();
  if (checkNow - windowStart >= 1000 && framesThisWindow > 0) {
    const elapsed = checkNow - windowStart;
    (self as any).postMessage({
      type: 'stats',
      clipsPerSec: (framesThisWindow * 1000) / elapsed,
      kbps: (bytesThisWindow * 8) / elapsed,
      cycleMs: encodeSumMs / framesThisWindow,
      maxGapMs,
      windowMs: elapsed,
    });
    framesThisWindow = 0;
    maxGapMs = 0;
    bytesThisWindow = 0;
    encodeSumMs = 0;
    windowStart = checkNow;
  }
}

function stopCapture(): void {
  canvas = null;
  cctx = null;
  canvasW = 0;
  canvasH = 0;
  framesThisWindow = 0;
  bytesThisWindow = 0;
  encodeSumMs = 0;
  windowStart = performance.now();
  lastFrameAt = null;
  maxGapMs = 0;
}

// TypeScript: ensure this file is treated as a module so `self` typings
// can be augmented if needed.
export {};
