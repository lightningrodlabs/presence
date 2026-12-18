// Copied from presence ui/src/room/modules/__tests__/filmstrip-rate-policy.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
import { describe, expect, test } from 'vitest';
import {
  chooseByEstimate,
  clipBytesModel,
  decideFilmstripRate,
  initialRateState,
  type LinkEstimate,
  type RateState,
  type RateWindow,
  type SendSample,
  type TargetDemand,
  followDemand,
  updateEstimate,
  FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS,
  FILMSTRIP_PROBE_BACKOFF_MAX,
} from '../filmstrip-rate-policy.js';

function est(capKbps: number | null, perSendMs = 6): LinkEstimate {
  return {
    recentAwaits: [perSendMs],
    perSendMs,
    capacityBytesPerSec: capKbps === null ? null : (capKbps * 1000) / 8,
    clipBytes: null,
  };
}

function samples(n: number, bytes: number, awaitMs: number): SendSample[] {
  return Array.from({ length: n }, () => ({ bytes, awaitMs }));
}

function win(over: Partial<RateWindow> = {}): RateWindow {
  return { clips: samples(6, 6400, 5), voice: [], dropped: 0, windowMs: 1000, ...over };
}

function at(fps: number, side: number, over: Partial<RateState> = {}): RateState {
  return { ...initialRateState(15, 384), fps, side, ...over };
}

describe('chooseByEstimate, voice sending (spec D2 worked table)', () => {
  test.each([
    [400, { fps: 8, side: 128 }],
    [1000, { fps: 12, side: 192 }],
    [1500, { fps: 12, side: 256 }],
    [3000, { fps: 15, side: 384 }],
    [300, { fps: 6, side: 128 }],
    [600, { fps: 12, side: 128 }],
  ])('%i kbps', (kbps, expected) => {
    expect(chooseByEstimate(est(kbps), true, 15, 384)).toEqual(expected);
  });
});

describe('chooseByEstimate, voice off (150 ms budget, no reserve)', () => {
  test('400 kbps', () => {
    expect(chooseByEstimate(est(400), false, 15, 384)).toEqual({ fps: 6, side: 160 });
  });
  test('1 Mbps', () => {
    expect(chooseByEstimate(est(1000), false, 15, 384)).toEqual({ fps: 6, side: 320 });
  });
});

describe('chooseByEstimate, maximums and floors', () => {
  test('user maximums bound the result', () => {
    expect(chooseByEstimate(est(3000), true, 8, 256)).toEqual({ fps: 8, side: 256 });
  });
  test('a very slow link stays at the 128 px floor with at least 1 fps', () => {
    const r = chooseByEstimate(est(50), true, 15, 384)!;
    expect(r.side).toBe(128);
    expect(r.fps).toBeGreaterThanOrEqual(1);
  });
  test('unknown capacity gives null', () => {
    expect(chooseByEstimate(est(null), true, 15, 384)).toBeNull();
  });
});

describe('clipBytesModel', () => {
  test('192 px with no reference is 6400 bytes', () => {
    expect(clipBytesModel(192, null)).toBe(6400);
  });
  test('384 px with no reference is about 16000 bytes', () => {
    expect(Math.abs(clipBytesModel(384, null) - 16000) / 16000).toBeLessThan(0.01);
  });
  test('a measured reference scales the model', () => {
    const b = clipBytesModel(384, { side: 192, bytes: 3200 });
    expect(Math.abs(b - 8000) / 8000).toBeLessThan(0.01);
  });
});


const NOW = 100_000;
const demandOf = (bps: number, more: Partial<TargetDemand> = {}): TargetDemand => ({
  bps,
  searching: false,
  ceilingsBps: [],
  ...more,
});
const decide = (
  state: RateState,
  window: RateWindow,
  demand: TargetDemand | null = null,
  maxFps = 15,
  maxSide = 384,
) => decideFilmstripRate({ window, state, demand, nowMs: NOW, maxFps, maxSide });

/**
 * The sender-upload half (spec 2026-12-03, 7.7). The receiver-feedback
 * half moved to `filmstrip-target-link.ts`. Its rows are in that file's
 * table test.
 */
describe('decideFilmstripRate: the sender-upload half', () => {
  test('the start is 6 fps at 192 px with no upload cap', () => {
    expect(initialRateState(15, 384)).toMatchObject({ fps: 6, side: 192, uploadCap: null, uploadBackoff: 0 });
  });

  test('a dropped clip is congestion: one step down each, and the cap is set there', () => {
    const d = decide(at(6, 192), win({ dropped: 1 }));
    expect(d).toMatchObject({ action: 'down', reason: 'congested-drops' });
    expect(d.state).toMatchObject({ fps: 5, side: 160, uploadCap: { fps: 5, side: 160 }, uploadBackoff: 1, cleanWindows: 0 });
  });

  test('a busy window is congestion', () => {
    const d = decide(at(6, 192), win({ clips: samples(6, 6400, 160) }));
    expect(d).toMatchObject({ action: 'down', reason: 'congested-busy' });
    expect(d.state.uploadCap).toEqual({ fps: d.state.fps, side: d.state.side });
  });

  test('a voice send slower than two voice batches is congestion', () => {
    const d = decide(at(6, 192), win({ voice: [{ bytes: 300, awaitMs: 130 }] }));
    expect(d).toMatchObject({ action: 'down', reason: 'congested-voice' });
  });

  test('a voice send behind one in-budget clip is not congestion', () => {
    const d = decide(at(6, 192), win({ voice: [{ bytes: 300, awaitMs: 100 }] }));
    expect(d.reason).not.toBe('congested-voice');
  });

  test('congestion takes the level of the estimate where that is lower', () => {
    const d = decide(
      at(15, 384, { estimate: est(400) }),
      win({ clips: samples(15, 16_000, 6), dropped: 1, voice: [{ bytes: 300, awaitMs: 5 }] }),
    );
    expect(d.state).toMatchObject({ fps: 8, side: 128, uploadCap: { fps: 8, side: 128 } });
  });

  test('the backoff stops at its maximum', () => {
    const d = decide(at(6, 192, { uploadBackoff: FILMSTRIP_PROBE_BACKOFF_MAX }), win({ dropped: 1 }));
    expect(d.state.uploadBackoff).toBe(FILMSTRIP_PROBE_BACKOFF_MAX);
  });

  test('a window with no sends holds and changes nothing', () => {
    const state = at(6, 192, { cleanWindows: 2, uploadCap: { fps: 6, side: 192 } });
    const d = decide(state, win({ clips: [] }), demandOf(2_000_000));
    expect(d).toMatchObject({ action: 'hold', reason: 'no-sends' });
    expect(d.state).toBe(state);
  });

  test('a lowered maximum applies at once', () => {
    const d = decide(at(15, 384), win(), null, 8, 256);
    expect(d).toMatchObject({ action: 'down', reason: 'max-lowered' });
    expect(d.state).toMatchObject({ fps: 8, side: 256 });
  });

  test('fast sends leave the capacity estimate unchanged', () => {
    const d = decide(at(6, 192), win());
    expect(d.state.estimate.capacityBytesPerSec).toBeNull();
  });

  test('a slow send sets the capacity from its transmit time', () => {
    const d = decide(at(6, 192, { estimate: est(null, 5) }), win({ clips: samples(1, 6400, 105) }));
    expect(d.state.estimate.capacityBytesPerSec).toBeCloseTo(64_000, -2);
  });

  test('a capacity estimate expires', () => {
    const state = at(6, 192, { estimate: est(1000), capacityAgeWindows: FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS - 1 });
    const d = decide(state, win());
    expect(d.state.estimate.capacityBytesPerSec).toBeNull();
    expect(d.state.capacityAgeWindows).toBe(0);
  });

  test('a clip larger than the transmit-time budget is cut at once, and the cap follows', () => {
    // 400 kbps with voice: the 60 ms budget allows 128 px.
    const d = decide(at(6, 192, { estimate: est(400) }), win({ voice: [{ bytes: 300, awaitMs: 5 }] }), demandOf(2_000_000));
    expect(d).toMatchObject({ action: 'down', reason: 'over-budget' });
    expect(d.state.side).toBe(128);
    expect(d.state.uploadCap).toEqual({ fps: 8, side: 128 });
  });
});

describe('decideFilmstripRate: the upload cap and its release', () => {
  const capped = (over: Partial<RateState> = {}) =>
    at(5, 160, { uploadCap: { fps: 5, side: 160 }, uploadBackoff: 1, ...over });

  test('after congested-busy the cap holds the level under the demand', () => {
    const d = decide(capped({ uploadBackoff: 2 }), win(), demandOf(2_000_000, { searching: true }));
    expect(d.state).toMatchObject({ fps: 5, side: 160, uploadCap: { fps: 5, side: 160 } });
  });

  test('the cap rises one step after 3 clean windows, size first', () => {
    const d = decide(capped({ uploadBackoff: 0, cleanWindows: 2 }), win(), demandOf(2_000_000, { searching: true }));
    expect(d.reason).toBe('upload-release');
    expect(d.state).toMatchObject({ uploadCap: { fps: 5, side: 192 }, cleanWindows: 0, side: 192, fps: 5 });
    expect(d.action).toBe('up');
  });

  test('at the size maximum the cap rises in frame rate', () => {
    const state = at(5, 384, { uploadCap: { fps: 5, side: 384 }, cleanWindows: 2 });
    const d = decide(state, win(), demandOf(2_000_000));
    expect(d.state.uploadCap).toEqual({ fps: 6, side: 384 });
  });

  test('a second step down doubles the wait to 6 windows', () => {
    const early = decide(capped({ cleanWindows: 2 }), win(), demandOf(2_000_000));
    expect(early.reason).not.toBe('upload-release');
    expect(early.state).toMatchObject({ uploadCap: { fps: 5, side: 160 }, cleanWindows: 3 });
    const late = decide(capped({ cleanWindows: 5 }), win(), demandOf(2_000_000));
    expect(late.reason).toBe('upload-release');
  });

  test('a window at half busy or more is not clean', () => {
    const d = decide(capped({ cleanWindows: 2, uploadBackoff: 0 }), win({ clips: samples(5, 6400, 110) }), demandOf(2_000_000));
    expect(d.state).toMatchObject({ uploadCap: { fps: 5, side: 160 }, cleanWindows: 0 });
  });

  test('a cap at the maximums clears, and the backoff with it', () => {
    const state = at(12, 384, { uploadCap: { fps: 12, side: 384 }, uploadBackoff: 0, cleanWindows: 2 });
    const d = decide(state, win({ clips: samples(12, 16_000, 5) }), demandOf(2_000_000));
    expect(d.state).toMatchObject({ uploadCap: null, uploadBackoff: 0 });
  });

  test('the cap does not rise to a size the estimate rules out', () => {
    // 300 kbps without voice allows 128 px at 6 fps or more.
    const state = at(6, 128, { estimate: est(300), uploadCap: { fps: 6, side: 128 }, cleanWindows: 2 });
    const d = decide(state, win({ clips: samples(6, 3750, 5) }), demandOf(2_000_000));
    expect(d.reason).not.toBe('over-budget');
    expect(d.state.uploadCap!.side).toBe(128);
  });
});

describe('decideFilmstripRate: the level follows the demand', () => {
  test('a demand in search raises the level at once, and stamps the size change', () => {
    const d = decide(at(6, 192), win(), demandOf(1_917_000, { searching: true }));
    expect(d).toMatchObject({ action: 'up' });
    expect(d.state).toMatchObject({ fps: 15, side: 384, lastSizeChangeAtMs: NOW });
  });

  test('a lower demand lowers the frame rate and keeps the size', () => {
    const d = decide(at(15, 384, { lastSizeChangeAtMs: 0 }), win({ clips: samples(15, 16_000, 5) }), demandOf(900_000));
    expect(d).toMatchObject({ action: 'down', reason: 'demand-fps' });
    expect(d.state).toMatchObject({ fps: 8, side: 384, lastSizeChangeAtMs: 0 });
  });

  test('no demand keeps the level', () => {
    const d = decide(at(8, 256), win({ clips: samples(8, 9000, 5) }), null);
    expect(d).toMatchObject({ action: 'hold' });
    expect(d.state).toMatchObject({ fps: 8, side: 256 });
  });

  test('the user maximums bound the level', () => {
    const d = decide(at(6, 192), win(), demandOf(1_917_000, { searching: true }), 8, 256);
    expect(d.state).toMatchObject({ fps: 8, side: 256 });
  });
});

describe('followDemand', () => {
  const follow = (state: RateState, demand: TargetDemand | null) =>
    followDemand({ state, demand, nowMs: NOW, maxFps: 15, maxSide: 384 });

  test('follows the demand between two stats windows', () => {
    const d = follow(at(6, 192), demandOf(1_917_000, { searching: true }));
    expect(d.state).toMatchObject({ fps: 15, side: 384, lastSizeChangeAtMs: NOW });
  });

  test('clamps to the upload cap', () => {
    const state = at(5, 160, { uploadCap: { fps: 5, side: 160 } });
    const d = follow(state, demandOf(1_917_000, { searching: true }));
    expect(d.state).toMatchObject({ fps: 5, side: 160 });
    expect(d.action).toBe('hold');
  });

  test('changes nothing but the level', () => {
    const state = at(6, 192, { cleanWindows: 2, uploadBackoff: 1, estimate: est(1000) });
    const d = follow(state, demandOf(900_000));
    expect(d.state).toMatchObject({ cleanWindows: 2, uploadBackoff: 1, estimate: state.estimate });
  });

  test('no demand keeps the level', () => {
    const state = at(8, 256);
    expect(follow(state, null).state).toMatchObject({ fps: 8, side: 256 });
  });
});

describe('updateEstimate: a chunked clip is one clip (2026-12-17 Moss run)', () => {
  const empty = { recentAwaits: [], perSendMs: null, capacityBytesPerSec: null, clipBytes: null };

  test('the clip size is the whole clip, read once from its last part', () => {
    const est = updateEstimate(
      empty,
      [
        { bytes: 8_000, awaitMs: 30, part: { clipBytes: 20_000, last: false } },
        { bytes: 8_000, awaitMs: 30, part: { clipBytes: 20_000, last: false } },
        { bytes: 4_000, awaitMs: 20, part: { clipBytes: 20_000, last: true } },
      ],
      1280,
    );
    expect(est.clipBytes).toEqual({ side: 1280, bytes: 20_000 });
    // Each part is still one send for the per-send cost.
    expect(est.recentAwaits).toEqual([30, 30, 20]);
  });

  test('a clip whose last part was never sent leaves the clip size alone (review 2026-12-17)', () => {
    const start = { ...empty, clipBytes: { side: 1280, bytes: 10_000 } };
    const est = updateEstimate(
      start,
      [
        { bytes: 8_000, awaitMs: 30, part: { clipBytes: 40_000, last: false } },
        { bytes: 8_000, awaitMs: 30, part: { clipBytes: 40_000, last: false } },
      ],
      1280,
    );
    expect(est.clipBytes).toEqual({ side: 1280, bytes: 10_000 });
  });

  test('a clip of several parts weighs as one clip in the average', () => {
    const start = { ...empty, clipBytes: { side: 1280, bytes: 10_000 } };
    const threeParts = updateEstimate(
      start,
      [
        { bytes: 8_000, awaitMs: 30, part: { clipBytes: 20_000, last: false } },
        { bytes: 8_000, awaitMs: 30, part: { clipBytes: 20_000, last: false } },
        { bytes: 4_000, awaitMs: 20, part: { clipBytes: 20_000, last: true } },
      ],
      1280,
    );
    const whole = updateEstimate(start, [{ bytes: 20_000, awaitMs: 80 }], 1280);
    expect(threeParts.clipBytes).toEqual(whole.clipBytes);
  });

  test('negative control: a sample with no part info is a whole clip, as for the camera', () => {
    const est = updateEstimate(empty, [{ bytes: 8_000, awaitMs: 30 }], 1280);
    expect(est.clipBytes).toEqual({ side: 1280, bytes: 8_000 });
  });
});
