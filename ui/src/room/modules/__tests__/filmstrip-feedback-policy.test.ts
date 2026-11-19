import { describe, expect, test } from 'vitest';
import {
  initialRxWindow,
  parseRxReport,
  combineFeedback,
  FILMSTRIP_FEEDBACK_STALE_MS,
  feedbackStaleMs,
  recordClipArrival,
  type RxReport,
  type RxWindowState,
} from '../filmstrip-feedback-policy';

/** Feeds arrivals in order and returns every report produced. */
function feed(
  arrivals: Array<{ nowMs: number; bytes: number; transitMs: number }>,
  start: RxWindowState = initialRxWindow(),
): { reports: RxReport[]; state: RxWindowState } {
  let state = start;
  const reports: RxReport[] = [];
  for (const a of arrivals) {
    const r = recordClipArrival(state, a);
    state = r.state;
    if (r.report) reports.push(r.report);
  }
  return { reports, state };
}

describe('recordClipArrival', () => {
  test('the first arrival opens a window and reports nothing', () => {
    expect(feed([{ nowMs: 0, bytes: 1000, transitMs: 50 }]).reports).toEqual([]);
  });

  test('an arrival one second later closes the window with its rate', () => {
    const { reports } = feed([
      { nowMs: 0, bytes: 1000, transitMs: 50 },
      { nowMs: 500, bytes: 1000, transitMs: 50 },
      { nowMs: 1000, bytes: 1000, transitMs: 50 },
    ]);
    expect(reports).toEqual([{ v: 1, rxBps: 16000, delayRiseMs: 0, windowMs: 1000 }]);
  });

  test('a steady transit gives no rise; a rising one gives its rise', () => {
    const arrivals = [];
    for (let i = 0; i <= 10; i++) {
      // Transit steady at 50 ms for 5 s, then 550 ms.
      arrivals.push({ nowMs: i * 1000, bytes: 100, transitMs: i < 5 ? 50 : 550 });
    }
    const { reports } = feed(arrivals);
    expect(reports[0].delayRiseMs).toBe(0);
    expect(reports[reports.length - 1].delayRiseMs).toBe(500);
  });

  test('the baseline forgets medians older than 60 s', () => {
    const arrivals = [{ nowMs: 0, bytes: 100, transitMs: 10 }, { nowMs: 1000, bytes: 100, transitMs: 300 }];
    for (let t = 2000; t <= 65_000; t += 1000) arrivals.push({ nowMs: t, bytes: 100, transitMs: 300 });
    const { reports } = feed(arrivals);
    expect(reports[0].delayRiseMs).toBe(0); // window [0, 1000) had transit 10
    expect(reports[reports.length - 1].delayRiseMs).toBe(0); // the 10 ms median aged out
  });

  test('a window left open across a gap is dropped, not reported (second review F6)', () => {
    const { reports, state } = feed([
      { nowMs: 0, bytes: 1000, transitMs: 900 },
      { nowMs: 4000, bytes: 1000, transitMs: 50 },
      { nowMs: 4010, bytes: 1000, transitMs: 50 },
      { nowMs: 4020, bytes: 1000, transitMs: 50 },
    ]);
    expect(reports).toEqual([]);
    expect(state.windowStartMs).toBe(4000);
  });
});

describe('parseRxReport', () => {
  test('accepts a well-formed report', () => {
    expect(parseRxReport(JSON.stringify({ v: 1, rxBps: 10, delayRiseMs: 5, windowMs: 1000 })))
      .toEqual({ v: 1, rxBps: 10, delayRiseMs: 5, windowMs: 1000 });
  });
  test.each([
    ['a missing field', { v: 1, rxBps: 10, windowMs: 1000 }],
    ['a non-finite number', { v: 1, rxBps: Infinity, delayRiseMs: 5, windowMs: 1000 }],
    ['another version', { v: 2, rxBps: 10, delayRiseMs: 5, windowMs: 1000 }],
  ])('rejects %s', (_name, payload) => {
    expect(parseRxReport(JSON.stringify(payload))).toBeNull();
  });
  test('rejects text that is not JSON', () => {
    expect(parseRxReport('not json')).toBeNull();
  });
});

describe('combineFeedback', () => {
  const r = (rxBps: number, delayRiseMs: number) => ({ v: 1 as const, rxBps, delayRiseMs, windowMs: 1000 });
  const STALE = FILMSTRIP_FEEDBACK_STALE_MS;

  test('every target fresh gives the worst values', () => {
    const f = combineFeedback(['a', 'b'], new Map([
      ['a', { report: r(500, 10), atMs: 9000 }],
      ['b', { report: r(300, 80), atMs: 9500 }],
    ]), 10_000, STALE);
    expect(f).toEqual({ status: 'fresh', rxBps: 300, delayRiseMs: 80, unreported: false });
  });

  test('a target silent for FILMSTRIP_FEEDBACK_STALE_MS is stale', () => {
    const f = combineFeedback(['a'], new Map([['a', { report: r(500, 0), atMs: 0 }]]), STALE + 1, STALE);
    expect(f).toEqual({ status: 'stale' });
  });

  test('a target that never reported is flagged, and the others still count (second review F5)', () => {
    const f = combineFeedback(['a', 'b'], new Map([['a', { report: r(500, 4000), atMs: 9000 }]]), 10_000, STALE);
    expect(f).toEqual({ status: 'fresh', rxBps: 500, delayRiseMs: 4000, unreported: true });
  });

  test('no target reported gives none', () => {
    expect(combineFeedback(['a', 'b'], new Map(), 10_000, STALE)).toEqual({ status: 'none' });
  });

  test('feedbackStaleMs scales with our clip interval (second review F7)', () => {
    expect(feedbackStaleMs(15)).toBe(FILMSTRIP_FEEDBACK_STALE_MS);
    expect(feedbackStaleMs(1)).toBe(5000);
  });

  test('stale wins over none', () => {
    const f = combineFeedback(['a', 'b'], new Map([['a', { report: r(500, 0), atMs: 0 }]]), 10_000, STALE);
    expect(f).toEqual({ status: 'stale' });
  });

  test('no targets gives none', () => {
    expect(combineFeedback([], new Map(), 0, STALE)).toEqual({ status: 'none' });
  });
});
