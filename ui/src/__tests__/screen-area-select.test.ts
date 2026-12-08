// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from 'lit';
import '../room/modules';
import { getModule } from '../room/modules/registry';
import '../room/elements/screen-area-select';
import type { ScreenAreaSelect } from '../room/elements/screen-area-select';
import { selectionToArea } from '../screen-share-crop';
import { containedVideoBox } from '../room/annotation-geometry';

const OFF = { x: 50, y: 20 };
const rect = { left: OFF.x, top: OFF.y, width: 400, height: 300, right: OFF.x + 400, bottom: OFF.y + 300, x: OFF.x, y: OFF.y, toJSON() {} };
let videoW = 1600;
HTMLElement.prototype.getBoundingClientRect = () => rect as DOMRect;
Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { get: () => videoW, configurable: true });
Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { value: 600, configurable: true });
(HTMLVideoElement.prototype as any).play = () => Promise.resolve();

const mounted: HTMLElement[] = [];
afterEach(() => {
  mounted.splice(0).forEach(m => m.remove());
  videoW = 1600;
});

function makeStore() {
  return {
    canSelectScreenShareArea: true,
    screenShareRawStream: {} as unknown as MediaStream,
    setScreenShareArea: vi.fn(async (_a: unknown) => {}),
  };
}

async function mount(store: ReturnType<typeof makeStore>) {
  const el = document.createElement('screen-area-select') as ScreenAreaSelect;
  el.store = store as any;
  document.body.appendChild(el);
  mounted.push(el);
  await el.updateComplete;
  return el;
}
const q = (el: ScreenAreaSelect, sel: string) => el.shadowRoot!.querySelector(sel) as HTMLElement | null;
const btn = (el: ScreenAreaSelect, text: string) =>
  Array.from(el.shadowRoot!.querySelectorAll('button')).find(b => b.textContent!.trim() === text)!;
const ptr = (el: ScreenAreaSelect, type: string, x: number, y: number) =>
  q(el, '.surface')!.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }));

async function open(store: ReturnType<typeof makeStore>) {
  const el = await mount(store);
  btn(el, 'Select area').click();
  await el.updateComplete;
  return el;
}

describe('screen-area-select', () => {
  it('the own tile renders "Select area" only when canSelectScreenShareArea', () => {
    const def = getModule('screen-share')!;
    const ctx = (can: boolean) => ({
      isMe: true,
      connected: true,
      circleView: false,
      myPubKeyB64: 'uhCAkme',
      streamsStore: { canSelectScreenShareArea: can } as any,
    });
    const host = document.createElement('div');
    render(def.renderShare!('uhCAkme', null, ctx(true)), host);
    expect(host.querySelector('screen-area-select')).not.toBeNull();
    render(def.renderShare!('uhCAkme', null, ctx(false)), host);
    expect(host.querySelector('screen-area-select')).toBeNull();
  });

  it('a drag then "Share area" sets the area', async () => {
    const store = makeStore();
    const el = await open(store);
    const onClose = vi.fn();
    el.addEventListener('close', onClose);
    expect(btn(el, 'Share area').hasAttribute('disabled')).toBe(true);
    ptr(el, 'pointerdown', OFF.x + 100, OFF.y + 75);
    ptr(el, 'pointermove', OFF.x + 300, OFF.y + 225);
    ptr(el, 'pointerup', OFF.x + 300, OFF.y + 225);
    await el.updateComplete;
    const box = containedVideoBox(400, 300, 1600, 600)!;
    expect(box.top).toBeGreaterThan(0);
    const expected = selectionToArea(box, 100, 75, 300, 225);
    expect(expected).not.toBeNull();
    btn(el, 'Share area').click();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(store.setScreenShareArea).toHaveBeenCalledTimes(1);
    expect(store.setScreenShareArea).toHaveBeenCalledWith(expected);
  });

  it('a video with no size gives no area', async () => {
    videoW = 0;
    const store = makeStore();
    const el = await open(store);
    ptr(el, 'pointerdown', OFF.x + 100, OFF.y + 75);
    ptr(el, 'pointermove', OFF.x + 300, OFF.y + 225);
    ptr(el, 'pointerup', OFF.x + 300, OFF.y + 225);
    await el.updateComplete;
    expect(btn(el, 'Share area').hasAttribute('disabled')).toBe(true);
    btn(el, 'Share area').click();
    expect(store.setScreenShareArea).not.toHaveBeenCalled();
  });

  it('"Whole screen" sets null', async () => {
    const store = makeStore();
    const el = await open(store);
    btn(el, 'Whole screen').click();
    await vi.waitFor(() => expect(store.setScreenShareArea).toHaveBeenCalledWith(null));
    expect(store.setScreenShareArea).toHaveBeenCalledTimes(1);
  });

  it('"Cancel" sets nothing', async () => {
    const store = makeStore();
    const el = await open(store);
    const onClose = vi.fn();
    el.addEventListener('close', onClose);
    btn(el, 'Cancel').click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(store.setScreenShareArea).not.toHaveBeenCalled();
  });

  it('a dblclick on the surface does not reach the share frame', async () => {
    const store = makeStore();
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    mounted.push(parent);
    const el = document.createElement('screen-area-select') as ScreenAreaSelect;
    el.store = store as any;
    parent.appendChild(el);
    await el.updateComplete;
    btn(el, 'Select area').click();
    await el.updateComplete;
    const onDbl = vi.fn();
    parent.addEventListener('dblclick', onDbl);
    q(el, '.surface')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, composed: true }));
    expect(onDbl).not.toHaveBeenCalled();
    // Negative control: the same event from the parent's own child reaches it.
    const sibling = document.createElement('span');
    parent.appendChild(sibling);
    sibling.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, composed: true }));
    expect(onDbl).toHaveBeenCalledTimes(1);
  });

  it('closes when the share stops', async () => {
    const store = makeStore();
    const el = await open(store);
    const onClose = vi.fn();
    el.addEventListener('close', onClose);
    store.screenShareRawStream = null as any;
    el.requestUpdate();
    await el.updateComplete;
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(store.setScreenShareArea).not.toHaveBeenCalled();
    expect(q(el, '.surface')).toBeNull();
  });
});
