// @vitest-environment jsdom
/**
 * A page-started space switch leaves the call BEFORE the window is
 * rebound (`PresenceRoot.switchSpace`, `ui/src/presence-root.ts`).
 *
 * The plugin's `rebind_window` (runtime-tauri
 * `crates/tauri-plugin-holochain/src/lib.rs:402-439`) moves the window's
 * routing first and emits `holochain://rebound` after. `LeaveUi` is a
 * direct signal, sent under the window's current app, and the conductor
 * refuses one for a dna that app does not hold. So once `open_space` has
 * run, the old room's `LeaveUi` cannot go out, and that holds for a send
 * the page started earlier but the conductor had not taken yet. The fake
 * pair below models that: the bus posts a send after two microtask ticks
 * (the real path's `await this.cellId()` in `RoomClient.sendMessage` and
 * `await transform.input(req)` before the IPC) and settles it in a later
 * task (the IPC answer). It REJECTS a send that is still unsettled when
 * the bridge's `open_space` is invoked, recording `rejected:`. A send the
 * page starts after `open_space` is recorded apart, as `refused:`. The
 * bridge dispatches `holochain-rebound` only after rebinding.
 *
 * Real elements and code: `<presence-root>`, `<presence-app>`,
 * `<room-container>` with its `leave()`, `RoomView.quitRoom`, the started
 * `StreamsStore` on the fake clock, and the stand-alone host. Stand-ins:
 * the app client (`AppWebsocket.connect`; its `appInfo` never resolves, so
 * the lobby and room-container's own connect stay pending), and the
 * rendered room view, which room-container cannot render under jsdom: an
 * unmounted `<room-view>` with the started store is what `leave()` finds.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const fakeAppClient = {
  myPubKey: new Uint8Array(39).fill(1),
  installedAppId: 'presence-a',
  appInfo: () => new Promise(() => {}),
  client: { close: () => {} },
};
vi.mock('@holochain/client', async importOriginal => ({
  ...(await importOriginal<typeof import('@holochain/client')>()),
  AppWebsocket: { connect: async () => fakeAppClient },
}));

import { encodeHashToBase64 } from '@holochain/client';
import '../presence-root';
import { PageView } from '../presence-app';
import { StreamsStore } from '../streams-store';
import { makeFakeDeps, FakeLogger } from '../store-deps.testing';
import { ManualClock } from '../clock.testing';
import type { SignalBus } from '../store-deps';
import { QUIT_FINALIZE_MAX_MS } from '../room/room-view';

const win = window as any;

afterEach(() => {
  delete win.__HC_TAURI_HOLOCHAIN__;
  delete win.__TAURI_INTERNALS__;
  document.body.innerHTML = '';
});

const q = (root: Element, sel: string) => root.shadowRoot!.querySelector(sel) as any;

/**
 * A stand-alone window in a call, with the fake bridge and bus described
 * in the header. `hang` makes the LeaveUi send never settle.
 */
async function callInProgress(opts: { hang?: boolean } = {}) {
  /** What happened, in order. */
  const trail: string[] = [];
  let openInvoked = false;

  win.__HC_TAURI_HOLOCHAIN__ = { INSTALLED_APP_ID: 'presence-a' };
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args?: any) => {
      if (cmd !== 'open_space') return null;
      // rebind_window: routing moves first, then the event.
      trail.push('open_space');
      openInvoked = true;
      win.__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID = args.appId ?? '';
      setTimeout(() =>
        window.dispatchEvent(
          new CustomEvent('holochain-rebound', { detail: { installedAppId: args.appId } })
        )
      );
      return null;
    },
  };

  const clock = new ManualClock(1_000_000);
  const fakes = makeFakeDeps({ clock });
  const inner = fakes.bus;
  const bus: SignalBus = {
    myPubKey: inner.myPubKey,
    onSignal: handler => inner.onSignal(handler),
    sendMessage: async (to, msgType, payload) => {
      if (opts.hang && msgType === 'LeaveUi') {
        trail.push(`hung:${msgType}`);
        return new Promise<void>(() => {});
      }
      // A send the page starts after the rebind (the tree's removal sends
      // again) is refused too, but it is not the send this test is about:
      // it is recorded apart, as `refused:`.
      if (openInvoked) {
        trail.push(`refused:${msgType}`);
        throw new Error('dna is not part of the app this window is bound to');
      }
      // The real path's two awaits before the IPC is posted, then the
      // conductor's answer, which comes back over IPC in a later task.
      await Promise.resolve();
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      // Started before open_space, still unsettled when it was invoked.
      if (openInvoked) {
        trail.push(`rejected:${msgType}`);
        throw new Error('dna is not part of the app this window is bound to');
      }
      trail.push(`delivered:${msgType}`);
      return inner.sendMessage(to, msgType, payload);
    },
  };
  fakes.deps.bus = bus;
  const logger = new FakeLogger().asPresenceLogger() as any;
  logger.endSession = vi.fn();
  const store = new StreamsStore(fakes.deps, logger);
  store.start();
  const peer = encodeHashToBase64(new Uint8Array(39).fill(2));
  store._knownAgents.set({
    [peer]: { pubkey: peer, type: 'known', lastSeen: clock.now(), appVersion: undefined },
  } as any);

  const root = document.createElement('presence-root');
  document.body.appendChild(root);
  await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
  const app = q(root, 'presence-app');
  app._pageView = PageView.Room;
  app._callOpen = true; // a joined call (presence-app's `_callOpen`)
  app._callRoleName = 'presence'; // the open call's room
  app._selectedRoleName = 'presence';
  await app.updateComplete;
  const container = app.shadowRoot.querySelector('room-container');
  expect(container).not.toBeNull();
  container.streamsStore = store;
  container._presenceLogger = { endSession: vi.fn(), destroy: vi.fn() };

  const view = document.createElement('room-view') as any;
  view.streamsStore = store;
  view._myModuleStates = { value: {} };
  view._transcriptLog = { value: new Map() };
  const find = container.renderRoot.querySelector.bind(container.renderRoot);
  vi.spyOn(container.renderRoot, 'querySelector').mockImplementation(((sel: string) =>
    sel === 'room-view' ? view : find(sel)) as any);

  // Sends refused after the rebind are logged by the store; expected here.
  vi.spyOn(console, 'error').mockImplementation(() => {});

  return { trail, clock, logger, app, container, view };
}

describe('a space switch from the page during a call', () => {
  it('waits until LeaveUi was delivered before open_space rebinds the window', async () => {
    const { trail, clock, logger, app } = await callInProgress();

    // The lobby's back control path: host.leaveSpace.
    await app.host.leaveSpace();
    // The rebound that follows swaps the tree out.
    await vi.waitFor(() => expect(app.isConnected).toBe(false));

    expect(trail).toContain('delivered:LeaveUi');
    expect(trail.indexOf('delivered:LeaveUi')).toBeLessThan(trail.indexOf('open_space'));
    // Only LeaveUi is waited for. The two conversation-payload broadcasts
    // that disconnect's `_teardownTransports` makes after it (audioOff and
    // videoOff mark mic muted and camera off) are not, so they can be
    // rejected here. Declared: a peer that took our LeaveUi has already
    // dropped us, so those updates say nothing it still uses.
    expect(trail).not.toContain('rejected:LeaveUi');
    expect(logger.endSession).toHaveBeenCalled();
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('a second switch while the first waits on the send invokes no early open_space', async () => {
    const { trail, app } = await callInProgress();

    const first = app.host.leaveSpace();
    const second = app.host.leaveSpace();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(app.isConnected).toBe(false));

    expect(trail.filter(t => t === 'open_space')).toEqual(['open_space']);
    expect(trail.indexOf('delivered:LeaveUi')).toBeLessThan(trail.indexOf('open_space'));
    // Only LeaveUi is waited for (see the first case).
    expect(trail).not.toContain('rejected:LeaveUi');
  });

  it('a LeaveUi send that never settles holds the switch for the budget, then open_space goes out', async () => {
    const { trail, clock, app } = await callInProgress({ hang: true });

    const switching = app.host.leaveSpace();
    await vi.waitFor(() => expect(trail).toContain('hung:LeaveUi'));
    // Let every microtask run: the switch is waiting on the send.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(trail).not.toContain('open_space');

    clock.advance(QUIT_FINALIZE_MAX_MS - 1);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(trail).not.toContain('open_space');

    clock.advance(1);
    await switching;
    expect(trail).toContain('open_space');
    expect(clock.pendingTimerCount).toBe(0);
  });
});

/**
 * The flow a user can reach: Leave (plain, the button's `quitRoom`), then
 * the lobby's back control. The view here is unmounted (see the header),
 * so its `quit-room` event is forwarded to the `<room-container>`, where
 * `<presence-app>` listens for it in the real tree.
 */
describe('a space switch right after a plain Leave', () => {
  async function leftByButton(opts: { hang?: boolean } = {}) {
    const call = await callInProgress(opts);
    call.view.addEventListener('quit-room', (e: CustomEvent) =>
      call.container.dispatchEvent(
        new CustomEvent('quit-room', { detail: e.detail, bubbles: true, composed: true })
      )
    );
    // The Leave button: not awaited by anyone.
    void call.view.quitRoom();
    // Microtasks only: a task turn would let the send settle first.
    for (let i = 0; i < 100 && call.app._pageView !== PageView.Home; i++) await Promise.resolve();
    expect(call.app._pageView).toBe(PageView.Home);
    return call;
  }

  it('waits until that Leave\'s LeaveUi was delivered before open_space rebinds the window', async () => {
    const { trail, app } = await leftByButton();
    // Negative control: the send has not settled when the switch starts.
    expect(trail).not.toContain('delivered:LeaveUi');

    await app.host.leaveSpace();
    await vi.waitFor(() => expect(trail).toContain('open_space'));

    expect(trail.indexOf('delivered:LeaveUi')).toBeGreaterThanOrEqual(0);
    expect(trail.indexOf('delivered:LeaveUi')).toBeLessThan(trail.indexOf('open_space'));
    expect(trail).not.toContain('rejected:LeaveUi');
  });

  it('a LeaveUi send that never settles holds that switch for the same budget, then open_space goes out', async () => {
    const { trail, clock, app } = await leftByButton({ hang: true });

    const switching = app.host.leaveSpace();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(trail).not.toContain('open_space');

    clock.advance(QUIT_FINALIZE_MAX_MS);
    await switching;
    expect(trail).toContain('open_space');
    expect(clock.pendingTimerCount).toBe(0);
  });
});
