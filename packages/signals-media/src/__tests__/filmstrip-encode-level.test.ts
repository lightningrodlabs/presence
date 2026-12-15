import { describe, expect, test } from 'vitest';
import {
  FILMSTRIP_CLIP_BLOCK_MAX_MS,
  FILMSTRIP_SIZE_CHANGE_MIN_MS,
  FILMSTRIP_SIZE_DOWN_FPS,
  FILMSTRIP_SIZE_UP_FPS,
  chooseEncodeLevel,
  clipBytesModel,
  levelBps,
  maxLevelBps,
  type EncodeLevelReason,
  type TargetDemand,
} from '../filmstrip-rate-policy.js';
import { FILMSTRIP_START_BPS } from '../filmstrip-target-link.js';
import { SCREEN_TEST } from './profiles.js';

/**
 * The one encode level from the strongest target's allowed rate (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`, D6).
 * Clip bytes from `clipBytesModel`: 128 px about 3747, 160 px about 5031,
 * 192 px 6400, 256 px about 9356, 320 px about 12561, 384 px about 15979.
 */

const NOW = 100_000;
const demand = (bps: number, more: Partial<TargetDemand> = {}): TargetDemand => ({
  bps,
  searching: false,
  ceilingsBps: [],
  ...more,
});
const at = (fps: number, side: number) => ({ fps, side });

type Row = [
  name: string,
  demand: TargetDemand,
  current: { fps: number; side: number },
  expected: { fps: number; side: number; reason?: EncodeLevelReason },
  more?: { lastSizeChangeAtMs?: number | null; maxFps?: number; maxSide?: number },
];

const ROWS: Row[] = [
  ['start demand gives 6 fps at 192', demand(FILMSTRIP_START_BPS), at(6, 192), { fps: 6, side: 192, reason: 'steady' }],
  ['frame rate rounds up to the next step', demand(6.5 * 6400 * 8), at(6, 192), { fps: 8, side: 192, reason: 'demand-fps' }],
  ['frame rate follows the demand down', demand(4.5 * 6400 * 8), at(10, 192), { fps: 5, side: 192, reason: 'demand-fps' }],
  // 150 kbps buys 2.9 fps at 192 px and 3.7 fps at 160 px.
  ['under 4 fps the size steps down', demand(150_000), at(6, 192), { fps: 4, side: 160, reason: 'demand-size-down' }],
  ['the size steps down right after a size change', demand(150_000), at(6, 192), { fps: 4, side: 160, reason: 'demand-size-down' }, { lastSizeChangeAtMs: NOW - 1000 }],
  ['the smallest size does not step down', demand(40_000), at(2, 128), { fps: 2, side: 128, reason: 'steady' }],
  // 620 kbps buys 8.3 fps at 256 px.
  ['8 fps at the next size steps the size up when the last change is 10 s old', demand(620_000), at(10, 192), { fps: 10, side: 256, reason: 'demand-size-up' }, { lastSizeChangeAtMs: NOW - 10_000 }],
  ['the size steps up when it never changed', demand(620_000), at(10, 192), { fps: 10, side: 256, reason: 'demand-size-up' }],
  ['the size does not step up 9 s after a size change', demand(620_000), at(10, 192), { fps: 15, side: 192, reason: 'size-hold' }, { lastSizeChangeAtMs: NOW - 9000 }],
  ['under 8 fps at the next size the size stays', demand(590_000), at(10, 192), { fps: 12, side: 192, reason: 'demand-fps' }],
  ['outside search the size moves one step per decision', demand(1_920_000), at(6, 192), { fps: 15, side: 256, reason: 'demand-size-up' }],
  ['searching moves several sizes in one decision', demand(1_800_000, { searching: true }), at(6, 192), { fps: 15, side: 384 }],
  ['searching ignores the size hold', demand(1_800_000, { searching: true }), at(6, 192), { fps: 15, side: 384 }, { lastSizeChangeAtMs: NOW - 1000 }],
  // A target faster than the maximum never leaves `search`. Without the
  // hold, a slower target's clip-block limit moved the size for everyone
  // each time it changed (review of 2026-12-07).
  ['a searching top target at the maximum rate keeps the size hold', demand(1_920_000, { searching: true }), at(6, 192), { fps: 15, side: 192, reason: 'size-hold' }, { lastSizeChangeAtMs: NOW - 1000 }],
  ['a searching top target at the maximum rate moves one size per decision', demand(1_920_000, { searching: true }), at(6, 192), { fps: 15, side: 256, reason: 'demand-size-up' }],
  ['searching moves several sizes down', demand(59_000, { searching: true }), at(15, 384), { fps: 2, side: 128, reason: 'demand-size-down' }],
  // 384 px needs a ceiling of about 0.51 Mbps, 320 px about 0.40 Mbps.
  ['a 400 kbps ceiling holds the size at 256 for everyone', demand(1_920_000, { searching: true, ceilingsBps: [400_000] }), at(15, 384), { fps: 15, side: 256, reason: 'clip-block' }],
  ['a 400 kbps ceiling stops a size step up at 256', demand(1_920_000, { ceilingsBps: [2_000_000, 400_000] }), at(10, 256), { fps: 15, side: 256, reason: 'demand-fps' }],
  // Second review, 2026-12-07: a size above the current one must fit with
  // a margin (a clip of 320 px needs 402 kbps to keep, 503 kbps to gain).
  ['a known rate just over a size limit does not gain the size', demand(1_920_000, { ceilingsBps: [420_000] }), at(15, 256), { fps: 15, side: 256 }],
  ['a known rate just over a size limit keeps the size', demand(1_920_000, { ceilingsBps: [420_000] }), at(15, 320), { fps: 15, side: 320 }],
  ['a known rate 25% over the limit gains the size', demand(1_920_000, { ceilingsBps: [510_000] }), at(15, 256), { fps: 15, side: 320, reason: 'demand-size-up' }],
  [
    'while the clip-block rule holds the size down, a searching top target does not skip the hold',
    demand(1_000_000, { searching: true, ceilingsBps: [510_000] }),
    at(15, 256),
    { fps: 15, side: 256, reason: 'size-hold' },
    { lastSizeChangeAtMs: NOW - 1000 },
  ],
  ['a 150 kbps ceiling steps the size to 128 at once', demand(1_000_000, { ceilingsBps: [150_000] }), at(6, 192), { fps: 15, side: 128, reason: 'clip-block' }, { lastSizeChangeAtMs: NOW - 1000 }],
  ['a ceiling under every size keeps the smallest size', demand(1_000_000, { ceilingsBps: [50_000] }), at(6, 128), { fps: 15, side: 128 }],
  ['demand above the maximum level is at-max', demand(3_000_000), at(15, 384), { fps: 15, side: 384, reason: 'at-max' }],
  ['maxFps and maxSide bound the result', demand(1_920_000, { searching: true }), at(6, 192), { fps: 10, side: 256 }, { maxFps: 10, maxSide: 256 }],
  ['a current size above maxSide comes down to it', demand(1_920_000), at(15, 384), { fps: 15, side: 256 }, { maxSide: 256 }],
];

describe('chooseEncodeLevel', () => {
  test.each(ROWS)('%s', (_name, d, current, expected, more) => {
    const got = chooseEncodeLevel({
      demand: d,
      current,
      lastSizeChangeAtMs: more?.lastSizeChangeAtMs ?? null,
      nowMs: NOW,
      maxFps: more?.maxFps ?? 15,
      maxSide: more?.maxSide ?? 384,
      clipBytes: null,
    });
    expect(got).toMatchObject(expected);
  });

  test('a measured clip size replaces the model', () => {
    // 12800-byte clips at 192 px: the start demand buys 3 fps there, so the size steps down.
    const got = chooseEncodeLevel({
      demand: demand(FILMSTRIP_START_BPS),
      current: at(6, 192),
      lastSizeChangeAtMs: null,
      nowMs: NOW,
      maxFps: 15,
      maxSide: 384,
      clipBytes: { side: 192, bytes: 12_800 },
    });
    expect(got.side).toBe(160);
  });

  test('the constants', () => {
    expect(FILMSTRIP_SIZE_DOWN_FPS).toBe(4);
    expect(FILMSTRIP_SIZE_UP_FPS).toBe(8);
    expect(FILMSTRIP_SIZE_CHANGE_MIN_MS).toBe(10_000);
    expect(FILMSTRIP_CLIP_BLOCK_MAX_MS).toBe(250);
  });
});

/**
 * `prefer: 'size'` (the screen profile, spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`
 * D1): the gate that selects the size-first rule, and its step-down rows.
 * The step-up rows are in `filmstrip-profile.test.ts`.
 */
describe('chooseEncodeLevel with prefer: size: the gate and the step-down rows', () => {
  const bytes = (side: number) => clipBytesModel(side, null, SCREEN_TEST.bytesModel);
  const rate = (fps: number, side: number) => fps * bytes(side) * 8;
  const choose = (
    bps: number,
    current: { fps: number; side: number },
    opts: { searching?: boolean; lastSizeChangeAtMs?: number | null; prefer?: 'fps' | 'size' } = {},
  ) =>
    chooseEncodeLevel({
      demand: demand(bps, { searching: opts.searching ?? false }),
      current,
      lastSizeChangeAtMs: opts.lastSizeChangeAtMs ?? null,
      nowMs: NOW,
      maxFps: 5,
      maxSide: 1280,
      clipBytes: null,
      profile: { ...SCREEN_TEST, prefer: opts.prefer ?? 'size' },
    });

  test('the gate: size first keeps the large side at a low frame rate, frame rate first does not', () => {
    // 0.5 fps at 1280 px: size first stays there; frame rate first steps
    // the size down (the need at 1280 is 0.5 fps, under
    // FILMSTRIP_SIZE_DOWN_FPS) to buy frames.
    const bps = rate(0.5, 1280) * 1.01;
    const size = choose(bps, at(0.5, 1280));
    const fps = choose(bps, at(0.5, 1280), { prefer: 'fps' });
    expect([size.fps, size.side]).toEqual([0.5, 1280]);
    expect(fps.side).toBeLessThan(1280);
    expect(fps.fps).toBeGreaterThan(0.5);
  });

  test('a fall steps the side down at once, to the largest side whose lowest step fits', () => {
    const r = choose(rate(0.5, 640) * 1.01, at(1, 1280));
    expect([r.fps, r.side]).toEqual([0.5, 640]);
    expect(r.reason).toBe('demand-size-down');
  });

  test('a step down does not wait for the size hold', () => {
    const r = choose(rate(0.5, 800) * 1.01, at(1, 1280), { lastSizeChangeAtMs: NOW - 1000 });
    expect(r.side).toBe(800);
    expect(r.reason).toBe('demand-size-down');
  });

  test('a fall that the current side still covers at its lowest step keeps the side and lowers the frame rate', () => {
    const r = choose(rate(1, 1280) * 1.01, at(5, 1280));
    expect([r.fps, r.side]).toEqual([1, 1280]);
  });

  test('the clip-block rule caps the wanted side: no part may block voice past its limit', () => {
    // A 200 kbps ceiling: one 8192-character part takes 328 ms, over
    // FILMSTRIP_CLIP_BLOCK_MAX_MS at every side (each side's clip is over
    // one part), so the side is the smallest whatever the demand.
    const r = chooseEncodeLevel({
      demand: demand(rate(5, 1280) * 2, { searching: true, ceilingsBps: [200_000] }),
      current: at(1, 1280),
      lastSizeChangeAtMs: null,
      nowMs: NOW,
      maxFps: 5,
      maxSide: 1280,
      clipBytes: null,
      profile: SCREEN_TEST,
    });
    expect(r.side).toBe(480);
    expect(r.reason).toBe('clip-block');
  });

  test('a step down while a target searches goes all the way down', () => {
    const r = choose(rate(0.5, 480) * 1.01, at(1, 960), { searching: true, lastSizeChangeAtMs: NOW - 1 });
    expect(r.side).toBe(480);
  });
});

describe('levelBps and maxLevelBps', () => {
  test('levelBps is fps x clip bytes x 8', () => {
    expect(levelBps(6, 192, null)).toBe(FILMSTRIP_START_BPS);
    expect(levelBps(10, 192, { side: 192, bytes: 5000 })).toBe(400_000);
  });

  test('maxLevelBps is the rate of the highest level under the maximums', () => {
    expect(maxLevelBps(15, 384, null)).toBeCloseTo(15 * clipBytesModel(384, null) * 8, 6);
    expect(maxLevelBps(7, 200, null)).toBe(levelBps(6, 192, null));
  });
});
