/**
 * Measures over a run of the link simulation (`link-sim.ts`), shared by
 * the two simulation suites of the filmstrip target link policy.
 *
 * `queueMs` in a sample is the longest delivery delay of a clip sent in
 * that second: its wait plus its own transmit time. A 384 px clip takes
 * 128 ms of a free 1 Mbps on its own, so "over 400 ms" is not all queue.
 */
import { maxLevelBps } from '../filmstrip-rate-policy.js';
import type { TargetLinkParams } from '../filmstrip-target-link.js';
import { simulateFilmstrip, type SimNoise, type SimSample, type SimTarget } from './link-sim.js';

export const MAX_BPS = maxLevelBps(15, 384, null);
/** The mean that gives the median lateness of 80 ms in the 2026-11-24 field logs. */
export const FIELD_JITTER_MS = 115;

export const jitter = (meanMs: number, reportLossRate = 0): SimNoise => ({
  clipJitterMeanMs: meanMs,
  reportJitterMeanMs: meanMs,
  reportLossRate,
});

export const percentile = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
export const median = (xs: number[]): number => percentile(xs, 0.5);

export type RunMeasure = {
  /** What the target was sent, as a share of what its link could carry. */
  share: number;
  /** The share of seconds in which a clip was over 400 ms behind. */
  over400: number;
  /** The share of seconds in which a clip was over 1 s behind. */
  over1000: number;
  peakMs: number;
  /** How often the clip size changed. */
  sizeChanges: number;
};

export function measure(
  run: SimSample[],
  peer: string,
  capBps: (tMs: number) => number,
  fromMs: number,
  toMs = Infinity,
): RunMeasure {
  const r = run.filter(s => s.tMs >= fromMs && s.tMs < toMs);
  let sizeChanges = 0;
  for (let i = 1; i < r.length; i++) if (r[i].side !== r[i - 1].side) sizeChanges++;
  const q = r.map(s => s.perTarget[peer].queueMs);
  return {
    share:
      r.reduce((a, s) => a + s.perTarget[peer].sentBps, 0) /
      r.reduce((a, s) => a + Math.min(capBps(s.tMs), MAX_BPS), 0),
    over400: q.filter(x => x > 400).length / r.length,
    over1000: q.filter(x => x > 1000).length / r.length,
    peakMs: Math.max(...q),
    sizeChanges,
  };
}

/** The same scenario for seeds 1 to `seeds`. */
export function measureSeeds(
  seeds: number,
  scenario: { targets: Record<string, SimTarget>; durationMs: number; params?: TargetLinkParams },
  peer: string,
  capBps: (tMs: number) => number,
  fromMs: number,
): RunMeasure[] {
  const out: RunMeasure[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    out.push(measure(simulateFilmstrip({ ...scenario, seed }), peer, capBps, fromMs));
  }
  return out;
}

/** The first second from `fromMs` after which the queue never passes `limitMs` again before `toMs`. Null if it does to the end. */
export function settledAtMs(run: SimSample[], peer: string, limitMs: number, fromMs: number, toMs = Infinity): number | null {
  const r = run.filter(s => s.tMs >= fromMs && s.tMs < toMs);
  let last = -1;
  for (let i = 0; i < r.length; i++) if (r[i].perTarget[peer].queueMs > limitMs) last = i;
  if (last === r.length - 1) return null;
  return r[last + 1].tMs;
}

/** Seconds from `fromMs` until the target is first sent `bps` in one second. Null if never. */
export function secondsUntilSent(run: SimSample[], peer: string, bps: number, fromMs: number): number | null {
  const s = run.find(x => x.tMs > fromMs && x.perTarget[peer].sentBps >= bps);
  return s ? (s.tMs - fromMs) / 1000 : null;
}

export const meanSentBps = (run: SimSample[], peer: string, fromMs: number, toMs = Infinity): number => {
  const r = run.filter(s => s.tMs >= fromMs && s.tMs < toMs);
  return r.reduce((a, s) => a + s.perTarget[peer].sentBps, 0) / r.length;
};
