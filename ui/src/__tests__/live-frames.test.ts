/**
 * RGBA <-> I420 conversion for the iroh-live page path (ui/src/live-frames.ts).
 *
 * Expected values come from the BT.601 limited-range formulas, worked by
 * hand for the colours below. Tolerances are the rounding of the integer
 * formulas, not slack in the conversion.
 */
import { describe, it, expect } from 'vitest';
import { i420Bytes, rgbaToI420, i420ToRgba } from '../live-frames';

/** Build an RGBA buffer of `width` x `height` where `colorAt(x, y)` gives [r, g, b]. */
function rgbaFrame(
  width: number,
  height: number,
  colorAt: (x: number, y: number) => [number, number, number],
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = colorAt(x, y);
      const i = (y * width + x) * 4;
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = 255;
    }
  }
  return out;
}

/** Split an I420 buffer into its three planes for a width x height frame. */
function planes(i420: Uint8Array, width: number, height: number) {
  const ySize = width * height;
  const cSize = (width / 2) * (height / 2);
  return {
    y: i420.subarray(0, ySize),
    u: i420.subarray(ySize, ySize + cSize),
    v: i420.subarray(ySize + cSize, ySize + 2 * cSize),
  };
}

describe('i420Bytes', () => {
  it('is width * height * 3 / 2', () => {
    expect(i420Bytes(4, 2)).toBe(12);
    expect(i420Bytes(640, 360)).toBe(640 * 360 * 3 / 2);
  });
});

describe('rgbaToI420', () => {
  it('maps pure white to Y 235 and neutral chroma', () => {
    const rgba = rgbaFrame(4, 2, () => [255, 255, 255]);
    const out = new Uint8Array(i420Bytes(4, 2));
    rgbaToI420(rgba, 4, 2, out);
    const p = planes(out, 4, 2);
    for (const y of p.y) expect(Math.abs(y - 235)).toBeLessThanOrEqual(1);
    for (const u of p.u) expect(Math.abs(u - 128)).toBeLessThanOrEqual(1);
    for (const v of p.v) expect(Math.abs(v - 128)).toBeLessThanOrEqual(1);
  });

  it('maps pure black to Y 16 and neutral chroma', () => {
    const rgba = rgbaFrame(4, 2, () => [0, 0, 0]);
    const out = new Uint8Array(i420Bytes(4, 2));
    rgbaToI420(rgba, 4, 2, out);
    const p = planes(out, 4, 2);
    for (const y of p.y) expect(y).toBe(16);
    for (const u of p.u) expect(u).toBe(128);
    for (const v of p.v) expect(v).toBe(128);
  });

  it('maps pure red to Y 81, U 90, V 240 within 2', () => {
    const rgba = rgbaFrame(4, 2, () => [255, 0, 0]);
    const out = new Uint8Array(i420Bytes(4, 2));
    rgbaToI420(rgba, 4, 2, out);
    const p = planes(out, 4, 2);
    for (const y of p.y) expect(Math.abs(y - 81)).toBeLessThanOrEqual(2);
    for (const u of p.u) expect(Math.abs(u - 90)).toBeLessThanOrEqual(2);
    for (const v of p.v) expect(Math.abs(v - 240)).toBeLessThanOrEqual(2);
  });

  it('averages each 2x2 block of chroma', () => {
    // Top-left 2x2 block is pure red, the other three pixels are pure black.
    // Chroma of that block is the mean of four per-pixel values.
    const rgba = rgbaFrame(2, 2, (x, y) => (x === 0 && y === 0 ? [255, 0, 0] : [0, 0, 0]));
    const out = new Uint8Array(i420Bytes(2, 2));
    rgbaToI420(rgba, 2, 2, out);
    const p = planes(out, 2, 2);
    // Per-pixel V for red is 240 and for black is 128. Mean is (240 + 3*128) / 4 = 156.
    expect(Math.abs(p.v[0] - 156)).toBeLessThanOrEqual(1);
    // Per-pixel U for red is 90 and for black is 128. Mean is (90 + 3*128) / 4 = 118.5.
    expect(Math.abs(p.u[0] - 118.5)).toBeLessThanOrEqual(1);
  });

  it('throws on an odd width', () => {
    expect(() => rgbaToI420(new Uint8ClampedArray(3 * 2 * 4), 3, 2, new Uint8Array(9))).toThrow();
  });

  it('throws on a zero size', () => {
    expect(() => rgbaToI420(new Uint8ClampedArray(0), 0, 0, new Uint8Array(0))).toThrow();
  });

  it('throws when the output is one byte short', () => {
    const rgba = rgbaFrame(4, 2, () => [0, 0, 0]);
    expect(() => rgbaToI420(rgba, 4, 2, new Uint8Array(i420Bytes(4, 2) - 1))).toThrow();
  });

  it('throws when the RGBA input is the wrong length', () => {
    expect(() => rgbaToI420(new Uint8ClampedArray(4 * 2 * 4 - 4), 4, 2, new Uint8Array(12))).toThrow();
  });
});

describe('i420ToRgba', () => {
  it('sets alpha to 255 on every pixel', () => {
    const i420 = new Uint8Array(i420Bytes(4, 2)).fill(128);
    const out = new Uint8ClampedArray(4 * 2 * 4);
    i420ToRgba(i420, 4, 2, out);
    for (let i = 3; i < out.length; i += 4) expect(out[i]).toBe(255);
  });

  it('maps Y 16 with neutral chroma to black', () => {
    const i420 = new Uint8Array(i420Bytes(4, 2));
    i420.fill(16, 0, 8);
    i420.fill(128, 8);
    const out = new Uint8ClampedArray(4 * 2 * 4);
    i420ToRgba(i420, 4, 2, out);
    for (let i = 0; i < out.length; i += 4) {
      expect([out[i], out[i + 1], out[i + 2]]).toEqual([0, 0, 0]);
    }
  });

  it('clamps out-of-range channels to 255 instead of wrapping', () => {
    // Y 255, U 0, V 255 gives R = (298 * 239 + 409 * 127 + 128) >> 8 = 481 before clamping.
    // A wrapping write would produce 225. The expected value is 255.
    const i420 = new Uint8Array(i420Bytes(2, 2));
    i420.fill(255, 0, 4);
    i420.fill(0, 4, 5);
    i420.fill(255, 5, 6);
    const out = new Uint8ClampedArray(2 * 2 * 4);
    i420ToRgba(i420, 2, 2, out);
    expect(out[0]).toBe(255);
  });

  it('throws on an odd height', () => {
    expect(() => i420ToRgba(new Uint8Array(i420Bytes(4, 2)), 4, 3, new Uint8ClampedArray(48))).toThrow();
  });

  it('throws when the output is one byte short', () => {
    expect(() => i420ToRgba(new Uint8Array(i420Bytes(4, 2)), 4, 2, new Uint8ClampedArray(4 * 2 * 4 - 1))).toThrow();
  });

  it('throws when the I420 input is the wrong length', () => {
    expect(() => i420ToRgba(new Uint8Array(i420Bytes(4, 2) + 1), 4, 2, new Uint8ClampedArray(32))).toThrow();
  });
});

describe('RGBA -> I420 -> RGBA round trip', () => {
  it('returns each channel within 3 for a 4x4 frame of four flat 2x2 colours', () => {
    const colours: [number, number, number][] = [
      [200, 30, 40],
      [10, 220, 90],
      [60, 60, 200],
      [250, 250, 20],
    ];
    const rgba = rgbaFrame(4, 4, (x, y) => colours[(y >> 1) * 2 + (x >> 1)]);
    const i420 = new Uint8Array(i420Bytes(4, 4));
    rgbaToI420(rgba, 4, 4, i420);
    const back = new Uint8ClampedArray(4 * 4 * 4);
    i420ToRgba(i420, 4, 4, back);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const want = colours[(y >> 1) * 2 + (x >> 1)];
        const i = (y * 4 + x) * 4;
        for (let c = 0; c < 3; c++) {
          expect(Math.abs(back[i + c] - want[c])).toBeLessThanOrEqual(3);
        }
        expect(back[i + 3]).toBe(255);
      }
    }
  });
});
