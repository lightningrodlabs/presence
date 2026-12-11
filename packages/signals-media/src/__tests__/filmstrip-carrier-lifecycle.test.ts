import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  FilmstripCarrier,
  FILMSTRIP_STOP_REORDER_MS,
  MAX_CLIP_FRAMES,
} from '../filmstrip-carrier.js';
import { makeFakeHost } from './fake-host.js';

/**
 * Bind/unbind symmetry and the two gates on the send site. "The receive side
 * is live once bound" (design spec decision 3) has to mean the reverse too —
 * an unbound carrier holds no per-peer state and no pending timers — and the
 * send site must honour BOTH the target set and the cadence verdict, since
 * filmstrip is the heaviest signals payload.
 *
 * Constrains: src/filmstrip-carrier.ts (`bind`/`unbind`/`isBound`,
 * `subscribe`, `_handleClipFromWorker`).
 */

const PEER = 'uhCAkPeerOne_______________________________________';
const OTHER = 'uhCAkPeerTwo_______________________________________';

function clip(seq: number, ts: number): string {
  return JSON.stringify({
    seq,
    ts,
    t0: ts,
    data: 'eA==', // 1 byte
    n: 1,
    p: 167,
    w: 64,
    h: 64,
  });
}

function stop(seq: number, ts: number): string {
  return JSON.stringify({ kind: 'stop', seq, ts });
}

/** The shape `_handleClipFromWorker` receives from the JPEG worker. */
function workerClip(bytes = [1, 2, 3]) {
  return {
    bytes: new Uint8Array(bytes).buffer,
    w: 192,
    h: 192,
    n: 1,
    p: 167,
    t0: 5_000,
    capturedAt: 5_010,
  };
}

describe('FilmstripCarrier lifecycle', () => {
  let carrier: FilmstripCarrier;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(
      () => 'blob:fake'
    );
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    carrier = new FilmstripCarrier();
  });

  afterEach(() => {
    carrier.unbind();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (globalThis as unknown as Record<string, unknown>).document;
    delete (globalThis as unknown as Record<string, unknown>).MediaStream;
    delete (globalThis as unknown as Record<string, unknown>).createImageBitmap;
  });

  it('is unbound until bind and bound after it', () => {
    const f = makeFakeHost();
    expect(carrier.isBound).toBe(false);
    carrier.bind(f.host);
    expect(carrier.isBound).toBe(true);
    carrier.unbind();
    expect(carrier.isBound).toBe(false);
  });

  it('subscribe replays the latest frame and then sees every new one', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    carrier.receiveFrame(PEER, clip(1, 0));

    const seen: (unknown | null)[] = [];
    const unsub = carrier.subscribe(PEER, frame => seen.push(frame));

    expect(seen).toHaveLength(1); // replayed
    expect(seen[0]).toMatchObject({ url: 'blob:fake', frameCount: 1, periodMs: 167 });

    carrier.receiveFrame(PEER, clip(2, 10));
    expect(seen).toHaveLength(2);

    unsub();
    carrier.receiveFrame(PEER, clip(3, 20));
    expect(seen).toHaveLength(2);
  });

  it('a subscriber on a peer that has sent nothing gets no replay', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    const seen: unknown[] = [];
    carrier.subscribe(PEER, frame => seen.push(frame));
    expect(seen).toHaveLength(0);
  });

  it('an explicit stop payload clears the display and resets the seq high-water', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    const seen: (unknown | null)[] = [];

    carrier.receiveFrame(PEER, clip(5, 0));
    carrier.subscribe(PEER, frame => seen.push(frame));
    seen.length = 0;

    carrier.receiveFrame(PEER, stop(6, 10));

    expect(seen).toEqual([null]);
    expect(carrier.getLatest(PEER)).toBeNull();
    expect(carrier.signalsVideoStats.has(PEER)).toBe(false);

    // A sender that restarts its numbering (an older build, or a rebind)
    // begins at seq 1 again; without the reset this clip would be dropped
    // as a duplicate against the old high-water. Within
    // FILMSTRIP_STOP_REORDER_MS of the stop a lower number is a clip the
    // stop overtook, so the restart is taken after it.
    f.clock.advance(FILMSTRIP_STOP_REORDER_MS);
    carrier.receiveFrame(PEER, clip(1, 20));
    expect(seen).toHaveLength(2);
    expect(carrier.getLatest(PEER)).not.toBeNull();
  });

  it('the inactivity TTL clears a display when the sender vanishes', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    const seen: (unknown | null)[] = [];
    carrier.receiveFrame(PEER, clip(1, 0));
    carrier.subscribe(PEER, frame => seen.push(frame));
    seen.length = 0;

    vi.advanceTimersByTime(5000);

    expect(seen).toEqual([null]);
    expect(carrier.getLatest(PEER)).toBeNull();
  });

  it('unbind drops every per-peer map and every pending timer', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    carrier.receiveFrame(PEER, clip(1, 0));
    carrier.receiveFrame(OTHER, clip(1, 0));
    carrier.setBufferDepth(PEER, 3);
    expect(carrier.peerLastRecvMs.size).toBe(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    carrier.unbind();

    expect(carrier.peerLastRecvMs.size).toBe(0);
    expect(carrier.peerLastSentMs.size).toBe(0);
    expect(carrier.signalsVideoStats.size).toBe(0);
    expect(carrier.getLatest(PEER)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(carrier.isBound).toBe(false);
  });

  it('the send site drops a clip when the host has no targets', () => {
    const f = makeFakeHost({ targets: [] });
    carrier.bind(f.host);

    (carrier as any)._handleClipFromWorker(workerClip());

    expect(f.sent).toHaveLength(0);
    expect(carrier.peerLastSentMs.size).toBe(0);
  });

  it('the send site drops a clip below full cadence', () => {
    const f = makeFakeHost({ targets: [PEER], cadence: 'voice-only' });
    carrier.bind(f.host);

    (carrier as any)._handleClipFromWorker(workerClip());
    expect(f.sent).toHaveLength(0);

    f.setCadence('paused');
    (carrier as any)._handleClipFromWorker(workerClip());
    expect(f.sent).toHaveLength(0);

    f.setCadence('full');
    (carrier as any)._handleClipFromWorker(workerClip());
    expect(f.sent).toHaveLength(1);
  });

  it("the send site ships a 'filmstrip' payload to the host's targets and stamps them on the host clock", async () => {
    const f = makeFakeHost({ targets: [PEER, OTHER], cadence: 'full' });
    f.clock.set(777);
    carrier.bind(f.host);

    (carrier as any)._handleClipFromWorker(workerClip([9, 9, 9, 9]));

    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].kind).toBe('filmstrip');
    expect(f.sent[0].targets).toEqual([PEER, OTHER]);

    const payload = JSON.parse(f.sent[0].payload);
    expect(payload).toMatchObject({
      seq: 0,
      ts: 5_010,
      t0: 5_000,
      w: 192,
      h: 192,
      n: 1,
      p: 167,
    });
    expect(typeof payload.data).toBe('string');

    // Local send stamps ride the HOST clock, so a host never compares two
    // timebases against peerLastRecvMs.
    expect(carrier.peerLastSentMs.get(PEER)).toBe(777);
    expect(carrier.peerLastSentMs.get(OTHER)).toBe(777);

    // seq advances per clip, once the first send has settled (one clip
    // in flight at a time).
    for (let i = 0; i < 5; i++) await Promise.resolve();
    (carrier as any)._handleClipFromWorker(workerClip());
    expect(JSON.parse(f.sent[1].payload).seq).toBe(1);
  });

  it('an unbound carrier ignores a received clip: no state, no timer', () => {
    carrier.receiveFrame(PEER, clip(1, 0));
    expect(carrier.getLatest(PEER)).toBeNull();
    expect(carrier.getLateClips(PEER)).toBeNull();
    expect((carrier as any)._rxWindows.size).toBe(0);
    expect((carrier as any)._rxIdleTimers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an unbound carrier sends nothing', () => {
    const f = makeFakeHost({ targets: [PEER], cadence: 'full' });
    (carrier as any)._handleClipFromWorker(workerClip());
    expect(f.sent).toHaveLength(0);
  });

  it('startCapture unwinds — camera released, worker terminated — when the sampler cannot start', async () => {
    // This is the one arm with no origin counterpart: Presence's
    // `_sendTrackToWorker` logged and left the camera open behind a pump that
    // would never produce a frame. Dropping the unwind must fail here.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const g = globalThis as unknown as Record<string, unknown>;
    g.MediaStream = class {
      constructor(public tracks: unknown[] = []) {}
    };
    g.createImageBitmap = () => Promise.resolve({ close: () => {} });
    // A camera that opens fine, but an element that refuses to play — the
    // real WebKit/autoplay failure mode the sampler resolves `false` on.
    g.document = {
      createElement: () => ({
        muted: false,
        playsInline: false,
        srcObject: null,
        videoWidth: 640,
        style: {},
        remove: () => {},
        play: () => Promise.reject(new Error('no autoplay')),
        pause: () => {},
      }),
    };

    const release = vi.fn();
    const track = { kind: 'video', readyState: 'live' } as unknown as MediaStreamTrack;
    const acquireCamera = vi.fn(async () => ({ track, release }));
    const worker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
    };
    const f = makeFakeHost({ targets: [PEER], cadence: 'full' });
    carrier.bind({
      ...f.host,
      acquireCamera,
      createWorker: () => worker as unknown as Worker,
    });

    expect(await carrier.startCapture()).toBe(false);

    expect(acquireCamera).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'stop' });
    // Two expected lines: the sampler's own diagnosis, then the carrier's
    // unwind. The carrier's is the one this test is about.
    expect(
      err.mock.calls.filter(c => c[0] === 'filmstrip: sampler failed to start')
    ).toHaveLength(1);

    // The camera handle was dropped, so a later attempt acquires again
    // instead of short-circuiting on a stale handle.
    expect(await carrier.startCapture()).toBe(false);
    expect(acquireCamera).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('a start stopped during its wait for the first frame does not tear down the capture started after it', async () => {
    // The window is up to FILMSTRIP_PLAY_TIMEOUT_MS on a camera that never
    // delivers a frame. Before the generation check, the stopped start's
    // failure arm called `stopCapture()` and released the SECOND capture's
    // camera and worker.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const g = globalThis as unknown as Record<string, unknown>;
    g.MediaStream = class {
      constructor(public tracks: unknown[] = []) {}
    };
    g.createImageBitmap = () => Promise.resolve({ close: () => {} });
    const plays: Array<() => void> = [];
    g.document = {
      createElement: () => ({
        muted: false,
        playsInline: false,
        srcObject: null,
        videoWidth: 640,
        style: {},
        remove: () => {},
        play: () => new Promise<void>(resolve => plays.push(resolve)),
        pause: () => {},
      }),
    };

    const releases = [vi.fn(), vi.fn()];
    const track = { kind: 'video', readyState: 'live' } as unknown as MediaStreamTrack;
    let acquired = 0;
    const acquireCamera = vi.fn(async () => ({ track, release: releases[acquired++] }));
    const workers: Array<{ terminate: ReturnType<typeof vi.fn> }> = [];
    const f = makeFakeHost({ targets: [PEER], cadence: 'full' });
    carrier.bind({
      ...f.host,
      acquireCamera,
      createWorker: () => {
        const w = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null };
        workers.push(w);
        return w as unknown as Worker;
      },
    });

    const first = carrier.startCapture();
    await vi.advanceTimersByTimeAsync(10);      // first is waiting on play()
    await carrier.stopCapture();                // camera off
    const second = carrier.startCapture();      // camera on again
    await vi.advanceTimersByTimeAsync(10);

    expect(await first).toBe(false);
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    // The second capture is untouched by the first one's failure.
    expect(releases[1]).not.toHaveBeenCalled();
    expect(workers[1].terminate).not.toHaveBeenCalled();

    plays[1]();
    expect(await second).toBe(true);
    expect(releases[1]).not.toHaveBeenCalled();
    expect(
      err.mock.calls.filter(c => c[0] === 'filmstrip: sampler failed to start')
    ).toHaveLength(0);
  });

  it('a second startCapture during the first one\'s wait gets the first one\'s answer', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const g = globalThis as unknown as Record<string, unknown>;
    g.MediaStream = class {
      constructor(public tracks: unknown[] = []) {}
    };
    g.createImageBitmap = () => Promise.resolve({ close: () => {} });
    g.document = {
      createElement: () => ({
        muted: false,
        playsInline: false,
        srcObject: null,
        videoWidth: 640,
        style: {},
        remove: () => {},
        play: () => new Promise<void>(() => {}),   // never a frame
        pause: () => {},
      }),
    };
    const release = vi.fn();
    const track = { kind: 'video', readyState: 'live' } as unknown as MediaStreamTrack;
    const acquireCamera = vi.fn(async () => ({ track, release }));
    const f = makeFakeHost({ targets: [PEER], cadence: 'full' });
    carrier.bind({
      ...f.host,
      acquireCamera,
      createWorker: () =>
        ({ postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null }) as unknown as Worker,
    });

    const first = carrier.startCapture();
    await vi.advanceTimersByTimeAsync(10);
    const second = carrier.startCapture();
    await vi.advanceTimersByTimeAsync(5000);

    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(acquireCamera).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('contains an acquireCamera REJECTION — resolves false, holds nothing, retries next time', async () => {
    // A denied permission prompt reaches the carrier as a rejection, not
    // as a resolved null. `startCapture`'s contract is a boolean; an
    // escaping rejection would skip every caller's own unwind (and, under
    // vitest, surface as an unhandled rejection).
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const acquireCamera = vi.fn(async () => {
      throw new Error('NotAllowedError: permission denied');
    });
    const worker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      onmessage: null,
      onerror: null,
    };
    const f = makeFakeHost({ targets: [PEER], cadence: 'full' });
    carrier.bind({
      ...f.host,
      acquireCamera: acquireCamera as never,
      createWorker: () => worker as unknown as Worker,
    });

    await expect(carrier.startCapture()).resolves.toBe(false);

    expect(acquireCamera).toHaveBeenCalledTimes(1);
    // Nothing downstream of acquisition ran, and nothing is held.
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect((carrier as any).cameraHandle).toBeNull();
    expect((carrier as any).worker).toBeNull();
    expect(err).toHaveBeenCalledWith(
      'filmstrip: acquireCamera failed',
      expect.any(Error)
    );

    // The failure did not latch a handle: the next attempt acquires again.
    await expect(carrier.startCapture()).resolves.toBe(false);
    expect(acquireCamera).toHaveBeenCalledTimes(2);
  });

  it('a Fixed rate mode sets the sending rate; the rate setters of 0.1.0 are gone', () => {
    carrier.setRateMode({ mode: 'fixed', fps: 3, side: 96 });
    expect(carrier.getSendingRate()).toEqual({ fps: 3, side: 96 });
    expect(carrier.getRateMode()).toEqual({ mode: 'fixed', fps: 3, side: 96 });
    for (const removed of ['setFps', 'getFps', 'setCaptureSide', 'getCaptureSide']) {
      expect((carrier as unknown as Record<string, unknown>)[removed]).toBeUndefined();
    }
  });
});

/**
 * Clip geometry is remote input that reaches `FilmstripPlayback`'s frame
 * loop untouched (`n` bounds the loop, `p` paces it), so the receive path
 * validates it before any state mutation — ruling R20, the ONE declared
 * divergence from Presence's video-filmstrip.ts receive path, and what
 * makes GUIDE.md's "a malformed payload is dropped" true.
 * Constrains: src/filmstrip-carrier.ts (`receiveFrame`, MAX_CLIP_FRAMES).
 */
const silenceWarnings = () =>
  vi.spyOn(console, 'warn').mockImplementation(() => {});

describe('FilmstripCarrier clip-geometry validation', () => {
  let carrier: FilmstripCarrier;
  let warn: ReturnType<typeof silenceWarnings>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(
      () => 'blob:fake'
    );
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    warn = silenceWarnings();
    carrier = new FilmstripCarrier();
  });

  afterEach(() => {
    carrier.unbind();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const geo = (over: Record<string, unknown>) =>
    JSON.stringify({
      seq: 1,
      ts: 0,
      t0: 0,
      data: 'eA==',
      n: 1,
      p: 167,
      w: 64,
      h: 64,
      ...over,
    });

  for (const [label, over] of [
    ['n = 0', { n: 0 }],
    ['n far above MAX_CLIP_FRAMES', { n: 100000000 }],
    ['a non-integer n', { n: 1.5 }],
    ['p = 0', { p: 0 }],
  ] as const) {
    it(`drops a clip with ${label}`, () => {
      const f = makeFakeHost();
      carrier.bind(f.host);
      const seen: unknown[] = [];
      carrier.subscribe(PEER, frame => seen.push(frame));

      carrier.receiveFrame(PEER, geo(over));

      expect(seen).toHaveLength(0);
      // Dropped before ANY state mutation: no arrival stamp, no per-peer
      // record for a sender that has only ever sent garbage.
      expect(carrier.peerLastRecvMs.has(PEER)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  }

  it('warns once per peer however many bad clips arrive', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);

    carrier.receiveFrame(PEER, geo({ seq: 1, n: 0 }));
    carrier.receiveFrame(PEER, geo({ seq: 2, n: -3 }));
    carrier.receiveFrame(PEER, geo({ seq: 3, p: -1 }));
    expect(warn).toHaveBeenCalledTimes(1);

    carrier.receiveFrame(OTHER, geo({ seq: 1, n: 0 }));
    expect(warn).toHaveBeenCalledTimes(2);

    // The warned set is receive-side state: unbind clears it.
    carrier.unbind();
    carrier.bind(f.host);
    carrier.receiveFrame(PEER, geo({ seq: 1, n: 0 }));
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('passes the boundary values n = 1 and n = MAX_CLIP_FRAMES', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    const seen: unknown[] = [];
    carrier.subscribe(PEER, frame => seen.push(frame));

    carrier.receiveFrame(PEER, geo({ seq: 1, n: 1 }));
    carrier.receiveFrame(PEER, geo({ seq: 2, n: MAX_CLIP_FRAMES }));

    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ frameCount: MAX_CLIP_FRAMES });
    expect(warn).not.toHaveBeenCalled();
  });

  it('a stop payload is never subject to clip geometry', () => {
    const f = makeFakeHost();
    carrier.bind(f.host);
    carrier.receiveFrame(PEER, clip(1, 0));
    const seen: unknown[] = [];
    carrier.subscribe(PEER, frame => seen.push(frame));

    carrier.receiveFrame(PEER, stop(2, 10));

    expect(seen[seen.length - 1]).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

/**
 * Spec `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * D7: while the host still expects video from a peer, the last frame
 * stays on screen when clips stop. The pacer of D5 sends a slow target a
 * clip only now and then, and a blank tile between two clips reads as a
 * camera that went off.
 */
describe('FilmstripCarrier holds the last frame while the host expects video', () => {
  let carrier: FilmstripCarrier;
  const TTL_MS = 5000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:fake');
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    carrier = new FilmstripCarrier();
  });

  afterEach(() => {
    carrier.unbind();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const clipOf = (seq: number) =>
    JSON.stringify({ seq, ts: Date.now(), t0: Date.now(), data: 'eA==', n: 1, p: 167, w: 64, h: 64 });

  function bound(videoExpected?: (peer: string) => boolean) {
    const f = makeFakeHost();
    carrier.bind(videoExpected ? { ...f.host, videoExpected } : f.host);
    const seen: unknown[] = [];
    carrier.subscribe(PEER, frame => seen.push(frame));
    /** Moves the timers and the host clock together. */
    const wait = (ms: number) => {
      vi.advanceTimersByTime(ms);
      f.clock.advance(ms);
    };
    return { f, seen, wait };
  }

  it('videoExpected true keeps the frame past the inactivity TTL', () => {
    const { seen, wait } = bound(() => true);
    carrier.receiveFrame(PEER, clipOf(1));
    wait(TTL_MS + 1000);
    expect(carrier.getLatest(PEER)).not.toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen).not.toContain(null);
  });

  it('videoExpected false clears the frame at the TTL', () => {
    const { seen, wait } = bound(() => false);
    carrier.receiveFrame(PEER, clipOf(1));
    wait(TTL_MS - 1);
    expect(carrier.getLatest(PEER)).not.toBeNull();
    wait(1);
    expect(carrier.getLatest(PEER)).toBeNull();
    expect(seen[seen.length - 1]).toBeNull();
  });

  it('a host without videoExpected clears the frame at the TTL', () => {
    const { seen, wait } = bound();
    carrier.receiveFrame(PEER, clipOf(1));
    wait(TTL_MS);
    expect(carrier.getLatest(PEER)).toBeNull();
    expect(seen[seen.length - 1]).toBeNull();
  });

  it('a videoExpected that throws clears the frame', () => {
    const { wait } = bound(() => {
      throw new Error('host bug');
    });
    carrier.receiveFrame(PEER, clipOf(1));
    wait(TTL_MS);
    expect(carrier.getLatest(PEER)).toBeNull();
  });

  it('under a held frame, a sender that restarted its seq at 0 is shown', () => {
    const { seen, wait } = bound(() => true);
    carrier.receiveFrame(PEER, clipOf(50));
    wait(TTL_MS + 1000);
    carrier.receiveFrame(PEER, clipOf(0));
    expect(seen).toHaveLength(2);
    expect(seen).not.toContain(null);
  });

  it('negative control: before the TTL the lower seq is a late clip and is not shown', () => {
    const { seen, wait } = bound(() => true);
    carrier.receiveFrame(PEER, clipOf(50));
    wait(TTL_MS - 1000);
    carrier.receiveFrame(PEER, clipOf(3));
    expect(seen).toHaveLength(1);
  });

  it('a held frame resets the receive state: the stats row and the report window go', () => {
    const { wait } = bound(() => true);
    carrier.receiveFrame(PEER, clipOf(1));
    wait(1100);
    carrier.receiveFrame(PEER, clipOf(2));
    expect(carrier.signalsVideoStats.has(PEER)).toBe(true);
    wait(TTL_MS);
    expect(carrier.signalsVideoStats.has(PEER)).toBe(false);
    expect((carrier as any)._rxWindows.has(PEER)).toBe(false);
    expect(carrier.getLatest(PEER)).not.toBeNull();
  });

  it('a stop payload clears a held frame at once', () => {
    const { seen, wait } = bound(() => true);
    carrier.receiveFrame(PEER, clipOf(1));
    wait(TTL_MS + 1000);
    carrier.receiveFrame(PEER, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    expect(carrier.getLatest(PEER)).toBeNull();
    expect(seen[seen.length - 1]).toBeNull();
  });

  it('shownFrameAgeMs is the age of the frame on the host clock, null after a clear', () => {
    let expected = true;
    const { wait } = bound(() => expected);
    expect(carrier.shownFrameAgeMs(PEER)).toBeNull();
    carrier.receiveFrame(PEER, clipOf(1));
    expect(carrier.shownFrameAgeMs(PEER)).toBe(0);
    wait(7000);
    expect(carrier.shownFrameAgeMs(PEER)).toBe(7000);
    carrier.receiveFrame(PEER, clipOf(2));
    expect(carrier.shownFrameAgeMs(PEER)).toBe(0);
    expected = false;
    wait(TTL_MS);
    expect(carrier.shownFrameAgeMs(PEER)).toBeNull();
  });

  it('the timer re-arms: videoExpected turning false clears within one TTL', () => {
    let expected = true;
    const { wait } = bound(() => expected);
    carrier.receiveFrame(PEER, clipOf(1));
    wait(TTL_MS * 3 + 100);
    expect(carrier.getLatest(PEER)).not.toBeNull();
    expected = false;
    wait(TTL_MS);
    expect(carrier.getLatest(PEER)).toBeNull();
  });
});
