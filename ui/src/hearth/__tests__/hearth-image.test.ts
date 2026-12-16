// @vitest-environment jsdom
/**
 * Pasted images: the input holds a preview and sends it with `sendText`, the
 * limits follow `decideImageLimits`, and a received image renders as an
 * `<img>` only after `parseAttachment`. The `fitWithin` block is copied from
 * Moss `src/renderer/src/groups/foyer-attachment.test.ts` at 3ae5522c.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextProvider } from '@lit/context';
import { readable } from '@holochain-open-dev/stores';
import { profilesViewContext, type ProfilesView } from '../../host/host';
import '../elements/hearth-panel';
import { fitWithin, scaleImage } from '../elements/hearth-image-scale';
import type { ImageAttachment } from '../hearth-attachment';
import { decideImageLimits } from '../hearth-attachment';
import { makeFakeHearthHost } from '../hearth-host.testing';
import { RoomHearth } from '../room-hearth';
import { webp } from './webp-helper';

const ME = 'uhCAkme';
const ANA = 'uhCAkana';
const BEN = 'uhCAkben';

const pending = readable({ status: 'pending' } as const);
const fakeProfiles = {
  profiles: { get: () => pending },
  myProfile: pending,
  agentsProfiles: () => pending,
  config: { avatarMode: 'identicon' },
  client: { getAgentProfile: async () => undefined },
} as unknown as ProfilesView;

const mounted: HTMLElement[] = [];
const hearths: RoomHearth[] = [];
afterEach(() => {
  for (const c of mounted.splice(0)) c.remove();
  for (const h of hearths.splice(0)) h.stop();
});

function setup() {
  const host = makeFakeHearthHost({ myPubKey: ME, agents: [ME, ANA, BEN] });
  const hearth = new RoomHearth(host);
  hearth.start();
  hearths.push(hearth);
  return { host, hearth };
}

async function settle(el: Element): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise(r => setTimeout(r, 0));
    const updates: Promise<unknown>[] = [];
    const visit = (node: Element) => {
      const lit = node as unknown as { updateComplete?: Promise<unknown> };
      if (lit.updateComplete) updates.push(lit.updateComplete);
      node.shadowRoot?.querySelectorAll('*').forEach(visit);
    };
    visit(el);
    await Promise.all(updates);
  }
}

async function mount(hearth: RoomHearth): Promise<HTMLElement> {
  const container = document.createElement('div');
  new ContextProvider(container, { context: profilesViewContext, initialValue: fakeProfiles });
  document.body.appendChild(container);
  mounted.push(container);
  const el = document.createElement('hearth-panel') as HTMLElement & { hearth: RoomHearth };
  el.hearth = hearth;
  container.appendChild(el);
  await settle(el);
  return el;
}

function queryAllDeep(root: Element | ShadowRoot, selector: string): Element[] {
  const found: Element[] = Array.from(root.querySelectorAll(selector));
  root.querySelectorAll('*').forEach(node => {
    if (node.shadowRoot) found.push(...queryAllDeep(node.shadowRoot, selector));
  });
  return found;
}
const queryDeep = (root: Element, selector: string) =>
  queryAllDeep(root.shadowRoot ?? root, selector)[0] as HTMLElement | undefined;

type Scale = (file: Blob, limits: { maxSide: number; maxBytes: number }) => Promise<ImageAttachment | undefined>;

const ATTACHMENT: ImageAttachment = {
  kind: 'image',
  dataUrl: webp('VP8X', 40, 30),
  width: 40,
  height: 30,
};

/** Mounts the panel and gives its input the injected scaler and encoder check. */
async function mountWithImages(
  hearth: RoomHearth,
  scale: Scale,
  canEncode = true,
): Promise<{ el: HTMLElement; input: HTMLElement }> {
  const el = await mount(hearth);
  const input = queryDeep(el, 'hearth-input') as HTMLElement & Record<string, unknown>;
  input.scaleImage = scale;
  input.canEncodeWebp = async () => canEncode;
  await settle(el);
  return { el, input };
}

async function paste(el: HTMLElement, input: HTMLElement) {
  const textarea = queryDeep(input, 'textarea') as HTMLTextAreaElement;
  const file = new File([new Uint8Array([1, 2, 3])], 'p.png', { type: 'image/png' });
  const event = new Event('paste', { bubbles: true, composed: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: () => '', files: [file] },
  });
  textarea.dispatchEvent(event);
  await settle(el);
}

describe('the draft survives the panel (final review C1)', () => {
  async function typeText(input: HTMLElement, text: string) {
    const textarea = queryDeep(input, 'textarea') as HTMLTextAreaElement;
    textarea.value = text;
    textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }

  it('an unmount and a new mount keep the typed text and the pasted image', async () => {
    const { hearth } = setup();
    const first = await mountWithImages(hearth, async () => ATTACHMENT);
    await typeText(first.input, 'half a thought');
    await paste(first.el, first.input);
    first.el.remove();

    const second = await mount(hearth);
    const input = queryDeep(second, 'hearth-input')!;
    expect((queryDeep(input, 'textarea') as HTMLTextAreaElement).value).toBe('half a thought');
    expect(queryDeep(input, '.attachment img')?.getAttribute('src')).toBe(ATTACHMENT.dataUrl);
  });

  it('send clears it: a new mount after a send is empty', async () => {
    const { hearth } = setup();
    const first = await mountWithImages(hearth, async () => ATTACHMENT);
    await typeText(first.input, 'sent words');
    await paste(first.el, first.input);
    (queryDeep(first.input, 'textarea') as HTMLTextAreaElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }),
    );
    await settle(first.el);
    first.el.remove();

    const second = await mount(hearth);
    const input = queryDeep(second, 'hearth-input')!;
    expect((queryDeep(input, 'textarea') as HTMLTextAreaElement).value).toBe('');
    expect(queryDeep(input, '.attachment img')).toBeUndefined();
  });

  it('Escape in the textarea with no popup open does not reach a document listener', async () => {
    const { hearth } = setup();
    const el = await mount(hearth);
    const heard = vi.fn();
    document.addEventListener('keydown', heard);
    try {
      const textarea = queryDeep(el, 'textarea') as HTMLTextAreaElement;
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      expect(heard).not.toHaveBeenCalled();
      // Negative control: another key does reach it.
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, composed: true }));
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', heard);
    }
  });
});

describe('pasted image in the input', () => {
  it('holds a preview above the input and sends nothing', async () => {
    const { hearth } = setup();
    const send = vi.spyOn(hearth, 'sendText');
    const { el, input } = await mountWithImages(hearth, async () => ATTACHMENT);
    await paste(el, input);

    const preview = queryDeep(input, '.attachment img') as HTMLImageElement;
    expect(preview.getAttribute('src')).toBe(ATTACHMENT.dataUrl);
    expect(send).not.toHaveBeenCalled();
  });

  it('Send calls sendText(text, attachment)', async () => {
    const { hearth } = setup();
    const send = vi.spyOn(hearth, 'sendText');
    const { el, input } = await mountWithImages(hearth, async () => ATTACHMENT);
    await paste(el, input);
    const textarea = queryDeep(input, 'textarea') as HTMLTextAreaElement;
    textarea.value = 'look';
    textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    (queryDeep(input, '.send') as HTMLButtonElement).click();
    await settle(el);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('look', ATTACHMENT);
    expect(queryDeep(input, '.attachment')).toBeUndefined();
  });

  it('the remove button drops it', async () => {
    const { hearth } = setup();
    const { el, input } = await mountWithImages(hearth, async () => ATTACHMENT);
    await paste(el, input);
    (queryDeep(input, '.remove-attachment') as HTMLButtonElement).click();
    await settle(el);
    expect(queryDeep(input, '.attachment')).toBeUndefined();
  });

  it('without WebP encoding a paste says so and holds nothing', async () => {
    const { hearth } = setup();
    const scale = vi.fn<Parameters<Scale>, ReturnType<Scale>>(async () => ATTACHMENT);
    const { el, input } = await mountWithImages(hearth, scale, false);
    await paste(el, input);

    expect(queryDeep(input, '.attachment')).toBeUndefined();
    expect(queryDeep(input, '.image-error')!.textContent).toContain('This app cannot send images');
    expect(scale).not.toHaveBeenCalled();
  });

  it('an image that cannot be made small enough holds nothing and says so', async () => {
    const { hearth } = setup();
    const { el, input } = await mountWithImages(hearth, async () => undefined);
    await paste(el, input);
    expect(queryDeep(input, '.attachment')).toBeUndefined();
    expect(queryDeep(input, '.image-error')).toBeDefined();
  });

  it.each([false, true])('passes decideImageLimits(anyTargetOnSignalsMedia=%s) to the scaler', async onSignals => {
    const { hearth, host } = setup();
    host.signalsMediaTargets = () => (onSignals ? [ANA] : []);
    // Only the reachable are targets; make ANA reachable.
    host.deliver(ANA, { t: 'Ping', created: host.clock.now() });
    const scale = vi.fn<Parameters<Scale>, ReturnType<Scale>>(async () => ATTACHMENT);
    const { el, input } = await mountWithImages(hearth, scale);
    await paste(el, input);

    expect(scale).toHaveBeenCalledTimes(1);
    expect(scale.mock.calls[0][1]).toEqual(decideImageLimits({ anyTargetOnSignalsMedia: onSignals }));
  });
});

describe('a received image', () => {
  it('renders as an img with width and height from the parsed attachment', async () => {
    const { hearth, host } = setup();
    const dataUrl = webp('VP8X', 40, 30);
    host.deliver(ANA, {
      t: 'Msg',
      created: host.clock.now(),
      text: 'pic',
      // The sender's claimed size is wrong; the parse reads it from the image.
      attachment: { kind: 'image', dataUrl, width: 9999, height: 1 },
    });
    const el = await mount(hearth);
    const img = queryDeep(el, '.msg-image') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(dataUrl);
    expect(img.getAttribute('width')).toBe('40');
    expect(img.getAttribute('height')).toBe('30');

    // A click asks the page for the large view, with the same image.
    const asked: string[] = [];
    el.addEventListener('hearth-show-image', e =>
      asked.push((e as CustomEvent<{ dataUrl: string }>).detail.dataUrl),
    );
    img.click();
    expect(asked).toEqual([dataUrl]);
  });

  it('a message whose attachment failed the parse shows its text only', async () => {
    const { hearth, host } = setup();
    host.deliver(ANA, {
      t: 'Msg',
      created: host.clock.now(),
      text: 'pic',
      attachment: { kind: 'image', dataUrl: 'data:image/svg+xml;base64,AAAA', width: 1, height: 1 },
    });
    const el = await mount(hearth);
    expect(queryDeep(el, '.msg-text')!.textContent).toBe('pic');
    expect(queryAllDeep(el.shadowRoot!, '.msg-image')).toHaveLength(0);
  });
});

describe('RoomHearth.anyTargetOnSignalsMedia', () => {
  it('is true only when a message target is on the signals-media carrier', () => {
    const { hearth, host } = setup();
    host.deliver(ANA, { t: 'Ping', created: host.clock.now() });
    host.signalsMediaTargets = () => [];
    expect(hearth.anyTargetOnSignalsMedia()).toBe(false);
    host.signalsMediaTargets = () => [ANA];
    expect(hearth.anyTargetOnSignalsMedia()).toBe(true);
    // Not a target (nobody heard from BEN): does not count.
    host.signalsMediaTargets = () => [BEN];
    expect(hearth.anyTargetOnSignalsMedia()).toBe(false);
  });
});

describe('fitWithin', () => {
  it('scales the longest side down and never up', () => {
    expect(fitWithin(4000, 3000, 1280)).toEqual({ width: 1280, height: 960 });
    expect(fitWithin(3000, 4000, 1280)).toEqual({ width: 960, height: 1280 });
    expect(fitWithin(300, 200, 1280)).toEqual({ width: 300, height: 200 });
  });

  it('keeps at least one pixel', () => {
    expect(fitWithin(5000, 2, 1280)).toEqual({ width: 1280, height: 1 });
  });
});

describe('scaleImage', () => {
  const LIMITS = { maxSide: 100, maxBytes: 300 };
  let ctx: object | null;
  let encoded: Array<{ size: number; type: string }>;
  let sizes: Array<[number, number]>;
  const close = vi.fn();

  beforeEach(() => {
    ctx = { drawImage: () => {} };
    encoded = [];
    sizes = [];
    vi.stubGlobal('createImageBitmap', async () => ({ width: 400, height: 200, close }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ctx) as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      this: HTMLCanvasElement,
      cb: BlobCallback,
    ) {
      sizes.push([this.width, this.height]);
      const next = encoded.shift() ?? { size: 1, type: 'image/webp' };
      cb(new Blob(['a'.repeat(next.size)], { type: next.type }));
    } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accepts a blob exactly at maxBytes even though its data URL has more characters', async () => {
    encoded = [{ size: 300, type: 'image/webp' }];
    const image = await scaleImage(new Blob(['x']), LIMITS);
    expect(image?.dataUrl.length).toBeGreaterThan(LIMITS.maxBytes);
    expect(image).toMatchObject({ kind: 'image', width: 100, height: 50 });
  });

  it('steps quality and then size down while the blob is over the limit', async () => {
    // Five qualities at 100 px all too large, then the next size fits.
    encoded = [
      ...Array.from({ length: 5 }, () => ({ size: 301, type: 'image/webp' })),
      { size: 10, type: 'image/webp' },
    ];
    const image = await scaleImage(new Blob(['x']), LIMITS);
    expect(sizes).toHaveLength(6);
    expect(sizes[0]).toEqual([100, 50]);
    expect(sizes[5]).toEqual([50, 25]);
    expect(image).toMatchObject({ width: 50, height: 25 });
  });

  it('returns undefined for a result that is not WebP', async () => {
    encoded = [{ size: 10, type: 'image/png' }];
    expect(await scaleImage(new Blob(['x']), LIMITS)).toBeUndefined();
  });

  it('returns undefined when the canvas has no 2d context', async () => {
    ctx = null;
    expect(await scaleImage(new Blob(['x']), LIMITS)).toBeUndefined();
    expect(sizes).toHaveLength(0);
  });

  it('returns undefined and closes the bitmap when nothing fits', async () => {
    encoded = Array.from({ length: 200 }, () => ({ size: 301, type: 'image/webp' }));
    expect(await scaleImage(new Blob(['x']), LIMITS)).toBeUndefined();
    expect(close).toHaveBeenCalled();
  });
});
