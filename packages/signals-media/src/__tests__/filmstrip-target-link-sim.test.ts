/**
 * Closed-loop simulations of the filmstrip target link policy on a clean
 * link (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * section 9, S1 to S5, and section 8.3). The model is `link-sim.ts`. It
 * runs the functions that ship. No noise here: the noisy runs are in
 * `filmstrip-target-link-robustness.test.ts`.
 *
 * Every scenario asserts how much of the link the target got AND how
 * long its video was behind. The suites of the policy this one replaced
 * (2026-12-03 to 2026-12-07) asserted the share alone in most cases, and
 * a rate stuck above the link passed them.
 *
 * A `test.fails` case holds a bound that a reasonable user expects and
 * the policy does not meet. The passing case beside it holds the
 * measured value with a margin. A fix turns the `test.fails` case red,
 * and it then becomes a plain test.
 *
 * `queueMs` is a clip's wait plus its own transmit time (a 384 px clip
 * takes 128 ms of a free 1 Mbps), so "over 400 ms" is not all queue.
 */
import { describe, expect, test } from 'vitest';
import { DEFAULT_TARGET_LINK_PARAMS as D } from '../filmstrip-target-link.js';
import { simulateFilmstrip, type SimSample, type SimTarget } from './link-sim.js';
import { MAX_BPS, measure, meanSentBps, secondsUntilSent, settledAtMs } from './sim-metrics.js';

const fast: SimTarget = { capacityBps: () => 5_000_000 };
const steady = (bps: number) => () => bps;

describe('S1 field replay: 3 targets, one with 1.5 Mbps and 0.5 Mbps of cross load', () => {
  const targets = {
    slow: { capacityBps: steady(1_500_000), crossLoadBps: steady(500_000) },
    a: fast,
    b: fast,
  };
  const run = simulateFilmstrip({ targets, durationMs: 630_000 });
  const slow = measure(run, 'slow', steady(1_000_000), 30_000);

  // The spec's bound. The policy finds the limit of a link by passing
  // it: the rate rises by 1.5% per report until a report shows a delay
  // rise of 150 ms, and that report is up to one interval old. Measured:
  // over 400 ms in 26% of the seconds, peak 853 ms.
  test.fails('no video queue over 400 ms at the slow target', () => {
    expect(slow.peakMs).toBeLessThanOrEqual(400);
  });

  test('the slow target gets 90% of its free 1 Mbps, is never over 1 s behind, and is over 400 ms behind in under 35% of the seconds', () => {
    expect(slow.share).toBeGreaterThanOrEqual(0.9);
    expect(slow.peakMs).toBeLessThanOrEqual(1000);
    expect(slow.over400).toBeLessThanOrEqual(0.35);
  });

  test('the other targets are at 15 fps and 384 px, and the clip size never changes', () => {
    for (const s of run.filter(x => x.tMs >= 30_000)) {
      expect([s.tMs, s.fps, s.side]).toEqual([s.tMs, 15, 384]);
    }
    expect(meanSentBps(run, 'a', 30_000)).toBeGreaterThanOrEqual(0.9 * MAX_BPS);
    expect(meanSentBps(run, 'b', 30_000)).toBeGreaterThanOrEqual(0.9 * MAX_BPS);
  });
});

describe('S2 start: one 2 Mbps target', () => {
  const targets = { a: { capacityBps: steady(2_000_000) } };
  const reached = (run: SimSample[]): boolean =>
    run.some(s => s.tMs <= 5000 && s.perTarget.a.allowedBps >= 1_600_000);

  test('the allowed rate reaches 1.6 Mbps within 5 s, with no queue over 400 ms', () => {
    const run = simulateFilmstrip({ targets, durationMs: 30_000 });
    expect(reached(run)).toBe(true);
    expect(measure(run, 'a', steady(2_000_000), 0).peakMs).toBeLessThan(400);
  });

  test('negative control: with rxCapFactor 1.1 the start misses the 5 s bound', () => {
    const bad = simulateFilmstrip({ targets, durationMs: 30_000, params: { ...D, rxCapFactor: 1.1 } });
    expect(reached(bad)).toBe(false);
  });
});

describe('a steady 1 Mbps link for 30 minutes', () => {
  const run = simulateFilmstrip({ targets: { a: { capacityBps: steady(1_000_000) } }, durationMs: 1_800_000 });

  test('95% of the link, never over 700 ms behind, and the last 5 minutes are like the rest', () => {
    const all = measure(run, 'a', steady(1_000_000), 30_000);
    const last = measure(run, 'a', steady(1_000_000), 1_500_000);
    expect(all.share).toBeGreaterThanOrEqual(0.95);
    expect(all.peakMs).toBeLessThanOrEqual(700);
    expect(all.sizeChanges).toBe(0);
    expect(last.share).toBeGreaterThanOrEqual(0.95);
    expect(Math.abs(last.over400 - all.over400)).toBeLessThanOrEqual(0.05);
  });

  // The cost of finding the limit by passing it (see S1).
  test.fails('over 400 ms behind in under 10% of the seconds', () => {
    expect(measure(run, 'a', steady(1_000_000), 30_000).over400).toBeLessThanOrEqual(0.1);
  });
  test('measured: over 400 ms behind in under 36% of the seconds', () => {
    expect(measure(run, 'a', steady(1_000_000), 30_000).over400).toBeLessThanOrEqual(0.36);
  });

  test('negative control: with no ease the rate stays where the delay rises (300 kbps, over 1 s behind half of the time)', () => {
    const bad = simulateFilmstrip({
      targets: { a: { capacityBps: steady(300_000) } },
      durationMs: 240_000,
      params: { ...D, easeFraction: 0 },
    });
    expect(measure(bad, 'a', steady(300_000), 30_000).over1000).toBeGreaterThan(0.5);
  });
});

describe('S3 a sudden drop', () => {
  const drop = (fromBps: number, by: number, atMs: number) => (t: number) => (t < atMs ? fromBps : fromBps / by);

  // The sender learns of a drop from a report, up to 1 s plus the way
  // back after it, and a cut needs a second report. Until then it sends
  // at the old rate, so the queue is in proportion to the drop.
  describe.each([
    // fromBps, at, by, peak bound, back under 1 s within
    [2_000_000, 60_000, 2, 2300, 5],
    [2_000_000, 60_000, 4, 5500, 9],
    [2_000_000, 60_000, 8, 11_500, 18],
    // From a rate that was steady for two minutes.
    [1_500_000, 120_000, 2, 1900, 5],
    [1_500_000, 120_000, 4, 4400, 6],
    [1_500_000, 120_000, 8, 9300, 12],
  ])('%i bps at %i ms, divided by %i', (fromBps, atMs, by, peakBoundMs, settleBoundS) => {
    const cap = drop(fromBps, by, atMs);
    const run = simulateFilmstrip({ targets: { a: { capacityBps: cap } }, durationMs: atMs + 480_000 });

    test(`the queue peaks under ${peakBoundMs} ms and is under 1 s for good within ${settleBoundS} s`, () => {
      expect(measure(run, 'a', cap, atMs).peakMs).toBeLessThanOrEqual(peakBoundMs);
      const settled = settledAtMs(run, 'a', 1000, atMs);
      expect(settled).not.toBeNull();
      expect((settled! - atMs) / 1000).toBeLessThanOrEqual(settleBoundS);
    });

    // The policy of 2026-12-03 stayed above the new rate after a drop by
    // 8: over 1 s behind for 473 of 481 s.
    test('one minute later the target has 90% of the new rate and is never over 1 s behind', () => {
      const after = measure(run, 'a', cap, atMs + 60_000);
      expect(after.share).toBeGreaterThanOrEqual(0.9);
      expect(after.over1000).toBe(0);
    });
  });

  test.fails('a halving queues under 1.5 s', () => {
    const cap = drop(2_000_000, 2, 60_000);
    const run = simulateFilmstrip({ targets: { a: { capacityBps: cap } }, durationMs: 120_000 });
    expect(measure(run, 'a', cap, 60_000).peakMs).toBeLessThanOrEqual(1500);
  });
  test.fails('a drop by 8 queues under 3 s', () => {
    const cap = drop(2_000_000, 8, 60_000);
    const run = simulateFilmstrip({ targets: { a: { capacityBps: cap } }, durationMs: 120_000 });
    expect(measure(run, 'a', cap, 60_000).peakMs).toBeLessThanOrEqual(3000);
  });
});

describe('S4 processing backlog: a 1 Mbps link, the receiver stalled from 60 s', () => {
  const stalled = (lengthMs: number, offsetMs: number) => {
    const from = 60_000 + offsetMs;
    const run = simulateFilmstrip({
      targets: { a: { capacityBps: steady(1_000_000), stalled: (t: number) => t >= from && t < from + lengthMs } },
      durationMs: 180_000,
    });
    const pre = run.find(s => s.tMs === 59_000)!.perTarget.a.allowedBps;
    const endMs = from + lengthMs;
    const lowest = Math.min(...run.filter(s => s.tMs > 60_000).map(s => s.perTarget.a.allowedBps));
    const back = run.find(s => s.tMs > endMs && s.perTarget.a.allowedBps >= 0.8 * pre);
    return { run, pre, lowest, endMs, backS: back ? (back.tMs - endMs) / 1000 : null };
  };

  // The first silence only reopens the window (`tickTargets`), and the
  // catch-up burst after the stall is one or two congested reports.
  test.each([2000, 3000, 5000])('a stall of %i ms leaves the rate above 80% of what it was, wherever it falls', lengthMs => {
    for (const offsetMs of [0, 300, 700]) {
      const s = stalled(lengthMs, offsetMs);
      expect([offsetMs, s.lowest >= 0.8 * s.pre]).toEqual([offsetMs, true]);
      expect(measure(s.run, 'a', steady(1_000_000), s.endMs + 15_000).share).toBeGreaterThanOrEqual(0.95);
    }
  });

  test('a stall of 8 s halves the rate, and it is back at 80% within 12 s', () => {
    for (const offsetMs of [0, 300, 700]) {
      const s = stalled(8000, offsetMs);
      expect(s.lowest).toBeGreaterThanOrEqual(0.45 * s.pre);
      expect(s.backS).not.toBeNull();
      expect(s.backS!).toBeLessThanOrEqual(12);
    }
  });
});

describe('S5 link improves: 0.8 Mbps, then 1.6 Mbps from 120 s', () => {
  const cap = (t: number) => (t < 120_000 ? 800_000 : 1_600_000);
  const targets = { a: { capacityBps: cap } };

  test('the target is sent 1.28 Mbps within 20 s and 95% of the new rate after that', () => {
    const run = simulateFilmstrip({ targets, durationMs: 300_000 });
    expect(secondsUntilSent(run, 'a', 1_280_000, 120_000)).toBeLessThanOrEqual(20);
    expect(measure(run, 'a', cap, 150_000).share).toBeGreaterThanOrEqual(0.95);
  });

  test('negative control: with the slow raise everywhere it takes over 30 s', () => {
    const bad = simulateFilmstrip({ targets, durationMs: 300_000, params: { ...D, raiseFarFraction: D.raiseNearFraction } });
    expect(secondsUntilSent(bad, 'a', 1_280_000, 120_000)).toBeGreaterThan(30);
  });
});

describe('recovery after a dip of 20 s', () => {
  // The policy of 2026-12-03 carried a wait of up to 8 minutes into a
  // dip late in a call (520 s to recover). This one has no memory that
  // grows with the call: early and late dips recover alike.
  describe.each([
    [1_000_000, 300_000, 40],
    [1_000_000, 100_000, 65],
    [5_000_000, 300_000, 55],
    [5_000_000, 100_000, 85],
  ])('%i bps, down to %i bps', (baseBps, lowBps, boundS) => {
    const recovery = (atMs: number): number | null => {
      const cap = (t: number) => (t >= atMs && t < atMs + 20_000 ? lowBps : baseBps);
      const run = simulateFilmstrip({ targets: { a: { capacityBps: cap } }, durationMs: atMs + 200_000 });
      const pre = meanSentBps(run, 'a', atMs - 20_000, atMs);
      return secondsUntilSent(run, 'a', 0.9 * pre, atMs + 20_000);
    };
    test(`at 60 s and at 20 minutes: 90% of the rate before within ${boundS} s`, () => {
      const early = recovery(60_000);
      const late = recovery(1_200_000);
      expect(early).not.toBeNull();
      expect(late).not.toBeNull();
      expect(early!).toBeLessThanOrEqual(boundS);
      expect(late!).toBeLessThanOrEqual(boundS);
      expect(Math.abs(early! - late!)).toBeLessThanOrEqual(5);
    });
  });
});

describe('a link that loses 10% every 10 s, from 2 Mbps to 300 kbps', () => {
  const cap = (t: number) => Math.max(300_000, 2_000_000 * Math.pow(0.9, Math.floor(t / 10_000)));
  test('95% of the link, over 1 s behind in under 2% of the seconds', () => {
    const m = measure(simulateFilmstrip({ targets: { a: { capacityBps: cap } }, durationMs: 300_000 }), 'a', cap, 30_000);
    expect(m.share).toBeGreaterThanOrEqual(0.95);
    expect(m.over1000).toBeLessThanOrEqual(0.02);
    expect(m.sizeChanges).toBeLessThanOrEqual(4);
  });
});

describe('slow links', () => {
  // The lowest allowed rate is 30 kbps, so a 20 kbps link always has a
  // queue: the bound there is that it does not grow.
  describe.each([
    // bps, peak alone, peak beside fast, peak from the start
    [20_000, 3300, 2100, 5000],
    [100_000, 1100, 950, 3300],
    [264_000, 850, 950, 3200],
    [600_000, 800, 1000, 2300],
  ])('%i bps', (bps, aloneBoundMs, besideBoundMs, startBoundMs) => {
    test('alone for 240 s: the whole link, and a bounded queue', () => {
      const run = simulateFilmstrip({ targets: { a: { capacityBps: steady(bps) } }, durationMs: 240_000 });
      const m = measure(run, 'a', steady(bps), 30_000);
      expect(m.share).toBeGreaterThanOrEqual(0.95);
      expect(m.peakMs).toBeLessThanOrEqual(aloneBoundMs);
      expect(measure(run, 'a', steady(bps), 0).peakMs).toBeLessThanOrEqual(startBoundMs);
    });

    test('beside two fast targets for 240 s: the same, and the clip size settles', () => {
      const run = simulateFilmstrip({ targets: { slow: { capacityBps: steady(bps) }, a: fast, b: fast }, durationMs: 240_000 });
      const m = measure(run, 'slow', steady(bps), 30_000);
      expect(m.share).toBeGreaterThanOrEqual(0.95);
      expect(m.peakMs).toBeLessThanOrEqual(besideBoundMs);
      expect(measure(run, 'slow', steady(bps), 0).peakMs).toBeLessThanOrEqual(startBoundMs);
      // The slow target is known to the clip-block rule. Without that a
      // 20 kbps target got 384 px clips, 6.4 s each, and its queue
      // reached 8.6 s.
      expect(run[run.length - 1].perTarget.slow.ceilingBps).not.toBeNull();
      // A stale known rate moved the size 14 times in 210 s at 264 kbps.
      expect(m.sizeChanges).toBeLessThanOrEqual(2);
    });
  });

  test('a 20 kbps link is over 1 s behind most of the time (declared: under the lowest rate)', () => {
    const run = simulateFilmstrip({ targets: { a: { capacityBps: steady(20_000) } }, durationMs: 240_000 });
    expect(measure(run, 'a', steady(20_000), 30_000).over1000).toBeGreaterThan(0.5);
  });

  test('from 100 kbps up, a slow link is over 1 s behind in under 1% of the seconds', () => {
    for (const bps of [100_000, 264_000, 600_000]) {
      const run = simulateFilmstrip({ targets: { a: { capacityBps: steady(bps) } }, durationMs: 240_000 });
      expect(measure(run, 'a', steady(bps), 30_000).over1000).toBeLessThanOrEqual(0.01);
    }
  });
});

describe('reports that arrive late (second review, 2026-12-07)', () => {
  // A report rides the receiver's own upload, behind that seat's clips.
  // Every other case here delays it by 100 ms.
  const run = (bps: number, reverseDelayMs: number) =>
    measure(
      simulateFilmstrip({ targets: { a: { capacityBps: steady(bps), reverseDelayMs } }, durationMs: 300_000 }),
      'a',
      steady(bps),
      30_000,
    );
  test.each([300_000, 1_000_000])('%i bps, reports 1 s late: 95% of the link, never over 1 s behind', bps => {
    const m = run(bps, 1000);
    expect(m.share).toBeGreaterThanOrEqual(0.95);
    expect(m.over1000).toBe(0);
  });
  // Declared limit. The window counts at most `FILMSTRIP_ACK_LAG_MAX_MS`
  // (1 s) of report delay, so with later reports it is full before the
  // report comes, and the stale bound (3 s) reads silence. A clamp of 3 s
  // met this bound and broke others: the queue after a drop by 8 and on
  // links of 20 to 30 kbps, where a forward queue reads as report delay.
  test.fails.each([300_000, 1_000_000])('%i bps, reports 2 s late: 85% of the link', bps => {
    expect(run(bps, 2000).share).toBeGreaterThanOrEqual(0.85);
  });
  test('measured: reports 2 s late: 45% of a 1 Mbps link, 70% of a 300 kbps link, no queue', () => {
    expect(run(1_000_000, 2000).share).toBeGreaterThanOrEqual(0.45);
    expect(run(300_000, 2000).share).toBeGreaterThanOrEqual(0.7);
    expect(run(1_000_000, 2000).over1000).toBe(0);
  });
});
