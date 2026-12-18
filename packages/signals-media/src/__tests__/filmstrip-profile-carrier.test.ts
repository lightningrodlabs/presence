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
import { FILMSTRIP_MIN_TARGET_BPS, FILMSTRIP_START_BPS, targetLinkParamsFor } from '../filmstrip-target-link.js';
import { applyReport, emptyTargets, recordClipSent, syncTargets } from '../filmstrip-targets.js';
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
let clock: ManualClock;

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: unknown = null;
  postMessage(m: unknown) { posted.push(m); }
  terminate() {}
}

function makeHost(fake: ReturnType<typeof makeFakeHost>): FilmstripHost {
  return {
    ...fake.host,
    acquireVideo: async () =>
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
  clock = new ManualClock(1000);
  const fake = makeFakeHost({ targets: [PEER], cadence: 'full', clock });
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

  // The carrier hands its profile's link parameters (`_linkParams`) to
  // `applyReport` and `tickTargets`: the screen floor, not the camera's,
  // bounds a cut. The pure halves are in filmstrip-targets.test.ts.
  it('a very slow first acknowledgement floors at the screen floor (applyReport)', () => {
    for (const [profile, floor] of [
      [SCREEN_TEST, targetLinkParamsFor(SCREEN_TEST).minBps],
      [undefined, FILMSTRIP_MIN_TARGET_BPS],
    ] as const) {
      build(profile);
      ctl._targets = recordClipSent(syncTargets(emptyTargets(), [PEER], ctl._linkParams), [PEER], 0, 6400, 1000);
      clock.advance(60_000);
      carrier.receiveFeedback(PEER, JSON.stringify({ v: 1, rxBps: 1000, delayRiseMs: 0, windowMs: 1000, seq: 0 }));
      expect(carrier.getAckState(PEER)!.allowedBps).toBe(floor);
      carrier.unbind();
    }
  });

  it('a second silence cut stops at the screen floor (tickTargets)', () => {
    const screenFloor = targetLinkParamsFor(SCREEN_TEST).minBps;
    for (const [profile, expected] of [
      [SCREEN_TEST, screenFloor],
      [undefined, screenFloor * 0.6],
    ] as const) {
      build(profile);
      let s = recordClipSent(syncTargets(emptyTargets(), [PEER], ctl._linkParams), [PEER], 0, 6400, 1000);
      s = applyReport(s, PEER, { v: 1, rxBps: 500_000, delayRiseMs: 0, windowMs: 100, seq: 0 }, 1200, 10_000_000, ctl._linkParams).state;
      const t = s.get(PEER)!;
      s = new Map(s).set(PEER, { ...t, link: { ...t.link, allowedBps: screenFloor * 1.2 } });
      // 8 s steps: past the stale time at the start rate, inside
      // FILMSTRIP_ACK_STALL_MS (10 s), which would give the clip up first.
      ctl._targets = recordClipSent(s, [PEER], 1, 6400, 1300);
      clock.advance(8000);
      ctl._onStatsWindow(1000); // the first silence: gives up the clip
      ctl._targets = recordClipSent(ctl._targets, [PEER], 2, 6400, clock.now());
      clock.advance(8000);
      ctl._onStatsWindow(1000); // the second: the cut
      expect(carrier.getAckState(PEER)!.allowedBps).toBe(expected);
      carrier.unbind();
    }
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
