import { describe, it, expect } from 'vitest';
import {
  CAMERA_FILMSTRIP_PROFILE,
  SCREEN_FILMSTRIP_PROFILE,
  budgetUnitBytes,
  type FilmstripLevel,
} from '../filmstrip-profile.js';
import {
  FILMSTRIP_AUTO_SIDES,
  FILMSTRIP_FPS_STEPS,
  FILMSTRIP_START,
  chooseByEstimate,
  chooseEncodeLevel,
  clipBytesModel,
  initialRateState,
} from '../filmstrip-rate-policy.js';
import { DEFAULT_TARGET_LINK_PARAMS, targetLinkParamsFor } from '../filmstrip-target-link.js';
import { FILMSTRIP_FEEDBACK_WINDOW_MS, feedbackStaleMs } from '../filmstrip-feedback-policy.js';
import { SCREEN_TEST } from './profiles.js';

describe('the camera profile is 0.3.0', () => {
  it('equals the module constants', () => {
    expect(CAMERA_FILMSTRIP_PROFILE.sides).toEqual([...FILMSTRIP_AUTO_SIDES]);
    expect(CAMERA_FILMSTRIP_PROFILE.fpsSteps).toEqual([...FILMSTRIP_FPS_STEPS]);
    expect(CAMERA_FILMSTRIP_PROFILE.start).toEqual(FILMSTRIP_START);
    expect(clipBytesModel(384, null)).toBe(clipBytesModel(384, null, CAMERA_FILMSTRIP_PROFILE.bytesModel));
    expect(targetLinkParamsFor(CAMERA_FILMSTRIP_PROFILE)).toBe(DEFAULT_TARGET_LINK_PARAMS);
    expect(budgetUnitBytes(CAMERA_FILMSTRIP_PROFILE, 9000)).toBe(9000);
  });
});

describe('the exported profiles are frozen', () => {
  for (const [name, p] of [['camera', CAMERA_FILMSTRIP_PROFILE], ['screen', SCREEN_FILMSTRIP_PROFILE]] as const) {
    it(`${name}: the profile and every object and array it holds`, () => {
      expect(Object.isFrozen(p)).toBe(true);
      expect(Object.isFrozen(p.sides)).toBe(true);
      expect(Object.isFrozen(p.fpsSteps)).toBe(true);
      expect(Object.isFrozen(p.start)).toBe(true);
      expect(Object.isFrozen(p.bytesModel)).toBe(true);
      expect(() => { (p.start as { fps: number }).fps = 99; }).toThrow(TypeError);
    });
  }
});

describe('the screen profile', () => {
  it('starts at 1 fps and 800 px', () => {
    const s = initialRateState(5, 1280, SCREEN_TEST);
    expect([s.fps, s.side]).toEqual([1, 800]);
  });
  it('derives its link parameters from the start level and the model', () => {
    const p = targetLinkParamsFor(SCREEN_TEST);
    expect(p.startBps).toBeCloseTo(1 * clipBytesModel(800, null, SCREEN_TEST.bytesModel) * 8, 0);
    expect(p.minBps).toBeCloseTo(0.5 * clipBytesModel(480, null, SCREEN_TEST.bytesModel) * 8, 0);
    expect(p.cutFraction).toBe(DEFAULT_TARGET_LINK_PARAMS.cutFraction);
  });
  it('measures the chunk, not the clip', () => {
    expect(budgetUnitBytes(SCREEN_TEST, 40_000)).toBe(8192);
    expect(budgetUnitBytes(SCREEN_TEST, 5000)).toBe(5000);
  });
  it('a 0.5 fps sender has a longer stale window; the camera floor is unchanged', () => {
    expect(feedbackStaleMs(0.5, 0.5)).toBe(4 * 2000 + FILMSTRIP_FEEDBACK_WINDOW_MS);
    expect(feedbackStaleMs(0.5)).toBe(feedbackStaleMs(1));
  });
});

describe('chooseEncodeLevel with prefer: size', () => {
  const bytes = (side: number) => clipBytesModel(side, null, SCREEN_TEST.bytesModel);
  const rate = (fps: number, side: number) => fps * bytes(side) * 8;
  const choose = (
    bps: number,
    current: FilmstripLevel,
    searching = true,
    lastSizeChangeAtMs: number | null = null,
  ) =>
    chooseEncodeLevel({
      demand: { bps, searching, ceilingsBps: [] },
      current,
      lastSizeChangeAtMs,
      nowMs: 100_000,
      maxFps: 5,
      maxSide: 1280,
      clipBytes: null,
      profile: SCREEN_TEST,
    });
  const rows: Array<[string, number, FilmstripLevel, FilmstripLevel]> = [
    ['the largest side whose lowest step fits, then the highest step at it', rate(1, 1280) * 1.01, { fps: 1, side: 800 }, { fps: 1, side: 1280 }],
    ['a rate that fits only the smallest side at the lowest step', rate(0.5, 480) * 1.01, { fps: 1, side: 800 }, { fps: 0.5, side: 480 }],
    ['a rate under the smallest level stays at the smallest level', rate(0.5, 480) * 0.5, { fps: 1, side: 800 }, { fps: 0.5, side: 480 }],
    ['the top level when the rate covers it', rate(5, 1280) * 1.1, { fps: 5, side: 1280 }, { fps: 5, side: 1280 }],
  ];
  for (const [name, bps, current, expected] of rows) {
    it(name, () => {
      const r = choose(bps, current);
      expect([r.fps, r.side]).toEqual([expected.fps, expected.side]);
    });
  }
  it('a step up in side waits for the size hold when no target searches', () => {
    const r = choose(rate(1, 1280) * 1.01, { fps: 1, side: 800 }, false, 100_000 - 1000);
    expect(r.side).toBe(800);
    expect(r.reason).toBe('size-hold');
  });
  const underCeiling = (ceilingBps: number) =>
    chooseEncodeLevel({
      demand: { bps: rate(5, 1280), searching: true, ceilingsBps: [ceilingBps] },
      current: { fps: 1, side: 800 },
      lastSizeChangeAtMs: null,
      nowMs: 100_000,
      maxFps: 5,
      maxSide: 1280,
      clipBytes: null,
      profile: SCREEN_TEST,
    });
  it('rule 1 measures the chunk: a 400 kbps ceiling allows 1280 px', () => {
    // 8192 chars * 8 / 400 kbps = 164 ms, under the step-up limit (200 ms).
    // A whole 1280 px clip (about 58 000 chars) would take 1.2 s.
    expect(underCeiling(400_000).side).toBe(1280);
  });
  it('rule 1 at a 300 kbps ceiling: the chunk takes 218 ms, over the step-up limit, so the size stays', () => {
    const r = underCeiling(300_000);
    expect(r.side).toBe(800);
  });
  it('negative control: with the camera profile a 100 kbps ceiling blocks 384 px', () => {
    const r = chooseEncodeLevel({
      demand: { bps: 10_000_000, searching: true, ceilingsBps: [100_000] },
      current: { fps: 6, side: 192 },
      lastSizeChangeAtMs: null,
      nowMs: 100_000,
      maxFps: 15,
      maxSide: 384,
      clipBytes: null,
    });
    expect(r.side).toBeLessThan(384);
  });
});

describe('chooseByEstimate with the screen profile', () => {
  const estimate = { recentAwaits: [], perSendMs: 5, capacityBytesPerSec: 125_000, clipBytes: null }; // 1 Mbps
  it('fits the chunk in the voice budget and derives fps from the whole frame', () => {
    // 1.2 Mbps: 8192 / 150000 * 1000 = 55 ms, under 60. The frame is 8 parts:
    // 8 * 5 ms + 58 490 / 142 000 * 1000 = 452 ms per clip, so 1 fps fits 80% busy and 2 do not.
    const r = chooseByEstimate({ ...estimate, capacityBytesPerSec: 150_000 }, true, 5, 1280, SCREEN_TEST)!;
    expect([r.fps, r.side]).toEqual([1, 1280]);
  });
  // All or nothing: every screen side's clip is over one part, so the
  // budget unit is the same 8192 characters at every side and the chunk
  // test passes or fails for all sides at once.
  it('at 1 Mbps one chunk takes 65.5 ms, over the 60 ms voice budget: the smallest side', () => {
    const r = chooseByEstimate(estimate, true, 5, 1280, SCREEN_TEST)!;
    expect(r.side).toBe(480);
  });
  it('negative control: the camera profile at the same link gives the 0.3.0 answer', () => {
    const r = chooseByEstimate(estimate, true, 15, 384)!;
    // Pinned by running this call on the unmodified filmstrip-rate-policy.ts (0.3.0, before the profile parameter).
    expect([r.fps, r.side]).toEqual([12, 192]);
  });
});
