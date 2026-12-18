/**
 * A host clip source (native capture) feeds the carrier's clip path with no
 * track, sampler or worker.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FilmstripCarrier } from '../filmstrip-carrier.js';
import { FILMSTRIP_MAX_EDGE } from '../filmstrip-chunking.js';
import { FILMSTRIP_PLAY_TIMEOUT_MS } from '../filmstrip-sampler.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import type { ClipSource, ClipSourceSpec, FilmstripHost, SourceClip } from '../types.js';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

class FakeSource implements ClipSource {
  specs: ClipSourceSpec[] = [];
  rates: Array<[number, number]> = [];
  stops = 0;
  onClip: ((c: SourceClip) => void) | null = null;
  constructor(private startOk = true, private clipAtMs: number | null = null, private clock?: ManualClock) {}
  async start(spec: ClipSourceSpec, onClip: (c: SourceClip) => void) {
    this.specs.push(spec);
    this.onClip = onClip;
    if (this.clipAtMs !== null && this.clock) {
      this.clock.setTimeout(() => onClip(clip(100)), this.clipAtMs);
    }
    return this.startOk;
  }
  setRate(periodMs: number, side: number) {
    this.rates.push([periodMs, side]);
  }
  stop() {
    this.stops++;
  }
}

const clip = (bytes: number, w = 640, h = 360): SourceClip => ({
  bytes: new Uint8Array(bytes).fill(7).buffer,
  w,
  h,
});

function setup(source: ClipSource | null) {
  const clock = new ManualClock(5000);
  const fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock });
  let acquired = 0;
  const host: FilmstripHost = {
    ...fake.host,
    acquireVideo: async () => {
      acquired++;
      throw new Error('acquireVideo must not be called');
    },
    acquireClipSource: async () => source,
  };
  const carrier = new FilmstripCarrier();
  carrier.bind(host);
  return { clock, fake, host, carrier, acquired: () => acquired };
}

const flush = () => new Promise(r => setTimeout(r, 0));
const clipsSent = (f: ReturnType<typeof makeFakeHost>) => f.sent.filter(s => s.kind === 'filmstrip');

describe('FilmstripCarrier with a clip source', () => {
  let carrier: FilmstripCarrier | null = null;
  afterEach(() => {
    carrier?.unbind();
    carrier = null;
  });

  async function started(source = new FakeSource()) {
    const s = setup(source);
    carrier = s.carrier;
    const p = s.carrier.startCapture();
    await flush();
    source.onClip!(clip(100));
    expect(await p).toBe(true);
    return { ...s, source };
  }

  it('uses the clip source and never acquires a track', async () => {
    const s = await started();
    expect(s.source.specs).toHaveLength(1);
    expect(s.source.specs[0]).toMatchObject({ periodMs: expect.any(Number), side: expect.any(Number) });
    expect(s.acquired()).toBe(0);
  });

  it('a clip takes the worker clip path', async () => {
    const s = await started();
    s.clock.advance(300);
    await flush();
    const sent = clipsSent(s.fake);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(sent[sent.length - 1].payload);
    const now = s.clock.now();
    expect(body.n).toBe(1);
    expect(body.w).toBe(640);
    expect(body.p).toBe(s.source.specs[0].periodMs);
    expect(body.t0).toBe(5000);
    expect(body.ts).toBe(5000);
    s.source.onClip!(clip(100));
    await flush();
    const last = JSON.parse(clipsSent(s.fake).pop()!.payload);
    expect(last.t0).toBe(now);
    expect(last.ts).toBe(now);
  });

  it('a rate change reaches the source', async () => {
    const s = await started();
    s.carrier.setRateMode({ mode: 'fixed', fps: 2, side: 800 } as any);
    expect(s.source.rates.length).toBeGreaterThan(0);
    expect(s.source.rates[s.source.rates.length - 1]).toEqual([500, 800]);
  });

  it('a clip with an edge above FILMSTRIP_MAX_EDGE, an odd edge or a zero edge is dropped and counted as skipped', async () => {
    const s = await started();
    const before = s.carrier.getSendLogState()!.skipped;
    const sentBefore = clipsSent(s.fake).length;
    s.source.onClip!(clip(100, FILMSTRIP_MAX_EDGE + 1, 360));
    s.source.onClip!(clip(100, 641, 360));
    s.source.onClip!(clip(100, 0, 360));
    s.source.onClip!(clip(100, 640, 0));
    await flush();
    expect(s.carrier.getSendLogState()!.skipped).toBe(before + 4);
    expect(clipsSent(s.fake).length).toBe(sentBefore);
  });

  it('a clip that arrives while a chunked frame is going out is dropped and counted as skipped', async () => {
    const s = await started();
    (s.carrier as any)._chunkedToken = 99;
    (s.carrier as any)._sendsInFlight.set(99, s.clock.now());
    const before = s.carrier.getSendLogState()!.skipped;
    s.source.onClip!(clip(100));
    expect(s.carrier.getSendLogState()!.skipped).toBe(before + 1);
  });

  it('the stats window runs on the host clock', async () => {
    const s = await started();
    let windows = 0;
    const orig = (s.carrier as any)._onStatsWindow.bind(s.carrier);
    (s.carrier as any)._onStatsWindow = (ms: number) => {
      windows++;
      expect(ms).toBe(1000);
      orig(ms);
    };
    s.clock.advance(999);
    expect(windows).toBe(0);
    s.clock.advance(1);
    expect(windows).toBe(1);
    s.clock.advance(3000);
    expect(windows).toBe(4);
    await s.carrier.stopCapture();
    s.clock.advance(5000);
    expect(windows).toBe(4);
  });

  it('stopCapture calls stop on the source once', async () => {
    const s = await started();
    await s.carrier.stopCapture();
    await s.carrier.stopCapture();
    expect(s.source.stops).toBe(1);
  });

  it('no contentHint is written', async () => {
    const s = await started();
    // acquireVideo throws if called; reaching here with a live capture is the proof.
    expect(s.acquired()).toBe(0);
    expect(s.carrier.getSendLogState()).not.toBeNull();
  });

  it('a source that delivers no clip makes startCapture resolve false after the play timeout, and stop was called', async () => {
    const source = new FakeSource();
    const s = setup(source);
    carrier = s.carrier;
    const p = s.carrier.startCapture();
    await flush();
    let done = false;
    p.then(() => { done = true; });
    s.clock.advance(FILMSTRIP_PLAY_TIMEOUT_MS - 1);
    await flush();
    expect(done).toBe(false);
    s.clock.advance(1);
    expect(await p).toBe(false);
    expect(source.stops).toBe(1);
  });

  it('a start() that never settles resolves false at the timeout', async () => {
    const source = new FakeSource();
    source.start = () => new Promise<boolean>(() => {});
    const s = setup(source);
    carrier = s.carrier;
    const p = s.carrier.startCapture();
    await flush();
    s.clock.advance(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(await p).toBe(false);
    expect(source.stops).toBe(1);
  });

  it('a start() that throws synchronously resolves false at once, timer cleared, stop called once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const source = new FakeSource();
    source.start = () => {
      throw new Error('sync throw');
    };
    const s = setup(source);
    carrier = s.carrier;
    const before = s.clock.pendingTimers;
    const p = s.carrier.startCapture();
    let result: boolean | 'rejected' | undefined;
    p.then(r => { result = r; }, () => { result = 'rejected'; });
    await flush();
    await flush();
    expect(result).toBe(false);
    expect(s.clock.pendingTimers).toBe(before);
    expect(source.stops).toBe(1);
  });

  it('stopCapture before the first clip resolves false at once and clears the timer', async () => {
    const source = new FakeSource();
    const s = setup(source);
    carrier = s.carrier;
    const before = s.clock.pendingTimers;
    const p = s.carrier.startCapture();
    await flush();
    expect(s.clock.pendingTimers).toBeGreaterThan(before);
    await s.carrier.stopCapture();
    expect(await p).toBe(false);
    expect(s.clock.pendingTimers).toBe(before);
    expect(source.stops).toBe(1);
    source.onClip!(clip(100));
    await flush();
    expect(clipsSent(s.fake)).toHaveLength(0);
  });

  it('a late clip of a superseded start is ignored when the same source object restarts', async () => {
    const source = new FakeSource();
    const s = setup(source);
    carrier = s.carrier;
    const p1 = s.carrier.startCapture();
    await flush();
    const firstOnClip = source.onClip!;
    firstOnClip(clip(100));
    expect(await p1).toBe(true);
    await s.carrier.stopCapture();
    const p2 = s.carrier.startCapture();
    await flush();
    const sentBefore = clipsSent(s.fake).length;
    firstOnClip(clip(100)); // superseded start: ignored
    await flush();
    expect(clipsSent(s.fake).length).toBe(sentBefore);
    let done = false;
    p2.then(() => { done = true; });
    await flush();
    expect(done).toBe(false);
    source.onClip!(clip(100));
    expect(await p2).toBe(true);
  });

  it('negative control: the same source delivering a clip at 100 ms resolves true', async () => {
    const clock = new ManualClock(5000);
    const source = new FakeSource(true, 100, clock);
    const fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock });
    const host: FilmstripHost = { ...fake.host, acquireClipSource: async () => source };
    const c = new FilmstripCarrier();
    carrier = c;
    c.bind(host);
    const p = c.startCapture();
    await flush();
    clock.advance(100);
    expect(await p).toBe(true);
    expect(source.stops).toBe(0);
  });

  it('a null clip source falls back to acquireVideo', async () => {
    const s = setup(null);
    carrier = s.carrier;
    s.carrier.startCapture().catch(() => {});
    await flush();
    expect(s.acquired()).toBe(1);
  });
});
