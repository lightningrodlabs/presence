/**
 * A `FilmstripCarrier` built with a profile (spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * D1): the sampler period, the frame message's side, geometry and JPEG
 * quality, the track's `contentHint`, the rate mode's ladders and the
 * targets' start rate all come from the profile. The negative control
 * holds the default carrier to the camera's 0.3.0 values.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FilmstripCarrier } from '../filmstrip-carrier.js';
import { CAMERA_FILMSTRIP_PROFILE, type FilmstripProfile } from '../filmstrip-profile.js';
import { FILMSTRIP_START_BPS, targetLinkParamsFor } from '../filmstrip-target-link.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import { SCREEN_TEST } from './profiles.js';
import type { FilmstripHost } from '../types.js';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

let posted: any[];
let pending: Array<() => void>;
let carrier: FilmstripCarrier;
let ctl: any;
/** Periods the sampler was started at, then re-armed to, in order. */
let periods: number[];
/** The sampler's frame callback, as `startCapture` handed it over. */
let onFrame: ((bitmap: ImageBitmap, t0: number) => void) | null;
let track: { contentHint?: string; getSettings: () => object };

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: unknown = null;
  postMessage(m: unknown) { posted.push(m); }
  terminate() {}
}

function makeHost(fake: ReturnType<typeof makeFakeHost>): FilmstripHost {
  return {
    ...fake.host,
    acquireCamera: async () =>
      ({ track: track as unknown as MediaStreamTrack, release: () => {} }),
    createWorker: () => new FakeWorker() as unknown as Worker,
    send: () => new Promise<void>(r => pending.push(r)),
  };
}

/** A carrier, bound and spied, not capturing. */
function build(profile?: FilmstripProfile): FilmstripCarrier {
  posted = [];
  pending = [];
  periods = [];
  onFrame = null;
  track = { getSettings: () => ({}) };
  const fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock: new ManualClock(1000) });
  carrier = profile ? new FilmstripCarrier(profile) : new FilmstripCarrier();
  ctl = carrier;
  vi.spyOn(ctl.sampler, 'start').mockImplementation(async (...args: unknown[]) => {
    periods.push(args[1] as number);
    onFrame = args[2] as typeof onFrame;
    return true;
  });
  vi.spyOn(ctl.sampler, 'setPeriod').mockImplementation((ms: unknown) => {
    periods.push(ms as number);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  carrier.bind(makeHost(fake));
  return carrier;
}

/** One sampled frame through the carrier; the frame message it posted. */
function sampleFrame(): any {
  const before = posted.length;
  onFrame!({ close() {} } as unknown as ImageBitmap, 0);
  return posted[before];
}

function clip(bytes = 100) {
  ctl._onWorkerMessage({
    data: {
      type: 'clip', bytes: new Uint8Array(bytes).buffer,
      w: 64, h: 64, n: 1, p: 1000, t0: 0, capturedAt: 0,
    },
  });
}

const flush = () => new Promise(r => setTimeout(r, 0));

afterEach(async () => {
  pending.forEach(r => r());
  await flush();
  await carrier.stopCapture();
  carrier.unbind();
  vi.restoreAllMocks();
});

describe('a carrier built with the screen profile', () => {
  it('starts the sampler at a 1000 ms period and sends side 800 with geometry fit and quality 0.6', async () => {
    build(SCREEN_TEST);
    expect(await carrier.startCapture()).toBe(true);
    expect(periods[0]).toBe(1000);
    expect(sampleFrame()).toMatchObject({ captureSide: 800, geometry: 'fit', jpegQuality: 0.6 });
  });

  it('marks the track contentHint detail', async () => {
    build(SCREEN_TEST);
    await carrier.startCapture();
    expect(track.contentHint).toBe('detail');
  });

  it('defaults its rate mode to the profile maximums', () => {
    build(SCREEN_TEST);
    expect(carrier.getRateMode()).toEqual({ mode: 'auto', maxFps: 5, maxSide: 1280 });
  });

  it('setRateMode auto below the lowest step falls back to the ladder floor, 0.5 fps', () => {
    build(SCREEN_TEST);
    carrier.setRateMode({ mode: 'auto', maxFps: 0.25, maxSide: 1280 });
    expect(carrier.getSendingRate().fps).toBe(0.5);
    expect(periods[periods.length - 1]).toBe(2000);
  });

  it('fixed 0.5 fps is a 2000 ms period', () => {
    build(SCREEN_TEST);
    carrier.setRateMode({ mode: 'fixed', fps: 0.5, side: 960 });
    expect(ctl.sampler.setPeriod).toHaveBeenLastCalledWith(2000);
    expect(carrier.getSendingRate()).toEqual({ fps: 0.5, side: 960 });
  });

  it('new targets start at the screen start rate', async () => {
    build(SCREEN_TEST);
    await carrier.startCapture();
    clip();
    expect(carrier.getAckState(PEER)!.allowedBps).toBe(targetLinkParamsFor(SCREEN_TEST).startBps);
    expect(targetLinkParamsFor(SCREEN_TEST).startBps).not.toBe(FILMSTRIP_START_BPS);
  });
});

describe('negative control: the default carrier is the camera', () => {
  it('starts at 6 fps and 192 px with geometry square, quality 0.6 and contentHint motion', async () => {
    build();
    expect(carrier.profile).toBe(CAMERA_FILMSTRIP_PROFILE);
    expect(carrier.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
    expect(await carrier.startCapture()).toBe(true);
    expect(periods[0]).toBe(167);
    expect(carrier.getSendingRate()).toEqual({ fps: 6, side: 192 });
    expect(sampleFrame()).toMatchObject({ captureSide: 192, geometry: 'square', jpegQuality: 0.6 });
    expect(track.contentHint).toBe('motion');
  });

  it('setRateMode auto below the lowest step falls back to 1 fps', () => {
    build();
    carrier.setRateMode({ mode: 'auto', maxFps: 0.5, maxSide: 384 });
    expect(carrier.getSendingRate().fps).toBe(1);
  });

  it('new targets start at FILMSTRIP_START_BPS', async () => {
    build();
    await carrier.startCapture();
    clip();
    expect(carrier.getAckState(PEER)!.allowedBps).toBe(FILMSTRIP_START_BPS);
  });
});
