/**
 * @vitest-environment jsdom
 *
 * Auto and Fixed rate modes (spec 2026-11-19, D2 and D4). Auto is the
 * default: the policy moves fps and size within the user's maximums on
 * every stats window. Fixed pins both; the one-in-flight cap still holds.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readable } from 'svelte/store';
import { filmstripController } from '../video-filmstrip';
import { signalsSendTimings } from '../send-timing';
import type { StreamsStore } from '../../../streams-store';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

type Posted = { type: string; capturePeriodMs?: number; captureSide?: number };

let posted: Posted[];
let logs: string[];
let pending: Array<() => void>;
let now: number;

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: unknown = null;
  postMessage(m: Posted) { posted.push(m); }
  terminate() {}
}

function makeFakeStore(): StreamsStore {
  return {
    logger: { logCustomMessage: (m: string) => logs.push(m) },
    clock: { now: () => now },
    _signalsTargets: readable(new Set([PEER])),
    signalsCadence: () => ({ mode: 'full' }),
    cameraSource: {
      acquire: async () => ({ track: { getSettings: () => ({}) }, release: () => {} }),
    },
    sendModuleData: () => new Promise<void>(r => pending.push(r)),
  } as unknown as StreamsStore;
}

const ctl = filmstripController as any;

function stats(windowMs = 1000) {
  ctl._onWorkerMessage({
    data: {
      type: 'stats', clipsPerSec: 6, kbps: 300, cycleMs: 5, reads: 30,
      avgGapMs: 33, maxGapMs: 36, windowMs,
    },
  });
}

function clip() {
  ctl._onWorkerMessage({
    data: {
      type: 'clip', bytes: new Uint8Array(100).buffer,
      w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: 0,
    },
  });
}

const lastSet = (type: string) => [...posted].reverse().find(m => m.type === type);
const fpsOf = (m?: Posted) => (m?.capturePeriodMs ? Math.round(1000 / m.capturePeriodMs) : undefined);

beforeEach(async () => {
  posted = [];
  logs = [];
  pending = [];
  now = 1000;
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('MediaStreamTrackProcessor', class { readable = {}; });
  signalsSendTimings.drain();
  filmstripController.bind(makeFakeStore());
  filmstripController.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
  await filmstripController.startCapture();
});

afterEach(async () => {
  pending.forEach(r => r());
  await filmstripController.stopCapture();
  filmstripController.unbind();
  vi.unstubAllGlobals();
});

describe('filmstrip rate modes', () => {
  test('the default is Auto with max 15 fps and 384 px, starting at 6 fps and 192 px', () => {
    expect(filmstripController.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
    const start = posted.find(m => m.type === 'start')!;
    expect(fpsOf(start)).toBe(6);
    expect(start.captureSide).toBe(192);
    expect(filmstripController.getSendingRate()).toEqual({ fps: 6, side: 192 });
  });

  test('a congested window steps the worker down', () => {
    clip();
    clip(); // dropped by the cap
    stats();
    const r = filmstripController.getSendingRate();
    expect(r.fps * r.side).toBeLessThan(6 * 192);
    expect(fpsOf(lastSet('setFps')) ?? lastSet('setCaptureSide')?.captureSide).toBeDefined();
  });

  test('a rate change logs one FilmstripRateChange line; a hold logs nothing', () => {
    clip();
    clip();
    stats();
    const changes = logs.filter(l => l.startsWith('FilmstripRateChange'));
    expect(changes).toHaveLength(1);
    for (const field of ['from=', 'to=', 'reason=', 'perSendMs=', 'capacityBps=', 'busyFraction=', 'dropped=']) {
      expect(changes[0]).toContain(field);
    }
    logs = [];
    stats(); // no sends: hold
    expect(logs.filter(l => l.startsWith('FilmstripRateChange'))).toHaveLength(0);
  });

  test('Fixed mode posts the fixed values and the policy does not move them', () => {
    filmstripController.setRateMode({ mode: 'fixed', fps: 12, side: 320 });
    expect(fpsOf(lastSet('setFps'))).toBe(12);
    expect(lastSet('setCaptureSide')?.captureSide).toBe(320);
    posted = [];
    clip();
    clip(); // still dropped by the cap
    stats();
    expect(posted).toEqual([]);
    expect(filmstripController.getSendingRate()).toEqual({ fps: 12, side: 320 });
    expect(pending).toHaveLength(1);
  });

  test('lowering the Auto max applies at once', () => {
    filmstripController.setRateMode({ mode: 'fixed', fps: 12, side: 256 });
    filmstripController.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
    posted = [];
    filmstripController.setRateMode({ mode: 'auto', maxFps: 4, maxSide: 160 });
    const r = filmstripController.getSendingRate();
    expect(r.fps).toBeLessThanOrEqual(4);
    expect(r.side).toBeLessThanOrEqual(160);
    expect(posted.map(m => m.type).sort()).toEqual(['setCaptureSide', 'setFps']);
  });

  test('a new capture starts at the start point', async () => {
    // Three clean windows of one fast clip each, with the receiver
    // reporting full rate and no delay rise, probe the size up.
    for (let i = 0; i < 3; i++) {
      filmstripController.receiveFeedback(
        PEER,
        JSON.stringify({ v: 1, rxBps: 1e9, delayRiseMs: 0, windowMs: 1000 }),
      );
      clip();
      pending.shift()!();
      await Promise.resolve();
      await Promise.resolve();
      stats();
    }
    expect(filmstripController.getSendingRate().side).toBe(256);
    await filmstripController.stopCapture();
    posted = [];
    await filmstripController.startCapture();
    const start = posted.find(m => m.type === 'start')!;
    expect(fpsOf(start)).toBe(6);
    expect(start.captureSide).toBe(192);
  });

  test('voice send timings reach the policy: a slow voice send steps video down', async () => {
    clip();
    pending.shift()!();
    let release!: () => void;
    const voiceSend = signalsSendTimings.timeSend(
      'voice', 300, () => now, new Promise<void>(r => (release = r)),
    );
    now += 121;
    release();
    await voiceSend;
    await Promise.resolve();
    stats();
    expect(logs.some(l => l.includes('reason=congested-voice'))).toBe(true);
  });

  test('final review F3: voice timings from before a capture do not reach its first window', async () => {
    await filmstripController.stopCapture();
    const stale = signalsSendTimings.timeSend('voice', 300, () => now, new Promise<void>(r => setTimeout(r, 0)));
    now += 500; // a slow voice send while video is off
    await stale;
    await filmstripController.startCapture();
    clip();
    pending.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    stats();
    expect(logs.some(l => l.includes('reason=congested-voice'))).toBe(false);
  });
});
