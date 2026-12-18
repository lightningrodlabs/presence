import { readFileSync } from 'node:fs';
import { vi, describe, it, expect, beforeAll } from 'vitest';
let fitDimensions: (bw: number, bh: number, side: number) => { w: number; h: number };
beforeAll(async () => {
  // The worker assigns `self.onmessage` at load; node has no `self`.
  vi.stubGlobal('self', { postMessage: () => {} });
  ({ fitDimensions } = await import('../filmstrip-worker.js'));
});
describe('fitDimensions', () => {
  it('scales the long edge to side and keeps the ratio', () => {
    expect(fitDimensions(1600, 900, 800)).toEqual({ w: 800, h: 450 });
    expect(fitDimensions(900, 1600, 800)).toEqual({ w: 450, h: 800 });
  });
  it('rounds each edge down to even', () => {
    const { w, h } = fitDimensions(1601, 900, 800);
    expect(w % 2).toBe(0);
    expect(h % 2).toBe(0);
    expect(w).toBeLessThanOrEqual(800);
  });
  it('never scales a source smaller than side up', () => {
    expect(fitDimensions(640, 360, 1280)).toEqual({ w: 640, h: 360 });
    expect(fitDimensions(360, 640, 1280)).toEqual({ w: 360, h: 640 });
    expect(fitDimensions(641, 361, 1280)).toEqual({ w: 640, h: 360 });
    expect(fitDimensions(800, 450, 800)).toEqual({ w: 800, h: 450 });
  });
  it('puts the long edge at exactly side when scaling down', () => {
    expect(fitDimensions(1600, 900, 800)).toEqual({ w: 800, h: 450 });
    // 1078 * (800 / 1078) is just under 800 in floating point: the
    // product's floor would give 798.
    expect(fitDimensions(1078, 500, 800)).toEqual({ w: 800, h: 370 });
    expect(fitDimensions(500, 1078, 800)).toEqual({ w: 370, h: 800 });
    expect(fitDimensions(1920, 1080, 1280)).toEqual({ w: 1280, h: 720 });
  });
  it('never returns an edge under 2', () => {
    expect(fitDimensions(4000, 1, 800).h).toBe(2);
  });
  it('fitDimensions agrees with the shared fixture', () => {
    const rows = JSON.parse(
      readFileSync(new URL('./fixtures/fit-dimensions.json', import.meta.url), 'utf8')
    ) as { bw: number; bh: number; side: number; w: number; h: number }[];
    for (const r of rows) {
      expect(fitDimensions(r.bw, r.bh, r.side), JSON.stringify(r)).toEqual({ w: r.w, h: r.h });
    }
  });
});
