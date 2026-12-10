/**
 * Robustness of the filmstrip target link policy (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * section 8.3). The model is `link-sim.ts` with its noise switched on.
 * It runs the functions that ship.
 *
 * Every case asserts the share of the link the target got AND how long
 * its video was behind, over 20 seeds. The suite of the policy this one
 * replaced asserted the share alone, and its review (2026-12-07) found
 * runs with the full share and a queue over 1 s for minutes.
 *
 * A `test.fails` case holds a bound that a reasonable user expects and
 * the policy does not meet. The passing case beside it holds the
 * measured value with a margin. A fix turns the `test.fails` case red,
 * and it then becomes a plain test.
 *
 * The noise models are not validated against a field log. In the first,
 * each clip and each report is late by an independent exponential time.
 * A mean of 115 ms gives the median of 80 ms that the 2026-11-24 logs
 * show for voice. Its 99th percentile (530 ms) is above the field's
 * (220 to 450 ms). Field lateness comes in clumps, and the second model
 * (`clumpGapMeanMs`) has clumps. The third loses reports. No field log
 * shows a lost signal, so that one is a stress case.
 */
import { describe, expect, test } from 'vitest';
import { DEFAULT_TARGET_LINK_PARAMS as D, type TargetLinkParams } from '../filmstrip-target-link.js';
import { simulateFilmstrip, type SimNoise, type SimTarget } from './link-sim.js';
import {
  FIELD_JITTER_MS as FIELD,
  jitter,
  measure,
  measureSeeds,
  meanSentBps,
  median,
  secondsUntilSent,
  type RunMeasure,
} from './sim-metrics.js';

const SEEDS = 20;
const steady = (bps: number) => () => bps;
const shares = (ms: RunMeasure[]) => ms.map(m => m.share);
const worst = (ms: RunMeasure[], key: 'over400' | 'over1000' | 'peakMs' | 'sizeChanges') => Math.max(...ms.map(m => m[key]));
const steadyRuns = (bps: number, noise: SimNoise): RunMeasure[] =>
  measureSeeds(SEEDS, { targets: { a: { capacityBps: steady(bps), noise } }, durationMs: 300_000 }, 'a', steady(bps), 30_000);

describe('a steady link with late clips and late reports', () => {
  describe.each([300_000, 1_000_000, 5_000_000])('%i bps', bps => {
    test('at the field jitter: median 90% of the link, no run under 85%, over 1 s behind in under 2% of the seconds', () => {
      const ms = steadyRuns(bps, jitter(FIELD));
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.9);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.85);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.02);
      expect(worst(ms, 'sizeChanges')).toBeLessThanOrEqual(2);
    });

    test('at 1.5 times the field jitter: median 88%, no run under 80%, over 1 s in under 3%', () => {
      const ms = steadyRuns(bps, jitter(1.5 * FIELD));
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.88);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.8);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.03);
    });

    test('at about twice the field jitter: median 80%, no run under 70%, over 1 s in under 3%', () => {
      const ms = steadyRuns(bps, jitter(250));
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.8);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.7);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.03);
    });
  });

  // The cost of finding the limit by passing it (the clean-link suite,
  // S1): the queue is near the 150 ms threshold much of the time, and a
  // clip's own transmit time comes on top.
  describe.each([300_000, 1_000_000])('%i bps', bps => {
    test.fails('at the field jitter the median run is over 400 ms behind in under 10% of the seconds', () => {
      expect(median(steadyRuns(bps, jitter(FIELD)).map(m => m.over400))).toBeLessThanOrEqual(0.1);
    });
    test('measured: the median run is over 400 ms behind in under 45% of the seconds, the worst in under 55%', () => {
      const ms = steadyRuns(bps, jitter(FIELD));
      expect(median(ms.map(m => m.over400))).toBeLessThanOrEqual(0.45);
      expect(worst(ms, 'over400')).toBeLessThanOrEqual(0.55);
    });
  });
});

describe('a steady link with clumped delivery', () => {
  describe.each([300_000, 1_000_000, 5_000_000])('%i bps', bps => {
    test('with a mean gap of the field jitter: median 88% of the link, no run under 85%, over 1 s in under 2%', () => {
      const ms = steadyRuns(bps, { clumpGapMeanMs: FIELD });
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.88);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.85);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.02);
    });

    // A receive window that holds one clump reads the received rate far
    // off, in both directions.
    test.fails('with a mean gap of 250 ms the median run uses 85% of the link', () => {
      expect(median(shares(steadyRuns(bps, { clumpGapMeanMs: 250 })))).toBeGreaterThanOrEqual(0.85);
    });
    test('measured: with a mean gap of 250 ms the median run uses 75%, no run under 65%, over 1 s in under 5%', () => {
      const ms = steadyRuns(bps, { clumpGapMeanMs: 250 });
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.75);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.65);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.05);
    });
  });
});

describe('a steady link that loses reports (stress: no field log shows a lost signal)', () => {
  // The receiver sends no report while no clip arrives. A sender stopped
  // by a full window after a lost report waits for the stale bound (3 s),
  // then sends one clip at the same rate, and again in full after that
  // clip's report (`tickTargets`). With a halving at
  // that first silence, 10% of reports lost took a 300 kbps link to 12%
  // of its rate in the worst of 20 runs, and 20% took the median run to
  // 31%.
  describe.each([300_000, 1_000_000, 5_000_000])('%i bps at the field jitter', bps => {
    test('10% lost: median 78% of the link, no run under 65%', () => {
      const ms = steadyRuns(bps, jitter(FIELD, 0.1));
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.78);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.65);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.02);
    });
    test.fails('20% lost: the median run uses 85% of the link', () => {
      expect(median(shares(steadyRuns(bps, jitter(FIELD, 0.2))))).toBeGreaterThanOrEqual(0.85);
    });
    // Until 2026-12-10 a silence reopened the full window, and this case
    // measured a median of 70% with no run under 55%. One clip in flight
    // after a silence (`tickTargets`) costs the worst runs more here, and
    // bounds what a target that went dark is sent, which a field log
    // shows and a lost report it does not.
    test('measured: 20% lost: median 62% of the link, no run under 18%', () => {
      const ms = steadyRuns(bps, jitter(FIELD, 0.2));
      expect(median(shares(ms))).toBeGreaterThanOrEqual(0.62);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.18);
      expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.02);
    });
  });
});

describe('slow links at the field jitter', () => {
  test('100 kbps: median 88% of the link, over 1 s behind in under 8% of the seconds', () => {
    const ms = steadyRuns(100_000, jitter(FIELD));
    expect(median(shares(ms))).toBeGreaterThanOrEqual(0.88);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.08);
  });

  // At the lowest rate one clip takes most of a second to cross, a
  // report covers one clip, and the received rate of one clip under
  // jitter says little.
  test.fails('30 kbps: over 1 s behind in under 5% of the seconds', () => {
    expect(worst(steadyRuns(30_000, jitter(FIELD)), 'over1000')).toBeLessThanOrEqual(0.05);
  });
  test('measured: 30 kbps: median 70% of the link, over 1 s behind in under 35% of the seconds, never over 3 s', () => {
    const ms = steadyRuns(30_000, jitter(FIELD));
    expect(median(shares(ms))).toBeGreaterThanOrEqual(0.7);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.35);
    expect(worst(ms, 'peakMs')).toBeLessThanOrEqual(3000);
  });
});

describe('several targets at the field jitter', () => {
  const fast: SimTarget = { capacityBps: steady(5_000_000), noise: jitter(FIELD) };

  // The review's finding on the policy of 2026-12-03: 11 of 20 runs of
  // this scenario had a queue over 400 ms for minutes.
  test('the field replay (1.5 Mbps with 0.5 Mbps of cross load, two fast targets): 90% of the free 1 Mbps, over 1 s behind in under 1% of the seconds, over 400 ms in under 30%', () => {
    const ms = measureSeeds(
      SEEDS,
      { targets: { slow: { capacityBps: steady(1_500_000), crossLoadBps: steady(500_000), noise: jitter(FIELD) }, a: fast, b: fast }, durationMs: 600_000 },
      'slow',
      steady(1_000_000),
      60_000,
    );
    expect(median(shares(ms))).toBeGreaterThanOrEqual(0.9);
    expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.88);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.01);
    expect(worst(ms, 'over400')).toBeLessThanOrEqual(0.3);
    expect(worst(ms, 'sizeChanges')).toBe(0);
  });

  // The review's finding: a slow target beside fast ones never got a
  // ceiling.
  test('a 100 kbps target beside two fast ones: 88% of its link, over 1 s behind in under 4% of the seconds', () => {
    const ms = measureSeeds(
      SEEDS,
      { targets: { slow: { capacityBps: steady(100_000), noise: jitter(FIELD) }, a: fast, b: fast }, durationMs: 600_000 },
      'slow',
      steady(100_000),
      60_000,
    );
    expect(median(shares(ms))).toBeGreaterThanOrEqual(0.88);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.04);
    expect(worst(ms, 'sizeChanges')).toBeLessThanOrEqual(1);
  });
});

describe('a link that changes, at the field jitter', () => {
  const runs = (cap: (t: number) => number, durationMs: number, fromMs: number): RunMeasure[] =>
    measureSeeds(SEEDS, { targets: { a: { capacityBps: cap, noise: jitter(FIELD) } }, durationMs }, 'a', cap, fromMs);

  test('a halving at 60 s: 90% of the link after it, a peak under 2.4 s, over 1 s behind in under 4% of the seconds', () => {
    const ms = runs(t => (t < 60_000 ? 2_000_000 : 1_000_000), 180_000, 60_000);
    expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.9);
    expect(worst(ms, 'peakMs')).toBeLessThanOrEqual(2400);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.04);
  });

  // The review's first finding on the policy of 2026-12-03: after this
  // drop the rate stayed above the link, over 1 s behind for 473 of
  // 481 s.
  test('1.5 Mbps divided by 8 at 120 s: 90% of the new rate, over 1 s behind in under 7% of the 480 s after it', () => {
    const ms = runs(t => (t < 120_000 ? 1_500_000 : 187_500), 600_000, 120_000);
    expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.9);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.07);
  });

  test('10% less every 10 s, from 2 Mbps to 300 kbps: 90% of the link, over 1 s behind in under 3% of the seconds', () => {
    const ms = runs(t => Math.max(300_000, 2_000_000 * Math.pow(0.9, Math.floor(t / 10_000))), 300_000, 30_000);
    expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.9);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.03);
  });

  // The link is at 2 Mbps for 10 s at a time. After each halving the
  // rate comes back at 8% and then 1.5% per report, so it does not reach
  // the high half before it ends.
  const oscillating = (t: number) => (Math.floor(t / 10_000) % 2 ? 1_000_000 : 2_000_000);
  test.fails('1 Mbps and 2 Mbps in turns of 10 s: the median run uses 85% of the link', () => {
    expect(median(shares(runs(oscillating, 600_000, 30_000)))).toBeGreaterThanOrEqual(0.85);
  });
  test('measured: 1 Mbps and 2 Mbps in turns of 10 s: median 62% of the link, over 1 s behind in under 6% of the seconds', () => {
    const ms = runs(oscillating, 600_000, 30_000);
    expect(median(shares(ms))).toBeGreaterThanOrEqual(0.62);
    expect(worst(ms, 'over1000')).toBeLessThanOrEqual(0.06);
  });
});

describe('recovery after a dip to 300 kbps for 20 s', () => {
  const recoveries = (baseBps: number, atMs: number, jitterMs: number): number[] => {
    const out: number[] = [];
    for (let seed = 1; seed <= 10; seed++) {
      const cap = (t: number) => (t >= atMs && t < atMs + 20_000 ? 300_000 : baseBps);
      const run = simulateFilmstrip({ targets: { a: { capacityBps: cap, noise: jitter(jitterMs) } }, durationMs: atMs + 320_000, seed });
      const pre = meanSentBps(run, 'a', atMs - 20_000, atMs);
      out.push(secondsUntilSent(run, 'a', 0.9 * pre, atMs + 20_000) ?? Infinity);
    }
    return out;
  };

  // The policy of 2026-12-03 took up to 520 s after a dip late in a call.
  describe.each([
    [1_000_000, 60],
    [5_000_000, 80],
  ])('from %i bps', (baseBps, boundS) => {
    test.each([60_000, 1_200_000])(`a dip at %i ms is over within ${boundS} s at the field jitter, in every run`, atMs => {
      expect(Math.max(...recoveries(baseBps, atMs, FIELD))).toBeLessThanOrEqual(boundS);
    });
    test.each([60_000, 1_200_000])('a dip at %i ms is over within 130 s at about twice the field jitter, in every run', atMs => {
      expect(Math.max(...recoveries(baseBps, atMs, 250))).toBeLessThanOrEqual(130);
    });
  });
});

describe('one constant at a time, inside its valid range, on a clean link', () => {
  const variations: [keyof TargetLinkParams, number][] = [
    ['startBps', 0.5 * D.startBps],
    ['startBps', 2 * D.startBps],
    ['minBps', 15_000],
    ['minBps', 60_000],
    ['cutFraction', 0.7],
    ['cutFraction', 0.95],
    ['rxCapFactor', 1.5],
    ['rxCapFactor', 3],
    ['rxCleanRatio', 0.8],
    ['rxCleanRatio', 0.95],
    ['delayCleanMs', 100],
    ['delayCleanMs', 250],
    ['delayCongestedMs', 300],
    ['delayCongestedMs', 600],
    ['raiseFarFraction', 0.04],
    ['raiseFarFraction', 0.16],
    ['raiseNearFraction', 0.0075],
    ['raiseNearFraction', 0.03],
    ['nearLowFraction', 0.8],
    ['nearLowFraction', 0.95],
    ['nearHighFraction', 1.1],
    ['nearHighFraction', 1.5],
    ['easeFraction', 0.015],
    ['easeFraction', 0.06],
  ];
  const fast: SimTarget = { capacityBps: steady(5_000_000) };
  const halving = (t: number): number => (t < 60_000 ? 2_000_000 : 1_000_000);

  // No constant of this policy has to be right for these bounds. Under
  // the policy of 2026-12-03 two of 28 variations broke its bounds.
  test.each(variations)('%s = %d keeps the bounds of the field replay, the halving and a 300 kbps link', (key, value) => {
    const params = { ...D, [key]: value };
    const s1 = measure(
      simulateFilmstrip({
        targets: { slow: { capacityBps: steady(1_500_000), crossLoadBps: steady(500_000) }, a: fast, b: fast },
        durationMs: 330_000,
        params,
      }),
      'slow',
      steady(1_000_000),
      30_000,
    );
    expect(s1.peakMs).toBeLessThanOrEqual(1200);
    expect(s1.over1000).toBeLessThanOrEqual(0.04);
    expect(s1.share).toBeGreaterThanOrEqual(0.9);
    const halve = measure(simulateFilmstrip({ targets: { a: { capacityBps: halving } }, durationMs: 180_000, params }), 'a', halving, 60_000);
    expect(halve.peakMs).toBeLessThanOrEqual(2400);
    expect(halve.over1000).toBeLessThanOrEqual(0.04);
    expect(halve.share).toBeGreaterThanOrEqual(0.8);
    const slow = measure(simulateFilmstrip({ targets: { a: { capacityBps: steady(300_000) } }, durationMs: 240_000, params }), 'a', steady(300_000), 30_000);
    expect(slow.peakMs).toBeLessThanOrEqual(1100);
    expect(slow.over1000).toBeLessThanOrEqual(0.07);
    expect(slow.share).toBeGreaterThanOrEqual(0.8);
  });
});

describe('a slow target near a clip size limit, beside two fast targets (second review, 2026-12-07)', () => {
  // The clip-block rule gives each size a lowest known rate (about 161,
  // 205, 299, 402 and 512 kbps). A slow target's known rate moves by a
  // few percent per report. Without a margin for the step up, and with
  // no hold while the top target was still in `search`, the size moved
  // for the whole room 9 to 36 times in 210 s at every rate here.
  const fastT = { capacityBps: () => 5_000_000 };
  describe.each([150_000, 170_000, 220_000, 300_000, 420_000, 500_000, 540_000])('%i bps', bps => {
    const runs = () =>
      measureSeeds(
        10,
        { targets: { slow: { capacityBps: () => bps, noise: jitter(FIELD) }, a: { ...fastT, noise: jitter(FIELD) }, b: fastT }, durationMs: 240_000 },
        'slow',
        () => bps,
        30_000,
      );
    test('the clip size changes at most 8 times in 210 s, and the slow target keeps 88% of its link', () => {
      const ms = runs();
      expect(worst(ms, 'sizeChanges')).toBeLessThanOrEqual(8);
      expect(median(ms.map(m => m.sizeChanges))).toBeLessThanOrEqual(4);
      expect(Math.min(...shares(ms))).toBeGreaterThanOrEqual(0.88);
    });
  });
});
