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
  it('never returns an edge under 2', () => {
    expect(fitDimensions(4000, 1, 800).h).toBe(2);
  });
});
