/**
 * Robustness of the filmstrip rate ceiling (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * section 8.2), added 2026-12-04 before the branch's review. The model
 * is `link-sim.ts` with its noise switched on. It runs the functions
 * that ship.
 *
 * Three questions:
 *  1. Does one constant, moved inside its valid range, break a bound on
 *     a clean link? (No.)
 *  2. Do the bounds hold when clips and reports are late by a random
 *     time, or in clumps, as Holochain direct signals are in the field?
 *     (On 2026-12-04: at the field's figure only, and not for the
 *     recovery after a dip. Since the three rules of 2026-12-07: up to
 *     about twice the field's figure, and the recovery too. Clumps with
 *     a mean gap of 250 ms still cost a quarter of the link.)
 *  3. How does the queue after a drop grow with the size of the drop?
 *     (In proportion.)
 *
 * A `test.fails` case holds a bound that a reasonable user expects and
 * the policy does not meet. The passing case beside it holds the
 * measured value. A fix turns the `test.fails` case red, and it then
 * becomes a plain test.
 *
 * The noise model is not validated against a field log: each clip and
 * each report is late by an independent exponential time. A mean of
 * 115 ms gives the median of 80 ms that the 2026-11-24 logs show for
 * voice. Its 99th percentile (530 ms) is above the field's (220 to
 * 450 ms). Field lateness comes in clumps. The second model
 * (`clumpGapMeanMs`) has clumps and is not validated either.
 */
import { describe, expect, test } from 'vitest';
import { maxLevelBps } from '../filmstrip-rate-policy.js';
import { DEFAULT_TARGET_LINK_PARAMS as D, type TargetLinkParams } from '../filmstrip-target-link.js';
import { simulateFilmstrip, type SimNoise, type SimSample, type SimTarget } from './link-sim.js';

const MAX = maxLevelBps(15, 384, null);
const FIELD_JITTER_MS = 115;
const jitter = (meanMs: number): SimNoise => ({ clipJitterMeanMs: meanMs, reportJitterMeanMs: meanMs });

const percentile = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
/** What the target was sent, as a share of what its link could carry, after the first 30 s. */
function usedShare(run: SimSample[], peer: string, cap: (tMs: number) => number): number {
  const r = run.filter(s => s.tMs >= 30_000);
  const sent = r.reduce((a, s) => a + s.perTarget[peer].sentBps, 0);
  return sent / r.reduce((a, s) => a + Math.min(cap(s.tMs), MAX), 0);
}
const peakQueue = (run: SimSample[], peer: string, fromMs = 30_000): number =>
  Math.max(...run.filter(s => s.tMs >= fromMs).map(s => s.perTarget[peer].queueMs));

/** The used share of a steady link over 300 s, for seeds 1 to 40. */
function steadyShares(capBps: number, jitterMeanMs: number): number[] {
  const out: number[] = [];
  for (let seed = 1; seed <= 40; seed++) {
    const run = simulateFilmstrip({
      targets: { a: { capacityBps: () => capBps, noise: jitter(jitterMeanMs) } },
      durationMs: 300_000,
      seed,
    });
    out.push(usedShare(run, 'a', () => capBps));
  }
  return out;
}

describe('a steady link with late clips and late reports', () => {
  describe.each([300_000, 1_000_000, 5_000_000])('%i bps', capBps => {
    test('at the field jitter the median run uses 85% of the link and no run uses under 60%', () => {
      const shares = steadyShares(capBps, FIELD_JITTER_MS);
      expect(percentile(shares, 0.5)).toBeGreaterThanOrEqual(0.85);
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(0.6);
    });

    // Until 2026-12-07 these two failed (spec 8.2): 4, 16 and 9 of 40
    // runs used under 70% at 170 ms, and the median run used under half
    // of the link at 250 ms.
    test('at 1.5 times the field jitter no run uses under 60%', () => {
      expect(Math.min(...steadyShares(capBps, 1.5 * FIELD_JITTER_MS))).toBeGreaterThanOrEqual(0.6);
    });
    test('at about twice the field jitter the median run uses 70% and no run uses under 60%', () => {
      const shares = steadyShares(capBps, 250);
      expect(percentile(shares, 0.5)).toBeGreaterThanOrEqual(0.7);
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(0.6);
    });
  });
});

describe('recovery after a dip: 5 Mbps, 20 s at a lower rate from 60 s', () => {
  const secondsToRecover = (lowBps: number, jitterMeanMs: number, seed: number): number => {
    const cap = (t: number): number => (t >= 60_000 && t < 80_000 ? lowBps : 5_000_000);
    const run = simulateFilmstrip({
      targets: { a: { capacityBps: cap, noise: jitter(jitterMeanMs) } },
      durationMs: 900_000,
      seed,
    });
    const back = run.find(s => s.tMs > 80_000 && s.perTarget.a.sentBps >= 0.8 * MAX);
    return back ? (back.tMs - 80_000) / 1000 : Infinity;
  };
  const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  test.each([1_000_000, 300_000, 100_000])('with no jitter, a dip to %i bps is over in 90 s', lowBps => {
    expect(secondsToRecover(lowBps, 0, 1)).toBeLessThanOrEqual(90);
  });

  // Until 2026-12-07 this failed (spec 8.2): a median of 320 s
  // (100 kbps), 751 s (300 kbps), and no recovery in 15 minutes for most
  // runs (1 Mbps), because a neutral report restarted the wait before a
  // try and jitter makes neutral reports.
  test.each([1_000_000, 300_000, 100_000])(
    'with the field jitter, every recovery from a dip to %i bps is under 180 s',
    lowBps => {
      const times = seeds.map(seed => secondsToRecover(lowBps, FIELD_JITTER_MS, seed));
      expect(Math.max(...times)).toBeLessThanOrEqual(180);
    },
  );
});

describe('a steady link with clumped delivery', () => {
  /** The used share of a steady link over 300 s, for seeds 1 to 40. */
  const clumpShares = (capBps: number, gapMeanMs: number): number[] => {
    const out: number[] = [];
    for (let seed = 1; seed <= 40; seed++) {
      const run = simulateFilmstrip({
        targets: { a: { capacityBps: () => capBps, noise: { clumpGapMeanMs: gapMeanMs } } },
        durationMs: 300_000,
        seed,
      });
      out.push(usedShare(run, 'a', () => capBps));
    }
    return out;
  };

  describe.each([300_000, 1_000_000, 5_000_000])('%i bps', capBps => {
    test('with a mean gap of the field jitter the median run uses 85% of the link and no run uses under 60%', () => {
      const shares = clumpShares(capBps, FIELD_JITTER_MS);
      expect(percentile(shares, 0.5)).toBeGreaterThanOrEqual(0.85);
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(0.6);
    });
    // FINDING (spec 8.2): at about twice that gap the link is not used in
    // full. Reports that arrive in clumps are late, the window of
    // unacknowledged bytes fills while they wait, and a long gap still
    // reads as a queue.
    test.fails('with a mean gap of 250 ms the median run uses 85% of the link', () => {
      expect(percentile(clumpShares(capBps, 250), 0.5)).toBeGreaterThanOrEqual(0.85);
    });
    test('measured: with a mean gap of 250 ms the median run uses 70% of the link', () => {
      expect(percentile(clumpShares(capBps, 250), 0.5)).toBeGreaterThanOrEqual(0.7);
    });
  });
});

describe('the queue after a sudden drop grows with the size of the drop (no noise)', () => {
  /** The worst peak queue over four positions of the drop in the report window. */
  const worstPeak = (fromBps: number, factor: number): number => {
    let worst = 0;
    for (let off = 0; off < 1000; off += 250) {
      const cap = (t: number): number => (t < 60_000 + off ? fromBps : fromBps / factor);
      const run = simulateFilmstrip({ targets: { a: { capacityBps: cap } }, durationMs: 150_000 });
      worst = Math.max(worst, peakQueue(run, 'a', 60_000));
    }
    return worst;
  };

  // FINDING (spec 8.2): the sender holds about one report interval of
  // data at the old rate when the drop comes, and that data crosses at
  // the new rate. No constant changes it: the report interval and the
  // rate before the drop set it. Measured from 2 Mbps: 1.9 s (by 2),
  // 5.0 s (by 4), 10.7 s (by 8), 22 s (by 16).
  test.fails('a drop from 2 Mbps by 8 queues under 3 s', () => {
    expect(worstPeak(2_000_000, 8)).toBeLessThanOrEqual(3000);
  });
  test.each([
    [2, 2000],
    [4, 5500],
    [8, 11_000],
    [16, 23_000],
  ])('measured: a drop from 2 Mbps by %i queues under %i ms', (factor, boundMs) => {
    const peak = worstPeak(2_000_000, factor);
    expect(peak).toBeLessThanOrEqual(boundMs);
    // In proportion: at least a third of the bound, so the row is not vacuous.
    expect(peak).toBeGreaterThan(boundMs / 3);
  });
});

describe('one constant at a time, inside its valid range, on a clean link', () => {
  const variations: [keyof TargetLinkParams, number][] = [
    ['startBps', 0.5 * D.startBps],
    ['minBps', 15_000],
    ['minBps', 60_000],
    ['cutFraction', 0.7],
    ['cutFraction', 0.95],
    ['rxCapFactor', 1.5],
    ['rxCapFactor', 3],
    ['rxCleanRatio', 0.8],
    ['rxCleanRatio', 0.95],
    ['senderLimitedFraction', 0.6],
    ['senderLimitedFraction', 0.9],
    ['delayCleanMs', 100],
    ['delayCleanMs', 250],
    ['delayCongestedMs', 300],
    ['delayCongestedMs', 600],
    ['ceilingSampleWeight', 0.15],
    ['ceilingSampleWeight', 0.5],
    ['ceilingHoldFraction', 0.8],
    ['ceilingHoldFraction', 0.95],
    ['ceilingProbeStep', 1.08],
    ['ceilingProbeStep', 1.25],
    ['ceilingProbeWaitMs', 15_000],
    ['ceilingProbeWaitMs', 60_000],
    ['ceilingProbeWaitMaxMs', 240_000],
    ['ceilingProbeWaitMaxMs', 960_000],
    ['ceilingProbeWatchWindows', 4],
    ['ceilingProbeWatchWindows', 12],
    ['ceilingSampleMinReports', 1],
  ];
  const fast: SimTarget = { capacityBps: () => 5_000_000 };
  const halving = (t: number): number => (t < 60_000 ? 2_000_000 : 1_000_000);

  test.each(variations)('%s = %d keeps the bounds of the field replay, the halving and a 300 kbps link', (key, value) => {
    const params = { ...D, [key]: value };
    const s1 = simulateFilmstrip({
      targets: { slow: { capacityBps: () => 1_500_000, crossLoadBps: () => 500_000 }, a: fast, b: fast },
      durationMs: 330_000,
      params,
    });
    expect(peakQueue(s1, 'slow')).toBeLessThanOrEqual(800);
    expect(usedShare(s1, 'slow', () => 1_000_000)).toBeGreaterThanOrEqual(0.8);
    const halve = simulateFilmstrip({ targets: { a: { capacityBps: halving } }, durationMs: 180_000, params });
    expect(peakQueue(halve, 'a')).toBeLessThanOrEqual(2000);
    expect(usedShare(halve, 'a', halving)).toBeGreaterThanOrEqual(0.85);
    const slow = simulateFilmstrip({ targets: { a: { capacityBps: () => 300_000 } }, durationMs: 240_000, params });
    expect(peakQueue(slow, 'a')).toBeLessThanOrEqual(2100);
    expect(usedShare(slow, 'a', () => 300_000)).toBeGreaterThanOrEqual(0.9);
  });

  // FINDING (spec 8.2): a ceiling sample that needs three queued reports
  // misses the short episodes of a link with cross load, the ceiling is
  // then found late, and the queue of the field replay passes 1 s.
  test('measured: three queued reports for a ceiling sample put the field replay over 1 s behind', () => {
    const run = simulateFilmstrip({
      targets: { slow: { capacityBps: () => 1_500_000, crossLoadBps: () => 500_000 }, a: fast, b: fast },
      durationMs: 330_000,
      params: { ...D, ceilingSampleMinReports: 3 },
    });
    expect(peakQueue(run, 'slow')).toBeGreaterThan(1000);
  });

  // FINDING (spec 8.2): the other variation that breaks a bound. A start
  // rate of twice the default puts a 300 kbps link 3.5 s behind, and it
  // stays there (the standing queue of spec 8.1).
  test('measured: a start rate of twice the default leaves a 300 kbps link over 3 s behind', () => {
    const run = simulateFilmstrip({
      targets: { a: { capacityBps: () => 300_000 } },
      durationMs: 240_000,
      params: { ...D, startBps: 2 * D.startBps },
    });
    expect(peakQueue(run, 'a')).toBeGreaterThan(3000);
  });
});
