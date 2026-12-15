/**
 * Closed-loop simulations of the screen profile (`SCREEN_TEST`,
 * `__tests__/profiles.ts`; spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`)
 * over the link model of `link-sim.ts`, which runs the functions that
 * ship. A screen clip goes out in parts of `SCREEN_TEST.chunkBytes`
 * characters, and the receiver reports a clip's seq only when its last
 * part arrives (`filmstrip-chunking.ts`).
 *
 * `measure` (`sim-metrics.ts`) caps the link at the camera's `MAX_BPS`
 * (about 1.92 Mbps) when it computes `share`, so a screen run on a link
 * faster than that would not be measured against its whole link. Every
 * run here is under it.
 *
 * The shape follows `filmstrip-target-link-sim.test.ts`: a `test.fails`
 * case holds a bound a user expects and the policy does not meet, with
 * the measured value beside it, and a passing case holds the measured
 * value with a margin. A fix turns the `test.fails` case red.
 *
 * `queueMs` is a clip's wait plus its own transmit time. A 1280 px screen
 * clip in this model is about 58 KB, which takes 468 ms of a free 1 Mbps
 * on its own, so most seconds are "over 400 ms" with no queue at all.
 */
import { describe, expect, test } from 'vitest';
import { clipBytesModel, FILMSTRIP_CLIP_BLOCK_MAX_MS } from '../filmstrip-rate-policy.js';
import { budgetUnitBytes } from '../filmstrip-profile.js';
import { simulateFilmstrip } from './link-sim.js';
import { SCREEN_TEST } from './profiles.js';
import { measure } from './sim-metrics.js';

describe('screen profile: one 1 Mbps target over 300 s', () => {
  const run = simulateFilmstrip({ targets: { a: { capacityBps: () => 1_000_000 } }, durationMs: 300_000, profile: SCREEN_TEST });
  const a = measure(run, 'a', () => 1_000_000, 30_000);

  test('the target takes at least 60% of the link after settling and is never 3 s behind', () => {
    expect(a.share).toBeGreaterThanOrEqual(0.6); // measured 0.78
    expect(a.peakMs).toBeLessThanOrEqual(3000); // measured 1544 ms
  });

  test('the level reaches 1280 px', () => {
    // Measured: 1280 px from the first second to the end, 0.5 to 3 fps.
    expect(run.some(s => s.side === 1280)).toBe(true);
  });
});

describe('screen profile: a 300 kbps target over 300 s', () => {
  const run = simulateFilmstrip({ targets: { a: { capacityBps: () => 300_000 } }, durationMs: 300_000, profile: SCREEN_TEST });
  const a = measure(run, 'a', () => 300_000, 30_000);

  // Wanted bound, not met. Measured: share 0.39. The level stays at
  // 1280 px and 0.5 fps for the whole run (the profile prefers size, and
  // 0.5 fps is its lowest step). One clip of about 58 KB takes 1.56 s to
  // cross, the receiver reads that crossing as a delay rise, the allowed
  // rate falls 3% to 244 kbps and the target stays in `search`: one clip
  // in four seconds is admitted.
  test.fails('the target takes at least 50% of the link after settling', () => {
    expect(a.share).toBeGreaterThanOrEqual(0.5);
  });

  test('measured: the target takes at least 35% of the link', () => {
    expect(a.share).toBeGreaterThanOrEqual(0.35); // measured 0.39
  });

  test('the target is never 5 s behind', () => {
    expect(a.peakMs).toBeLessThanOrEqual(5000); // measured 1559 ms
  });

  // Measured: no ceiling forms in 300 s; the target never leaves
  // `search`. Pinned so that a change that forms one turns this red, and
  // the rule-1 check below then has samples to judge.
  test('measured: no ceiling forms in 300 s', () => {
    expect(run.every(s => s.perTarget.a.ceilingBps === null)).toBe(true);
  });

  test('the side never exceeds what rule 1 allows at the known rate', () => {
    // Rule 1 (`chooseEncodeLevel`): one part (`budgetUnitBytes`) may not
    // block a target's voice for FILMSTRIP_CLIP_BLOCK_MAX_MS at the rate
    // the target is known to take, which `targetDemand` gives as
    // max(ceilingBps, allowedBps) once a ceiling exists; with none the
    // rule does not bind. A sample is taken right after `follow()` on the
    // same state, so its side passed the rule at that state. A side above
    // the level before that `follow()` had to fit in
    // FILMSTRIP_CLIP_BLOCK_UP_FRACTION of the limit, and the sample does
    // not show that level (a report can move it between samples). So the
    // check uses the full limit, the loosest the rule applies: it fails
    // only when the real rule refuses the side too.
    const fits = (side: number, knownBps: number): boolean => {
      const unitBits = budgetUnitBytes(SCREEN_TEST, clipBytesModel(side, null, SCREEN_TEST.bytesModel)) * 8;
      return (unitBits / knownBps) * 1000 < FILMSTRIP_CLIP_BLOCK_MAX_MS;
    };
    for (const s of run) {
      const t = s.perTarget.a;
      if (t.ceilingBps === null) continue;
      const known = Math.max(t.ceilingBps, t.allowedBps);
      if (s.side !== SCREEN_TEST.sides[0]) expect([s.tMs, s.side, fits(s.side, known)]).toEqual([s.tMs, s.side, true]);
    }
  });
});
