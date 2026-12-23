// @vitest-environment jsdom
/**
 * The Resonance shell (`rz-shell.ts`, with `rz-space-list.ts` and
 * `rz-space-panel.ts`) over a fake host with two spaces and a `RoomHearth`
 * over `wirePair`; and the `<presence-app>` Home arm, which renders the
 * shell only with the skin on and a host that has `spaces`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';


import { makeFakeHearthHost, wirePair } from '../../hearth/hearth-host.testing';
import { RoomHearth } from '../../hearth/room-hearth';
import { FakeKeyValueStore } from '../../store-deps.testing';
import { channelStorage } from '../channel-storage';
import { APPEARANCE_KEY, SKIN_KEY, readSkin } from '../skin';
import type { RzRoom } from '../space-rooms';
import '../rz-shell';
import { PageView } from '../../presence-app';
import { CellType, encodeHashToBase64 } from '@holochain/client';

const A = 'uhCAkA';
const B = 'uhCAkB';

const settle = () => new Promise(r => setTimeout(r, 0));

function fakeHost() {
  return {
    kind: 'standalone',
    view: { type: 'main' },
    appClient: {},
    profiles: {},
    ownProfile: () => ({ nickname: 'Cameron' }),
    spaces: {
      list: vi.fn(async () => [
        { appId: 'presence-a', name: 'Riverside Co-op' },
        { appId: 'presence-b', name: 'Garden allotment' },
      ]),
      current: 'presence-a',
      open: vi.fn(async (_id: string | null) => {}),
    },
  };
}

const rooms: RzRoom[] = [
  { roleName: 'presence.2', name: 'Book club', private: true },
  { roleName: 'presence.1', name: 'Marketing weekly', private: false },
  { roleName: 'presence', name: 'Riverside Co-op', private: false },
  { roleName: undefined, networkSeed: 'seed-x', name: 'Drop-in', private: false },
];

const mounted: HTMLElement[] = [];
const hearths: RoomHearth[] = [];

async function mountShell() {
  const ha = makeFakeHearthHost({ myPubKey: A, agents: [B] });
  const hb = makeFakeHearthHost({ myPubKey: B, agents: [A] });
  wirePair(ha, hb);
  const mine = new RoomHearth(ha);
  const theirs = new RoomHearth(hb);
  mine.start();
  theirs.start();
  hearths.push(mine, theirs);
  const channelStore = channelStorage(new FakeKeyValueStore(), 'space-1');
  const host = fakeHost();
  const el = document.createElement('rz-shell') as any;
  el.host = host;
  el.channels = mine;
  el.channelStore = channelStore;
  el.rooms = rooms;
  el.memberCount = 3;
  document.body.appendChild(el);
  mounted.push(el);
  await el.updateComplete;
  await settle();
  await el.updateComplete;
  return { el, host, mine, theirs, channelStore };
}

const list = (el: any) => el.shadowRoot.querySelector('rz-space-list') as any;
const panel = (el: any) => el.shadowRoot.querySelector('rz-space-panel') as any;

async function update(el: any) {
  await el.updateComplete;
  await list(el)?.updateComplete;
  await panel(el)?.updateComplete;
}

afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  for (const h of hearths.splice(0)) h.stop();
  window.localStorage.clear();
});

describe('rz-shell', () => {
  it('lists both spaces in the sidebar with the current one selected', async () => {
    const { el } = await mountShell();
    await update(el);
    const rows = [...list(el).shadowRoot.querySelectorAll('.space-row')] as HTMLElement[];
    expect(rows.map(r => r.querySelector('.name')!.textContent!.trim())).toEqual([
      'Riverside Co-op',
      'Garden allotment',
    ]);
    expect(rows.map(r => r.getAttribute('aria-current'))).toEqual(['true', 'false']);
    expect(rows[0].querySelector('.avatar')!.textContent!.trim()).toBe('RC');
  });

  it('a click on the other space opens it; a click on the current one does not', async () => {
    const { el, host } = await mountShell();
    await update(el);
    const rows = [...list(el).shadowRoot.querySelectorAll('.space-row')] as HTMLElement[];
    rows[0].click();
    rows[1].click();
    expect(host.spaces.open.mock.calls).toEqual([['presence-b']]);
  });

  it('the + button opens the home screen (open(null))', async () => {
    const { el, host } = await mountShell();
    await update(el);
    (list(el).shadowRoot.querySelector('.new-space') as HTMLElement).click();
    expect(host.spaces.open.mock.calls).toEqual([[null]]);
  });

  it('the space panel shows the space name, the member count and general', async () => {
    const { el } = await mountShell();
    await update(el);
    const root = panel(el).shadowRoot;
    expect(root.querySelector('.title')!.textContent!.trim()).toBe('Riverside Co-op');
    expect(root.querySelector('.subtitle')!.textContent!.trim()).toBe('3 members');
    const ids = [...root.querySelectorAll('.channel-row')].map((r: any) => r.dataset.id);
    expect(ids).toEqual(['general']);
  });

  it('a channel seen in a message shows, and is not stored as created', async () => {
    const { el, theirs, channelStore } = await mountShell();
    await theirs.sendText('Garden day on the 3rd', undefined, 'events');
    await settle();
    await update(el);
    const ids = [...panel(el).shadowRoot.querySelectorAll('.channel-row')].map((r: any) => r.dataset.id);
    expect(ids).toEqual(['general', 'events']);
    expect(channelStore.created()).toEqual([]);
  });

  it('"New channel" adds a channel, stores it as created and opens it', async () => {
    const { el, channelStore } = await mountShell();
    await update(el);
    const opened: string[] = [];
    el.addEventListener('rz-open-channel', (e: CustomEvent) => opened.push(e.detail.id));
    const root = panel(el).shadowRoot;
    (root.querySelector('.new-channel') as HTMLElement).click();
    await update(el);
    const input = panel(el).shadowRoot.querySelector('.new-channel-input') as HTMLInputElement;
    input.value = 'Launch Plans';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await update(el);
    const ids = [...panel(el).shadowRoot.querySelectorAll('.channel-row')].map((r: any) => r.dataset.id);
    expect(ids).toEqual(['general', 'launch-plans']);
    expect(channelStore.created()).toEqual(['launch-plans']);
    expect(opened).toEqual(['launch-plans']);
    expect(el.selectedChannel).toBe('launch-plans');
  });

  it('a click on a channel fires rz-open-channel and selects it', async () => {
    const { el } = await mountShell();
    await update(el);
    const opened: string[] = [];
    el.addEventListener('rz-open-channel', (e: CustomEvent) => opened.push(e.detail.id));
    (panel(el).shadowRoot.querySelector('.channel-row[data-id="general"]') as HTMLElement).click();
    await update(el);
    expect(opened).toEqual(['general']);
    expect(el.selectedChannel).toBe('general');
    expect(
      panel(el).shadowRoot.querySelector('.channel-row[data-id="general"]').getAttribute('aria-current')
    ).toBe('true');
  });

  it('with the channels Hearth and no selection, the main pane opens general', async () => {
    const { el } = await mountShell();
    await update(el);
    const view = el.shadowRoot.querySelector('rz-channel-view') as any;
    expect(view.channelId).toBe('general');
    expect(
      panel(el).shadowRoot.querySelector('.channel-row[data-id="general"]').getAttribute('aria-current')
    ).toBe('true');
  });

  it('before the channels Hearth has started the main pane says it is loading', async () => {
    const { el } = await mountShell();
    el.channels = undefined;
    await update(el);
    expect(el.shadowRoot.querySelector('rz-channel-view')).toBeNull();
    const text = el.shadowRoot.querySelector('.main')!.textContent;
    expect(text).toContain('Loading channels…');
    expect(text).not.toContain('could not start');
  });

  it('when the channels Hearth failed to start the main pane says so (control: not shown while it runs)', async () => {
    const { el } = await mountShell();
    expect(el.shadowRoot.querySelector('.main')!.textContent).not.toContain('Channels are unavailable');
    el.channels = undefined;
    el.channelsFailed = true;
    await update(el);
    const text = el.shadowRoot.querySelector('.main')!.textContent;
    expect(text).toContain('Channels are unavailable: could not start.');
    expect(text).not.toContain('Loading channels…');
  });

  it("the space panel's back button opens the home screen (open(null))", async () => {
    const { el, host } = await mountShell();
    await update(el);
    (panel(el).shadowRoot.querySelector('.back') as HTMLElement).click();
    expect(host.spaces.open.mock.calls).toEqual([[null]]);
  });

  it('connects where matchMedia is absent', async () => {
    const saved = window.matchMedia;
    (window as any).matchMedia = undefined;
    try {
      const { el } = await mountShell();
      expect(el.getAttribute('data-theme')).toBeTruthy();
    } finally {
      window.matchMedia = saved;
    }
  });

  it('the Rooms segment lists the main room first, then shared, then private rooms with a lock', async () => {
    const { el } = await mountShell();
    await update(el);
    (panel(el).shadowRoot.querySelector('[data-segment="rooms"]') as HTMLElement).click();
    await update(el);
    const rows = [...panel(el).shadowRoot.querySelectorAll('.room-row')] as HTMLElement[];
    expect(rows.map(r => r.querySelector('.name')!.textContent!.trim())).toEqual([
      'Riverside Co-op',
      'Drop-in',
      'Marketing weekly',
      'Book club',
    ]);
    expect(rows.map(r => !!r.querySelector('.lock'))).toEqual([false, false, false, true]);
  });

  it('a click on a room fires rz-enter-room with its role name (or the seed of a room not joined yet)', async () => {
    const { el } = await mountShell();
    await update(el);
    const entered: unknown[] = [];
    el.addEventListener('rz-enter-room', (e: CustomEvent) => entered.push(e.detail));
    (panel(el).shadowRoot.querySelector('[data-segment="rooms"]') as HTMLElement).click();
    await update(el);
    const rows = [...panel(el).shadowRoot.querySelectorAll('.room-row')] as HTMLElement[];
    rows[0].click();
    rows[1].click();
    expect(entered).toEqual([
      { roleName: 'presence', networkSeed: undefined },
      { roleName: undefined, networkSeed: 'seed-x' },
    ]);
  });

  it("tells the channel view when our call is the main room's", async () => {
    const { el } = await mountShell();
    await update(el);
    const view = () => el.shadowRoot.querySelector('rz-channel-view') as any;
    expect(view().inCall).toBe(false);
    el.callRoleName = 'presence';
    await update(el);
    expect(view().inCall).toBe(true);
    el.callRoleName = 'some-other-room'; // control
    await update(el);
    expect(view().inCall).toBe(false);
  });

  describe('New room (New-space-room design: name, Shared or Private)', () => {
    async function openForm() {
      const { el } = await mountShell();
      await update(el);
      (panel(el).shadowRoot.querySelector('[data-segment="rooms"]') as HTMLElement).click();
      await update(el);
      const created: unknown[] = [];
      el.addEventListener('rz-new-room', (e: CustomEvent) => created.push(e.detail));
      const root = panel(el).shadowRoot as ShadowRoot;
      return { el, root, created };
    }

    it('the Rooms segment has a New room button; the Channels segment does not (control)', async () => {
      const { el } = await mountShell();
      await update(el);
      expect(panel(el).shadowRoot.querySelector('.new-room')).toBeNull();
      (panel(el).shadowRoot.querySelector('[data-segment="rooms"]') as HTMLElement).click();
      await update(el);
      expect(panel(el).shadowRoot.querySelector('.new-room')?.textContent).toContain('New room');
    });

    it('Create room fires rz-new-room with the name, shared by default', async () => {
      const { el, root, created } = await openForm();
      (root.querySelector('.new-room') as HTMLElement).click();
      await update(el);
      const input = root.querySelector('.new-room-input') as HTMLInputElement;
      expect(input).not.toBeNull();
      input.value = '  Drop-in  ';
      (root.querySelector('.create-room') as HTMLElement).click();
      expect(created).toEqual([{ name: 'Drop-in', private: false }]);
    });

    it('Private, then Enter in the name field, fires a private room', async () => {
      const { el, root, created } = await openForm();
      (root.querySelector('.new-room') as HTMLElement).click();
      await update(el);
      (root.querySelector('[data-kind="private"]') as HTMLElement).click();
      await update(el);
      const input = root.querySelector('.new-room-input') as HTMLInputElement;
      input.value = 'Client room';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(created).toEqual([{ name: 'Client room', private: true }]);
    });

    it('an empty name fires nothing and says why; Escape closes the form', async () => {
      const { el, root, created } = await openForm();
      (root.querySelector('.new-room') as HTMLElement).click();
      await update(el);
      (root.querySelector('.create-room') as HTMLElement).click();
      await update(el);
      expect(created).toEqual([]);
      expect(root.querySelector('.new-room-form .error')?.textContent).toContain('Enter a room name');
      (root.querySelector('.new-room-input') as HTMLInputElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape' })
      );
      await update(el);
      expect(root.querySelector('.new-room-form')).toBeNull();
      expect(root.querySelector('.new-room')).not.toBeNull();
    });
  });

  it('sets data-theme from the stored appearance', async () => {
    window.localStorage.setItem(APPEARANCE_KEY, 'light');
    const { el } = await mountShell();
    expect(el.getAttribute('data-theme')).toBe('light');
  });
});

describe('presence-app Home arm', () => {
  async function mountLobby(host: Record<string, unknown>) {
    const el = document.createElement('presence-app') as any;
    el.host = { kind: 'standalone', view: { type: 'main' }, appClient: {}, profiles: {}, ...host };
    el.firstUpdated = () => {};
    el.skin = readSkin(window.localStorage); // as <presence-root> passes it
    el._pageView = PageView.Home;
    document.body.appendChild(el);
    mounted.push(el);
    await el.updateComplete;
    return el;
  }

  it('with the skin unset renders the current Home view and no rz-shell', async () => {
    const el = await mountLobby({ spaces: fakeHost().spaces });
    expect(el.shadowRoot.querySelector('rz-shell')).toBeNull();
    expect(el.shadowRoot.querySelector('.top-bar')).not.toBeNull();
  });

  it("with 'resonance' and no host.spaces (Moss) renders no rz-shell", async () => {
    window.localStorage.setItem(SKIN_KEY, 'resonance');
    const el = await mountLobby({ kind: 'moss' });
    expect(el.shadowRoot.querySelector('rz-shell')).toBeNull();
    expect(el.shadowRoot.querySelector('.top-bar')).not.toBeNull();
  });

  it('takes the skin from its skin property, not the store (presence-root reads the store once per page load)', async () => {
    const shell = async () => {
      const el = document.createElement('presence-app') as any;
      el.host = { kind: 'standalone', view: { type: 'main' }, appClient: {}, profiles: {}, spaces: fakeHost().spaces };
      el.firstUpdated = () => {};
      el._pageView = PageView.Home;
      return el;
    };
    window.localStorage.setItem(SKIN_KEY, 'resonance');
    const classic = await shell();
    document.body.appendChild(classic);
    mounted.push(classic);
    await classic.updateComplete;
    expect(classic.shadowRoot.querySelector('rz-shell')).toBeNull();
    // Control: the same element with the property set renders the shell.
    const skinned = await shell();
    skinned.skin = 'resonance';
    document.body.appendChild(skinned);
    mounted.push(skinned);
    await skinned.updateComplete;
    expect(skinned.shadowRoot.querySelector('rz-shell')).not.toBeNull();
    const src = readFileSync(resolve(process.cwd(), 'src/presence-app.ts'), 'utf8');
    expect(src).not.toMatch(/readSkin\(/);
  });

  it('rz-enter-room runs the room cards\' path: no asset window, so it enters the resolved cell, and reloads the rooms', async () => {
    window.localStorage.setItem(SKIN_KEY, 'resonance');
    const appInfo = {
      cell_info: {
        presence: [
          { type: CellType.Provisioned, value: { cell_id: [new Uint8Array(39).fill(1), new Uint8Array(39)], dna_modifiers: { network_seed: 's' } } },
        ],
      },
    };
    const createCloneCell = vi.fn(async () => ({
      clone_id: 'presence.7',
      cell_id: [new Uint8Array(39).fill(7), new Uint8Array(39)],
    }));
    const spaceName = vi.fn(async () => 'Riverside');
    const el = await mountLobby({ spaces: fakeHost().spaces, createCloneCell, spaceName });
    el.client = { appInfo: vi.fn(async () => appInfo) };
    el._enterRoom = vi.fn(async () => {});
    const shell = el.shadowRoot.querySelector('rz-shell');
    shell.dispatchEvent(new CustomEvent('rz-enter-room', { detail: { roleName: undefined, networkSeed: 'seed-x' }, bubbles: true, composed: true }));
    await vi.waitFor(() => expect(el._enterRoom).toHaveBeenCalledTimes(1));
    expect(createCloneCell).toHaveBeenCalledTimes(1);
    expect(el._enterRoom).toHaveBeenCalledWith(encodeHashToBase64(new Uint8Array(39).fill(7)));
    expect(el._selectedRoleName).toBe('presence.7');
    await vi.waitFor(() => expect(spaceName).toHaveBeenCalled());
  });

  describe('rz-new-room makes the room the classic lobby makes', () => {
    const appInfo = {
      cell_info: {
        presence: [
          { type: CellType.Provisioned, value: { cell_id: [new Uint8Array(39).fill(1), new Uint8Array(39)], dna_modifiers: { network_seed: 'applet-seed' } } },
        ],
      },
    };
    async function mountForCreate() {
      window.localStorage.setItem(SKIN_KEY, 'resonance');
      const createCloneCell = vi.fn(async () => ({
        clone_id: 'presence.9',
        cell_id: [new Uint8Array(39).fill(9), new Uint8Array(39)],
      }));
      const spaceName = vi.fn(async () => 'Riverside');
      const el = await mountLobby({
        spaces: fakeHost().spaces,
        createCloneCell,
        spaceName,
        canCreateSharedRooms: async () => true,
      });
      const callZome = vi.fn(async () => null);
      el.client = { appInfo: vi.fn(async () => appInfo), callZome };
      el._provisionedCell = { dna_modifiers: { network_seed: 'applet-seed' } };
      const createDescendentRoom = vi.fn(async () => new Uint8Array(39));
      el._mainRoomStore = { client: { createDescendentRoom, getAllDescendentRooms: vi.fn(async () => []) } };
      const shell = el.shadowRoot.querySelector('rz-shell');
      const fire = (detail: unknown) =>
        shell.dispatchEvent(new CustomEvent('rz-new-room', { detail, bubbles: true, composed: true }));
      return { el, fire, createCloneCell, createDescendentRoom, callZome, spaceName };
    }

    it('shared: a public clone on the group seed, registered in the main room, then the rooms reload', async () => {
      const { fire, createCloneCell, createDescendentRoom, callZome, spaceName } = await mountForCreate();
      fire({ name: 'Drop-in', private: false });
      await vi.waitFor(() => expect(createDescendentRoom).toHaveBeenCalledTimes(1));
      const [req, isPublic] = (createCloneCell.mock.calls as any[])[0];
      expect(isPublic).toBe(true);
      expect(req.name).toBe('Drop-in');
      expect(req.modifiers.network_seed).toMatch(/^groupRoom#applet-seed#/);
      expect((createDescendentRoom.mock.calls as any[])[0][0].name).toBe('Drop-in');
      await vi.waitFor(() => expect(callZome).toHaveBeenCalled());
      expect((callZome.mock.calls as any[])[0][0].fn_name).toBe('set_room_info');
      await vi.waitFor(() => expect(spaceName).toHaveBeenCalled());
    });

    it('private: a private clone on a privateRoom# seed, named by set_room_info, then the rooms reload', async () => {
      const { fire, createCloneCell, createDescendentRoom, callZome, spaceName } = await mountForCreate();
      fire({ name: 'Client room', private: true });
      await vi.waitFor(() => expect(callZome).toHaveBeenCalled());
      const [req, isPublic] = (createCloneCell.mock.calls as any[])[0];
      expect(isPublic).toBe(false);
      expect(req.modifiers.network_seed.startsWith('privateRoom#')).toBe(true);
      expect(createDescendentRoom).not.toHaveBeenCalled();
      const info = (callZome.mock.calls as any[])[0][0];
      expect(info.fn_name).toBe('set_room_info');
      expect(info.payload.name).toBe('Client room');
      await vi.waitFor(() => expect(spaceName).toHaveBeenCalled());
    });
  });

  it("with 'resonance' and host.spaces renders rz-shell in place of the current view", async () => {
    window.localStorage.setItem(SKIN_KEY, 'resonance');
    const el = await mountLobby({ spaces: fakeHost().spaces });
    expect(el.shadowRoot.querySelector('rz-shell')).not.toBeNull();
    expect(el.shadowRoot.querySelector('.top-bar')).toBeNull();
  });

  it('a failed channels start shows "Channels are unavailable" in the pane; until a start was tried it says loading', async () => {
    window.localStorage.setItem(SKIN_KEY, 'resonance');
    const el = await mountLobby({ spaces: fakeHost().spaces, spaceName: async () => 'S' });
    const text = () => el.shadowRoot.querySelector('rz-shell').shadowRoot.querySelector('.main').textContent;
    expect(el._channelsFailed).toBe(false);
    expect(text()).toContain('Loading channels…');
    el.client = { appInfo: vi.fn(async () => null) };
    el._mainRoomStore = { allAgents: { subscribe: () => () => {} }, client: {} };
    el._startSpaceChannels({ cell_id: [new Uint8Array(39).fill(1), new Uint8Array(39)] });
    await el.updateComplete;
    await el.shadowRoot.querySelector('rz-shell').updateComplete;
    expect(el._channelsFailed).toBe(true);
    expect(text()).toContain('Channels are unavailable: could not start.');
  });

  it('mounts the channel view for the selected channel; its Start call enters the main room', async () => {
    const { el } = await mountShell();
    await update(el);
    el.selectedChannel = 'general';
    await update(el);
    const view = el.shadowRoot.querySelector('rz-channel-view') as any;
    expect(view.channelId).toBe('general');
    expect(view.mainRoomRole).toBe('presence');
    const entered: unknown[] = [];
    el.addEventListener('rz-enter-room', (e: any) => entered.push(e.detail));
    view.dispatchEvent(new CustomEvent('rz-start-call', { bubbles: true, composed: true }));
    expect(entered).toEqual([{ roleName: 'presence' }]);
  });

  it('the sidebar gear opens About inside a space; closing removes it (control: closed at rest)', async () => {
    const { el } = await mountShell();
    await update(el);
    expect(el.shadowRoot.querySelector('standalone-about')).toBeNull();
    list(el).shadowRoot.querySelector('.about-btn').click();
    await el.updateComplete;
    const about = el.shadowRoot.querySelector('standalone-about');
    expect(about).not.toBeNull();
    about.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(el.shadowRoot.querySelector('standalone-about')).toBeNull();
  });
});

describe('rz-shell on a phone (one pane at a time)', () => {
  const setWidth = (w: number) => {
    (window as any).innerWidth = w;
    window.dispatchEvent(new Event('resize'));
  };
  afterEach(() => setWidth(1024));
  const main = (el: any) => el.shadowRoot.querySelector('main') as HTMLElement;
  const channelView = (el: any) => el.shadowRoot.querySelector('rz-channel-view') as any;
  const shown = (el: any) => ({
    list: !list(el).hidden,
    panel: !panel(el).hidden,
    channel: !main(el).hidden,
  });

  it('opens on the space panel only', async () => {
    setWidth(390);
    const { el } = await mountShell();
    await update(el);
    expect(shown(el)).toEqual({ list: false, panel: true, channel: false });
  });

  it('control: on a desktop width all three columns show', async () => {
    const { el } = await mountShell();
    await update(el);
    expect(shown(el)).toEqual({ list: true, panel: true, channel: true });
  });

  it('opening a channel shows the channel and hides the panel; back returns', async () => {
    setWidth(390);
    const { el } = await mountShell();
    await update(el);
    (panel(el).shadowRoot.querySelector('.channel-row') as HTMLElement).click();
    await update(el);
    expect(shown(el)).toEqual({ list: false, panel: false, channel: true });
    await channelView(el).updateComplete;
    (channelView(el).shadowRoot.querySelector('.back') as HTMLElement).click();
    await update(el);
    expect(shown(el)).toEqual({ list: false, panel: true, channel: false });
  });

  it('the channel view is mounted only at the channel level (a hidden one would mark messages read); control: desktop mounts it', async () => {
    setWidth(390);
    const { el } = await mountShell();
    await update(el);
    expect(channelView(el)).toBeNull();
    (panel(el).shadowRoot.querySelector('.channel-row') as HTMLElement).click();
    await update(el);
    expect(channelView(el)).not.toBeNull();
    await channelView(el).updateComplete;
    (channelView(el).shadowRoot.querySelector('.back') as HTMLElement).click();
    await update(el);
    expect(channelView(el)).toBeNull();
    setWidth(1024);
    const wide = await mountShell();
    await update(wide.el);
    expect(channelView(wide.el)).not.toBeNull();
  });

  it('the panel back button pops to the spaces list and opens nothing; the list opens the panel again', async () => {
    setWidth(390);
    const { el, host } = await mountShell();
    await update(el);
    (panel(el).shadowRoot.querySelector('.back') as HTMLElement).click();
    await update(el);
    expect(shown(el)).toEqual({ list: true, panel: false, channel: false });
    expect(host.spaces.open).not.toHaveBeenCalled();
    (list(el).shadowRoot.querySelectorAll('.space-row')[0] as HTMLElement).click();
    await update(el);
    expect(shown(el)).toEqual({ list: false, panel: true, channel: false });
    expect(host.spaces.open).not.toHaveBeenCalled();
  });

  it('the channel view has a back chevron on a phone only (control)', async () => {
    const { el } = await mountShell();
    await update(el);
    await channelView(el).updateComplete;
    expect(channelView(el).shadowRoot.querySelector('.back')).toBeNull();
  });

  it('the spaces list fills the width on a phone (reflected layout)', async () => {
    setWidth(390);
    const { el } = await mountShell();
    await update(el);
    expect(list(el).getAttribute('layout')).toBe('phone');
    expect(panel(el).getAttribute('layout')).toBe('phone');
  });
});

describe('the opening overlay and frame on a phone', () => {
  it('the overlay has no 340 px offset on a phone (source pin; control: desktop keeps it)', () => {
    const src = readFileSync(resolve(__dirname, '..', 'rz-switch-frame.ts'), 'utf8');
    expect(src).toMatch(/:host\(\[layout='phone'\]\)\s*\{\s*left:\s*0;/);
    expect(src).toMatch(/left:\s*340px;/);
  });
  it('the frame shows the spaces list only on a phone', async () => {
    await import('../rz-switch-frame');
    const setWidth = (w: number) => {
      (window as any).innerWidth = w;
      window.dispatchEvent(new Event('resize'));
    };
    setWidth(390);
    const frame = document.createElement('rz-switch-frame') as any;
    document.body.appendChild(frame);
    await frame.updateComplete;
    expect(frame.shadowRoot.querySelector('main').hidden).toBe(true);
    frame.remove();
    setWidth(1024);
    const wide = document.createElement('rz-switch-frame') as any;
    document.body.appendChild(wide);
    await wide.updateComplete;
    expect(wide.shadowRoot.querySelector('main').hidden).toBe(false);
    wide.remove();
  });
});
