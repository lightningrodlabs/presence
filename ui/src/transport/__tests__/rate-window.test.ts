import { describe, it, expect } from 'vitest';
import { pushRateSample, windowRateKbps, RATE_WINDOW_MS } from '../rate-window';
import type { RateSample } from '../rate-window';

const run = (points: Array<[number, number]>) =>
  points.reduce<RateSample[]>((s, [atMs, bytes]) => pushRateSample(s, { atMs, bytes }), []);

describe('a rate over a sliding window', () => {
  it('has no rate with one sample', () => {
    expect(windowRateKbps(run([[0, 0]]))).toBeNull();
  });

  it('traffic every other second reads steady, not 0 and twice the rate', () => {
    // 2500 bytes every 2 s = 10 kbps, sampled each second.
    const pts: Array<[number, number]> = [];
    let bytes = 0;
    for (let t = 0; t <= 12_000; t += 1000) {
      if (t > 0 && t % 2000 === 0) bytes += 2500;
      pts.push([t, bytes]);
    }
    const rates: number[] = [];
    let s: RateSample[] = [];
    for (const [atMs, b] of pts) {
      s = pushRateSample(s, { atMs, bytes: b });
      if (atMs >= RATE_WINDOW_MS) rates.push(windowRateKbps(s)!);
    }
    expect(Math.min(...rates)).toBeGreaterThanOrEqual(8);
    expect(Math.max(...rates)).toBeLessThanOrEqual(12);
  });

  it('negative control: a one-second window of the same traffic reads 0 every other second', () => {
    const s1 = pushRateSample(pushRateSample([], { atMs: 2000, bytes: 2500 }, 1000), { atMs: 3000, bytes: 2500 }, 1000);
    expect(windowRateKbps(s1)).toBe(0);
  });

  it('keeps one sample at or before the window start and nothing older', () => {
    const s = run([[0, 0], [1000, 0], [2000, 0], [6000, 0], [7000, 0]]);
    expect(s.map(x => x.atMs)).toEqual([2000, 6000, 7000]);
  });

  it('a second sample at the same time replaces the newest and keeps the window (review 2026-12-17)', () => {
    const s = run([[0, 0], [1000, 1000], [1000, 1500]]);
    expect(s).toEqual([{ atMs: 0, bytes: 0 }, { atMs: 1000, bytes: 1500 }]);
    expect(windowRateKbps(s)).toBe(12);
  });

  it('a clock that went back starts over', () => {
    expect(run([[1000, 0], [2000, 100], [1500, 200]])).toEqual([{ atMs: 1500, bytes: 200 }]);
  });

  it('a counter that went back starts over', () => {
    const s = run([[0, 1000], [1000, 2000], [2000, 5]]);
    expect(s).toEqual([{ atMs: 2000, bytes: 5 }]);
    expect(windowRateKbps(s)).toBeNull();
  });
});
