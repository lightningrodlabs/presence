/**
 * Closed-loop simulations of the screen profile (`SCREEN_TEST`,
 * `__tests__/profiles.ts`; spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`)
 * over the link model of `link-sim.ts`, which runs the functions that
 * ship. A screen clip goes out in parts of `SCREEN_CHUNK_BYTES`
 * characters, and the receiver reports a clip's seq only when its last
 * part arrives (`filmstrip-chunking.ts`).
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
import { FILMSTRIP_CLIP_BLOCK_MAX_MS } from '../filmstrip-rate-policy.js';
import { SCREEN_CHUNK_BYTES } from '../filmstrip-profile.js';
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

  test('the side never exceeds what rule 1 allows at the measured ceiling', () => {
    // Rule 1 (`chooseEncodeLevel`): one part may not block a target's
    // voice for FILMSTRIP_CLIP_BLOCK_MAX_MS at its known rate. Every
    // screen side's clip is larger than one part, so the rule allows
    // every side or only the smallest. Measured: no ceiling formed in
    // 300 s (the target never left `search`), so the rule never bound.
    const partBits = SCREEN_CHUNK_BYTES * 8;
    for (const s of run) {
      const ceiling = s.perTarget.a.ceilingBps;
      if (ceiling === null) continue;
      const allowsAll = (partBits / ceiling) * 1000 < FILMSTRIP_CLIP_BLOCK_MAX_MS;
      if (!allowsAll) expect([s.tMs, s.side]).toEqual([s.tMs, SCREEN_TEST.sides[0]]);
    }
  });
});
