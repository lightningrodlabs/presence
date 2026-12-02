// Copied from presence ui/src/room/modules/__tests__/filmstrip-send-cap.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
// Re-targeted: the fake StreamsStore becomes makeFakeHost with a send that stays pending until the test settles it, the module singleton becomes a FilmstripCarrier, `signalsSendTimings` becomes the host's shared SendTimings, and the cap's test seam is the carrier's own `_maxSendsInFlight`. Presence's voice-timing and SendTimings blocks live with the voice carrier and send-timing tests. The last two describe blocks are the port's own.
/**
 * The filmstrip sender keeps at most one clip in flight (spec
 * 2026-11-19, D1). Without the cap, clips queue on the conductor's one
 * ordered stream and the receiver's delay grows without limit; voice
 * waits behind them. A dropped clip consumes no seq, so a seq gap at the
 * receiver still means loss on the path.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FilmstripCarrier, FILMSTRIP_SEND_STALL_MS } from '../filmstrip-carrier.js';
import { SendTimings, SEND_TIMINGS_MAX_SAMPLES } from '../send-timing.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import type { FilmstripHost, MediaKind, PeerId } from '../types.js';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

type Pending = { kind: MediaKind; body: string; resolve: () => void };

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

const seqOf = (p: Pending) => JSON.parse(p.body).seq as number;
const flush = () => new Promise(r => setTimeout(r, 0));

describe('filmstrip send cap', () => {
  let carrier: FilmstripCarrier;
  let h: ReturnType<typeof makePendingHost>;
  const deliverClip = () =>
    (carrier as any)._onWorkerMessage({
      data: {
        type: 'clip',
        bytes: new Uint8Array([1, 2, 3]).buffer,
        w: 64, h: 48, n: 1, p: 167, t0: 0, capturedAt: 0,
      },
    });
  const clips = () => h.pending.filter(p => p.kind === 'filmstrip');

  beforeEach(() => {
    h = makePendingHost();
    carrier = new FilmstripCarrier();
    carrier.bind(h.host);
  });

  afterEach(async () => {
    h.pending.forEach(p => p.resolve());
    await flush();
    carrier.unbind();
  });

  test('a second clip while one is in flight is dropped', () => {
    deliverClip();
    deliverClip();
    expect(clips()).toHaveLength(1);
  });

  test('a dropped clip consumes no seq', async () => {
    deliverClip();
    deliverClip(); // dropped
    clips()[0].resolve();
    await flush();
    deliverClip();
    expect(clips().map(seqOf)).toEqual([0, 1]);
  });

  test('the slot frees when the send settles', async () => {
    deliverClip();
    clips()[0].resolve();
    await flush();
    deliverClip();
    expect(clips()).toHaveLength(2);
  });

  test('a stalled send is abandoned after FILMSTRIP_SEND_STALL_MS', () => {
    deliverClip();
    h.clock.advance(FILMSTRIP_SEND_STALL_MS + 1);
    deliverClip();
    expect(clips()).toHaveLength(2);
    expect((carrier as any)._droppedThisWindow).toBe(1);
  });

  test('negative control: with the cap off, both clips queue', () => {
    (carrier as any)._maxSendsInFlight = Infinity;
    deliverClip();
    deliverClip();
    expect(clips()).toHaveLength(2);
  });

  test('a settled clip send is timed', async () => {
    deliverClip();
    h.clock.advance(40);
    clips()[0].resolve();
    await flush();
    const { filmstrip } = h.timings.drain();
    expect(filmstrip).toHaveLength(1);
    expect(filmstrip[0].awaitMs).toBe(40);
    expect(filmstrip[0].bytes).toBe(clips()[0].body.length);
  });
});

describe('SendTimings', () => {
  test('records a settled send and empties on drain', async () => {
    const t = new SendTimings();
    let now = 0;
    let resolve!: () => void;
    const done = t.timeSend('voice', 120, () => now, new Promise<void>(r => (resolve = r)));
    now = 7;
    resolve();
    await done;
    expect(t.drain().voice).toEqual([{ bytes: 120, awaitMs: 7 }]);
    expect(t.drain()).toEqual({ voice: [], filmstrip: [] });
  });

  test('a rejected send is timed too', async () => {
    const t = new SendTimings();
    await t.timeSend('filmstrip', 10, () => 0, Promise.reject(new Error('x')));
    expect(t.drain().filmstrip).toHaveLength(1);
  });
});

describe('final review F3: send timings stay bounded and do not leak across captures', () => {
  test('SendTimings keeps at most SEND_TIMINGS_MAX_SAMPLES per kind', async () => {
    const t = new SendTimings();
    for (let i = 0; i < SEND_TIMINGS_MAX_SAMPLES + 50; i++) {
      await t.timeSend('voice', 1, () => 0, Promise.resolve());
    }
    expect(t.drain().voice).toHaveLength(SEND_TIMINGS_MAX_SAMPLES);
  });
});

describe('a host send that rejects', () => {
  test('frees the in-flight slot and is timed', async () => {
    const rejects: Array<(e: Error) => void> = [];
    const fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock: new ManualClock(1000) });
    const timings = new SendTimings();
    fake.setSendTimings(timings);
    const sent: string[] = [];
    const carrier = new FilmstripCarrier();
    carrier.bind({
      ...fake.host,
      send: (_k: MediaKind, body: string) => {
        sent.push(body);
        return new Promise<void>((_r, reject) => rejects.push(reject));
      },
    });
    const clip = () =>
      (carrier as any)._handleClipFromWorker({
        bytes: new Uint8Array([1, 2, 3]).buffer, w: 64, h: 48, n: 1, p: 167, t0: 0, capturedAt: 0,
      });
    clip();
    clip(); // dropped: one in flight
    expect(sent).toHaveLength(1);
    rejects[0](new Error('channel closed'));
    await flush();
    expect((carrier as any)._sendsInFlight.size).toBe(0);
    expect(timings.drain().filmstrip).toHaveLength(1);
    clip();
    expect(sent).toHaveLength(2);
    rejects.forEach(r => r(new Error('done')));
    await flush();
    carrier.unbind();
  });
});

/**
 * Review Focus 4: after `unbind`, no timer the carrier armed sends
 * anything and no callback reaches the host.
 */
describe('unbind with timers pending', () => {
  beforeEach(() => {
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:fake');
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
  });

  test('unbind with the idle window and the stall timer pending sends nothing afterwards', async () => {
    const h = makePendingHost();
    const carrier = new FilmstripCarrier();
    carrier.bind(h.host);
    // A clip from PEER opens a report window and arms its idle timer.
    carrier.receiveFrame(
      PEER,
      JSON.stringify({ seq: 1, ts: Date.now(), w: 64, h: 64, n: 1, p: 167, t0: Date.now(), data: btoa('jpeg') }),
    );
    // A clip of ours in flight holds the send slot (the stall watch).
    (carrier as any)._handleClipFromWorker({
      bytes: new Uint8Array([1, 2, 3]).buffer, w: 64, h: 48, n: 1, p: 167, t0: 0, capturedAt: 0,
    });
    expect(h.clock.pendingTimers).toBeGreaterThan(0);
    const before = h.pending.length;

    carrier.unbind();
    expect(h.clock.pendingTimers).toBe(0);
    const logs = h.fake.logs.length;

    h.clock.advance(FILMSTRIP_SEND_STALL_MS * 4);
    h.pending.forEach(p => p.resolve());
    await flush();

    // The only send after the snapshot is unbind's own stop payload.
    const after = h.pending.slice(before);
    expect(after.map(p => p.kind)).toEqual(['filmstrip']);
    expect(JSON.parse(after[0].body).kind).toBe('stop');
    expect(h.fake.logs.length).toBe(logs);
  });

  test('rebind without unbind clears the previous clock\'s timers', () => {
    const h = makePendingHost();
    const carrier = new FilmstripCarrier();
    carrier.bind(h.host);
    carrier.receiveFrame(
      PEER,
      JSON.stringify({ seq: 1, ts: Date.now(), w: 64, h: 64, n: 1, p: 167, t0: Date.now(), data: btoa('jpeg') }),
    );
    expect(h.clock.pendingTimers).toBeGreaterThan(0);
    const other = makePendingHost(new ManualClock(5000));
    carrier.bind(other.host);
    expect(h.clock.pendingTimers).toBe(0);
    h.clock.advance(10_000);
    expect(h.pending.filter(p => p.kind === 'filmstrip-feedback')).toHaveLength(0);
    carrier.unbind();
  });
});

/**
 * The worker must read the encoded buffer's length before `postMessage`
 * transfers it: a transferred buffer is detached and reads 0 bytes
 * (Presence `828bdc0`, where `bw=` always read 0.0kbps).
 */
describe('filmstrip worker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  test('the worker counts sent bytes before transfer', async () => {
    let perf = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => perf);
    const posted: any[] = [];
    const self: any = {
      postMessage: (msg: unknown, transfer?: ArrayBuffer[]) => {
        // What a real transfer does: the sender's buffer is detached.
        if (transfer && transfer.length > 0) structuredClone(transfer, { transfer });
        posted.push(msg);
      },
    };
    vi.stubGlobal('self', self);
    // The worker reaches it as `self.OffscreenCanvas`.
    self.OffscreenCanvas =
      class {
        constructor(public width: number, public height: number) {}
        getContext() {
          return { drawImage() {} };
        }
        async convertToBlob() {
          return new Blob([new Uint8Array(500)]);
        }
      };
    await import('../filmstrip-worker.js');
    const frame = () => ({
      data: {
        type: 'frame',
        bitmap: { width: 640, height: 480, close() {} },
        t0: 1,
        capturePeriodMs: 167,
        captureSide: 192,
      },
    });
    self.onmessage(frame());
    await flush();
    perf = 1000;
    self.onmessage(frame());
    await flush();

    const clipsOut = posted.filter(m => m.type === 'clip');
    expect(clipsOut).toHaveLength(2);
    expect((clipsOut[0].bytes as ArrayBuffer).byteLength).toBe(0); // detached
    const stats = posted.find(m => m.type === 'stats');
    expect(stats).toBeDefined();
    expect(stats.kbps).toBeCloseTo((2 * 500 * 8) / 1000);
    expect(stats.windowMs).toBe(1000);
  });
});
