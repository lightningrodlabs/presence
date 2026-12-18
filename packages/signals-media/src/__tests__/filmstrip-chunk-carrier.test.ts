/**
 * A chunked profile sends a clip as parts and the receiver assembles them
 * (spec `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * D4). Built on the pending-host pattern of `filmstrip-send-cap.test.ts`:
 * every host send stays pending until the test settles it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilmstripCarrier, FILMSTRIP_SEND_STALL_MS } from '../filmstrip-carrier.js';
import { chunkClip, FILMSTRIP_MAX_EDGE, type ClipHeader } from '../filmstrip-chunking.js';
import { FILMSTRIP_FEEDBACK_WINDOW_MS } from '../filmstrip-feedback-policy.js';
import { CAMERA_FILMSTRIP_PROFILE, type FilmstripProfile } from '../filmstrip-profile.js';
import { SendTimings } from '../send-timing.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import { SCREEN_TEST } from './profiles.js';
import type { FilmstripHost, MediaKind, PeerId, TrackHandle } from '../types.js';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

type Pending = { kind: MediaKind; body: string; resolve: () => void };

/** `chunkBytes: 100`: a 200-byte clip (268 base64 characters) is three parts. */
const CHUNKED: FilmstripProfile = { ...SCREEN_TEST, chunkBytes: 100 };

function makePendingHost(clock = new ManualClock(1000)) {
  const pending: Pending[] = [];
  const fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock });
  const timings = new SendTimings();
  fake.setSendTimings(timings);
  const host: FilmstripHost = {
    ...fake.host,
    send: (kind: MediaKind, body: string, _t: ReadonlySet<PeerId>) =>
      new Promise<void>(resolve => pending.push({ kind, body, resolve })),
  };
  return { fake, host, pending, timings, clock };
}

const flush = () => new Promise(r => setTimeout(r, 0));

describe('a chunked profile: send', () => {
  let carrier: FilmstripCarrier;
  let h: ReturnType<typeof makePendingHost>;
  const deliverClip = (bytes: number) =>
    (carrier as any)._onWorkerMessage({
      data: {
        type: 'clip',
        bytes: new Uint8Array(bytes).fill(7).buffer,
        w: 800, h: 450, n: 1, p: 1000, t0: 0, capturedAt: 0,
      },
    });
  const statsWindow = () =>
    (carrier as any)._onWorkerMessage({ data: { type: 'stats', windowMs: 1000, clipsPerSec: 1, maxGapMs: null } });
  const clips = () => h.pending.filter(p => p.kind === 'filmstrip');
  /** `getSendLogState` answers only while a camera handle is held. */
  const holdHandle = () => {
    (carrier as any).cameraHandle = { track: {}, release() {} } as unknown as TrackHandle;
  };

  function build(profile: FilmstripProfile) {
    h = makePendingHost();
    carrier = new FilmstripCarrier(profile);
    carrier.bind(h.host);
  }

  beforeEach(() => build(CHUNKED));

  afterEach(async () => {
    (carrier as any).cameraHandle = null;
    for (let i = 0; i < 10; i++) {
      h.pending.forEach(p => p.resolve());
      await flush();
    }
    carrier.unbind();
  });

  it('a frame goes out as parts, one in flight, each part timed', async () => {
    deliverClip(200);
    expect(clips()).toHaveLength(1); // part 0 only
    expect(JSON.parse(clips()[0].body).part).toBe(0);
    clips()[0].resolve();
    await flush();
    expect(clips()).toHaveLength(2);
    clips()[1].resolve();
    await flush();
    expect(clips()).toHaveLength(3);
    expect(clips().map(c => JSON.parse(c.body).seq)).toEqual([0, 0, 0]);
    expect(clips().map(c => [JSON.parse(c.body).part, JSON.parse(c.body).parts])).toEqual([[0, 3], [1, 3], [2, 3]]);
    // Two settled parts timed so far, each by its own body.
    const { filmstrip } = h.timings.drain();
    expect(filmstrip.map(s => s.bytes)).toEqual([clips()[0].body.length, clips()[1].body.length]);
    // The joined slices are the whole clip.
    const joined = clips().map(c => JSON.parse(c.body).data).join('');
    expect(atob(joined)).toHaveLength(200);
  });

  it('a chunked frame is timed with its whole size, so the targets\' maximum rate counts whole frames (2026-12-17 Moss run)', async () => {
    deliverClip(200);
    for (let i = 0; i < 3; i++) {
      clips()[i].resolve();
      await flush();
    }
    const whole = clips().reduce((sum, c) => sum + c.body.length, 0);
    const { filmstrip } = h.timings.drain();
    expect(filmstrip.map(s => s.part)).toEqual([
      { clipBytes: whole, last: false },
      { clipBytes: whole, last: false },
      { clipBytes: whole, last: true },
    ]);
    // Fixed mode at the profile's maximum level: the measured clip size
    // is the reference at that side, so the maximum rate is fps x clip.
    carrier.setRateMode({ mode: 'fixed', fps: CHUNKED.maxFps, side: CHUNKED.maxSide });
    deliverClip(200);
    for (let i = 3; i < 6; i++) {
      clips()[i].resolve();
      await flush();
    }
    statsWindow();
    expect((carrier as any)._maxBps()).toBeCloseTo(CHUNKED.maxFps * whole * 8, 0);
  });

  it('the in-flight token is held until the last part settles', async () => {
    deliverClip(200);
    for (let i = 0; i < 2; i++) {
      clips()[i].resolve();
      await flush();
    }
    expect((carrier as any)._sendsInFlight.size).toBe(1);
    clips()[2].resolve();
    await flush();
    expect((carrier as any)._sendsInFlight.size).toBe(0);
    deliverClip(200);
    expect(clips().map(c => JSON.parse(c.body).seq)).toEqual([0, 0, 0, 1]);
  });

  it('the frame is admitted once by its whole size and acknowledged by seq', async () => {
    deliverClip(200);
    // Recorded at admission, before parts 1 and 2 were sent: one ledger
    // entry carrying the three bodies' lengths summed.
    const atAdmission = carrier.getAckState(PEER)!.unackedBytes;
    expect(atAdmission).toBeGreaterThan(200);
    const ledger = (carrier as any)._targets.get(PEER).ledger;
    expect(ledger.sent).toHaveLength(1);
    expect(ledger.sent[0].seq).toBe(0);
    for (let i = 0; i < 2; i++) {
      clips()[i].resolve();
      await flush();
    }
    expect(atAdmission).toBe(clips().reduce((sum, c) => sum + c.body.length, 0));
    expect(carrier.getAckState(PEER)!.unackedBytes).toBe(atAdmission);
    // A report acknowledging seq 0 clears the whole frame.
    h.clock.advance(1000);
    carrier.receiveFeedback(PEER, JSON.stringify({ v: 1, rxBps: 8000, delayRiseMs: 0, windowMs: 1000, seq: 0 }));
    expect(carrier.getAckState(PEER)!.unackedBytes).toBe(0);
  });

  it('a sample during a multi-part send is skipped, not dropped', () => {
    holdHandle();
    deliverClip(200);
    deliverClip(200);
    expect(clips()).toHaveLength(1);
    expect((carrier as any)._droppedThisWindow).toBe(0);
    statsWindow();
    const s = carrier.getSendLogState()!;
    expect(s.skipped).toBe(1);
    expect(s.dropped).toBe(0);
    expect(s.clipsSent).toBe(1);
  });

  it('negative control: the camera profile counts the same case as a drop', () => {
    build(CAMERA_FILMSTRIP_PROFILE);
    holdHandle();
    deliverClip(200);
    deliverClip(200);
    expect(clips()).toHaveLength(1);
    expect((carrier as any)._droppedThisWindow).toBe(1);
    const s = carrier.getSendLogState()!;
    expect(s.skipped).toBe(0);
    expect(s.dropped).toBe(1);
  });

  it('while parts are pending the sampler posts no frame to the worker', () => {
    holdHandle();
    const posted: unknown[] = [];
    (carrier as any).worker = { postMessage: (m: unknown) => posted.push(m) };
    let closed = 0;
    const bitmap = { close: () => { closed++; } } as unknown as ImageBitmap;
    deliverClip(200);
    (carrier as any)._postFrameToWorker(bitmap, 0);
    expect(posted).toHaveLength(0);
    expect(closed).toBe(1);
    expect(carrier.getSendLogState()!.skipped).toBe(1);
    expect(carrier.getSendLogState()!.dropped).toBe(0);
    (carrier as any).worker = null;
  });

  it('a stalled part lets the sampler post again', () => {
    const posted: unknown[] = [];
    (carrier as any).worker = { postMessage: (m: unknown) => posted.push(m) };
    deliverClip(200);
    h.clock.advance(FILMSTRIP_SEND_STALL_MS + 1);
    (carrier as any)._postFrameToWorker({ close() {} } as unknown as ImageBitmap, 0);
    expect(posted).toHaveLength(1);
    (carrier as any).worker = null;
  });

  it('a part stalled past FILMSTRIP_SEND_STALL_MS abandons the frame and counts one drop', async () => {
    holdHandle();
    deliverClip(200);
    clips()[0].resolve();
    await flush();
    expect(clips()).toHaveLength(2);
    // Part 1 stalls; the stall is measured from part 1's start.
    h.clock.advance(FILMSTRIP_SEND_STALL_MS + 1);
    deliverClip(200);
    expect((carrier as any)._droppedThisWindow).toBe(1);
    expect(carrier.getSendLogState()!.dropped).toBe(1);
    expect(carrier.getSendLogState()!.skipped).toBe(0);
    expect(clips()).toHaveLength(3);
    expect(JSON.parse(clips()[2].body)).toMatchObject({ seq: 1, part: 0 });
    // The stalled part settles late: the abandoned frame sends nothing more.
    clips()[1].resolve();
    await flush();
    expect(clips()).toHaveLength(3);
    expect(clips().filter(c => JSON.parse(c.body).seq === 0)).toHaveLength(2);
    // The new frame carries on.
    clips()[2].resolve();
    await flush();
    expect(JSON.parse(clips()[3].body)).toMatchObject({ seq: 1, part: 1 });
  });

  it('a part not yet stalled is not abandoned', async () => {
    deliverClip(200);
    clips()[0].resolve();
    // Part 0 took almost the whole stall time; part 1 starts its own clock.
    h.clock.advance(FILMSTRIP_SEND_STALL_MS - 1);
    await flush();
    h.clock.advance(FILMSTRIP_SEND_STALL_MS - 1);
    deliverClip(200);
    expect((carrier as any)._droppedThisWindow).toBe(0);
    expect(clips()).toHaveLength(2);
  });

  it('a clip no larger than chunkBytes goes out whole', () => {
    deliverClip(75); // 100 base64 characters
    expect(clips()).toHaveLength(1);
    const body = JSON.parse(clips()[0].body);
    expect(Object.keys(body)).toEqual(['seq', 'ts', 'w', 'h', 'n', 'p', 't0', 'data']);
    expect(body.data).toHaveLength(100);
  });

  it('stopCapture abandons the parts still to send', async () => {
    deliverClip(200);
    await carrier.stopCapture();
    const before = clips().length;
    clips()[0].resolve();
    await flush();
    expect(clips().filter(c => JSON.parse(c.body).kind !== 'stop')).toHaveLength(1);
    expect(clips()).toHaveLength(before);
  });
});

describe('a chunked profile: receive', () => {
  let h: ReturnType<typeof makePendingHost>;
  let carrier: FilmstripCarrier;

  beforeEach(() => {
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:fake');
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
    h = makePendingHost();
    carrier = new FilmstripCarrier(CHUNKED);
    carrier.bind(h.host);
  });

  afterEach(() => {
    carrier.unbind();
    vi.restoreAllMocks();
  });

  const header = (seq: number): ClipHeader => ({ seq, ts: Date.now(), w: 800, h: 450, n: 1, p: 1000, t0: Date.now() });
  const jpeg = btoa(String.fromCharCode(...new Uint8Array(60).fill(0xd8)));

  it('paints only when every part arrived, and records each part in the report', () => {
    const parts = chunkClip(header(1), jpeg, 30).map(p => JSON.stringify(p));
    expect(parts).toHaveLength(3);
    const frames: unknown[] = [];
    carrier.subscribe(PEER, f => frames.push(f));
    const record = vi.spyOn(carrier as any, '_recordArrival');

    carrier.receiveFrame(PEER, parts[1]);
    carrier.receiveFrame(PEER, parts[0]);
    expect(frames).toHaveLength(0);
    expect(carrier.peerLastRecvMs.has(PEER)).toBe(false);
    carrier.receiveFrame(PEER, parts[2]);

    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ width: 800, height: 450, frameCount: 1 });
    expect(carrier.peerLastRecvMs.has(PEER)).toBe(true);
    expect(record.mock.calls.map(c => [c[1], c[3]])).toEqual([
      [parts[1].length, undefined],
      [parts[0].length, undefined],
      [parts[2].length, 1],
    ]);
    const w = (carrier as any)._rxWindows.get(PEER);
    expect(w.bytes).toBe(parts.reduce((s, p) => s + p.length, 0));
    expect(w.highestSeq).toBe(1);
  });

  it('a report acknowledges a chunked seq only once its last part arrived', () => {
    const reports = () =>
      h.pending.filter(p => p.kind === 'filmstrip-feedback').map(p => JSON.parse(p.body).seq as number);
    const partsOf = (seq: number) => chunkClip(header(seq), jpeg, 30).map(p => JSON.stringify(p));
    // Seq 1 complete: the baseline. Its window closes on the idle timer.
    for (const part of partsOf(1)) carrier.receiveFrame(PEER, part);
    h.clock.advance(FILMSTRIP_FEEDBACK_WINDOW_MS + 100);
    expect(reports()).toEqual([1]);
    // Seq 2: parts 0 and 1 only. The window that holds them reports no advance.
    const two = partsOf(2);
    carrier.receiveFrame(PEER, two[0]);
    carrier.receiveFrame(PEER, two[1]);
    h.clock.advance(FILMSTRIP_FEEDBACK_WINDOW_MS + 100);
    expect(reports()).toEqual([1, 1]);
    // The last part completes seq 2, and the next report acknowledges it.
    carrier.receiveFrame(PEER, two[2]);
    h.clock.advance(FILMSTRIP_FEEDBACK_WINDOW_MS + 100);
    expect(reports()).toEqual([1, 1, 2]);
  });

  it('a chunk with a bad part index, and a clip with w over FILMSTRIP_MAX_EDGE, are dropped before any state', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const good = chunkClip(header(1), jpeg, 30)[0];
    carrier.receiveFrame(PEER, JSON.stringify({ ...good, part: 3, parts: 3 }));
    carrier.receiveFrame(PEER, JSON.stringify({ ...header(2), w: FILMSTRIP_MAX_EDGE + 1, data: jpeg }));
    expect((carrier as any).peers.has(PEER)).toBe(false);
    expect((carrier as any)._rxWindows.has(PEER)).toBe(false);
    expect(carrier.peerLastRecvMs.has(PEER)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a chunk with only one of part/parts is dropped', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { parts: _p, ...half } = chunkClip(header(1), jpeg, 30)[0];
    carrier.receiveFrame(PEER, JSON.stringify(half));
    expect((carrier as any).peers.has(PEER)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a 0.3.0-shaped whole clip still paints (no part fields)', () => {
    const frames: unknown[] = [];
    carrier.subscribe(PEER, f => frames.push(f));
    carrier.receiveFrame(PEER, JSON.stringify({ ...header(1), data: jpeg }));
    expect(frames).toHaveLength(1);
  });

  it('_clearPeerDisplay empties the assembly; the hold reset keeps it', () => {
    carrier.receiveFrame(PEER, JSON.stringify(chunkClip(header(1), jpeg, 30)[0]));
    expect((carrier as any).peers.get(PEER).assembly.size).toBe(1);
    (carrier as any)._resetPeerReceiveState(PEER);
    expect((carrier as any).peers.get(PEER).assembly.size).toBe(1);
    (carrier as any)._clearPeerDisplay(PEER);
    expect((carrier as any).peers.get(PEER).assembly.size).toBe(0);
  });
});

/**
 * A frame whose parts take longer than the receive inactivity TTL (5 s)
 * to cross: a slow link, or a text screen far above the size estimate.
 * The TTL is a `globalThis.setTimeout`, so these run on fake timers with
 * the host clock moved alongside.
 */
describe('a frame whose parts span the inactivity TTL', () => {
  const TTL_MS = 5000;
  let carrier: FilmstripCarrier;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:fake');
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
    carrier = new FilmstripCarrier(CHUNKED);
  });

  afterEach(() => {
    carrier.unbind();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const header = (seq: number): ClipHeader => ({ seq, ts: Date.now(), w: 800, h: 450, n: 1, p: 1000, t0: Date.now() });
  const jpeg = btoa(String.fromCharCode(...new Uint8Array(60).fill(0xd8)));
  const partsOf = (seq: number) => chunkClip(header(seq), jpeg, 30).map(p => JSON.stringify(p));

  function bound(videoExpected: boolean) {
    const f = makeFakeHost({ targets: [PEER], cadence: 'full' });
    carrier.bind({ ...f.host, videoExpected: () => videoExpected });
    const seen: unknown[] = [];
    carrier.subscribe(PEER, frame => seen.push(frame));
    const wait = (ms: number) => {
      vi.advanceTimersByTime(ms);
      f.clock.advance(ms);
    };
    return { seen, wait };
  }

  for (const expected of [true, false]) {
    it(`parts 4 s apart complete the frame (videoExpected ${expected})`, () => {
      const { seen, wait } = bound(expected);
      // Every frame's three parts arrive 4 s apart: 12 s for a frame, each
      // gap under the TTL. Both frames cross equally slowly, so the second
      // is no slower than the first and the stale-display rule shows it.
      const slowly = (parts: string[]) => {
        for (const part of parts) {
          wait(4000);
          carrier.receiveFrame(PEER, part);
        }
      };
      slowly(partsOf(1));
      expect(seen).toHaveLength(1);
      slowly(partsOf(2));
      expect(seen.filter(f => f !== null)).toHaveLength(2);
      expect(seen).not.toContain(null);
    });
  }

  it('a hold that fires between two parts keeps the half-assembled frame', () => {
    const { seen, wait } = bound(true);
    for (const part of partsOf(1)) carrier.receiveFrame(PEER, part);
    const two = partsOf(2);
    carrier.receiveFrame(PEER, two[0]);
    wait(TTL_MS + 500); // the hold fires: the frame stays, the receive state resets
    expect(seen).not.toContain(null);
    carrier.receiveFrame(PEER, two[1]);
    carrier.receiveFrame(PEER, two[2]);
    expect(seen.filter(f => f !== null)).toHaveLength(2);
  });

  it('a frame is judged stale by when its first part arrived, not its last', () => {
    const { seen, wait } = bound(true);
    for (const part of partsOf(1)) carrier.receiveFrame(PEER, part);
    // Frame 2 starts arriving at once, and its parts take 3 s: shown.
    const two = partsOf(2);
    for (const part of two) {
      carrier.receiveFrame(PEER, part);
      wait(1500);
    }
    expect(seen.filter(f => f !== null)).toHaveLength(2);
    // Control: frame 3's first part arrives 3 s after its capture (a
    // queue), its parts at once: stale, not shown.
    const three = partsOf(3);
    wait(3000);
    for (const part of three) carrier.receiveFrame(PEER, part);
    expect(seen.filter(f => f !== null)).toHaveLength(2);
  });

  it('a stale part (of a frame older than the one shown) does not re-arm the TTL', () => {
    const { seen, wait } = bound(false);
    const one = partsOf(1);
    for (const part of partsOf(2)) carrier.receiveFrame(PEER, part);
    wait(TTL_MS - 1000);
    carrier.receiveFrame(PEER, one[0]);
    wait(1000);
    expect(seen[seen.length - 1]).toBeNull();
  });
});
