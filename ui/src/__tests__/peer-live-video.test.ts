// @vitest-environment jsdom
/**
 * <peer-live-video>: paints the live carrier's received I420 frames onto a
 * canvas. Subscribes in connectedCallback, releases in disconnectedCallback
 * and resubscribes when the peer or the store changes (no StoreSubscriber).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import '../room/elements/peer-live-video';
import { i420Bytes } from '../live-frames';

const puts: Array<{ w: number; h: number; first: number[] }> = [];
const imageDatas: unknown[] = [];

beforeAll(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: () => ({
      createImageData: (w: number, h: number) => {
        const d = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        imageDatas.push(d);
        return d;
      },
      putImageData: (d: { width: number; height: number; data: Uint8ClampedArray }) =>
        puts.push({ w: d.width, h: d.height, first: Array.from(d.data.slice(0, 4)) }),
      clearRect: () => {},
    }),
  });
});

afterEach(() => {
  puts.length = 0;
  imageDatas.length = 0;
  document.body.innerHTML = '';
});

function fakeStore() {
  const cbs = new Map<string, Array<(f: any) => void>>();
  const released: string[] = [];
  const onVideo = vi.fn((peer: string, cb: (f: any) => void) => {
    cbs.set(peer, [...(cbs.get(peer) ?? []), cb]);
    return () => {
      released.push(peer);
      cbs.set(peer, (cbs.get(peer) ?? []).filter(c => c !== cb));
    };
  });
  return {
    store: { liveLinks: { onVideo } } as any,
    onVideo,
    released,
    push: (peer: string, f: unknown) => (cbs.get(peer) ?? []).forEach(c => c(f)),
    count: (peer: string) => (cbs.get(peer) ?? []).length,
  };
}

const frame = (w: number, h: number) => ({
  width: w,
  height: h,
  data: new Uint8Array(i420Bytes(w, h)).fill(128),
});

async function mount(f: ReturnType<typeof fakeStore>, peer = 'peerA') {
  const el = document.createElement('peer-live-video') as any;
  el.agentPubKeyB64 = peer;
  el.streamsStore = f.store;
  document.body.appendChild(el);
  await el.updateComplete;
  return el;
}

describe('peer-live-video', () => {
  it('a 4x2 frame sizes the canvas to 4x2 and paints once', async () => {
    const f = fakeStore();
    const el = await mount(f);
    f.push('peerA', frame(4, 2));
    const canvas = el.renderRoot.querySelector('canvas') as HTMLCanvasElement;
    expect([canvas.width, canvas.height]).toEqual([4, 2]);
    expect(puts).toHaveLength(1);
    expect([puts[0].w, puts[0].h]).toEqual([4, 2]);
    // mid-grey I420 is opaque grey, so the conversion ran.
    expect(puts[0].first[3]).toBe(255);
  });

  it('reuses the ImageData for same-size frames and reallocates on a size change', async () => {
    const f = fakeStore();
    await mount(f);
    f.push('peerA', frame(4, 2));
    f.push('peerA', frame(4, 2));
    expect(imageDatas).toHaveLength(1);
    f.push('peerA', frame(8, 4));
    expect(imageDatas).toHaveLength(2);
    expect(puts).toHaveLength(3);
  });

  it('removing the element releases the listener', async () => {
    const f = fakeStore();
    const el = await mount(f);
    expect(f.count('peerA')).toBe(1);
    el.remove();
    expect(f.released).toEqual(['peerA']);
    expect(f.count('peerA')).toBe(0);
    f.push('peerA', frame(4, 2));
    expect(puts).toHaveLength(0);
  });

  it('negative control: the fake store delivers to a mounted element', async () => {
    const f = fakeStore();
    await mount(f);
    expect(f.count('peerA')).toBe(1);
  });

  it('resubscribes when the peer changes, and re-adding resubscribes', async () => {
    const f = fakeStore();
    const el = await mount(f);
    el.agentPubKeyB64 = 'peerB';
    await el.updateComplete;
    expect(f.released).toEqual(['peerA']);
    expect(f.count('peerB')).toBe(1);
    el.remove();
    document.body.appendChild(el);
    await el.updateComplete;
    expect(f.count('peerB')).toBe(1);
  });

  it('resubscribes when the store changes', async () => {
    const f = fakeStore();
    const g = fakeStore();
    const el = await mount(f);
    el.streamsStore = g.store;
    await el.updateComplete;
    expect(f.released).toEqual(['peerA']);
    expect(g.count('peerA')).toBe(1);
  });

  it('a frame whose size does not match its data is dropped without throwing', async () => {
    const f = fakeStore();
    await mount(f);
    expect(() => f.push('peerA', { width: 4, height: 2, data: new Uint8Array(3) })).not.toThrow();
    expect(puts).toHaveLength(0);
  });
});
