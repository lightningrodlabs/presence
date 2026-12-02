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
  type Feedback,
  FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS,
  FILMSTRIP_PROBE_WATCH_WINDOWS,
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

/** Feedback saying the receiver got everything sent, with no delay rise. */
function fullRate(clips: SendSample[], windowMs = 1000): Feedback {
  const sentBps = (clips.reduce((a, c) => a + c.bytes, 0) * 8 * 1000) / windowMs;
  return { status: 'fresh', rxBps: sentBps, delayRiseMs: 0, unreported: false };
}

function win(over: Partial<RateWindow> = {}): RateWindow {
  const base = { clips: samples(6, 6400, 5), voice: [], dropped: 0, windowMs: 1000, ...over };
  return { feedback: fullRate(base.clips, base.windowMs), ...base, ...over } as RateWindow;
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

describe('decideFilmstripRate', () => {
  const run = (state: RateState, window: RateWindow, maxFps = 15, maxSide = 384) =>
    decideFilmstripRate({ window, state, maxFps, maxSide });

  test('the start is 6 fps at 192 px', () => {
    const s = initialRateState(15, 384);
    expect([s.fps, s.side]).toEqual([6, 192]);
  });

  test('a dropped clip is congestion', () => {
    const d = run(initialRateState(15, 384), win({ dropped: 1 }));
    expect(d.action).toBe('down');
    expect(d.reason).toBe('congested-drops');
  });

  test('a busy window is congestion', () => {
    const d = run(initialRateState(15, 384), win({ clips: samples(10, 6400, 95) }));
    expect(d.reason).toBe('congested-busy');
  });

  test('a voice send slower than two voice batches is congestion', () => {
    const d = run(
      initialRateState(15, 384),
      win({ voice: [{ bytes: 300, awaitMs: 121 }] }),
    );
    expect(d.reason).toBe('congested-voice');
  });

  test('congestion with no capacity sample steps each dimension down once', () => {
    const d = run(initialRateState(15, 384), win({ dropped: 1 }));
    expect([d.state.fps, d.state.side]).toEqual([5, 160]);
  });

  test('a window with no sends holds and keeps the clean count', () => {
    const s = at(6, 192, { cleanWindows: 2 });
    const d = run(s, win({ clips: [], voice: [] }));
    expect(d.action).toBe('hold');
    expect(d.reason).toBe('no-sends');
    expect(d.state.cleanWindows).toBe(2);
  });

  test('three clean windows of fast sends probe size first', () => {
    let s = initialRateState(15, 384);
    const reasons: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = run(s, win());
      reasons.push(d.reason);
      s = d.state;
    }
    expect(reasons).toEqual(['clean-wait', 'clean-wait', 'probe-size']);
    expect(s.side).toBe(256);
  });

  test('at the maximum size, the probe raises fps', () => {
    let s = at(6, 384);
    let d = run(s, win());
    for (let i = 0; i < 2; i++) {
      s = d.state;
      d = run(s, win());
    }
    expect(d.reason).toBe('probe-fps');
    expect(d.state.fps).toBe(8);
  });

  test('fast sends leave the capacity estimate unchanged', () => {
    const s = at(6, 192, { estimate: est(400) });
    const d = run(s, win());
    expect(d.state.estimate.capacityBytesPerSec).toBe(50000);
  });

  test('a slow send sets the capacity from its transmit time', () => {
    const s = at(6, 192, { estimate: est(null, 6) });
    const d = run(s, win({ clips: [{ bytes: 12500, awaitMs: 106 }] }));
    expect(d.state.estimate.capacityBytesPerSec).toBeCloseTo(125000, 0);
  });

  test('a failed probe doubles the wait, up to 16 times the base', () => {
    let s = at(6, 192, { windowsSinceProbe: 0 });
    let d = run(s, win({ dropped: 1 }));
    expect(d.state.probeBackoff).toBe(1);
    // The next probe now needs 6 clean windows.
    s = d.state;
    const reasons: string[] = [];
    for (let i = 0; i < 6; i++) {
      d = run(s, win());
      reasons.push(d.reason);
      s = d.state;
    }
    expect(reasons.slice(0, 5).every(r => r === 'clean-wait')).toBe(true);
    expect(reasons[5]).toMatch(/^probe-/);
    // The backoff stops at 4.
    let t = at(6, 192, { windowsSinceProbe: 0, probeBackoff: 4 });
    t = run(t, win({ dropped: 1 })).state;
    expect(t.probeBackoff).toBe(4);
  });

  test('at both maximums a clean window holds', () => {
    const d = run(at(15, 384, { cleanWindows: 10 }), win());
    expect(d.action).toBe('hold');
    expect(d.reason).toBe('at-max');
  });

  test('a lowered maximum applies at once', () => {
    const d = run(at(12, 256), win(), 8, 192);
    expect(d.state.fps).toBeLessThanOrEqual(8);
    expect(d.state.side).toBeLessThanOrEqual(192);
  });
});

describe('replays of the 2026-11-19 field runs', () => {
  test('cellular: size drops below 384 within two windows of the first overload', () => {
    const windows: RateWindow[] = [
      ...Array.from({ length: 10 }, (_, i) =>
        win({ clips: samples(15, 16500, 6 + (i % 7)) }),
      ),
      win({ clips: samples(10, 16500, 787), dropped: 5 }),
      win({ clips: samples(9, 16500, 2084), dropped: 15 }),
      win({ clips: samples(9, 16500, 4030), dropped: 20 }),
    ];
    let s = initialRateState(15, 384);
    const sides: number[] = [];
    for (const w of windows) {
      s = decideFilmstripRate({ window: w, state: s, maxFps: 15, maxSide: 384 }).state;
      sides.push(s.side);
    }
    expect(Math.min(sides[10], sides[11])).toBeLessThan(384);
  });

  test('wired: the rate climbs to the maximums and stays there', () => {
    let s = initialRateState(15, 384);
    // One probe per watch period: about 42 windows from the start.
    for (let i = 0; i < 60; i++) {
      s = decideFilmstripRate({
        window: win({ clips: samples(15, 16000, 3 + (i % 6)) }),
        state: s,
        maxFps: 15,
        maxSide: 384,
      }).state;
    }
    expect([s.fps, s.side]).toEqual([15, 384]);
  });
});

// ---------------------------------------------------------------------------
// Final-review fixes (2026-11-19). Each block failed before its fix.

/** A link that takes `perSendMs + bytes / capBytesPerSec` per send. */
function linkWindow(state: RateState, capBytesPerSec: number, perSendMs: number, voice: boolean): RateWindow {
  const bytes = clipBytesModel(state.side, null);
  const awaitMs = perSendMs + (bytes / capBytesPerSec) * 1000;
  const fit = Math.max(1, Math.floor(1000 / awaitMs));
  const sent = Math.min(state.fps, fit);
  const clips = samples(sent, bytes, awaitMs);
  return {
    clips,
    voice: voice ? samples(17, 300, perSendMs + 2) : [],
    dropped: state.fps - sent,
    windowMs: 1000,
    feedback: fullRate(clips),
  };
}

describe('final review F1: the capacity estimate forms on a steady link', () => {
  test('a steady 400 kbps link converges within 30% and enforces the voice budget', () => {
    let s = initialRateState(15, 384);
    for (let i = 0; i < 20; i++) {
      s = decideFilmstripRate({ window: linkWindow(s, 50_000, 6, true), state: s, maxFps: 15, maxSide: 384 }).state;
    }
    const cap = s.estimate.capacityBytesPerSec;
    expect(cap).not.toBeNull();
    expect(Math.abs(cap! - 50_000) / 50_000).toBeLessThan(0.3);
    expect(s.side).toBe(128);
  });
});

describe('final review F2: a successful probe resets the backoff', () => {
  test('a probe that survives its watch windows clears the backoff', () => {
    let s = at(6, 192, { windowsSinceProbe: 0, probeBackoff: 4 });
    for (let i = 0; i < FILMSTRIP_PROBE_WATCH_WINDOWS; i++) s = decideFilmstripRate({ window: win(), state: s, maxFps: 15, maxSide: 384 }).state;
    expect(s.probeBackoff).toBe(0);
  });
});

describe('final review F4: the slow-voice threshold has headroom over one clip', () => {
  test('a voice send behind one in-budget clip is not congestion', () => {
    const d = decideFilmstripRate({
      window: win({ voice: [{ bytes: 300, awaitMs: 70 }] }),
      state: initialRateState(15, 384), maxFps: 15, maxSide: 384,
    });
    expect(d.reason).not.toBe('congested-voice');
  });
  test('a voice send slower than two budgets is congestion', () => {
    const d = decideFilmstripRate({
      window: win({ voice: [{ bytes: 300, awaitMs: 121 }] }),
      state: initialRateState(15, 384), maxFps: 15, maxSide: 384,
    });
    expect(d.reason).toBe('congested-voice');
  });
});

// ---------------------------------------------------------------------------
// Receiver feedback (spec D6).

describe('receiver feedback', () => {
  const run = (state: RateState, window: RateWindow) =>
    decideFilmstripRate({ window, state, maxFps: 15, maxSide: 384 });
  const ready = (over: Partial<RateState> = {}) => at(6, 192, { cleanWindows: 2, ...over });

  test('a delay rise of 400 ms is congestion, and the rate drops under 80% of what arrived', () => {
    const d = run(at(12, 384), win({ clips: samples(12, 16000, 3), feedback: { status: 'fresh', rxBps: 300_000, delayRiseMs: 400, unreported: false } }));
    expect(d.reason).toBe('congested-delay');
    expect(d.state.estimate.capacityBytesPerSec).toBe(300_000 / 8);
    const nominalBps = d.state.fps * clipBytesModel(d.state.side, d.state.estimate.clipBytes) * 8;
    expect(nominalBps).toBeLessThanOrEqual(0.8 * 300_000);
  });

  test('a target gone silent steps each dimension down once', () => {
    const d = run(at(6, 192), win({ feedback: { status: 'stale' } }));
    expect(d.reason).toBe('congested-silence');
    expect([d.state.fps, d.state.side]).toEqual([5, 160]);
  });

  test('with no feedback, no step goes above the start level', () => {
    const d = run(ready(), win({ feedback: { status: 'none' } }));
    expect(d.action).toBe('hold');
    expect(d.reason).toBe('unconfirmed');
  });

  test('with no feedback, a step up to the start level is allowed', () => {
    const d = run(at(5, 160, { cleanWindows: 2 }), win({ feedback: { status: 'none' } }));
    expect(d.action).toBe('up');
    expect(d.state.fps).toBeLessThanOrEqual(6);
    expect(d.state.side).toBeLessThanOrEqual(192);
  });

  test('a delay rise over 150 ms blocks the step up', () => {
    const w = win();
    const d = run(ready(), { ...w, feedback: { status: 'fresh', rxBps: 1e9, delayRiseMs: 200, unreported: false } });
    expect(d.reason).toBe('unconfirmed');
  });

  test('a received rate under 85% of the sent rate blocks the step up', () => {
    const w = win();
    const sent = (w.feedback as { rxBps: number }).rxBps;
    const d = run(ready(), { ...w, feedback: { status: 'fresh', rxBps: 0.8 * sent, delayRiseMs: 0, unreported: false } });
    expect(d.reason).toBe('unconfirmed');
  });

  test('full rate and no rise lets the probe go ahead', () => {
    const d = run(ready(), win());
    expect(d.reason).toBe('probe-size');
  });

  test('a size step the estimate rules out becomes an fps step', () => {
    // 264 kbps: 128 px fits the 60 ms voice budget, 160 px does not.
    const s = at(4, 128, { cleanWindows: 2, estimate: est(264) });
    const d = run(s, win({ clips: samples(4, 3740, 20), voice: samples(17, 300, 8) }));
    expect(d.reason).not.toBe('probe-size');
    expect(d.state.side).toBe(128);
  });

  test('replay of the 2026-11-19 hotspot climb steps down at the first 900 ms rise', () => {
    let s = at(10, 384);
    const rises = [0, 300, 900, 2500];
    const reasons: string[] = [];
    for (const rise of rises) {
      const clips = samples(10, 16000, 3); // sends finish in 3 ms: the sender sees nothing
      const d = run(s, win({ clips, feedback: { status: 'fresh', rxBps: 264_000, delayRiseMs: rise, unreported: false } }));
      reasons.push(d.reason);
      s = d.state;
    }
    expect(reasons[2]).toBe('congested-delay');
    expect(reasons.slice(0, 2)).not.toContain('probe-size');
    expect(reasons.slice(0, 2)).not.toContain('probe-fps');
  });
});

// ---------------------------------------------------------------------------
// Second review (2026-11-19). Each block failed before its fix.

describe('second review: the delay path drains instead of cascading (F2)', () => {
  const fb = (rxBps: number, delayRiseMs: number): Feedback =>
    ({ status: 'fresh', rxBps, delayRiseMs, unreported: false });
  const run = (state: RateState, window: RateWindow) =>
    decideFilmstripRate({ window, state, maxFps: 15, maxSide: 384 });

  test('after a delay move, a high but falling rise holds while the queue drains', () => {
    let s = run(at(15, 384), win({ clips: samples(15, 16000, 3), feedback: fb(264_000, 2000) })).state;
    const after = [s.fps, s.side];
    const d = run(s, win({ clips: samples(s.fps, 3740, 3), feedback: fb(200_000, 1500) }));
    expect(d.reason).toBe('draining');
    expect([d.state.fps, d.state.side]).toEqual(after);
  });

  test('a growing rise with less arriving than we send steps down again', () => {
    const s = run(at(15, 384), win({ clips: samples(15, 16000, 3), feedback: fb(264_000, 2000) })).state;
    const d = run(s, win({ clips: samples(s.fps, 3740, 3), feedback: fb(50_000, 2600) }));
    expect(d.action).toBe('down');
  });

  test('sending less than arrives holds even while a stale report still shows the rise growing', () => {
    const s = run(at(15, 384), win({ clips: samples(15, 16000, 3), feedback: fb(264_000, 2000) })).state;
    const d = run(s, win({ clips: samples(s.fps, 3740, 3), feedback: fb(200_000, 2600) }));
    expect(d.reason).toBe('draining');
  });

  test('a rise back under 150 ms ends the drain', () => {
    let s = run(at(15, 384), win({ clips: samples(15, 16000, 3), feedback: fb(264_000, 2000) })).state;
    s = run(s, win({ clips: samples(s.fps, 3740, 3), feedback: fb(200_000, 1500) })).state;
    const d = run(s, win({ clips: samples(s.fps, 3740, 3), feedback: fb(200_000, 100) }));
    expect(d.state.draining).toBe(false);
  });
});

describe('second review: capacity samples and expiry (F3, F4)', () => {
  const run = (state: RateState, window: RateWindow) =>
    decideFilmstripRate({ window, state, maxFps: 15, maxSide: 384 });

  test('a delay rise with everything we sent arriving takes no capacity sample', () => {
    const s = at(6, 192, { estimate: est(400) });
    const clips = samples(6, 6400, 5);
    const sent = (fullRate(clips) as { rxBps: number }).rxBps;
    const d = run(s, win({ clips, feedback: { status: 'fresh', rxBps: sent, delayRiseMs: 500, unreported: false } }));
    expect(d.state.estimate.capacityBytesPerSec).toBe(50_000);
  });

  test('a confirmed window raises capacity to at least what arrived', () => {
    const s = at(6, 192, { estimate: est(100) });
    const d = run(s, win());
    const rx = (win().feedback as { rxBps: number }).rxBps;
    expect(d.state.estimate.capacityBytesPerSec).toBeGreaterThanOrEqual(rx / 8);
  });

  test('an fps step the estimate rules out is not made', () => {
    // 264 kbps with voice: 8 fps at 128 px is the most that fits.
    const s = at(8, 128, { cleanWindows: 2, estimate: est(264) });
    const d = run(s, win({ clips: samples(8, 3740, 20), voice: samples(17, 300, 8) }));
    expect(d.reason).toBe('estimate-limit');
  });

  test('a capacity estimate expires, so probing resumes', () => {
    let s = at(8, 128, { estimate: est(264) });
    let reason = '';
    for (let i = 0; i < FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS + 4; i++) {
      const d = run(s, win({ clips: samples(8, 3740, 5), voice: samples(17, 300, 8) }));
      s = d.state;
      reason = d.reason;
      if (d.action === 'up') break;
    }
    expect(reason).toMatch(/^probe-|estimate-allows/);
  });

  test('a probe that fails within the feedback lag doubles the backoff', () => {
    const s = at(6, 192, { windowsSinceProbe: 4 });
    const d = run(s, win({ feedback: { status: 'fresh', rxBps: 1, delayRiseMs: 500, unreported: false } }));
    expect(d.state.probeBackoff).toBe(1);
  });
});

describe('second review: one unreported peer does not blind the room (F5)', () => {
  test('a reporting peer with a large rise still steps the room down', () => {
    const d = decideFilmstripRate({
      window: win({ feedback: { status: 'fresh', rxBps: 100_000, delayRiseMs: 5000, unreported: true } }),
      state: at(6, 192), maxFps: 15, maxSide: 384,
    });
    expect(d.reason).toBe('congested-delay');
  });

  test('an unreported peer blocks steps above the start', () => {
    const w = win();
    const d = decideFilmstripRate({
      window: { ...w, feedback: { ...(w.feedback as any), unreported: true } },
      state: at(6, 192, { cleanWindows: 2 }), maxFps: 15, maxSide: 384,
    });
    expect(d.reason).toBe('unconfirmed');
  });
});


describe('clips held back by the ack window (D7)', () => {
  const decide = (w: RateWindow, s: RateState) =>
    decideFilmstripRate({ window: w, state: s, maxFps: 15, maxSide: 384 });
  const fresh = (rxBps: number, delayRiseMs: number): Feedback =>
    ({ status: 'fresh', rxBps, delayRiseMs, unreported: false });

  test('held back with the delay over the clean bound is congestion, sized from what arrived', () => {
    // The 20 kbps replay: one 6.4 KB clip a window gets through, five held.
    const d = decide(
      win({ clips: samples(1, 6400, 3), heldBack: 5, feedback: fresh(40_000, 1190) }),
      at(6, 192),
    );
    expect(d.reason).toBe('congested-window');
    expect(d.state.estimate.capacityBytesPerSec).toBe(5000);
    expect(d.state.fps * clipBytesModel(d.state.side, null)).toBeLessThan(6 * clipBytesModel(192, null));
  });

  test('the draining hold does not mask it: we send less than arrives only because the window holds clips', () => {
    const d = decide(
      win({ clips: samples(1, 6400, 3), heldBack: 5, feedback: fresh(48_000, 2900) }),
      at(6, 192, { draining: true, lastDelayRiseMs: 3000 }),
    );
    expect(d.reason).toBe('congested-window');
  });

  test('held back with a clean delay is not congestion (a fast link while the window grows)', () => {
    const d = decide(
      win({ clips: samples(3, 6400, 3), heldBack: 3, feedback: fresh(160_000, 0) }),
      at(6, 192),
    );
    expect(d.action).not.toBe('down');
  });

  test('no step up while clips are held back, however clean', () => {
    const d = decide(
      win({ clips: samples(3, 6400, 3), heldBack: 3, feedback: fresh(160_000, 0) }),
      at(6, 192, { cleanWindows: 50 }),
    );
    expect(d).toMatchObject({ action: 'hold', reason: 'window-limited' });
    expect(d.state.cleanWindows).toBe(0);
  });

  test('a window where every clip was held back is still decided', () => {
    const d = decide(win({ clips: [], heldBack: 6, feedback: fresh(20_000, 1500) }), at(6, 192));
    expect(d.reason).toBe('congested-window');
  });
});
