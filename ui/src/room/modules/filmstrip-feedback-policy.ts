/**
 * Receiver-side filmstrip feedback (spec
 * `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`, D6).
 *
 * The sender cannot see a queue building: `sendDirectSignal` returns
 * quickly until the QUIC stream's flow-control window fills, about
 * 1.25 MB with the defaults kitsune2 keeps. The receiver sees it first,
 * as a received rate below the sent rate and a transit that rises. This
 * module turns clip arrivals into one report per window, which the
 * controller sends back to the clip's sender.
 *
 * Transit is `receivedAt - payload.ts`, across two clocks. The offset
 * between the clocks is constant, so the rise above the lowest recent
 * window median is valid while the absolute value is not.
 *
 * Every constant is a send-pacing control on the filmstrip clock,
 * declared NOT liveness (working agreement 2). This file reads no time:
 * each arrival carries its own `nowMs`.
 */

/** A window closes on the first arrival at least this long after it opened. */
export const FILMSTRIP_FEEDBACK_WINDOW_MS = 1000;
/** Window medians older than this leave the delay baseline. */
export const FILMSTRIP_DELAY_BASELINE_MS = 60_000;

export type RxReport = { v: 1; rxBps: number; delayRiseMs: number; windowMs: number };

export type RxWindowState = {
  windowStartMs: number | null;
  bytes: number;
  transits: number[];
  medians: Array<{ atMs: number; medianMs: number }>;
};

export function initialRxWindow(): RxWindowState {
  return { windowStartMs: null, bytes: 0, transits: [], medians: [] };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function recordClipArrival(
  s: RxWindowState,
  input: { nowMs: number; bytes: number; transitMs: number },
): { state: RxWindowState; report: RxReport | null } {
  const { nowMs, bytes, transitMs } = input;
  if (s.windowStartMs === null) {
    return {
      state: { ...s, windowStartMs: nowMs, bytes, transits: [transitMs] },
      report: null,
    };
  }
  const elapsed = nowMs - s.windowStartMs;
  if (elapsed < FILMSTRIP_FEEDBACK_WINDOW_MS) {
    return {
      state: { ...s, bytes: s.bytes + bytes, transits: [...s.transits, transitMs] },
      report: null,
    };
  }
  const windowMedian = median(s.transits);
  const medians = [...s.medians, { atMs: nowMs, medianMs: windowMedian }].filter(
    m => m.atMs >= nowMs - FILMSTRIP_DELAY_BASELINE_MS,
  );
  const baseline = Math.min(...medians.map(m => m.medianMs));
  return {
    state: { windowStartMs: nowMs, bytes, transits: [transitMs], medians },
    report: {
      v: 1,
      rxBps: (s.bytes * 8 * 1000) / elapsed,
      delayRiseMs: windowMedian - baseline,
      windowMs: elapsed,
    },
  };
}

export function parseRxReport(chunk: unknown): RxReport | null {
  if (typeof chunk !== 'string') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(chunk);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  if (r.v !== 1 || !finite(r.rxBps) || !finite(r.delayRiseMs) || !finite(r.windowMs)) return null;
  return { v: 1, rxBps: r.rxBps, delayRiseMs: r.delayRiseMs, windowMs: r.windowMs };
}
