// @vitest-environment jsdom
/**
 * Render pins of the Hearth's surfaces in `<room-view>` (final review C4,
 * C8): the toolbar button, its unread badge read through the element's own
 * `unread` subscription, the tab's `setVisible` calls, the Moss switch and
 * the "Turn off" menu item, and their accessibility attributes.
 *
 * The element is mounted for real over a real `StreamsStore` on the fakes
 * of `store-deps.testing.ts`, as in `host-without-assets.test.ts`. The
 * Hearth is a stub with a writable `unread` store and a `setVisible` spy;
 * `<hearth-panel>` is mocked out, so the tab's content is an unknown
 * element and its slotted menu item stays in room-view's shadow root.
 * Each case has a negative control.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readable, writable } from 'svelte/store';

vi.mock('../elements/hearth-panel', () => ({}));

import '../../room/room-view';
import { StreamsStore } from '../../streams-store';
import { FakeLogger, makeFakeDeps } from '../../store-deps.testing';
import { ContextProvider } from '@lit/context';
import {
  presenceHostContext,
  profilesViewContext,
  type PresenceHost,
  type ProfilesView,
} from '../../host/host';
import { roomStoreContext, streamsStoreContext } from '../../contexts';
import type { RoomStore } from '../../room/room-store';
import { HEARTH_ENABLED_IN_MOSS_KEY } from '../hearth-enabled';
import type { HearthUnread } from '../room-hearth';

const mounted: HTMLElement[] = [];
const stores: StreamsStore[] = [];

/** jsdom has no layout: the window's width, as room-view reads it. */
function setWindowWidth(px: number) {
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: px });
}

afterEach(() => {
  delete (document.documentElement as any).clientWidth;
  for (const el of mounted.splice(0)) el.remove();
  for (const store of stores.splice(0)) store.disconnect('test');
  window.localStorage.clear();
});

function fakeHost(kind: 'moss' | 'standalone'): PresenceHost {
  return {
    kind,
    appClient: {} as any,
    view: { type: 'main' },
    profiles: {} as any,
    createCloneCell: async () => ({}) as any,
    canCreateSharedRooms: async () => true,
    spaceName: async () => undefined,
    bootstrapUrl: async () => undefined,
  } as PresenceHost;
}

const pending = readable({ status: 'pending' } as const);
const fakeProfiles = {
  profiles: { get: () => pending },
  myProfile: pending,
  agentsProfiles: () => pending,
  config: { avatarMode: 'identicon' },
  client: { getAgentProfile: async () => undefined },
} as unknown as ProfilesView;

function stubHearth() {
  const unread = writable<HearthUnread>({ count: 0, mentioned: false });
  return { unread, setVisible: vi.fn() };
}

async function mountRoomView(
  kind: 'moss' | 'standalone',
  hearth: ReturnType<typeof stubHearth> | undefined,
  skin?: string,
): Promise<any> {
  const fakes = makeFakeDeps();
  const store = new StreamsStore(fakes.deps, new FakeLogger().asPresenceLogger());
  store.start();
  stores.push(store);
  const roomStore = {
    client: {
      client: { myPubKey: new Uint8Array(39).fill(1) },
      roleName: 'presence',
      getRoomInfo: async () => undefined,
    },
    agentJoinedAt: readable({ status: 'complete', value: new Map() }),
  } as unknown as RoomStore;

  const container = document.createElement('div');
  new ContextProvider(container, { context: presenceHostContext, initialValue: fakeHost(kind) });
  new ContextProvider(container, { context: profilesViewContext, initialValue: fakeProfiles });
  new ContextProvider(container, { context: streamsStoreContext, initialValue: store });
  new ContextProvider(container, { context: roomStoreContext, initialValue: roomStore });
  document.body.appendChild(container);
  mounted.push(container);

  const el = document.createElement('room-view') as any;
  el.wal = { hrl: [new Uint8Array(39), new Uint8Array(39)] };
  el.hearth = hearth;
  if (skin) el.skin = skin;
  container.appendChild(el);
  await el.updateComplete;
  await new Promise(r => setTimeout(r, 0));
  await el.updateComplete;
  return el;
}

/** Opens the call settings menu, where the Moss switch lives. */
async function openSettings(el: any) {
  el._showViewSettings = true;
  await el.updateComplete;
}

const $ = (el: any, sel: string) => (el.shadowRoot as ShadowRoot).querySelector(sel) as HTMLElement | null;

describe('the Hearth toolbar button (final review C4)', () => {
  it('renders while the room has a Hearth', async () => {
    const el = await mountRoomView('standalone', stubHearth());
    expect($(el, '.hearth-button')).not.toBeNull();
  });

  it('negative control: no Hearth, no button and no tab', async () => {
    const el = await mountRoomView('standalone', undefined);
    expect($(el, '.hearth-button')).toBeNull();
    el._showAttachmentsPanel = true;
    await el.updateComplete;
    expect($(el, '.hearth-tab')).toBeNull();
  });

  it('shows the count and the mention color from the Hearth`s unread store', async () => {
    const hearth = stubHearth();
    const el = await mountRoomView('standalone', hearth);
    // Control: nothing unread, no badge.
    expect($(el, '.hearth-unread')).toBeNull();
    hearth.unread.set({ count: 3, mentioned: false });
    await el.updateComplete;
    expect($(el, '.hearth-unread')?.textContent?.trim()).toBe('3');
    expect($(el, '.hearth-unread')?.classList.contains('mentioned')).toBe(false);
    hearth.unread.set({ count: 4, mentioned: true });
    await el.updateComplete;
    expect($(el, '.hearth-unread')?.textContent?.trim()).toBe('4');
    expect($(el, '.hearth-unread')?.classList.contains('mentioned')).toBe(true);
  });

  it('names the unread count in its aria-label (C8)', async () => {
    const hearth = stubHearth();
    const el = await mountRoomView('standalone', hearth);
    const label0 = $(el, '.hearth-button')!.getAttribute('aria-label')!;
    expect(label0).not.toMatch(/\d/);
    hearth.unread.set({ count: 5, mentioned: false });
    await el.updateComplete;
    expect($(el, '.hearth-button')!.getAttribute('aria-label')).toContain('5');
  });
});

describe('the Hearth tab tells the Hearth when it is shown (final review C4)', () => {
  it('opening the tab calls setVisible(true), closing it setVisible(false)', async () => {
    const hearth = stubHearth();
    const el = await mountRoomView('standalone', hearth);
    // Control: nothing is called while the tab was never shown.
    expect(hearth.setVisible).not.toHaveBeenCalled();
    $(el, '.hearth-button')!.click();
    await el.updateComplete;
    expect(hearth.setVisible).toHaveBeenLastCalledWith(true);
    $(el, '.hearth-button')!.click();
    await el.updateComplete;
    expect(hearth.setVisible).toHaveBeenLastCalledWith(false);
    expect(hearth.setVisible).toHaveBeenCalledTimes(2);
  });

  it('the tab has role="tab" and selects the Hearth (C8)', async () => {
    const hearth = stubHearth();
    const el = await mountRoomView('standalone', hearth);
    el._showAttachmentsPanel = true;
    el._panelMode = 'people';
    await el.updateComplete;
    const tab = $(el, '.hearth-tab')!;
    expect(tab.getAttribute('role')).toBe('tab');
    expect(tab.getAttribute('aria-selected')).toBe('false');
    tab.click();
    await el.updateComplete;
    expect($(el, '.hearth-tab')!.getAttribute('aria-selected')).toBe('true');
    expect(hearth.setVisible).toHaveBeenLastCalledWith(true);
  });
});

describe('the Moss Hearth switch (final review C4, C8)', () => {
  it('renders in Moss and writes the enabled key on click', async () => {
    const el = await mountRoomView('moss', stubHearth());
    await openSettings(el);
    const sw = $(el, '.hearth-switch')!;
    expect(sw).not.toBeNull();
    // Off by default in Moss.
    expect(sw.getAttribute('aria-checked')).toBe('false');
    sw.click();
    await el.updateComplete;
    expect(window.localStorage.getItem(HEARTH_ENABLED_IN_MOSS_KEY)).toBe('true');
    expect($(el, '.hearth-switch')!.getAttribute('aria-checked')).toBe('true');
    $(el, '.hearth-switch')!.click();
    await el.updateComplete;
    expect(window.localStorage.getItem(HEARTH_ENABLED_IN_MOSS_KEY)).toBe('false');
  });

  it('negative control: the stand-alone app has no switch', async () => {
    const el = await mountRoomView('standalone', stubHearth());
    await openSettings(el);
    // The menu is open: its Video row renders.
    expect((el.shadowRoot as ShadowRoot).textContent).toContain('Auto-join');
    expect($(el, '.hearth-switch')).toBeNull();
  });

  it('acts on Space and on Enter (C8)', async () => {
    const el = await mountRoomView('moss', stubHearth());
    await openSettings(el);
    // Control: another key does nothing.
    $(el, '.hearth-switch')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    await el.updateComplete;
    expect(window.localStorage.getItem(HEARTH_ENABLED_IN_MOSS_KEY)).toBeNull();
    $(el, '.hearth-switch')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await el.updateComplete;
    expect(window.localStorage.getItem(HEARTH_ENABLED_IN_MOSS_KEY)).toBe('true');
    $(el, '.hearth-switch')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await el.updateComplete;
    expect(window.localStorage.getItem(HEARTH_ENABLED_IN_MOSS_KEY)).toBe('false');
  });

  it('"Turn off the room Hearth" writes the key false, in Moss only', async () => {
    const el = await mountRoomView('moss', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    await el.updateComplete;
    const item = $(el, 'hearth-panel button.hearth-off')!;
    expect(item).not.toBeNull();
    item.click();
    await el.updateComplete;
    expect(window.localStorage.getItem(HEARTH_ENABLED_IN_MOSS_KEY)).toBe('false');

    // Negative control: the stand-alone app has no such item.
    const other = await mountRoomView('standalone', stubHearth());
    other._showAttachmentsPanel = true;
    other._panelMode = 'hearth';
    await other.updateComplete;
    expect($(other, 'hearth-panel')).not.toBeNull();
    expect($(other, 'hearth-panel button.hearth-off')).toBeNull();
  });

  it('the gear in the Hearth tab opens the panel settings', async () => {
    const el = await mountRoomView('standalone', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'people';
    await el.updateComplete;
    // Control: no gear while another tab is shown.
    expect($(el, '.hearth-tab-gear')).toBeNull();
    el._panelMode = 'hearth';
    await el.updateComplete;
    const panel = $(el, 'hearth-panel') as HTMLElement & { settingsOpen: boolean };
    expect(panel.settingsOpen).toBe(false);
    $(el, '.hearth-tab-gear')!.click();
    await el.updateComplete;
    expect(panel.settingsOpen).toBe(true);
  });

  it('the side panel is docked: an outside click or Escape does not close it', async () => {
    setWindowWidth(1200);
    const el = await mountRoomView('standalone', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    await el.updateComplete;
    el.closeClosables();
    await el.updateComplete;
    expect(el._showAttachmentsPanel).toBe(true);
    expect($(el, '.attachment-panel .side-panel-resize')).not.toBeNull();
    // The room gives the panel its width; closed, it gives none.
    expect(el.style.getPropertyValue('--side-panel-width')).toBe(`${el._sidePanelWidthNow()}px`);
    expect(el._sidePanelWidthNow()).toBe(400);
    // The dock stays mounted so the panel can slide; `open` moves it in.
    expect($(el, '.side-panel-dock.open .side-panel-slide .attachment-panel')).not.toBeNull();
    el._showAttachmentsPanel = false;
    await el.updateComplete;
    expect(el.style.getPropertyValue('--side-panel-width')).toBe('0px');
    expect($(el, '.side-panel-dock')).not.toBeNull();
    expect($(el, '.side-panel-dock.open')).toBeNull();
    expect($(el, '.attachment-panel')).toBeNull();
    expect(el.style.getPropertyValue('--side-panel-dock-width')).not.toBe('0px');
  });

  it('a Hearth image opens large over the room and a click closes it', async () => {
    const el = await mountRoomView('standalone', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    await el.updateComplete;
    expect($(el, '.hearth-image-view')).toBeNull();
    $(el, 'hearth-panel')!.dispatchEvent(
      new CustomEvent('hearth-show-image', { detail: { dataUrl: 'data:image/webp;base64,AA' }, bubbles: true, composed: true }),
    );
    await el.updateComplete;
    const view = $(el, '.hearth-image-view')!;
    expect(view.querySelector('img')!.getAttribute('src')).toBe('data:image/webp;base64,AA');
    view.click();
    await el.updateComplete;
    expect($(el, '.hearth-image-view')).toBeNull();
  });

  it('the large image has a frame and a close button', async () => {
    const el = await mountRoomView('standalone', stubHearth());
    el._hearthImage = 'data:image/webp;base64,AA';
    await el.updateComplete;
    const close = $(el, '.hearth-image-frame .hearth-image-close') as HTMLElement;
    expect($(el, '.hearth-image-frame img')).not.toBeNull();
    close.click();
    await el.updateComplete;
    expect($(el, '.hearth-image-view')).toBeNull();
  });

  it('a window too narrow to dock: the panel lies over the room and an outside click closes it', async () => {
    setWindowWidth(500);
    const el = await mountRoomView('standalone', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    await el.updateComplete;
    // The room gives up no width; the dock has the panel's.
    expect(el.style.getPropertyValue('--side-panel-width')).toBe('0px');
    expect(el.style.getPropertyValue('--side-panel-dock-width')).toBe('400px');
    el.closeClosables();
    await el.updateComplete;
    expect(el._showAttachmentsPanel).toBe(false);
  });

  it('a drag on the resize bar sets the width, keeps it on the device and ends cleanly', async () => {
    setWindowWidth(1200);
    const el = await mountRoomView('standalone', stubHearth());
    el.getBoundingClientRect = () => ({ right: 1200 }) as DOMRect;
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    await el.updateComplete;
    const bar = $(el, '.side-panel-resize')!;
    const pointer = (type: string, clientX: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { clientX, pointerId: 1 });
      bar.dispatchEvent(e);
    };
    // A move with no button held does nothing.
    pointer('pointermove', 600);
    expect(el._sidePanelWidth).toBe(400);
    pointer('pointerdown', 800);
    expect(el.hasAttribute('side-panel-dragging')).toBe(true);
    pointer('pointermove', 700);
    await el.updateComplete;
    expect(el._sidePanelWidth).toBe(500);
    expect(el.style.getPropertyValue('--side-panel-width')).toBe('500px');
    // Past the room's minimum, the width stops.
    pointer('pointermove', 100);
    expect(el._sidePanelWidth).toBe(800);
    pointer('pointerup', 100);
    expect(el.hasAttribute('side-panel-dragging')).toBe(false);
    expect(window.localStorage.getItem('sidePanelWidth')).toBe('800');
    pointer('pointermove', 900);
    expect(el._sidePanelWidth).toBe(800);
  });

  it('a panel that closes under a drag ends the drag; so does a lost capture', async () => {
    setWindowWidth(1200);
    const el = await mountRoomView('standalone', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    await el.updateComplete;
    const down = () => {
      const e = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.assign(e, { clientX: 800, pointerId: 1 });
      $(el, '.side-panel-resize')!.dispatchEvent(e);
    };
    down();
    el._showAttachmentsPanel = false;
    await el.updateComplete;
    expect(el.hasAttribute('side-panel-dragging')).toBe(false);
    el._showAttachmentsPanel = true;
    await el.updateComplete;
    down();
    $(el, '.side-panel-resize')!.dispatchEvent(new Event('lostpointercapture'));
    expect(el.hasAttribute('side-panel-dragging')).toBe(false);
  });

  it('a stored width is read at mount; garbage gives the default', async () => {
    setWindowWidth(1400);
    window.localStorage.setItem('sidePanelWidth', '520');
    expect((await mountRoomView('standalone', stubHearth()))._sidePanelWidth).toBe(520);
    window.localStorage.setItem('sidePanelWidth', 'wide');
    expect((await mountRoomView('standalone', stubHearth()))._sidePanelWidth).toBe(400);
  });

  it('Escape (closeClosables) closes the large image', async () => {
    const el = await mountRoomView('standalone', stubHearth());
    el._hearthImage = 'data:image/webp;base64,AA';
    await el.updateComplete;
    el.closeClosables();
    await el.updateComplete;
    expect($(el, '.hearth-image-view')).toBeNull();
  });

  it('the Hearth settings close with the tab', async () => {
    setWindowWidth(1200);
    const el = await mountRoomView('standalone', stubHearth());
    el._showAttachmentsPanel = true;
    el._panelMode = 'hearth';
    el._hearthSettingsOpen = true;
    await el.updateComplete;
    expect(el._hearthSettingsOpen).toBe(true);
    el._panelMode = 'people';
    await el.updateComplete;
    expect(el._hearthSettingsOpen).toBe(false);
  });

  // jsdom computes no layout, so the rules that do the docking are pinned
  // as source. Each is one a review's mutation left green.
  it('source pins: the room gives the panel its width, and the closed dock takes no clicks', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'room', 'room-view.ts'), 'utf8');
    const rule = (selector: string) => {
      const at = src.indexOf(`      ${selector} {\n`);
      expect(at, selector).toBeGreaterThan(-1);
      return src.slice(at, src.indexOf('\n      }', at));
    };
    expect(rule(':host')).toContain('padding-right: var(--side-panel-width, 0px);');
    expect(rule('.toggles-panel')).toContain('right: calc(10px + var(--side-panel-width, 0px));');
    expect(rule('.toggles-panel')).toContain('max-width: calc(100vw - 20px - var(--side-panel-width, 0px));');
    expect(rule('.side-panel-dock')).toContain('pointer-events: none;');
    expect(rule('.side-panel-dock')).toContain('overflow: hidden;');
    expect(rule('.side-panel-slide')).toContain('transform: translateX(100%);');
    expect(rule('.side-panel-dock.open .side-panel-slide')).toContain('transform: none;');
    // The grid's column choice reads the room's width, not the window's.
    expect(src).toContain('doc.clientWidth - this._sidePanelWidthNow()');
  });
});

async function openHearthTab(el: any) {
  el._showAttachmentsPanel = true;
  el._panelMode = 'hearth';
  await el.updateComplete;
  return el;
}

describe('room-view: the side panel header under the skin (Call-people-desktop segments)', () => {
  const segments = (el: any) =>
    [...el.shadowRoot.querySelectorAll('.skin-tabs .skin-tab')] as HTMLElement[];
  const label = (b: HTMLElement) => b.textContent!.replace(/\s+/g, ' ').trim();

  it('on the Thread tab: segments People and Thread (Thread selected), the subtitle, a gear and a close X', async () => {
    const el = await openHearthTab(await mountRoomView('standalone', stubHearth(), 'resonance'));
    const head = $(el, '.skin-panel-head')!;
    expect(head).not.toBeNull();
    expect(segments(el).map(label)).toEqual(['People', 'Thread']);
    expect(segments(el).map(b => b.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    expect(segments(el).every(b => b.getAttribute('role') === 'tab')).toBe(true);
    expect($(el, '.thread-subtitle')!.textContent!.trim()).toBe('Only people here now get these messages');
    expect(head.querySelector('.thread-gear svg')).not.toBeNull();
    expect(head.querySelector('.thread-close svg')).not.toBeNull();
    // The classic strip and close row are not drawn under the skin.
    expect($(el, '.sidepanel-tabs')).toBeNull();
    expect($(el, '.close-panel')).toBeNull();
    const panel = $(el, 'hearth-panel') as any;
    // hearth-panel is mocked out here, so the property is what room-view set.
    expect(panel.skin).toBe('resonance');
    expect(panel.sendIcon).toBeTruthy();
  });

  it('on the People tab: the same segments with People selected, a close X and no gear or subtitle', async () => {
    const el = await openHearthTab(await mountRoomView('standalone', stubHearth(), 'resonance'));
    el._panelMode = 'people';
    await el.updateComplete;
    expect(segments(el).map(b => b.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    expect($(el, '.thread-gear')).toBeNull();
    expect($(el, '.thread-subtitle')).toBeNull();
    expect($(el, '.thread-close')).not.toBeNull();
  });

  it('a segment switches the tab; Thread shows the unread count', async () => {
    const el = await openHearthTab(await mountRoomView('standalone', stubHearth(), 'resonance'));
    segments(el)[0].click();
    await el.updateComplete;
    expect(el._panelMode).toBe('people');
    el.hearth.unread.set({ count: 3, mentioned: false });
    await el.updateComplete;
    expect(segments(el)[1].querySelector('.skin-tab-count')!.textContent!.trim()).toBe('3');
    segments(el)[1].click();
    await el.updateComplete;
    expect(el._panelMode).toBe('hearth');
  });

  it('control: classic keeps the tab strip and its close row, no skin header and no skin attribute', async () => {
    const el = await openHearthTab(await mountRoomView('standalone', stubHearth()));
    expect($(el, '.skin-panel-head')).toBeNull();
    expect($(el, '.sidepanel-tabs')).not.toBeNull();
    expect($(el, '.close-panel')).not.toBeNull();
    expect(($(el, 'hearth-panel') as any).skin).toBeUndefined();
  });

  it('the gear opens the settings and the X closes the panel', async () => {
    const el = await openHearthTab(await mountRoomView('standalone', stubHearth(), 'resonance'));
    const panel = $(el, 'hearth-panel') as any;
    expect(panel.settingsOpen).toBe(false);
    ($(el, '.thread-gear') as HTMLElement).click();
    await el.updateComplete;
    expect(panel.settingsOpen).toBe(true);
    expect($(el, '.thread-gear')!.getAttribute('aria-expanded')).toBe('true');
    ($(el, '.thread-close') as HTMLElement).click();
    await el.updateComplete;
    expect(el._showAttachmentsPanel).toBe(false);
  });

  it('source pins: 360 px width, --bg-chrome ground, --line border; own messages have no dead .mine hook', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'room', 'room-view.ts'), 'utf8');
    expect(src).toMatch(/:host\(\[skin='resonance'\]\) \.side-panel-slide\s*\{[^}]*background:\s*var\(--bg-chrome\)/);
    expect(src).toMatch(/:host\(\[skin='resonance'\]\) \.side-panel-slide\s*\{[^}]*border-left:\s*1px solid var\(--line\)/);
    const stream = readFileSync(join(__dirname, '..', 'elements', 'hearth-stream-view.ts'), 'utf8');
    expect(stream).not.toMatch(/chat-msg \$\{mine/);
  });
});

