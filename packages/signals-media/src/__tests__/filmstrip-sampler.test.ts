import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FilmstripSampler, FILMSTRIP_PLAY_TIMEOUT_MS } from '../filmstrip-sampler.js';

/**
 * The sampler is the WebKit-portable replacement for the transferred
 * `MediaStreamTrackProcessor` readable (design spec decision 5), so what has
 * to hold is the cadence contract the old pump gave the worker: one sample
 * per period, never overlapping, re-armable, and fully stopped on `stop()`.
 *
 * Constrains: src/filmstrip-sampler.ts.
 */

interface FakeVideo {
  muted: boolean;
  playsInline: boolean;
  srcObject: unknown;
  videoWidth: number;
  played: number;
  paused: number;
  /** Whether the element is in the page (`document.body.appendChild`). */
  inPage: boolean;
  /** `inPage` at the last `play()` call; null before any. */
  inPageAtPlay: boolean | null;
  style: Record<string, string>;
  readyState: number;
  play(): Promise<void>;
  pause(): void;
  remove(): void;
}

let videos: FakeVideo[] = [];
let bitmapCalls: unknown[] = [];
/** Set by a test to control when `createImageBitmap` settles. */
let bitmapResolver: ((b: unknown) => void) | null = null;

function makeFakeVideo(): FakeVideo {
  return {
    muted: false,
    playsInline: false,
    srcObject: null,
    videoWidth: 640,
    played: 0,
    paused: 0,
    inPage: false,
    inPageAtPlay: null,
    style: {},
    readyState: 0,
    async play() {
      this.played += 1;
      this.inPageAtPlay = this.inPage;
    },
    pause() {
      this.paused += 1;
    },
    remove() {
      this.inPage = false;
    },
  };
}

/** `document.body`: appending puts the fake element in the page. */
const fakeBody = {
  appendChild(v: FakeVideo) {
    v.inPage = true;
    return v;
  },
};

/**
 * WebKitGTK 2.52's rule (field run 2026-12-11, GStreamer log of the
 * stand-alone app: "Muted video player not visible in viewport", then
 * "Play (state change saved due to suspend)"): a muted video that is not in
 * the page when `play()` is called is suspended, and its `play()` never
 * settles. Install as `document.createElement`.
 */
function webkitGtkCreateElement(tag: string): FakeVideo {
  if (tag !== 'video') throw new Error(`unexpected createElement(${tag})`);
  const v = makeFakeVideo();
  v.play = function () {
    this.played += 1;
    this.inPageAtPlay = this.inPage;
    return this.inPage || !this.muted ? Promise.resolve() : new Promise<void>(() => {});
  };
  videos.push(v);
  return v;
}

const g = globalThis as unknown as Record<string, unknown>;

function fakeTrack(): MediaStreamTrack {
  return { kind: 'video', readyState: 'live' } as unknown as MediaStreamTrack;
}

describe('FilmstripSampler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    videos = [];
    bitmapCalls = [];
    bitmapResolver = null;
    g.document = {
      body: fakeBody,
      createElement: (tag: string) => {
        if (tag !== 'video') throw new Error(`unexpected createElement(${tag})`);
        const v = makeFakeVideo();
        videos.push(v);
        return v;
      },
    };
    g.MediaStream = class {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = tracks;
      }
    };
    g.createImageBitmap = (src: unknown) => {
      bitmapCalls.push(src);
      if (bitmapResolver) {
        return new Promise(resolve => {
          bitmapResolver = resolve;
        });
      }
      return Promise.resolve({ width: 640, height: 480, close: () => {} });
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete g.document;
    delete g.MediaStream;
    delete g.createImageBitmap;
  });

  it('samples once per period, stamping each sample with wall-clock t0', async () => {
    const s = new FilmstripSampler();
    const samples: number[] = [];
    const ok = await s.start(fakeTrack(), 100, (_b, t0) => samples.push(t0));

    expect(ok).toBe(true);
    expect(videos).toHaveLength(1);
    expect(videos[0].muted).toBe(true);
    expect(videos[0].played).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);

    expect(samples).toHaveLength(3);
    expect(samples[1]).toBeGreaterThan(samples[0]);
    expect(samples[2]).toBeGreaterThan(samples[1]);

    s.stop();
  });

  it('skips a tick while a bitmap is still pending', async () => {
    bitmapResolver = () => {};
    const s = new FilmstripSampler();
    const samples: unknown[] = [];
    await s.start(fakeTrack(), 100, b => samples.push(b));

    await vi.advanceTimersByTimeAsync(100); // first sample starts, never settles
    await vi.advanceTimersByTimeAsync(100); // busy — skipped
    await vi.advanceTimersByTimeAsync(100); // busy — skipped

    expect(bitmapCalls).toHaveLength(1);
    expect(samples).toHaveLength(0);

    // Settling the pending bitmap delivers it and releases the sampler.
    bitmapResolver?.({ width: 2, height: 2, close: () => {} });
    bitmapResolver = null;
    await Promise.resolve();
    expect(samples).toHaveLength(1);

    // The next tick now samples again.
    await vi.advanceTimersByTimeAsync(100);
    expect(samples).toHaveLength(2);

    s.stop();
  });

  it('skips a tick before the video has dimensions', async () => {
    const s = new FilmstripSampler();
    const samples: unknown[] = [];
    await s.start(fakeTrack(), 100, b => samples.push(b));
    videos[0].videoWidth = 0;

    await vi.advanceTimersByTimeAsync(100);
    expect(bitmapCalls).toHaveLength(0);

    videos[0].videoWidth = 320;
    await vi.advanceTimersByTimeAsync(100);
    expect(samples).toHaveLength(1);

    s.stop();
  });

  it('setPeriod re-arms the interval at the new period', async () => {
    const s = new FilmstripSampler();
    const samples: unknown[] = [];
    await s.start(fakeTrack(), 100, b => samples.push(b));

    s.setPeriod(500);
    await vi.advanceTimersByTimeAsync(100);
    expect(samples).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(samples).toHaveLength(1);

    s.stop();
  });

  it('replaceTrack re-points the same video element and replays it', async () => {
    const s = new FilmstripSampler();
    await s.start(fakeTrack(), 100, () => {});
    const first = videos[0].srcObject;

    s.replaceTrack(fakeTrack());

    expect(videos).toHaveLength(1);
    expect(videos[0].srcObject).not.toBe(first);
    expect(videos[0].played).toBe(2);

    s.stop();
  });

  it('puts its muted element in the page, unseen, before play(): WebKitGTK suspends a muted video outside the viewport', async () => {
    g.document = { body: fakeBody, createElement: webkitGtkCreateElement };
    const s = new FilmstripSampler();

    expect(await s.start(fakeTrack(), 100, () => {})).toBe(true);
    expect(videos[0].muted).toBe(true);
    expect(videos[0].inPageAtPlay).toBe(true);
    expect(videos[0].style).toMatchObject({
      position: 'fixed',
      width: '1px',
      height: '1px',
      opacity: '0',
      pointerEvents: 'none',
    });
    s.stop();
  });

  it('negative control: the WebKitGTK fake hangs an element that is not in the page', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    g.document = { createElement: webkitGtkCreateElement }; // no body to put it in
    const s = new FilmstripSampler();
    let settled: boolean | null = null;
    void s.start(fakeTrack(), 100, () => {}).then(ok => {
      settled = ok;
    });

    await vi.advanceTimersByTimeAsync(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(videos[0].inPageAtPlay).toBe(false);
    expect(settled).toBe(false);
    err.mockRestore();
  });

  it('takes the element out of the page on stop and on a failed start', async () => {
    const s = new FilmstripSampler();
    await s.start(fakeTrack(), 100, () => {});
    expect(videos[0].inPage).toBe(true);
    s.stop();
    expect(videos[0].inPage).toBe(false);

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    (g.document as { createElement: (t: string) => FakeVideo }).createElement = (tag: string) => {
      const v = webkitGtkCreateElement(tag);
      v.play = () => new Promise<void>(() => {});
      return v;
    };
    void s.start(fakeTrack(), 100, () => {});
    await vi.advanceTimersByTimeAsync(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(videos[1].inPage).toBe(false);
    err.mockRestore();
  });

  it('stop clears the interval and releases the video element', async () => {
    const s = new FilmstripSampler();
    const samples: unknown[] = [];
    await s.start(fakeTrack(), 100, b => samples.push(b));
    expect(vi.getTimerCount()).toBe(1);

    s.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(videos[0].paused).toBe(1);
    expect(videos[0].srcObject).toBeNull();

    await vi.advanceTimersByTimeAsync(1000);
    expect(samples).toHaveLength(0);
  });

  it('start refuses without a document or createImageBitmap', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    delete g.createImageBitmap;
    const s = new FilmstripSampler();

    expect(await s.start(fakeTrack(), 100, () => {})).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    err.mockRestore();
  });

  it('start refuses — and arms nothing — when video.play() rejects', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    g.document = {
      createElement: () => {
        const v = makeFakeVideo();
        v.play = () => Promise.reject(new Error('no autoplay'));
        videos.push(v);
        return v;
      },
    };
    const s = new FilmstripSampler();

    expect(await s.start(fakeTrack(), 100, () => {})).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    err.mockRestore();
  });

  it('start gives up — and releases the element — when video.play() never settles', async () => {
    // The field case: WebKitGTK opened the camera, the capture pipeline
    // failed to negotiate a format, no frame ever arrived, and `play()`
    // stayed pending for ever (testbed README, "Cameras WebKitGTK cannot
    // read"). The fake's `play` must be able to hang or this test proves
    // nothing — that is the negative control for the default fake above.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const realCreate = (g.document as { createElement: (t: string) => FakeVideo }).createElement;
    (g.document as { createElement: (t: string) => FakeVideo }).createElement = (tag: string) => {
      const v = realCreate(tag);
      v.play = function () {
        this.played += 1;
        return new Promise<void>(() => {});
      };
      return v;
    };
    const sampler = new FilmstripSampler();
    const onSample = vi.fn();
    let settled: boolean | null = null;
    void sampler.start(fakeTrack(), 100, onSample).then(ok => {
      settled = ok;
    });

    await vi.advanceTimersByTimeAsync(FILMSTRIP_PLAY_TIMEOUT_MS - 1);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    expect(videos[0].paused).toBe(1);
    expect(videos[0].srcObject).toBeNull();

    // Nothing was armed: no sample however long we wait.
    await vi.advanceTimersByTimeAsync(1000);
    expect(bitmapCalls.length).toBe(0);
    expect(onSample).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('lastStartFailure names why a start failed and the element readyState at that moment', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = g.document as { createElement: (t: string) => FakeVideo };
    const realCreate = doc.createElement;
    let mode: 'hang' | 'reject' | 'play' = 'hang';
    doc.createElement = (tag: string) => {
      const v = realCreate(tag);
      v.readyState = 1;
      v.play = function () {
        if (mode === 'play') return Promise.resolve();
        if (mode === 'reject') return Promise.reject(new Error('no autoplay'));
        return new Promise<void>(() => {});
      };
      return v;
    };
    const s = new FilmstripSampler();
    expect(s.lastStartFailure).toBeNull();

    const hung = s.start(fakeTrack(), 100, () => {});
    await vi.advanceTimersByTimeAsync(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(await hung).toBe(false);
    // Read before the element is released (srcObject = null resets it).
    expect(s.lastStartFailure).toMatchObject({ why: 'timeout', readyState: 1 });

    mode = 'reject';
    expect(await s.start(fakeTrack(), 100, () => {})).toBe(false);
    expect(s.lastStartFailure).toMatchObject({ why: 'refused', readyState: 1 });

    const cancelled = s.start(fakeTrack(), 100, () => {});
    mode = 'hang';
    s.stop();
    expect(await cancelled).toBe(false);

    mode = 'play';
    expect(await s.start(fakeTrack(), 100, () => {})).toBe(true);
    expect(s.lastStartFailure).toBeNull();
    s.stop();

    delete g.createImageBitmap;
    expect(await s.start(fakeTrack(), 100, () => {})).toBe(false);
    expect(s.lastStartFailure).toEqual({ why: 'unsupported', readyState: null });
    err.mockRestore();
  });

  it('a timed-out start records the track state and the page visibility and focus', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = g.document as Record<string, unknown> & { createElement: (t: string) => FakeVideo };
    const realCreate = doc.createElement;
    doc.createElement = (tag: string) => {
      const v = realCreate(tag);
      v.play = () => new Promise<void>(() => {});
      return v;
    };
    doc.visibilityState = 'hidden';
    doc.hasFocus = () => false;
    const track = { kind: 'video', readyState: 'live', muted: true } as unknown as MediaStreamTrack;
    const s = new FilmstripSampler();
    const p = s.start(track, 100, () => {});
    await vi.advanceTimersByTimeAsync(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(await p).toBe(false);
    expect(s.lastStartFailure).toEqual({
      why: 'timeout',
      readyState: 0,
      track: 'live',
      muted: true,
      page: 'hidden',
      focused: false,
    });
    err.mockRestore();
  });

  it('a play() that settles in time disarms the give-up timer', async () => {
    const sampler = new FilmstripSampler();
    expect(await sampler.start(fakeTrack(), 100, vi.fn())).toBe(true);
    // Only the sampling interval is left: a give-up timer still armed here
    // would be a second pending timer.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(FILMSTRIP_PLAY_TIMEOUT_MS + 100);
    expect(videos[0].paused).toBe(0);
    expect(videos[0].srcObject).not.toBeNull();
    sampler.stop();
  });

  /** A document whose videos' `play()` settles only when the test says so. */
  function deferredPlays(): Array<{ resolve: () => void }> {
    const plays: Array<{ resolve: () => void }> = [];
    g.document = {
      createElement: () => {
        const v = makeFakeVideo();
        v.play = function () {
          this.played += 1;
          return new Promise<void>(resolve => plays.push({ resolve }));
        };
        videos.push(v);
        return v;
      },
    };
    return plays;
  }

  it('stop() during the wait ends the start — false, element released, nothing armed even when play() resolves later', async () => {
    const plays = deferredPlays();
    const sampler = new FilmstripSampler();
    const onSample = vi.fn();
    let settled: boolean | null = null;
    void sampler.start(fakeTrack(), 100, onSample).then(ok => {
      settled = ok;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBeNull();

    sampler.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(videos[0].srcObject).toBeNull();

    // The first frame arrives after all: the owner already tore down.
    plays[0].resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(bitmapCalls.length).toBe(0);
    expect(onSample).not.toHaveBeenCalled();
  });

  it('a second start during the first one\'s wait supersedes it — one interval, not two', async () => {
    const plays = deferredPlays();
    const sampler = new FilmstripSampler();
    const first = vi.fn();
    const second = vi.fn();
    const r1 = sampler.start(fakeTrack(), 100, first);
    await vi.advanceTimersByTimeAsync(10);
    const r2 = sampler.start(fakeTrack(), 100, second);
    expect(await r1).toBe(false);

    plays[0].resolve();
    plays[1].resolve();
    expect(await r2).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    sampler.stop();
  });
});
