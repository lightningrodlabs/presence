// @vitest-environment jsdom
/**
 * The filmstrip receiver draws each frame onto a canvas from the image
 * decoded when the frame arrived (field symptom 2026-11-19: black
 * flashes that grew with the sender's frame rate).
 *
 * Mechanism pinned: the receiver used to pre-decode each JPEG into a
 * throwaway `Image`, then show the frame by swapping the strip's CSS
 * `background-image`. A frame that waited in the queue was shown after
 * `_onFrame` had returned, when nothing referenced the decoded image any
 * more; the browser could drop its pixels, and the background paint
 * then showed nothing for a frame (black, because the avatar is hidden
 * while video plays). The fixed-schedule sampler (PR #10) made queued
 * frames the common case. A canvas keeps the previous picture until the
 * next `drawImage`, and the queue entry holds the decoded image until it
 * is drawn, so there is no moment with nothing to paint.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import '../room/elements/peer-filmstrip';
import type { PeerFilmstrip } from '../room/elements/peer-filmstrip';
import { filmstripController } from '../room/modules/video-filmstrip';
import type { FilmstripHost } from '@lightningrodlabs/signals-media';

// The carrier drops frames while unbound; in the app the store binds it for
// the whole room visit. A receive-only host is enough here.
const receiveOnlyHost: FilmstripHost = {
  targets: () => new Set<string>(),
  cadence: () => 'full',
  send: async () => {},
  clock: { now: () => Date.now() },
  log: () => {},
  acquireVideo: async () => null,
};

let decoding: Array<{ img: HTMLImageElement; resolve: () => void; reject: () => void }> = [];
let drawn: unknown[] = [];
let clears = 0;
let blobCounter = 0;

beforeAll(() => {
  URL.createObjectURL = () => `blob:canvas-${++blobCounter}`;
  URL.revokeObjectURL = () => {};
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    writable: true,
    value: function decode(this: HTMLImageElement): Promise<void> {
      return new Promise<void>((resolve, reject) =>
        decoding.push({ img: this, resolve, reject: () => reject(new Error('bad jpeg')) }));
    },
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: () => ({
      drawImage: (img: unknown) => drawn.push(img),
      clearRect: () => { clears++; },
    }),
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  filmstripController.bind(receiveOnlyHost);
  decoding = [];
  drawn = [];
  clears = 0;
});

afterEach(() => {
  filmstripController.unbind();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const clip = (seq: number) =>
  JSON.stringify({
    seq, ts: Date.now(), w: 96, h: 96, n: 1, p: 167, t0: Date.now(),
    data: btoa('jpeg-bytes'),
  });

async function mount(peer: string) {
  const el = document.createElement('peer-filmstrip') as PeerFilmstrip;
  el.agentPubKeyB64 = peer;
  document.body.appendChild(el);
  await el.updateComplete;
  const canvas = () => el.shadowRoot!.querySelector('canvas.strip') as HTMLCanvasElement | null;
  return { el, canvas };
}

describe('peer-filmstrip canvas display', () => {
  it("the strip draws its square frame uncropped and unstretched in a pane of any shape (object-fit: contain)", async () => {
    // A filled tile (decideTileFill: two people side by side) is taller
    // than wide. The strip's box is height 100% and aspect-ratio 1/1, but
    // max-width: 100% clamps its width, so the box is the pane's shape;
    // a canvas fills its box by default (object-fit: fill), which drew
    // the square frame stretched tall (owner report 2026-12-19, measured
    // in Chromium: a 300x600 pane gave a 300x600 box).
    const css = (customElements.get('peer-filmstrip') as unknown as { styles: { cssText: string } }).styles.cssText;
    const strip = css.match(/\.strip\s*\{([^}]*)\}/)![1];
    expect(strip).toMatch(/max-width:\s*100%/);
    expect(strip).toMatch(/object-fit:\s*contain/);
  });

  it('renders the strip as a canvas', async () => {
    const { el, canvas } = await mount('canvas-peer-render');
    expect(canvas()).not.toBeNull();
    el.remove();
  });

  it('a queued frame is drawn from the image decoded on its arrival', async () => {
    const peer = 'canvas-peer-queued';
    const { el } = await mount(peer);
    // Frame 1 arrives and is shown at once; frame 2 arrives while the
    // display timer for frame 1 is still running, so it waits in the queue.
    filmstripController.receiveFrame(peer, clip(1));
    decoding[0].resolve();
    await vi.advanceTimersByTimeAsync(0);
    filmstripController.receiveFrame(peer, clip(2));
    decoding[1].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toEqual([decoding[0].img]);
    await vi.advanceTimersByTimeAsync(167);
    expect(drawn).toEqual([decoding[0].img, decoding[1].img]);
    el.remove();
  });

  it('a stop clears the canvas', async () => {
    const peer = 'canvas-peer-stop';
    const { el } = await mount(peer);
    filmstripController.receiveFrame(peer, clip(1));
    decoding[0].resolve();
    await vi.advanceTimersByTimeAsync(0);
    const before = clears;
    filmstripController.receiveFrame(peer, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    expect(clears).toBeGreaterThan(before);
    el.remove();
  });

  it('a clip whose decode fails is skipped, and the next clip still plays (review minor)', async () => {
    const peer = 'canvas-peer-bad-decode';
    const { el } = await mount(peer);
    filmstripController.receiveFrame(peer, clip(1));
    decoding[0].reject();
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toEqual([]);
    filmstripController.receiveFrame(peer, clip(2));
    decoding[1].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toEqual([decoding[1].img]);
    el.remove();
  });
});

