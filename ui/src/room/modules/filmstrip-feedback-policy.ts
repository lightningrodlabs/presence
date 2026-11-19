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
import type { Feedback } from './filmstrip-rate-policy';

/** A window closes on the first arrival at least this long after it opened. */
export const FILMSTRIP_FEEDBACK_WINDOW_MS = 1000;
/**
 * A window still open this long is dropped, not reported: it spans a gap
 * (a stop, an inactivity clear, a stall), and its rate and median would
 * describe the gap, not the link (second review F6).
 */
export const FILMSTRIP_FEEDBACK_WINDOW_MAX_MS = 2 * FILMSTRIP_FEEDBACK_WINDOW_MS;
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
  if (elapsed > FILMSTRIP_FEEDBACK_WINDOW_MAX_MS) {
    return {
      state: { ...s, windowStartMs: nowMs, bytes, transits: [transitMs] },
      report: null,
    };
  }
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

/** A target that reported before and then sent nothing for this long is
 *  stale, at our higher frame rates. */
export const FILMSTRIP_FEEDBACK_STALE_MS = 3000;

/**
 * The stale threshold at our send rate: at least four of our clip
 * intervals plus one report window, so one missing clip at a low rate
 * does not read as silence (second review F7).
 */
export function feedbackStaleMs(sendFps: number): number {
  const clipIntervalMs = 1000 / Math.max(1, sendFps);
  return Math.max(FILMSTRIP_FEEDBACK_STALE_MS, 4 * clipIntervalMs + FILMSTRIP_FEEDBACK_WINDOW_MS);
}

/**
 * Combines the latest report of each current signals target into the
 * policy's feedback input (spec D6). Any stale target makes the result
 * stale. Otherwise the worst values over the targets that reported
 * count, the lowest received rate and the highest rise, with
 * `unreported` set if some target has not reported yet (second review
 * F5: one silent newcomer must not hide another peer's rising delay).
 * No report from any target gives none.
 */
export function combineFeedback(
  targets: Iterable<string>,
  latest: Map<string, { report: RxReport; atMs: number }>,
  nowMs: number,
  staleMs: number,
): Feedback {
  let unreported = false;
  let rxBps = Infinity;
  let delayRiseMs = -Infinity;
  let reported = 0;
  for (const t of targets) {
    const entry = latest.get(t);
    if (!entry) {
      unreported = true;
      continue;
    }
    if (nowMs - entry.atMs > staleMs) return { status: 'stale' };
    reported++;
    rxBps = Math.min(rxBps, entry.report.rxBps);
    delayRiseMs = Math.max(delayRiseMs, entry.report.delayRiseMs);
  }
  if (reported === 0) return { status: 'none' };
  return { status: 'fresh', rxBps, delayRiseMs, unreported };
}
