/**
 * RGBA <-> I420 conversion for the iroh-live page path.
 *
 * I420 layout: the Y plane (width * height bytes), then the U plane, then
 * the V plane (each width/2 * height/2 bytes). This is the layout
 * ui/src/host/live-wire.ts carries.
 *
 * Both directions use the BT.601 limited-range integer formulas. Chroma is
 * the mean of each 2x2 block on the way in and is repeated on the way out.
 * Output channels are clamped to 0..255 (pinned in
 * ui/src/__tests__/live-frames.test.ts). Plain loops: these run per video
 * frame, so there is no per-pixel allocation.
 */

/** Byte length of one I420 frame. */
export function i420Bytes(width: number, height: number): number {
  return (width * height * 3) / 2;
}

function assertFrameSize(width: number, height: number): void {
  const ok = (n: number) => Number.isInteger(n) && n > 0 && n % 2 === 0;
  if (!ok(width) || !ok(height)) {
    throw new Error(`frame size must be positive and even: ${width}x${height}`);
  }
}

function clamp(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

/** Writes one I420 frame into `out`. `rgba` holds width * height * 4 bytes. */
export function rgbaToI420(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  out: Uint8Array,
): void {
  assertFrameSize(width, height);
  if (rgba.length !== width * height * 4) {
    throw new Error(`RGBA input is ${rgba.length} bytes, expected ${width * height * 4}`);
  }
  if (out.length !== i420Bytes(width, height)) {
    throw new Error(`I420 output is ${out.length} bytes, expected ${i420Bytes(width, height)}`);
  }

  const cw = width >> 1;
  const uOffset = width * height;
  const vOffset = uOffset + cw * (height >> 1);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      out[y * width + x] = clamp(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
    }
  }

  for (let cy = 0; cy < height >> 1; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      let uSum = 0;
      let vSum = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const p = ((cy * 2 + dy) * width + cx * 2 + dx) * 4;
          const r = rgba[p];
          const g = rgba[p + 1];
          const b = rgba[p + 2];
          uSum += clamp(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
          vSum += clamp(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
        }
      }
      const c = cy * cw + cx;
      out[uOffset + c] = (uSum + 2) >> 2;
      out[vOffset + c] = (vSum + 2) >> 2;
    }
  }
}

/** Writes one RGBA frame into `out`. `i420` holds one I420 frame. Alpha is 255. */
export function i420ToRgba(
  i420: Uint8Array,
  width: number,
  height: number,
  out: Uint8ClampedArray,
): void {
  assertFrameSize(width, height);
  if (i420.length !== i420Bytes(width, height)) {
    throw new Error(`I420 input is ${i420.length} bytes, expected ${i420Bytes(width, height)}`);
  }
  if (out.length !== width * height * 4) {
    throw new Error(`RGBA output is ${out.length} bytes, expected ${width * height * 4}`);
  }

  const cw = width >> 1;
  const uOffset = width * height;
  const vOffset = uOffset + cw * (height >> 1);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = (y >> 1) * cw + (x >> 1);
      const yy = i420[y * width + x] - 16;
      const d = i420[uOffset + c] - 128;
      const e = i420[vOffset + c] - 128;
      const p = (y * width + x) * 4;
      out[p] = clamp((298 * yy + 409 * e + 128) >> 8);
      out[p + 1] = clamp((298 * yy - 100 * d - 208 * e + 128) >> 8);
      out[p + 2] = clamp((298 * yy + 516 * d + 128) >> 8);
      out[p + 3] = 255;
    }
  }
}
