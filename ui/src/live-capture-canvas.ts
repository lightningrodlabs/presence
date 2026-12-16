/**
 * The browser canvas `LiveCapture` draws each camera bitmap on
 * (`LiveCaptureDeps.makeCanvas`). The one place the live send path touches
 * the DOM. The cover fit is `coverRect`, pinned in
 * `__tests__/live-capture.test.ts`. Not run under node.
 */
import { coverRect } from './live-capture';

export function browserLiveCanvas(
  w: number,
  h: number,
): { drawImage(b: ImageBitmap): void; rgba(): Uint8ClampedArray } {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no 2d canvas context');
  return {
    drawImage(b) {
      const { dx, dy, dw, dh } = coverRect(b.width, b.height, w, h);
      ctx.drawImage(b, dx, dy, dw, dh);
    },
    rgba: () => ctx.getImageData(0, 0, w, h).data,
  };
}
