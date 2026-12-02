// Copied from presence ui/src/room/modules/__tests__/filmstrip-ack-wiring.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
// Re-targeted: the fake StreamsStore and its hand-rolled timers become makeFakeHost over a ManualClock, the module singleton becomes a FilmstripCarrier, the `video-filmstrip`/`video-filmstrip-rx` module ids become the `filmstrip`/`filmstrip-feedback` kinds, and inbound reports go through host.deliver. The last describe block is the port's own.
/**
 * Acknowledgement wiring (spec D7): receivers acknowledge clip seqs,
 * closing an idle report window on a timer; senders hold clips back
 * while unacknowledged bytes exceed the window; receivers do not show
 * clips that waited in a queue.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FILMSTRIP_STOP_REORDER_MS, FilmstripCarrier } from '../filmstrip-carrier.js';
import { FILMSTRIP_ACK_STALL_MS, FILMSTRIP_INITIAL_WINDOW_BYTES } from '../filmstrip-ack-window.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';

const A = 'uhCAkPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

let clock: ManualClock;
let fake: ReturnType<typeof makeFakeHost>;
let carrier: FilmstripCarrier;
let ctl: any;

const clip = (seq: number, ageMs = 0) =>
  JSON.stringify({ seq, ts: Date.now() - ageMs, w: 64, h: 64, n: 1, p: 167, t0: Date.now(), data: btoa('jpeg') });

const rxReports = () => fake.sent.filter(s => s.kind === 'filmstrip-feedback').map(s => JSON.parse(s.payload));
const clipsSent = () => fake.sent.filter(s => s.kind === 'filmstrip').map(s => JSON.parse(s.payload));
const receive = (chunk: string) => fake.deliver('filmstrip', A, chunk);

const workerClip = (bytes: number) => ({
  bytes: new ArrayBuffer(bytes), w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: Date.now(),
});

/** Moves the clock to `t`, firing the timers due by then. */
const runTimersUntil = (t: number) => clock.advance(t - clock.now());

beforeEach(() => {
  clock = new ManualClock(10_000);
  fake = makeFakeHost({ targets: [A], cadence: 'full', clock });
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:fake');
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
  carrier = new FilmstripCarrier();
  ctl = carrier;
  carrier.bind(fake.host);
  fake.attach({ filmstrip: carrier });
});

afterEach(() => {
  carrier.unbind();
  vi.restoreAllMocks();
});

describe('receiver acknowledgements', () => {
  test('a report carries the highest seq received', () => {
    receive(clip(1));
    clock.advance(1000);
    receive(clip(2));
    expect(rxReports().map(r => r.seq)).toEqual([2]);
  });

  test('a lone clip is still acknowledged once its window ends', () => {
    receive(clip(1));
    runTimersUntil(clock.now() + 900);
    expect(rxReports()).toEqual([]);
    runTimersUntil(clock.now() + 300);
    expect(rxReports().map(r => r.seq)).toEqual([1]);
  });

  test('a stop cancels the idle timer', () => {
    receive(clip(1));
    receive(JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    runTimersUntil(clock.now() + 5000);
    expect(rxReports()).toEqual([]);
  });
});

describe('stale clips are not shown', () => {
  test('a clip that waited seconds longer than the fastest is counted and acknowledged but not shown', () => {
    const shown: unknown[] = [];
    carrier.subscribe(A, f => { if (f) shown.push(f); });
    receive(clip(1));
    receive(clip(2, 5000));
    expect(shown).toHaveLength(1);
    clock.advance(1000);
    receive(clip(3));
    expect(shown).toHaveLength(2);
    expect(rxReports().map(r => r.seq)).toEqual([3]);
  });
});

describe('sender acknowledgement window', () => {
  test('clips beyond the window are held back without using a seq, and an ack releases them', async () => {
    const big = FILMSTRIP_INITIAL_WINDOW_BYTES / 2; // base64 makes each about 2/3 of the window
    ctl._handleClipFromWorker(workerClip(big));
    await Promise.resolve();
    await Promise.resolve();
    ctl._handleClipFromWorker(workerClip(big));
    await Promise.resolve();
    expect(clipsSent().map(c => c.seq)).toEqual([0]);
    expect(ctl._heldBackThisWindow).toBe(1);
    fake.deliver('filmstrip-feedback', A, JSON.stringify({ v: 1, rxBps: 1000, delayRiseMs: 0, windowMs: 1000, seq: 0 }));
    ctl._handleClipFromWorker(workerClip(big));
    await Promise.resolve();
    expect(clipsSent().map(c => c.seq)).toEqual([0, 1]);
  });

  test('a held-back clip is not a policy drop', () => {
    const big = FILMSTRIP_INITIAL_WINDOW_BYTES / 2;
    ctl._handleClipFromWorker(workerClip(big));
    ctl._sendsInFlight.clear();
    ctl._handleClipFromWorker(workerClip(big));
    expect(ctl._droppedThisWindow).toBe(0);
  });
});

describe('clips the signals cadence suppresses', () => {
  test('are counted as paced, not sent, held or dropped', () => {
    fake.setCadence('voice-only');
    ctl._handleClipFromWorker(workerClip(100));
    expect(clipsSent()).toEqual([]);
    expect(ctl._totals.paced).toBe(1);
    expect(ctl._heldBackThisWindow).toBe(0);
    expect(ctl._droppedThisWindow).toBe(0);
  });
});

describe('send bitrate for display', () => {
  test('is what went on the wire in the last stats window, not what the worker encoded, and resets on stop', async () => {
    ctl._handleClipFromWorker(workerClip(1000));
    await Promise.resolve();
    await Promise.resolve();
    const wire = clipsSent().length === 1 ? fake.sent[fake.sent.length - 1].payload.length : NaN;
    ctl._handleClipFromWorker(workerClip(5000)); // held back: never sent
    ctl._onWorkerMessage({ data: { type: 'stats', clipsPerSec: 6, kbps: 999, cycleMs: 4, maxGapMs: 36, windowMs: 1000 } });
    expect(carrier.getSendKbps()).toBe(Math.round((wire * 8) / 1000));
    await carrier.stopCapture();
    expect(carrier.getSendKbps()).toBeNull();
  });
});

describe('state for the stats log (2026-11-23)', () => {
  const capturing = () => {
    ctl.cameraHandle = { release: () => {}, track: {} };
  };

  test('nothing while the camera is not sending', () => {
    expect(carrier.getSendLogState()).toBeNull();
  });

  test('cumulative counts of clips sent, dropped, held back and paced since the capture started', () => {
    capturing();
    ctl._handleClipFromWorker(workerClip(100)); // sent
    ctl._handleClipFromWorker(workerClip(100)); // dropped: one in flight
    ctl._sendsInFlight.clear();
    ctl._handleClipFromWorker(workerClip(FILMSTRIP_INITIAL_WINDOW_BYTES * 2)); // held: window
    fake.setCadence('voice-only');
    ctl._handleClipFromWorker(workerClip(100)); // paced
    // A stats window ending does not reset them.
    ctl._onStatsWindow(1000);
    expect(carrier.getSendLogState()).toMatchObject({
      mode: 'auto', clipsSent: 1, dropped: 1, heldBack: 1, paced: 1,
    });
  });

  test('carries the worker\'s last window: what it encoded and its longest gap between frames', () => {
    capturing();
    ctl._onWorkerMessage({ data: { type: 'stats', clipsPerSec: 5.94, kbps: 200, cycleMs: 167, maxGapMs: 36.4, windowMs: 1000 } });
    expect(carrier.getSendLogState()).toMatchObject({ encodedClipsPerSec: 5.9, maxGapMs: 36 });
  });

  test('the worker\'s stats window prints nothing to the console', () => {
    // The receive stats window runs on the wall clock (wire timestamps).
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(50_000);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      ctl._onWorkerMessage({ data: { type: 'stats', clipsPerSec: 6, kbps: 200, cycleMs: 167, maxGapMs: 36, windowMs: 1000 } });
      receive(clip(1));
      clock.advance(1100);
      vi.setSystemTime(51_100);
      receive(clip(2));
      expect(carrier.signalsVideoStats.has(A)).toBe(true); // the window closed
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  test('what is queued to a target against its ack window', () => {
    capturing();
    expect(carrier.getAckState(A)).toBeNull();
    ctl._handleClipFromWorker(workerClip(300));
    const state = carrier.getAckState(A)!;
    expect(state.unackedBytes).toBeGreaterThan(300);
    expect(state.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
    expect(state.acking).toBe(false);
  });

  test('a new capture starts the counts again', async () => {
    capturing();
    ctl._handleClipFromWorker(workerClip(100));
    await carrier.stopCapture();
    capturing();
    expect(carrier.getSendLogState()).toMatchObject({ clipsSent: 0, dropped: 0 });
  });
});

/**
 * Review wave 2026-11-26. A capture restart began its clip numbers at 0
 * again while a report from the previous capture could still arrive, and
 * that report then "acknowledged" every new clip up to the old count:
 * the ack window was off for the first minutes of the new capture. The
 * stale report also read as a silent receiver and stepped the rate down.
 */
describe('a capture restart', () => {
  const report = (seq: number) =>
    fake.deliver('filmstrip-feedback', A, JSON.stringify({ v: 1, rxBps: 50_000, delayRiseMs: 0, windowMs: 1000, seq }));
  async function send(bytes = 100) {
    ctl._handleClipFromWorker(workerClip(bytes));
    await Promise.resolve();
    await Promise.resolve();
  }

  test('clip numbers go on from where they were: a number is never used twice in one room visit', async () => {
    await send(); await send();
    ctl.cameraHandle = { release: () => {}, track: {} };
    await carrier.stopCapture();
    ctl._resetRateForNewCapture();
    await send();
    const seqs = clipsSent().map(c => c.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs[seqs.length - 1]).toBeGreaterThan(seqs[1]);
  });

  test('a report from the previous capture that arrives after the stop acknowledges nothing of the new one', async () => {
    await send(); report(0);
    await send(); report(1);
    ctl.cameraHandle = { release: () => {}, track: {} };
    await carrier.stopCapture();
    report(1); // in flight when we stopped
    ctl._resetRateForNewCapture();
    await send(FILMSTRIP_INITIAL_WINDOW_BYTES / 2);
    expect(carrier.getAckState(A)!.unackedBytes).toBeGreaterThan(0);
    report(1); // and once more, late
    expect(carrier.getAckState(A)!.unackedBytes).toBeGreaterThan(0);
  });

  test('the new capture starts with no feedback, not stale feedback', async () => {
    await send(); report(0);
    ctl.cameraHandle = { release: () => {}, track: {} };
    await carrier.stopCapture();
    report(0);
    clock.advance(60_000);
    ctl._resetRateForNewCapture();
    expect(ctl._currentFeedback().status).toBe('none');
  });
});

/**
 * Signals do not keep their order, so the "camera off" message can pass
 * the last clip. The clip then arrived at a cleared tile and was shown
 * as new: the last frame came back for the 5 s display hold.
 */
describe('a stop that overtakes the last clip', () => {
  const stop = (seq: number) =>
    receive(JSON.stringify({ kind: 'stop', seq, ts: Date.now() }));
  function shownFrames() {
    const shown: Array<unknown> = [];
    carrier.subscribe(A, f => shown.push(f ? 'frame' : null));
    return shown;
  }

  test('the late clip is not shown', () => {
    const shown = shownFrames();
    receive(clip(1));
    stop(3);
    receive(clip(2));
    expect(shown.filter(Boolean)).toHaveLength(1);
    expect(shown[shown.length - 1]).toBeNull();
  });

  test('a clip with a higher number (the camera came back on) is shown at once', () => {
    const shown = shownFrames();
    receive(clip(1));
    stop(3);
    receive(clip(4));
    expect(shown[shown.length - 1]).toBe('frame');
  });

  test('after FILMSTRIP_STOP_REORDER_MS any number is accepted again (a sender that restarts at 0)', () => {
    const shown = shownFrames();
    receive(clip(5));
    stop(6);
    clock.advance(FILMSTRIP_STOP_REORDER_MS);
    receive(clip(0));
    expect(shown[shown.length - 1]).toBe('frame');
  });

  test('negative control: within that time a lower number is refused', () => {
    const shown = shownFrames();
    receive(clip(5));
    stop(6);
    clock.advance(FILMSTRIP_STOP_REORDER_MS - 1);
    receive(clip(0));
    expect(shown[shown.length - 1]).toBeNull();
  });
});

describe('the port\'s own: seq per bind and ack expiry', () => {
  test('seq is unique per bind: a stop and a restart never reuse a number, a rebind starts over', async () => {
    ctl._handleClipFromWorker(workerClip(100));
    await new Promise(r => setTimeout(r, 0));
    ctl.cameraHandle = { release: () => {}, track: {} };
    await carrier.stopCapture(); // the stop payload takes the next number
    ctl._handleClipFromWorker(workerClip(100));
    await new Promise(r => setTimeout(r, 0));
    const all = fake.sent.filter(s => s.kind === 'filmstrip').map(s => JSON.parse(s.payload).seq);
    expect(all).toEqual([0, 1, 2]);
    carrier.unbind();
    carrier.bind(fake.host);
    ctl._handleClipFromWorker(workerClip(100));
    expect(JSON.parse(fake.sent[fake.sent.length - 1].payload).seq).toBe(0);
  });

  test('a clip unacknowledged for FILMSTRIP_ACK_STALL_MS no longer holds the window shut', async () => {
    // An acking target, so the pre-D7 grace cannot be what admits.
    ctl._handleClipFromWorker(workerClip(100));
    await new Promise(r => setTimeout(r, 0));
    fake.deliver('filmstrip-feedback', A, JSON.stringify({ v: 1, rxBps: 50_000, delayRiseMs: 0, windowMs: 1000, seq: 0 }));
    const big = FILMSTRIP_INITIAL_WINDOW_BYTES; // its body is above half the doubled window
    ctl._handleClipFromWorker(workerClip(big)); // nothing outstanding: goes
    await new Promise(r => setTimeout(r, 0));
    ctl._handleClipFromWorker(workerClip(big)); // held: never acknowledged
    expect(clipsSent()).toHaveLength(2);
    expect(carrier.getAckState(A)!.acking).toBe(true);
    clock.advance(FILMSTRIP_ACK_STALL_MS - 1);
    ctl._handleClipFromWorker(workerClip(big));
    expect(clipsSent()).toHaveLength(2);
    clock.advance(1);
    ctl._handleClipFromWorker(workerClip(big));
    expect(clipsSent()).toHaveLength(3);
  });
});

/**
 * Task 5 review, Important 1: a receiver that still holds a previous
 * session's high-water reports a seq we never sent. That report may not
 * become the baseline that drops the receiver's true reports as older.
 */
describe('a report of a seq we never sent', () => {
  const report = (seq: number, delayRiseMs = 0) =>
    fake.deliver('filmstrip-feedback', A, JSON.stringify({ v: 1, rxBps: 50_000, delayRiseMs, windowMs: 1000, seq }));
  async function send() {
    ctl._handleClipFromWorker(workerClip(100));
    await new Promise(r => setTimeout(r, 0));
  }

  test('sent 0..2, report 500, then a report of 3 (after sending 3) acknowledges it and its feedback applies', async () => {
    await send(); await send(); await send(); // seqs 0, 1, 2
    report(500);
    expect(carrier.getAckState(A)!.unackedBytes).toBe(0);
    await send(); // seq 3
    expect(carrier.getAckState(A)!.unackedBytes).toBeGreaterThan(0);
    report(3, 1200);
    expect(carrier.getAckState(A)!.unackedBytes).toBe(0);
    expect(ctl._currentFeedback()).toMatchObject({ status: 'fresh', delayRiseMs: 1200 });
  });
});

