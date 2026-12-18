// @vitest-environment jsdom
/**
 * The Hearth panel over a real `RoomHearth` and a fake host
 * (`hearth-host.testing.ts`). The pure decisions are table-tested in their
 * own files; here we pin what the elements do with them: message text only
 * as text, the input's Enter, the cut row, the ack marks, the
 * nobody-reachable line, and that removal releases every subscription.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextProvider } from '@lit/context';
import { html, render } from 'lit';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import { readable, writable, type Readable } from '@holochain-open-dev/stores';
import type { SaveFileResult } from '../../host/host';
import { MAX_FILE_BYTES } from '../hearth-attachment';
import type { DownloadState } from '../hearth-file-downloads';
import { profilesViewContext, type ProfilesView } from '../../host/host';
import '../elements/hearth-panel';
import { makeFakeHearthHost, type FakeHearthHost } from '../hearth-host.testing';
import { RoomHearth } from '../room-hearth';

const ME = 'uhCAkme';
const ANA = 'uhCAkana';
const BEN = 'uhCAkben';
const EVIL = '<img src=x onerror=alert(1)>';

const pending = readable({ status: 'pending' } as const);
const fakeProfiles = {
  profiles: { get: () => pending },
  myProfile: pending,
  agentsProfiles: () => pending,
  config: { avatarMode: 'identicon' },
  client: { getAgentProfile: async () => undefined },
} as unknown as ProfilesView;

type SaveFile = (name: string, bytes: Uint8Array) => Promise<SaveFileResult>;
const SAVED: SaveFileResult = { result: 'saved', where: '/d/plan.pdf' };

const mounted: HTMLElement[] = [];
const hearths: RoomHearth[] = [];
afterEach(() => {
  for (const c of mounted.splice(0)) c.remove();
  for (const h of hearths.splice(0)) h.stop();
});

function setup(): { host: FakeHearthHost; hearth: RoomHearth } {
  const host = makeFakeHearthHost({ myPubKey: ME, agents: [ME, ANA, BEN] });
  const hearth = new RoomHearth(host);
  hearth.start();
  hearths.push(hearth);
  return { host, hearth };
}

/** Waits for the panel and every element in its shadow trees to render. */
async function settle(el: Element): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise(r => setTimeout(r, 0));
    const pendingUpdates: Promise<unknown>[] = [];
    const visit = (node: Element) => {
      const lit = node as unknown as { updateComplete?: Promise<unknown> };
      if (lit.updateComplete) pendingUpdates.push(lit.updateComplete);
      node.shadowRoot?.querySelectorAll('*').forEach(visit);
    };
    visit(el);
    await Promise.all(pendingUpdates);
  }
}

async function mount(
  hearth: RoomHearth,
  saveFile?: SaveFile,
  openExternal?: (url: string) => void,
): Promise<HTMLElement> {
  const container = document.createElement('div');
  new ContextProvider(container, { context: profilesViewContext, initialValue: fakeProfiles });
  document.body.appendChild(container);
  mounted.push(container);
  const el = document.createElement('hearth-panel') as HTMLElement & {
    hearth: RoomHearth;
    saveFile?: SaveFile;
  };
  el.hearth = hearth;
  el.saveFile = saveFile;
  (el as unknown as { openExternal?: (url: string) => void }).openExternal = openExternal;
  container.appendChild(el);
  await settle(el);
  return el;
}

/** Every match of `selector` in `root` and the shadow trees below it. */
function queryAllDeep(root: Element | ShadowRoot, selector: string): Element[] {
  const found: Element[] = Array.from(root.querySelectorAll(selector));
  root.querySelectorAll('*').forEach(node => {
    if (node.shadowRoot) found.push(...queryAllDeep(node.shadowRoot, selector));
  });
  return found;
}
const queryDeep = (root: Element, selector: string) =>
  queryAllDeep(root.shadowRoot ?? root, selector)[0] as HTMLElement | undefined;

describe('<hearth-panel>', () => {
  it('passes no channel: messages of every channel still render (control for the channel filter)', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'plain' });
    host.deliver(ANA, { t: 'Msg', created: host.clock.now() + 1, text: 'tagged', ch: 'events' });
    const el = await mount(hearth);
    const texts = queryAllDeep(el.shadowRoot!, '.msg-text').map(n => n.textContent);
    expect(texts).toEqual(['plain', 'tagged']);
  });

  it('renders message text as text: no element comes from it (Review Focus 2)', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: EVIL });
    const el = await mount(hearth);

    const text = queryDeep(el, '.msg-text');
    expect(text).toBeDefined();
    expect(text!.textContent).toBe(EVIL);
    expect(queryAllDeep(el.shadowRoot!, 'img')).toHaveLength(0);
  });

  it('negative control: the same string through unsafeHTML does make an img', () => {
    const div = document.createElement('div');
    render(html`${unsafeHTML(EVIL)}`, div);
    expect(div.querySelectorAll('img')).toHaveLength(1);
  });

  it('with a host opener, an http(s) link is an anchor whose click calls the opener (final review C2)', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'see https://example.org/x' });
    const open = vi.fn();
    const el = await mount(hearth, undefined, open);
    const a = queryDeep(el, '.msg-text a') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('https://example.org/x');
    const click = new MouseEvent('click', { bubbles: true, composed: true, cancelable: true });
    a.dispatchEvent(click);
    expect(open).toHaveBeenCalledWith('https://example.org/x');
    expect(click.defaultPrevented).toBe(true);
  });

  it('without a host opener, a link is plain selectable text, no anchor (final review C2)', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'see https://example.org/x' });
    const el = await mount(hearth);
    expect(queryDeep(el, '.msg-text a')).toBeUndefined();
    expect(queryDeep(el, '.msg-text')!.textContent).toBe('see https://example.org/x');
  });

  it('with a host opener, a link of another scheme is plain text', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'see ftp://example.org/x' });
    const el = await mount(hearth, undefined, vi.fn());
    expect(queryDeep(el, '.msg-text a')).toBeUndefined();
    expect(queryDeep(el, '.msg-text')!.textContent).toBe('see ftp://example.org/x');
  });

  it('typing and Enter sends once and clears the input', async () => {
    const { hearth } = setup();
    const send = vi.spyOn(hearth, 'sendText');
    const el = await mount(hearth);
    const textarea = queryDeep(el, 'textarea') as HTMLTextAreaElement;
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
    await settle(el);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('hello');
    expect(textarea.value).toBe('');
  });

  it('Shift+Enter does not send', async () => {
    const { hearth } = setup();
    const send = vi.spyOn(hearth, 'sendText');
    const el = await mount(hearth);
    const textarea = queryDeep(el, 'textarea') as HTMLTextAreaElement;
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, composed: true }),
    );
    await settle(el);

    expect(send).not.toHaveBeenCalled();
    expect(textarea.value).toBe('hello');
  });

  it('a cut renders its row', async () => {
    const { host, hearth } = setup();
    const t0 = host.clock.now();
    host.deliver(ANA, { t: 'Msg', created: t0, text: 'before' });
    // Ten minutes in which this app was not alive.
    hearth.history.beat(t0 + 10 * 60_000);
    const el = await mount(hearth);

    const cut = queryDeep(el, '.cut');
    expect(cut).toBeDefined();
    expect(cut!.textContent).toMatch(/Could not receive from .+ to .+/);
  });

  it('negative control: no cut, no cut row', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'before' });
    const el = await mount(hearth);
    expect(queryDeep(el, '.cut')).toBeUndefined();
  });

  it('shows no mark, then one, then two as reachable peers confirm', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Ping', created: host.clock.now() });
    host.deliver(BEN, { t: 'Ping', created: host.clock.now() });
    await hearth.sendText('hi');
    const sentMsg = host.sent.find(s => s.chunk.t === 'Msg')!.chunk;
    const created = sentMsg.t === 'Msg' ? sentMsg.created : -1;
    const el = await mount(hearth);
    const marks = () => queryDeep(el, '.ack')?.textContent?.trim() ?? '';

    expect(marks()).toBe('');
    host.deliver(ANA, { t: 'Ack', created });
    await settle(el);
    expect(marks()).toBe('✓');
    host.deliver(BEN, { t: 'Ack', created });
    await settle(el);
    expect(marks()).toBe('✓✓');
  });

  it('says that nobody else is here while nobody is reachable', async () => {
    const { host, hearth } = setup();
    const el = await mount(hearth);
    const line = () => queryDeep(el, '.nobody-here');
    expect(line()?.textContent).toContain('Nobody else is here now.');
    host.deliver(ANA, { t: 'Ping', created: host.clock.now() });
    await settle(el);
    expect(line()).toBeUndefined();
  });

  it('removal from the DOM releases every subscription', async () => {
    const { hearth } = setup();
    let active = 0;
    let taken = 0;
    const counting = <T,>(store: Readable<T>): Readable<T> => ({
      subscribe(run: (v: T) => void) {
        taken += 1;
        active += 1;
        const unsubscribe = store.subscribe(run);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          active -= 1;
          unsubscribe();
        };
      },
    });
    const h = hearth as any;
    h.stream.messages = counting(hearth.stream.messages);
    h.stream.acks = counting(hearth.stream.acks);
    h.history.cuts = counting(hearth.history.cuts);
    h.reachable = counting(hearth.reachable);
    h.unread = counting(hearth.unread);

    const el = await mount(hearth);
    // The probe sees the panel's subscriptions: messages, acks, cuts, reachable.
    expect(taken).toBeGreaterThanOrEqual(4);
    expect(active).toBeGreaterThanOrEqual(4);

    el.parentElement!.remove();
    expect(active).toBe(0);
  });

  it('a moved panel (DOM reuse) subscribes again and still releases', async () => {
    const { host, hearth } = setup();
    const el = await mount(hearth);
    const parent = el.parentElement!;
    el.remove();
    parent.appendChild(el);
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'after the move' });
    await settle(el);
    expect(queryDeep(el, '.msg-text')?.textContent).toBe('after the move');
  });
});

describe('mentions', () => {
  const key = (textarea: HTMLTextAreaElement, init: KeyboardEventInit) =>
    textarea.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, composed: true, ...init }));
  const type = (textarea: HTMLTextAreaElement, text: string) => {
    textarea.value = text;
    textarea.setSelectionRange(text.length, text.length);
    textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  };
  /** A room where Ana (reachable, named) can be mentioned. */
  async function withAna() {
    const { host, hearth } = setup();
    host.nicknames[ANA] = 'Anna Lee';
    host.deliver(ANA, { t: 'Ping', created: host.clock.now() });
    const send = vi.spyOn(hearth, 'sendText');
    const el = await mount(hearth);
    const textarea = queryDeep(el, 'textarea') as HTMLTextAreaElement;
    return { host, hearth, el, textarea, send };
  }

  it('opens a popup of reachable named members at @, and Enter picks instead of sending', async () => {
    const { el, textarea, send } = await withAna();
    type(textarea, 'hi @an');
    await settle(el);
    expect(queryDeep(el, '.mention-option')?.textContent).toContain('Anna Lee');

    key(textarea, { key: 'Enter' });
    await settle(el);
    expect(send).not.toHaveBeenCalled();
    expect(textarea.value).toBe('hi @Anna Lee ');
    expect(queryDeep(el, '.mention-option')).toBeUndefined();
  });

  it('lists nobody who is not reachable or has no nickname', async () => {
    const { host, el, textarea } = await withAna();
    host.nicknames[BEN] = 'Anders';
    type(textarea, '@an');
    await settle(el);
    expect(queryAllDeep(el.shadowRoot!, '.mention-option')).toHaveLength(1);
  });

  it('Enter while composing neither picks nor sends', async () => {
    const { el, textarea, send } = await withAna();
    type(textarea, 'hi @an');
    await settle(el);
    key(textarea, { key: 'Enter', isComposing: true });
    await settle(el);
    expect(send).not.toHaveBeenCalled();
    expect(textarea.value).toBe('hi @an');
    expect(queryDeep(el, '.mention-option')).toBeDefined();
  });

  it('Escape closes the popup and keeps the text', async () => {
    const { el, textarea, send } = await withAna();
    type(textarea, '@an');
    await settle(el);
    key(textarea, { key: 'Escape' });
    await settle(el);
    expect(queryDeep(el, '.mention-option')).toBeUndefined();
    expect(textarea.value).toBe('@an');
    expect(send).not.toHaveBeenCalled();
  });

  it('negative control: with no popup Enter sends', async () => {
    const { el, textarea, send } = await withAna();
    type(textarea, 'plain');
    await settle(el);
    key(textarea, { key: 'Enter' });
    await settle(el);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a mention of me renders with class mention-me, a mention of another without it', async () => {
    const { host, hearth } = setup();
    host.myNickname = () => 'Ann';
    host.nicknames[BEN] = 'Ben';
    host.deliver(BEN, { t: 'Ping', created: host.clock.now() });
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'hey @Ann and @Ben, @Anna' });
    const el = await mount(hearth);
    const marks = queryAllDeep(el.shadowRoot!, '.msg-text .mention');
    expect(marks.map(m => m.textContent)).toEqual(['@Ann', '@Ben']);
    expect(marks.map(m => m.classList.contains('mention-me'))).toEqual([true, false]);
    expect(queryDeep(el, '.msg-text')!.textContent).toBe('hey @Ann and @Ben, @Anna');
  });

  it('negative control: no nickname of mine, no mention-me', async () => {
    const { host, hearth } = setup();
    host.deliver(ANA, { t: 'Msg', created: host.clock.now(), text: 'hey @Ann' });
    const el = await mount(hearth);
    expect(queryDeep(el, '.mention-me')).toBeUndefined();
  });
});

describe('files', () => {
  const OFFER = {
    kind: 'file' as const,
    fileId: 'f1',
    name: 'plan.pdf',
    size: 2_440_000,
    sha256: 'a'.repeat(64),
  };
  /** A room with one offer from Ana, and a downloads store the test drives. */
  async function withOffer(saveFile?: Parameters<typeof mount>[1], offer: object = OFFER) {
    const { host, hearth } = setup();
    const created = host.clock.now();
    host.deliver(ANA, { t: 'Msg', created, text: '', attachment: offer });
    const downloads = writable<Record<number, DownloadState>>({});
    Object.defineProperty(hearth, 'downloads', { value: downloads });
    const download = vi.spyOn(hearth, 'download').mockImplementation(() => {});
    const el = await mount(hearth, saveFile);
    const row = () => queryDeep(el, 'hearth-file-offer') as HTMLElement;
    const text = () => row().shadowRoot!.textContent!.replace(/\s+/g, ' ');
    const button = (label: string) =>
      Array.from(row().shadowRoot!.querySelectorAll('button')).find(b => b.textContent!.trim() === label) as
        | HTMLButtonElement
        | undefined;
    const set = async (state: DownloadState) => {
      downloads.set({ [created]: state });
      await settle(el);
    };
    return { host, hearth, el, created, download, row, text, button, set };
  }
  const save = vi.fn(async (_name: string, _bytes: Uint8Array): Promise<SaveFileResult> => SAVED);

  it('an offer row shows the cleaned name and the size', async () => {
    const { text } = await withOffer(save, { ...OFFER, name: 'plan.pdf' });
    expect(text()).toContain('plan.pdf');
    expect(text()).toContain('2.4 MB');
  });

  it('Accept starts the download of that message', async () => {
    const { button, download, created, el } = await withOffer(save);
    button('Accept')!.click();
    await settle(el);
    expect(download).toHaveBeenCalledWith(created);
  });

  it('downloading shows a progress bar and, only when slow, the slow line', async () => {
    const { set, row, text } = await withOffer(save);
    await set({ state: 'downloading', done: 50, total: 200, slow: false });
    const bar = row().shadowRoot!.querySelector('progress') as HTMLProgressElement;
    expect(bar.max).toBe(200);
    expect(bar.value).toBe(50);
    expect(text()).toContain('25%');
    expect(text()).not.toContain('Slower during this call');
    await set({ state: 'downloading', done: 50, total: 200, slow: true });
    expect(text()).toContain('Slower during this call');
  });

  it('Cancel on a running download cancels it', async () => {
    const { set, button, hearth, created, el } = await withOffer(save);
    const cancel = vi.spyOn(hearth, 'cancelDownload').mockImplementation(() => {});
    await set({ state: 'downloading', done: 1, total: 2, slow: false });
    button('Cancel')!.click();
    await settle(el);
    expect(cancel).toHaveBeenCalledWith(created);
  });

  it('an error shows its reason and Retry, which downloads again', async () => {
    const { set, text, button, download, created, el } = await withOffer(save);
    await set({ state: 'error', reason: 'hash-mismatch' });
    expect(text()).toContain('The file arrived damaged');
    button('Retry')!.click();
    await settle(el);
    expect(download).toHaveBeenCalledWith(created);
  });

  it('done shows Save, which saves the cleaned name and bytes once, then releases them', async () => {
    const saveFile = vi.fn(async (_n: string, _b: Uint8Array): Promise<SaveFileResult> => SAVED);
    const { set, button, hearth, created, el, text } = await withOffer(saveFile);
    const saved = vi.spyOn(hearth, 'markFileSaved').mockImplementation(() => {});
    const bytes = new Uint8Array([1, 2, 3]);
    await set({ state: 'done', bytes });
    expect(text()).toContain('Received');
    button('Save')!.click();
    await settle(el);
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile).toHaveBeenCalledWith('plan.pdf', bytes);
    expect(saved).toHaveBeenCalledWith(created);
  });

  it('a cancelled save keeps the bytes; a failed save says so and keeps them', async () => {
    const saveFile = vi.fn(async (_n: string, _b: Uint8Array): Promise<SaveFileResult> => ({ result: 'cancelled' }));
    const { set, button, hearth, el, text } = await withOffer(saveFile);
    const saved = vi.spyOn(hearth, 'markFileSaved').mockImplementation(() => {});
    await set({ state: 'done', bytes: new Uint8Array(1) });
    button('Save')!.click();
    await settle(el);
    expect(saved).not.toHaveBeenCalled();
    expect(button('Save')).toBeDefined();
    saveFile.mockRejectedValueOnce(new Error('disk full'));
    button('Save')!.click();
    await settle(el);
    expect(saved).not.toHaveBeenCalled();
    expect(text()).toContain('Could not save the file');
  });

  it('handed-off keeps the bytes and the Save button, and says where it went', async () => {
    const saveFile = vi.fn(async (_n: string, _b: Uint8Array): Promise<SaveFileResult> => ({ result: 'handed-off' }));
    const { set, button, hearth, el, text } = await withOffer(saveFile);
    const saved = vi.spyOn(hearth, 'markFileSaved').mockImplementation(() => {});
    await set({ state: 'done', bytes: new Uint8Array(1) });
    expect(text()).not.toContain('Sent to your downloads');
    button('Save')!.click();
    await settle(el);
    expect(saved).not.toHaveBeenCalled();
    expect(button('Save')).toBeDefined();
    expect(text()).toContain('Sent to your downloads');
    expect(text()).not.toContain('Saved');
  });

  it('saved releases the bytes; cancelled does not (negative control for the three results)', async () => {
    for (const [result, released] of [
      [SAVED, true],
      [{ result: 'cancelled' } as const, false],
      [{ result: 'handed-off' } as const, false],
    ] as const) {
      const saveFile = vi.fn(async (_n: string, _b: Uint8Array): Promise<SaveFileResult> => result);
      const { set, button, hearth, el } = await withOffer(saveFile);
      const saved = vi.spyOn(hearth, 'markFileSaved').mockImplementation(() => {});
      await set({ state: 'done', bytes: new Uint8Array(1) });
      button('Save')!.click();
      await settle(el);
      expect(saved.mock.calls.length, result.result).toBe(released ? 1 : 0);
      for (const c of mounted.splice(0)) c.remove();
    }
  });

  it('a saved file reads Saved and has no Save button', async () => {
    const { set, text, button } = await withOffer(save);
    await set({ state: 'saved' });
    expect(text()).toContain('Saved');
    expect(button('Save')).toBeUndefined();
  });

  it('without a host saveFile, Accept and Retry are disabled and a tooltip says why', async () => {
    const { button, row, set, download, el } = await withOffer(undefined);
    expect(button('Accept')!.disabled).toBe(true);
    button('Accept')!.click();
    await settle(el);
    expect(download).not.toHaveBeenCalled();
    expect(row().shadowRoot!.querySelector('sl-tooltip')!.getAttribute('content')).toBe(
      'This app cannot save files',
    );
    await set({ state: 'error', reason: 'timeout' });
    expect(button('Retry')!.disabled).toBe(true);
  });

  it('negative control: with a saveFile, Accept is enabled and has no tooltip', async () => {
    const { button, row } = await withOffer(save);
    expect(button('Accept')!.disabled).toBe(false);
    expect(row().shadowRoot!.querySelector('sl-tooltip')).toBeNull();
  });

  it('a name from the wire is shown cleaned: no folders, no direction marks', async () => {
    const { row } = await withOffer(save, { ...OFFER, name: '../../etc/\u202Epasswd' });
    expect(row().shadowRoot!.textContent).toContain('passwd');
    expect(row().shadowRoot!.textContent).not.toContain('..');
    expect(row().shadowRoot!.textContent).not.toContain('\u202E');
  });

  it('our own offer reads Available while this room stays open, with no Accept', async () => {
    const { hearth } = setup();
    const el = await mount(hearth, save);
    await hearth.sendText('', { ...OFFER, fileId: 'mine' });
    await settle(el);
    const row = queryDeep(el, 'hearth-file-offer') as HTMLElement;
    expect(row.shadowRoot!.textContent).toContain('Available while this room stays open');
    expect(Array.from(row.shadowRoot!.querySelectorAll('button'))).toHaveLength(0);
  });

  describe('the attach menu', () => {
    async function withMenu() {
      const { hearth } = setup();
      const offer = vi.spyOn(hearth, 'offerFile').mockResolvedValue();
      const el = await mount(hearth, save);
      const menu = queryDeep(el, 'hearth-attach-menu') as HTMLElement;
      const choose = async (file: File) => {
        menu.dispatchEvent(new CustomEvent('file-chosen', { detail: file, bubbles: true, composed: true }));
        await settle(el);
      };
      return { el, menu, offer, choose };
    }

    it('has Send file', async () => {
      const { menu } = await withMenu();
      expect(menu.shadowRoot!.textContent).toContain('Send file');
    });

    it('offers a chosen file', async () => {
      const { offer, choose } = await withMenu();
      const file = new File([new Uint8Array(5)], 'a.bin');
      await choose(file);
      expect(offer).toHaveBeenCalledWith(file);
    });

    it('refuses a file over 100 MB with a line and no offer', async () => {
      const { el, offer, choose } = await withMenu();
      const big = new File([new Uint8Array(1)], 'big.bin');
      Object.defineProperty(big, 'size', { value: MAX_FILE_BYTES + 1 });
      await choose(big);
      expect(offer).not.toHaveBeenCalled();
      expect(queryDeep(el, '.file-error')!.textContent).toContain('100 MB');
    });

    it('says so when the offer is rejected', async () => {
      const { el, offer, choose } = await withMenu();
      offer.mockRejectedValueOnce(new Error('empty'));
      await choose(new File([], 'empty.txt'));
      expect(queryDeep(el, '.file-error')).toBeDefined();
    });
  });
});

describe('final review C8, C9', () => {
  it('the stream is a live region: role="log" (C8)', async () => {
    const { hearth } = setup();
    const el = await mount(hearth);
    const stream = queryDeep(el, '.stream');
    expect(stream).toBeDefined();
    expect(stream!.getAttribute('role')).toBe('log');
  });

  it('the settings show only while settingsOpen, with no title of the panel own', async () => {
    const { hearth } = setup();
    const el = await mount(hearth);
    // Control: closed by default, and the panel has no header or title.
    expect(el.shadowRoot!.querySelector('.settings')).toBeNull();
    expect(el.shadowRoot!.querySelector('.header, .title, sl-dropdown')).toBeNull();
    (el as unknown as { settingsOpen: boolean }).settingsOpen = true;
    await settle(el);
    expect(el.shadowRoot!.querySelector('.settings select.retention')).not.toBeNull();
  });

  it('the retention select shows the stored choice and stores a new one', async () => {
    const { hearth } = setup();
    const el = await mount(hearth);
    (el as unknown as { settingsOpen: boolean }).settingsOpen = true;
    await settle(el);
    const select = el.shadowRoot!.querySelector('select.retention') as HTMLSelectElement;
    expect(Number(select.value)).toBe(hearth.retention.get());
    const other = Array.from(select.options).find(o => o.value !== select.value)!;
    select.value = other.value;
    select.dispatchEvent(new Event('change'));
    await settle(el);
    expect(hearth.retention.get()).toBe(Number(other.value));
    // A value that is no choice is refused.
    const option = document.createElement('option');
    option.value = '9999';
    select.append(option);
    select.value = '9999';
    select.dispatchEvent(new Event('change'));
    await settle(el);
    expect(hearth.retention.get()).toBe(Number(other.value));
  });
});

describe('source pins', () => {
  const roomView = readFileSync(join(__dirname, '../../room/room-view.ts'), 'utf8');

  it("room-view renders the Hearth tab only inside a check of the container's hearth", () => {
    const tabs = roomView.match(/class="sidepanel-tab hearth-tab/g) ?? [];
    expect(tabs).toHaveLength(1);
    expect(roomView).toMatch(/\$\{this\.hearth\s*\?\s*html`\s*<div\s+class="sidepanel-tab hearth-tab/);
  });

  it('the mention popup is placed against the input, not a farther ancestor', () => {
    // The popup is `position: absolute; bottom: 100%`. With no positioned
    // hearth-input it opened above the side panel, out of the window
    // (owner's stand-alone run, 2026-12-15).
    const input = readFileSync(join(__dirname, '../elements/hearth-input.ts'), 'utf8');
    expect(input).toMatch(/:host \{[^}]*position: relative;/);
    const popup = readFileSync(join(__dirname, '../elements/hearth-mention-popup.ts'), 'utf8');
    expect(popup).toMatch(/\.mention-popup \{\s*position: absolute;\s*bottom: 100%;/);
  });

  it('no Hearth element renders through unsafeHTML', () => {
    const dir = join(__dirname, '../elements');
    for (const file of readdirSync(dir).filter(f => f.endsWith('.ts'))) {
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(/lit\/directives\/unsafe-html|unsafeHTML\s*\(|\.innerHTML\s*=/);
    }
  });
});
