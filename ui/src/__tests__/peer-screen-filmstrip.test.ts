// @vitest-environment jsdom
/**
 * `<peer-screen-filmstrip>`: a peer's screen share received over signals,
 * painted on a canvas in the share frame (spec D8). Light DOM, so the
 * annotations overlay can query the canvas; a bubbling `frame-size` event
 * when the painted size changes; `painted` cleared by a stop.
 * Setup copied from `peer-filmstrip-canvas.test.ts`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import '../room/elements/peer-screen-filmstrip';
import type { PeerScreenFilmstrip } from '../room/elements/peer-screen-filmstrip';
import { screenFilmstripController } from '../room/modules/screen-filmstrip';
import type { FilmstripHost } from '@lightningrodlabs/signals-media';

// The carrier drops frames while unbound; in the app the store binds it
// for the whole room visit. A receive-only host is enough here.
const receiveOnlyHost: FilmstripHost = {
  targets: () => new Set<string>(),
  cadence: () => 'full',
  send: async () => {},
  clock: { now: () => Date.now() },
  log: () => {},
  acquireVideo: async () => null,
};

let decoding: Array<{ img: HTMLImageElement; resolve: () => void }> = [];
let drawn: unknown[] = [];
let blobCounter = 0;

beforeAll(() => {
  URL.createObjectURL = () => `blob:screen-${++blobCounter}`;
  URL.revokeObjectURL = () => {};
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    writable: true,
    value: function decode(this: HTMLImageElement): Promise<void> {
      return new Promise<void>(resolve => decoding.push({ img: this, resolve }));
    },
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: () => ({
      drawImage: (img: unknown) => drawn.push(img),
      clearRect: () => {},
    }),
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  screenFilmstripController.bind(receiveOnlyHost);
  decoding = [];
  drawn = [];
});

afterEach(() => {
  screenFilmstripController.unbind();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const clip = (seq: number, w = 800, h = 450) =>
  JSON.stringify({ seq, ts: Date.now(), w, h, n: 1, p: 1000, data: btoa('jpeg-bytes') });

async function mount(peer: string) {
  const parent = document.createElement('div');
  const sizes: Event[] = [];
  // Whether the element had the painted attribute when each frame-size
  // listener ran (a listener measures in its handler).
  const paintedAtEvent: boolean[] = [];
  parent.addEventListener('frame-size', e => {
    sizes.push(e);
    paintedAtEvent.push((e.target as Element).hasAttribute('painted'));
  });
  const el = document.createElement('peer-screen-filmstrip') as PeerScreenFilmstrip;
  el.agentPubKeyB64 = peer;
  parent.appendChild(el);
  document.body.appendChild(parent);
  await el.updateComplete;
  const canvas = () => el.querySelector('canvas.share-canvas') as HTMLCanvasElement | null;
  return { el, canvas, sizes, paintedAtEvent };
}

async function deliver(peer: string, payload: string) {
  screenFilmstripController.receiveFrame(peer, payload);
  decoding[decoding.length - 1]?.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

describe('peer-screen-filmstrip', () => {
  it('renders in the light DOM with a share-canvas', async () => {
    const { el, canvas } = await mount('screen-peer-render');
    expect(el.shadowRoot).toBeNull();
    expect(canvas()).not.toBeNull();
    expect(el.querySelector('.share-establishing')).not.toBeNull();
  });

  it('a clip sizes the canvas to the frame, sets painted and bubbles one frame-size', async () => {
    const peer = 'screen-peer-paint';
    const { el, canvas, sizes, paintedAtEvent } = await mount(peer);
    expect(el.painted).toBe(false);
    await deliver(peer, clip(1));
    expect(paintedAtEvent).toEqual([true]);
    await el.updateComplete;
    expect(drawn).toEqual([decoding[0].img]);
    expect(canvas()!.width).toBe(800);
    expect(canvas()!.height).toBe(450);
    expect(el.painted).toBe(true);
    expect(el.hasAttribute('painted')).toBe(true);
    expect(sizes).toHaveLength(1);
  });

  it('a second clip of the same size dispatches no frame-size', async () => {
    const peer = 'screen-peer-same-size';
    const { sizes } = await mount(peer);
    await deliver(peer, clip(1));
    await vi.advanceTimersByTimeAsync(1000);
    await deliver(peer, clip(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(drawn).toHaveLength(2);
    expect(sizes).toHaveLength(1);
  });

  it('a same-size restart after a stop dispatches frame-size again', async () => {
    const peer = 'screen-peer-restart';
    const { el, sizes, paintedAtEvent } = await mount(peer);
    await deliver(peer, clip(1));
    expect(sizes).toHaveLength(1);
    screenFilmstripController.receiveFrame(peer, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    expect(el.hasAttribute('painted')).toBe(false);
    // Past the receiver's stop-reorder window, so the restart is shown.
    await vi.advanceTimersByTimeAsync(5000);
    await deliver(peer, clip(3));
    expect(el.painted).toBe(true);
    expect(sizes).toHaveLength(2);
    expect(paintedAtEvent).toEqual([true, true]);
  });

  it('a stop payload clears painted', async () => {
    const peer = 'screen-peer-stop';
    const { el } = await mount(peer);
    await deliver(peer, clip(1));
    expect(el.painted).toBe(true);
    screenFilmstripController.receiveFrame(peer, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    await el.updateComplete;
    expect(el.painted).toBe(false);
    expect(el.hasAttribute('painted')).toBe(false);
  });

  it('disconnect calls the unsubscribe', async () => {
    let active = 0;
    vi.spyOn(screenFilmstripController, 'subscribe').mockImplementation(() => {
      active += 1;
      return () => {
        active -= 1;
      };
    });
    const { el } = await mount('screen-peer-teardown');
    expect(active).toBe(1);
    el.remove();
    expect(active).toBe(0);
  });
});

describe('peer-screen-filmstrip, native own-share mode', () => {
  type Clip = { bytes: ArrayBuffer; w: number; h: number; repeat: boolean };
  const mkClip = (w = 800, h = 450, repeat = false): Clip => ({
    bytes: new ArrayBuffer(4),
    w,
    h,
    repeat,
  });
  function fakeSource(initial: Clip | null = null) {
    const subs = new Set<(c: Clip) => void>();
    return {
      subs,
      source: {
        subscribe: (fn: (c: Clip) => void) => {
          subs.add(fn);
          return () => subs.delete(fn);
        },
        latest: () => initial,
      } as any,
      emit: (c: Clip) => subs.forEach(f => f(c)),
    };
  }
  let bitmaps: Array<{ width: number; height: number; close: ReturnType<typeof vi.fn>; resolve?: () => void }> = [];
  beforeEach(() => {
    vi.useRealTimers();
    bitmaps = [];
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      const b = { width: 800, height: 450, close: vi.fn() };
      bitmaps.push(b);
      return b;
    });
  });
  const flush = () => new Promise(r => setTimeout(r, 0));
  async function mountNative(source: any) {
    const parent = document.createElement('div');
    const sizes: Event[] = [];
    parent.addEventListener('frame-size', e => sizes.push(e));
    const el = document.createElement('peer-screen-filmstrip') as PeerScreenFilmstrip;
    el.nativeSource = source;
    parent.appendChild(el);
    document.body.appendChild(parent);
    await el.updateComplete;
    await flush();
    return { el, sizes, parent };
  }

  it('paints latest() on connect and each later clip, without the establishing line', async () => {
    const f = fakeSource(mkClip());
    const { el } = await mountNative(f.source);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toBe(bitmaps[0]);
    expect(el.painted).toBe(true);
    expect(el.querySelector('.share-establishing')).toBeNull();
    f.emit(mkClip());
    await flush();
    expect(drawn).toHaveLength(2);
  });

  it('frame-size fires when the size changes and not otherwise', async () => {
    const f = fakeSource(mkClip());
    const { sizes } = await mountNative(f.source);
    expect(sizes).toHaveLength(1);
    f.emit(mkClip());
    await flush();
    expect(sizes).toHaveLength(1);
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      const b = { width: 400, height: 400, close: vi.fn() };
      bitmaps.push(b);
      return b;
    });
    f.emit(mkClip(400, 400));
    await flush();
    expect(sizes).toHaveLength(2);
  });

  it('a decode that rejects is skipped; a bitmap after disconnect is closed, not painted', async () => {
    const f = fakeSource();
    const { el } = await mountNative(f.source);
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      throw new Error('bad jpeg');
    });
    f.emit(mkClip());
    await flush();
    expect(drawn).toHaveLength(0);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const late = { width: 800, height: 450, close: vi.fn() };
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      await gate;
      return late;
    });
    f.emit(mkClip());
    el.remove();
    release();
    await flush();
    expect(drawn).toHaveLength(0);
    expect(late.close).toHaveBeenCalled();
  });

  it('an older bitmap that arrives after a newer one is closed, not painted', async () => {
    const f = fakeSource();
    await mountNative(f.source);
    let releaseOld!: () => void;
    const old = { width: 800, height: 450, close: vi.fn() };
    const fresh = { width: 800, height: 450, close: vi.fn() };
    let n = 0;
    (globalThis as any).createImageBitmap = vi.fn(async () => {
      if (n++ === 0) {
        await new Promise<void>(r => (releaseOld = r));
        return old;
      }
      return fresh;
    });
    f.emit(mkClip());
    f.emit(mkClip());
    await flush();
    releaseOld();
    await flush();
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toBe(fresh);
    expect(old.close).toHaveBeenCalled();
  });
});
