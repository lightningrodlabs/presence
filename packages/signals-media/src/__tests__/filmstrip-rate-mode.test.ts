// Copied from presence ui/src/room/modules/__tests__/filmstrip-rate-mode.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
// Re-targeted: the fake StreamsStore becomes makeFakeHost (sends pending until settled), the module singleton becomes a FilmstripCarrier, `signalsSendTimings` becomes the host's shared SendTimings. The package samples on a timer (`FilmstripSampler`) and sends the capture side with every frame, so Presence's `start`/`setFps`/`setCaptureSide` worker messages become the sampler's start period, its `setPeriod` calls, and the side on the next frame message. The last two describe blocks are the port's own.
/**
 * Auto and Fixed rate modes (spec 2026-11-19, D2 and D4). Auto is the
 * default: the policy moves fps and size within the user's maximums on
 * every stats window. Fixed pins both; the one-in-flight cap still holds.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FilmstripCarrier } from '../filmstrip-carrier.js';
import { SendTimings } from '../send-timing.js';
import { FILMSTRIP_START } from '../filmstrip-rate-policy.js';
import { FILMSTRIP_START_BPS } from '../filmstrip-target-link.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import type { FilmstripHost } from '../types.js';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

let posted: any[];
let pending: Array<() => void>;
let clock: ManualClock;
let fake: ReturnType<typeof makeFakeHost>;
let timings: SendTimings | undefined;
let carrier: FilmstripCarrier;
let ctl: any;
/** Periods the sampler was started at, then re-armed to, in order. */
let periods: number[];

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: unknown = null;
  postMessage(m: unknown) { posted.push(m); }
  terminate() {}
}

function makeHost(): FilmstripHost {
  return {
    ...fake.host,
    acquireCamera: async () =>
      ({ track: { getSettings: () => ({}) } as unknown as MediaStreamTrack, release: () => {} }),
    createWorker: () => new FakeWorker() as unknown as Worker,
    send: () => new Promise<void>(r => pending.push(r)),
  };
}

function stats(windowMs = 1000) {
  ctl._onWorkerMessage({
    data: {
      type: 'stats', clipsPerSec: 6, kbps: 300, cycleMs: 5,
      maxGapMs: 36, windowMs,
    },
  });
}

function clip(bytes = 100) {
  ctl._onWorkerMessage({
    data: {
      type: 'clip', bytes: new Uint8Array(bytes).buffer,
      w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: 0,
    },
  });
}

const fpsOf = (periodMs?: number) => (periodMs ? Math.round(1000 / periodMs) : undefined);
const lastPeriod = () => periods[periods.length - 1];
/** The side the worker gets with the next sampled frame. */
function nextFrameSide(): number {
  const before = posted.length;
  ctl._postFrameToWorker({ close() {} } as unknown as ImageBitmap, 0);
  const m = posted[before];
  return m.captureSide;
}
const flush = () => new Promise(r => setTimeout(r, 0));

async function startCarrier(opts: { sharedTimings: boolean }) {
  posted = [];
  pending = [];
  periods = [];
  clock = new ManualClock(1000);
  fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock });
  timings = opts.sharedTimings ? new SendTimings() : undefined;
  fake.setSendTimings(timings);
  carrier = new FilmstripCarrier();
  ctl = carrier;
  vi.spyOn(ctl.sampler, 'start').mockImplementation(async (...args: unknown[]) => {
    periods.push(args[1] as number);
    return true;
  });
  vi.spyOn(ctl.sampler, 'setPeriod').mockImplementation((ms: unknown) => {
    periods.push(ms as number);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  carrier.bind(makeHost());
  carrier.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
  await carrier.startCapture();
}

afterEach(async () => {
  pending.forEach(r => r());
  await flush();
  await carrier.stopCapture();
  carrier.unbind();
  vi.restoreAllMocks();
});

describe('filmstrip rate modes', () => {
  beforeEach(async () => {
    await startCarrier({ sharedTimings: true });
  });
  const logs = () => fake.logs;
  const shared = () => timings!;

  test('the default is Auto with max 15 fps and 384 px, starting at 6 fps and 192 px', () => {
    const fresh = new FilmstripCarrier();
    expect(fresh.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
    expect(carrier.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
    expect(fpsOf(periods[0])).toBe(6);
    expect(nextFrameSide()).toBe(192);
    expect(carrier.getSendingRate()).toEqual({ fps: 6, side: 192 });
  });

  test('a congested window steps the worker down', () => {
    clip();
    clip(); // dropped by the cap
    stats();
    const r = carrier.getSendingRate();
    expect(r.fps * r.side).toBeLessThan(6 * 192);
    // What the sampler and the worker now run at is what the policy chose.
    expect(fpsOf(lastPeriod())).toBe(r.fps);
    expect(nextFrameSide()).toBe(r.side);
  });

  test('a rate change logs one FilmstripRateChange line; a hold logs nothing', () => {
    clip();
    clip();
    stats();
    const changes = logs().filter(l => l.startsWith('FilmstripRateChange'));
    expect(changes).toHaveLength(1);
    for (const field of ['from=', 'to=', 'reason=', 'perSendMs=', 'capacityBps=', 'busyFraction=', 'dropped=']) {
      expect(changes[0]).toContain(field);
    }
    logs().length = 0;
    stats(); // no sends: hold
    expect(logs().filter(l => l.startsWith('FilmstripRateChange'))).toHaveLength(0);
  });

  test('Fixed mode posts the fixed values and the policy does not move them', () => {
    carrier.setRateMode({ mode: 'fixed', fps: 12, side: 320 });
    expect(fpsOf(lastPeriod())).toBe(12);
    expect(nextFrameSide()).toBe(320);
    periods = [];
    clip();
    clip(); // still dropped by the cap
    stats();
    expect(periods).toEqual([]);
    expect(carrier.getSendingRate()).toEqual({ fps: 12, side: 320 });
    expect(pending).toHaveLength(1);
  });

  test('lowering the Auto max applies at once', () => {
    carrier.setRateMode({ mode: 'fixed', fps: 12, side: 256 });
    carrier.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
    periods = [];
    carrier.setRateMode({ mode: 'auto', maxFps: 4, maxSide: 160 });
    const r = carrier.getSendingRate();
    expect(r.fps).toBeLessThanOrEqual(4);
    expect(r.side).toBeLessThanOrEqual(160);
    expect(periods).toHaveLength(1);
    expect(fpsOf(lastPeriod())).toBe(r.fps);
    expect(nextFrameSide()).toBe(r.side);
  });

  test('a new capture starts at the start point, with every target in search', async () => {
    ctl._rateState = { ...ctl._rateState, fps: 12, side: 256 };
    ctl._applyRate(12, 256);
    clip();
    expect(carrier.getSendingRate()).toEqual({ fps: 12, side: 256 });
    expect(carrier.getAckState(PEER)).not.toBeNull();
    await carrier.stopCapture();
    periods = [];
    await carrier.startCapture();
    expect(fpsOf(periods[periods.length - 1])).toBe(6);
    expect(nextFrameSide()).toBe(192);
    expect(carrier.getAckState(PEER)).toBeNull();
  });

  test('voice send timings reach the policy: a slow voice send steps video down', async () => {
    clip();
    pending.shift()!();
    let release!: () => void;
    const voiceSend = shared().timeSend(
      'voice', 300, () => clock.now(), new Promise<void>(r => (release = r)),
    );
    clock.advance(121);
    release();
    await voiceSend;
    await Promise.resolve();
    stats();
    expect(logs().some(l => l.includes('reason=congested-voice'))).toBe(true);
  });

  test('final review F3: voice timings from before a capture do not reach its first window', async () => {
    await carrier.stopCapture();
    let release!: () => void;
    const stale = shared().timeSend('voice', 300, () => clock.now(), new Promise<void>(r => (release = r)));
    clock.advance(500); // a slow voice send while video is off
    release();
    await stale;
    await carrier.startCapture();
    clip();
    pending.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    stats();
    expect(logs().some(l => l.includes('reason=congested-voice'))).toBe(false);
  });

  // Review Focus 1, at the carrier.
  test('a host that never routes filmstrip-feedback gets one clip per FILMSTRIP_ACK_STALL_MS', async () => {
    // Fast, clean sends for a long run, and no receiver ever reports.
    // The clips are the size of real 192 px clips.
    let wireBytes = 0;
    for (let i = 0; i < 60; i++) {
      const fps = carrier.getSendingRate().fps;
      for (let k = 0; k < fps; k++) {
        const before = ctl._sentBytesThisWindow;
        clip(4700);
        wireBytes += ctl._sentBytesThisWindow - before;
        clock.advance(2);
        pending.shift()?.();
        await Promise.resolve();
        await Promise.resolve();
        clock.advance(Math.round(1000 / fps) - 2);
      }
      stats();
    }
    expect(carrier.getAckState(PEER)).toMatchObject({ phase: 'search', allowedBps: FILMSTRIP_START_BPS, acking: false });
    // One clip in flight until a report comes, and each is given up after
    // 10 s: about 6 clips in the 60 s, where the start rate (38400 bytes
    // per second) was sent after the first 10 s until 2026-12-09.
    expect(wireBytes).toBeGreaterThan(0);
    expect(wireBytes).toBeLessThan(2 * 38_400);
    expect(carrier.getSendingRate().side).toBe(FILMSTRIP_START.side);
  });
});

/** Review Focus 5: a host that shares no `SendTimings`. */
describe('without host send timings', () => {
  beforeEach(async () => {
    await startCarrier({ sharedTimings: false });
  });

  test('no host sendTimings: the rate policy runs on the carrier\'s own samples', async () => {
    expect(fake.host.sendTimings).toBeUndefined();
    // A clip send that takes far longer than the clip delay budget.
    clip();
    clock.advance(800);
    pending.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    stats();
    const r = carrier.getSendingRate();
    expect(r.fps * r.side).toBeLessThan(6 * 192);
    expect(fake.logs.some(l => l.startsWith('FilmstripRateChange'))).toBe(true);
    // The window drained the carrier's own store.
    expect(ctl._ownTimings.drain()).toEqual({ voice: [], filmstrip: [] });
  });
});
