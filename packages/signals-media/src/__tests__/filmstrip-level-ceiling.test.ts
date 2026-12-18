/**
 * `FilmstripCarrier.setLevelCeiling` (spec 2026-12-14, D7): while the
 * screen captures, Presence caps the camera carrier at a low level
 * without touching the user's rate mode. The effective maximums are the
 * smaller of the mode's and the ceiling's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilmstripCarrier } from '../filmstrip-carrier.js';
import { SendTimings } from '../send-timing.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import type { FilmstripHost } from '../types.js';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

let clock: ManualClock;
let fake: ReturnType<typeof makeFakeHost>;
let carrier: FilmstripCarrier;
let ctl: any;

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: unknown = null;
  postMessage(_m: unknown) {}
  terminate() {}
}

function makeHost(): FilmstripHost {
  return {
    ...fake.host,
    acquireVideo: async () =>
      ({ track: { getSettings: () => ({}) } as unknown as MediaStreamTrack, release: () => {} }),
    createWorker: () => new FakeWorker() as unknown as Worker,
  };
}

const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(async () => {
  clock = new ManualClock(1000);
  fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock });
  fake.setSendTimings(new SendTimings());
  carrier = new FilmstripCarrier();
  ctl = carrier;
  vi.spyOn(ctl.sampler, 'start').mockImplementation(async () => true);
  vi.spyOn(ctl.sampler, 'setPeriod').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  carrier.bind(makeHost());
  await carrier.startCapture();
});

afterEach(async () => {
  await carrier.stopCapture();
  carrier.unbind();
  vi.restoreAllMocks();
});

/**
 * Sixty seconds of clean sending: each clip's send settles in 2 ms and the
 * target reports at once, with a high received rate and no delay rise.
 */
async function driveCleanWindows(seconds = 60) {
  let seq = 0;
  for (let i = 0; i < seconds; i++) {
    const fps = Math.max(1, Math.round(carrier.getSendingRate().fps));
    for (let k = 0; k < fps; k++) {
      ctl._handleClipFromWorker({
        bytes: new ArrayBuffer(2000), w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: 0,
      });
      clock.advance(2);
      await flush();
      carrier.receiveFeedback(PEER, JSON.stringify({ v: 1, rxBps: 5e6, delayRiseMs: 0, windowMs: 1000, seq }));
      seq++;
      clock.advance(Math.round(1000 / fps) - 2);
    }
    ctl._onStatsWindow(1000);
  }
}

describe('FilmstripCarrier.setLevelCeiling', () => {
  it('auto: a ceiling caps the sent level at once and the user mode reads unchanged', () => {
    carrier.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
    expect(carrier.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
    expect(carrier.getLevelCeiling()).toEqual({ fps: 1, side: 128 });
  });

  it('fixed: the ceiling caps, and null restores the fixed level', () => {
    carrier.setRateMode({ mode: 'fixed', fps: 10, side: 256 });
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
    carrier.setLevelCeiling(null);
    expect(carrier.getSendingRate()).toEqual({ fps: 10, side: 256 });
  });

  it('auto: the rate policy never steps above the ceiling', async () => {
    carrier.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    await driveCleanWindows();
    expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
  });

  it('negative control: without a ceiling the same clean windows step the level up', async () => {
    carrier.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    carrier.setLevelCeiling(null);
    await driveCleanWindows();
    const r = carrier.getSendingRate();
    expect(r.fps * r.side).toBeGreaterThan(1 * 128);
  });

  it('a setRateMode during a ceiling writes the user mode and keeps the cap', () => {
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    carrier.setRateMode({ mode: 'fixed', fps: 6, side: 192 });
    expect(carrier.getRateMode()).toEqual({ mode: 'fixed', fps: 6, side: 192 });
    expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
  });

  it('a new capture starts under the ceiling', async () => {
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    await carrier.stopCapture();
    await carrier.startCapture();
    expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
  });

  it('unbind clears the ceiling', () => {
    carrier.setLevelCeiling({ fps: 1, side: 128 });
    carrier.unbind();
    expect(carrier.getLevelCeiling()).toBeNull();
  });
});
