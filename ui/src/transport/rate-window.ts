/**
 * A byte rate over a sliding window of samples of a cumulative counter
 * (2026-12-17), for a stats figure whose traffic goes out in bursts: a
 * one-second rate of the signals upload read 0 every other second,
 * because pings go out every two seconds and a screen at 1 fps sends one
 * clip a second, and the panel flashed (`own-stats-panel.ts`).
 *
 * Pure. Display only: nothing here is a liveness predicate or feeds a
 * decision.
 */

/** How far back a displayed rate reaches. Display only, NOT liveness. */
export const RATE_WINDOW_MS = 5000;

export type RateSample = { bytes: number; atMs: number };

/**
 * Adds `sample` and drops what the window no longer needs: every sample
 * older than `windowMs` except the newest of those, which is the
 * window's starting point. A counter or a clock that went back (a new
 * store, a new connection) starts the list over; a second sample at the
 * same time replaces the newest one.
 */
export function pushRateSample(
  samples: readonly RateSample[],
  sample: RateSample,
  windowMs: number = RATE_WINDOW_MS,
): RateSample[] {
  const last = samples[samples.length - 1];
  if (last && (sample.bytes < last.bytes || sample.atMs < last.atMs)) return [sample];
  const all = last && sample.atMs === last.atMs ? [...samples.slice(0, -1), sample] : [...samples, sample];
  let start = 0;
  while (start + 1 < all.length && sample.atMs - all[start + 1].atMs >= windowMs) start++;
  return all.slice(start);
}

/** kbps from the oldest kept sample to the newest; null with fewer than two. */
export function windowRateKbps(samples: readonly RateSample[]): number | null {
  if (samples.length < 2) return null;
  const a = samples[0];
  const b = samples[samples.length - 1];
  return Math.round(((b.bytes - a.bytes) * 8) / (b.atMs - a.atMs));
}
