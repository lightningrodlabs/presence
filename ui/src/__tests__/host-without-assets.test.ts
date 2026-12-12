// @vitest-environment jsdom
/**
 * A host with no asset system (`PresenceHost.assets` absent — the
 * stand-alone app) mounts `<room-view>` with no throw and renders no asset
 * control: no attachment count, no "+ attach asset", no assets tab, no
 * Share Asset toolbar button, no `<wal-to-pocket-btn>`.
 *
 * Negative control: the same mount WITH a fake `assets` renders every one of
 * those controls, so the absence assertions cannot pass on an empty render.
 *
 * The element is mounted for real (connected to the document, rendered,
 * firstUpdated run) over a real `StreamsStore` on the fakes of
 * `store-deps.testing.ts`, inside an ancestor that provides its four
 * contexts (host, profiles view, streams store, room store) with
 * `ContextProvider`, as presence-app and room-container provide them in the
 * app. Each started store is disconnected after its test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

// plotly.js does not survive jsdom import (see view-teardown-symmetry).
vi.mock('../room/logs-graph', () => ({}));

import '../room/room-view';
import '../lobby/shared-room-card';
import { render } from 'lit';
import { StreamsStore } from '../streams-store';
import { FakeLogger, makeFakeDeps } from '../store-deps.testing';
import { ContextProvider } from '@lit/context';
import {
  presenceHostContext,
  profilesViewContext,
  type HostAssets,
  type PresenceHost,
  type ProfilesView,
} from '../host/host';
import { roomStoreContext, streamsStoreContext } from '../contexts';
import type { RoomStore } from '../room/room-store';

const mounted: any[] = [];
const stores: StreamsStore[] = [];
/** Rejections out of the element's async lifecycle (firstUpdated is async,
 *  so a throw there is an unhandled rejection, not a mount exception). */
const lifecycleErrors: unknown[] = [];
const onRejection = (e: unknown) => lifecycleErrors.push(e);

beforeEach(() => {
  lifecycleErrors.length = 0;
  process.on('unhandledRejection', onRejection);
});

afterEach(() => {
  process.off('unhandledRejection', onRejection);
  for (const el of mounted.splice(0)) el.remove();
  for (const store of stores.splice(0)) store.disconnect('test');
});

function fakeAssets(): HostAssets {
  return {
    assetInfo: async () => undefined,
    openAsset: async () => {},
    userSelectAsset: async () => undefined,
    addAssetRelation: async () => {},
    removeAssetRelation: async () => {},
    assetToPocket: async () => {},
    assetStore: () =>
      readable({
        status: 'complete',
        value: { linkedTo: [], linkedFrom: [] },
      }) as any,
    appletInfo: async () => undefined,
    groupProfile: async () => undefined,
  };
}

function fakeHost(assets: HostAssets | undefined): PresenceHost {
  return {
    kind: 'standalone',
    appClient: {} as any,
    view: { type: 'main' },
    profiles: {} as any,
    createCloneCell: async () => ({}) as any,
    canCreateSharedRooms: async () => true,
    spaceName: async () => undefined,
    bootstrapUrl: async () => undefined,
    assets,
  };
}

const pending = readable({ status: 'pending' } as const);
const fakeProfiles = {
  profiles: { get: () => pending },
  myProfile: pending,
  agentsProfiles: () => pending,
  config: { avatarMode: 'identicon' },
  client: { getAgentProfile: async () => undefined },
} as unknown as ProfilesView;

async function mountRoomView(assets: HostAssets | undefined): Promise<any> {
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

  // The contexts come from a real provider ancestor, as presence-app and
  // room-container provide them in the app.
  const container = document.createElement('div');
  new ContextProvider(container, {
    context: presenceHostContext,
    initialValue: fakeHost(assets),
  });
  new ContextProvider(container, {
    context: profilesViewContext,
    initialValue: fakeProfiles,
  });
  new ContextProvider(container, {
    context: streamsStoreContext,
    initialValue: store,
  });
  new ContextProvider(container, {
    context: roomStoreContext,
    initialValue: roomStore,
  });
  document.body.appendChild(container);
  mounted.push(container);

  const el = document.createElement('room-view') as any;
  el.wal = { hrl: [new Uint8Array(39), new Uint8Array(39)] };
  container.appendChild(el);
  await el.updateComplete;
  // firstUpdated awaits getRoomInfo before it subscribes the asset store.
  await new Promise(r => setTimeout(r, 0));
  await el.updateComplete;
  return el;
}

function controls(el: any) {
  const root: ShadowRoot = el.shadowRoot;
  return {
    attachmentsBtn: root.querySelector('.attachments-btn'),
    paperclipCount: root.querySelector('.attachments-btn .attachment-count'),
    shareAsset: root.querySelector('.share-asset-btn'),
    pocket: root.querySelector('wal-to-pocket-btn'),
  };
}

async function openPanel(el: any) {
  el._showAttachmentsPanel = true;
  el._panelMode = 'assets';
  await el.updateComplete;
  const root: ShadowRoot = el.shadowRoot;
  return {
    addAttachment: root.querySelector('.add-attachment-btn'),
    assetsTab: root.querySelector('.sidepanel-tab.assets-tab'),
    attachmentsList: root.querySelector('.attachments-list'),
  };
}

/**
 * Field report 2026-12-12: in a portrait window the share is above the
 * people, and the panel button at the room's top right covered the
 * share's header. In split mode the button belongs to the people panel.
 */
describe('the panel button in split mode', () => {
  it('sits in the people panel while a share is shown, and at the room level otherwise', async () => {
    const el = await mountRoomView(undefined);
    const root: ShadowRoot = el.shadowRoot;
    // Control: no share, the button is not in a people panel.
    expect(root.querySelectorAll('.attachments-btn').length).toBe(1);
    expect(root.querySelector('.attachments-btn.room')).not.toBeNull();
    expect(root.querySelector('.people-panel')).toBeNull();

    // A visible share with no share panel to render: split mode alone.
    el._getVisibleShares = () => [{}];
    el.requestUpdate();
    await el.updateComplete;
    // Two buttons, one per window direction; CSS shows one of them.
    const btns = Array.from(root.querySelectorAll(".attachments-btn"));
    expect(btns.length).toBe(2);
    const inPanel = btns.filter(b => b.parentElement?.classList.contains('people-panel'));
    expect(inPanel.length).toBe(1);
    expect(inPanel[0].classList.contains('panel')).toBe(true);
    const atRoom = btns.find(b => !inPanel.includes(b))!;
    expect(atRoom.classList.contains('room-split')).toBe(true);

    // Open panel: no button anywhere.
    el._showAttachmentsPanel = true;
    await el.updateComplete;
    expect(root.querySelector('.attachments-btn')).toBeNull();
  });
});

describe('<room-view> on a host without assets', () => {
  it('mounts with no throw and renders no asset control', async () => {
    const el = await mountRoomView(undefined);
    expect(lifecycleErrors).toEqual([]);
    const c = controls(el);
    // The element rendered: the people half of the panel button is there.
    expect(c.attachmentsBtn).not.toBeNull();
    expect(c.paperclipCount).toBeNull();
    expect(c.shareAsset).toBeNull();
    // Cannot fail: room-view has no render site for <wal-to-pocket-btn>
    // with or without assets. The real check is the <shared-room-card>
    // case below.
    expect(c.pocket).toBeNull();
    const p = await openPanel(el);
    expect(p.addAttachment).toBeNull();
    expect(p.assetsTab).toBeNull();
    expect(p.attachmentsList).toBeNull();
  });

  it('negative control: the same mount WITH assets renders the asset controls', async () => {
    const el = await mountRoomView(fakeAssets());
    expect(lifecycleErrors).toEqual([]);
    const c = controls(el);
    expect(c.attachmentsBtn).not.toBeNull();
    expect(c.paperclipCount).not.toBeNull();
    expect(c.shareAsset).not.toBeNull();
    const p = await openPanel(el);
    expect(p.addAttachment).not.toBeNull();
    expect(p.assetsTab).not.toBeNull();
    expect(p.attachmentsList).not.toBeNull();
  });
});

describe('<shared-room-card> on a host without assets', () => {
  /** The card's pocket button over a main-room cell, rendered from the
   *  template method on a constructed (never-mounted) card. */
  function renderPocket(assets: HostAssets | undefined): HTMLElement {
    const card = document.createElement('shared-room-card') as any;
    card._host = fakeHost(assets);
    card.isMainRoom = true;
    card.mainRoomCellId = [new Uint8Array(39), new Uint8Array(39)];
    const out = document.createElement('div');
    render(card.renderPocketButton(), out);
    return out;
  }

  it('renders no <wal-to-pocket-btn>', () => {
    expect(renderPocket(undefined).querySelector('wal-to-pocket-btn')).toBeNull();
  });

  it('negative control: WITH assets it renders the <wal-to-pocket-btn>', () => {
    expect(renderPocket(fakeAssets()).querySelector('wal-to-pocket-btn')).not.toBeNull();
  });
});
