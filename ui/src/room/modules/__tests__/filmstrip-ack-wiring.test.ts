/**
 * @vitest-environment jsdom
 *
 * Acknowledgement wiring (spec D7): receivers acknowledge clip seqs,
 * closing an idle report window on a timer; senders hold clips back
 * while unacknowledged bytes exceed the window; receivers do not show
 * clips that waited in a queue.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { writable } from 'svelte/store';
import { filmstripController } from '../video-filmstrip';
import { FILMSTRIP_INITIAL_WINDOW_BYTES } from '../filmstrip-ack-window';
import type { StreamsStore } from '../../../streams-store';

const A = 'uhCAkPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

let now: number;
let timers: Array<{ id: number; at: number; fn: () => void }>;
let nextTimer: number;
let sent: Array<{ moduleId: string; body: string; targets: string[] }>;
let targets: ReturnType<typeof writable<Set<string>>>;
let cadence: 'full' | 'voice-only' | 'paused';

function runTimersUntil(t: number) {
  now = t;
  for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
    if (timer.at <= t && timers.includes(timer)) {
      timers = timers.filter(x => x !== timer);
      timer.fn();
    }
  }
}

function makeFakeStore(): StreamsStore {
  return {
    logger: { logCustomMessage: () => {} },
    clock: {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimer++;
        timers.push({ id, at: now + ms, fn });
        return id;
      },
      clearTimeout: (id: number | undefined) => {
        timers = timers.filter(t => t.id !== id);
      },
    },
    _signalsTargets: { subscribe: targets.subscribe },
    signalsCadence: () => ({ mode: cadence }),
    sendModuleData: async (moduleId: string, body: string, t?: Iterable<string>) => {
      sent.push({ moduleId, body, targets: [...(t ?? [])] });
    },
  } as unknown as StreamsStore;
}

const ctl = filmstripController as any;

const clip = (seq: number, ageMs = 0) =>
  JSON.stringify({ seq, ts: Date.now() - ageMs, w: 64, h: 64, n: 1, p: 167, t0: Date.now(), data: btoa('jpeg') });

const rxReports = () => sent.filter(s => s.moduleId === 'video-filmstrip-rx').map(s => JSON.parse(s.body));
const clipsSent = () => sent.filter(s => s.moduleId === 'video-filmstrip').map(s => JSON.parse(s.body));

const workerClip = (bytes: number) => ({
  bytes: new ArrayBuffer(bytes), w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: Date.now(),
});

beforeEach(() => {
  now = 10_000;
  timers = [];
  nextTimer = 1;
  sent = [];
  targets = writable(new Set([A]));
  cadence = 'full';
  URL.createObjectURL = vi.fn(() => 'blob:fake');
  URL.revokeObjectURL = vi.fn();
  filmstripController.bind(makeFakeStore());
});

afterEach(() => {
  filmstripController.unbind();
});

describe('receiver acknowledgements', () => {
  test('a report carries the highest seq received', () => {
    filmstripController.receiveFrame(A, clip(1));
    now += 1000;
    filmstripController.receiveFrame(A, clip(2));
    expect(rxReports().map(r => r.seq)).toEqual([2]);
  });

  test('a lone clip is still acknowledged once its window ends', () => {
    filmstripController.receiveFrame(A, clip(1));
    runTimersUntil(now + 900);
    expect(rxReports()).toEqual([]);
    runTimersUntil(now + 1200);
    expect(rxReports().map(r => r.seq)).toEqual([1]);
  });

  test('a stop cancels the idle timer', () => {
    filmstripController.receiveFrame(A, clip(1));
    filmstripController.receiveFrame(A, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    runTimersUntil(now + 5000);
    expect(rxReports()).toEqual([]);
  });
});

describe('stale clips are not shown', () => {
  test('a clip that waited seconds longer than the fastest is counted and acknowledged but not shown', () => {
    const shown: unknown[] = [];
    filmstripController.subscribe(A, f => { if (f) shown.push(f); });
    filmstripController.receiveFrame(A, clip(1));
    filmstripController.receiveFrame(A, clip(2, 5000));
    expect(shown).toHaveLength(1);
    now += 1000;
    filmstripController.receiveFrame(A, clip(3));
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
    filmstripController.receiveFeedback(A, JSON.stringify({ v: 1, rxBps: 1000, delayRiseMs: 0, windowMs: 1000, seq: 0 }));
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
    cadence = 'voice-only';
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
    const wire = clipsSent().length === 1 ? sent[sent.length - 1].body.length : NaN;
    ctl._handleClipFromWorker(workerClip(5000)); // held back: never sent
    ctl._onWorkerMessage({ data: { type: 'stats', clipsPerSec: 6, kbps: 999, cycleMs: 4, reads: 30, avgGapMs: 33, maxGapMs: 36, windowMs: 1000 } });
    expect(filmstripController.getSendKbps()).toBe(Math.round((wire * 8) / 1000));
    await filmstripController.stopCapture();
    expect(filmstripController.getSendKbps()).toBeNull();
  });
});

describe('state for the stats log (2026-11-23)', () => {
  const capturing = () => {
    ctl.cameraHandle = { release: () => {}, track: {} };
  };

  test('nothing while the camera is not sending', () => {
    expect(filmstripController.getSendLogState()).toBeNull();
  });

  test('cumulative counts of clips sent, dropped, held back and paced since the capture started', () => {
    capturing();
    ctl._handleClipFromWorker(workerClip(100)); // sent
    ctl._handleClipFromWorker(workerClip(100)); // dropped: one in flight
    ctl._sendsInFlight.clear();
    ctl._handleClipFromWorker(workerClip(FILMSTRIP_INITIAL_WINDOW_BYTES * 2)); // held: window
    cadence = 'voice-only';
    ctl._handleClipFromWorker(workerClip(100)); // paced
    // A stats window ending does not reset them.
    ctl._onStatsWindow(1000);
    expect(filmstripController.getSendLogState()).toMatchObject({
      mode: 'auto', clipsSent: 1, dropped: 1, heldBack: 1, paced: 1,
    });
  });

  test('carries the worker\'s last window: what it encoded and its longest gap between frames', () => {
    capturing();
    ctl._onWorkerMessage({ data: { type: 'stats', clipsPerSec: 5.94, kbps: 200, cycleMs: 167, reads: 30, avgGapMs: 33, maxGapMs: 36.4, windowMs: 1000 } });
    expect(filmstripController.getSendLogState()).toMatchObject({ encodedClipsPerSec: 5.9, maxGapMs: 36 });
  });

  test('the worker\'s stats window prints nothing to the console', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    ctl._onWorkerMessage({ data: { type: 'stats', clipsPerSec: 6, kbps: 200, cycleMs: 167, reads: 30, avgGapMs: 33, maxGapMs: 36, windowMs: 1000 } });
    filmstripController.receiveFrame(A, clip(1));
    now += 1100;
    filmstripController.receiveFrame(A, clip(2));
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test('what is queued to a target against its ack window', () => {
    capturing();
    expect(filmstripController.getAckState(A)).toBeNull();
    ctl._handleClipFromWorker(workerClip(300));
    const state = filmstripController.getAckState(A)!;
    expect(state.unackedBytes).toBeGreaterThan(300);
    expect(state.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
    expect(state.acking).toBe(false);
  });

  test('a new capture starts the counts again', async () => {
    capturing();
    ctl._handleClipFromWorker(workerClip(100));
    await filmstripController.stopCapture();
    capturing();
    expect(filmstripController.getSendLogState()).toMatchObject({ clipsSent: 0, dropped: 0 });
  });
});
