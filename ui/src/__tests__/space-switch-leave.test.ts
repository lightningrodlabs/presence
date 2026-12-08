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
 * run, the old room's `LeaveUi` cannot go out. The fake pair below models
 * that: the bus rejects every send made after the bridge's `open_space`,
 * and the bridge dispatches `holochain-rebound` only after rebinding.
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

vi.mock('../room/logs-graph', () => ({}));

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

const win = window as any;

afterEach(() => {
  delete win.__HC_TAURI_HOLOCHAIN__;
  delete win.__TAURI_INTERNALS__;
  document.body.innerHTML = '';
});

const q = (root: Element, sel: string) => root.shadowRoot!.querySelector(sel) as any;

describe('a space switch from the page during a call', () => {
  it('sends LeaveUi before open_space rebinds the window', async () => {
    /** What the page did, in order; a send is entered when it is made. */
    const trail: string[] = [];
    let rebound = false;

    win.__HC_TAURI_HOLOCHAIN__ = { INSTALLED_APP_ID: 'presence-a' };
    win.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: any) => {
        if (cmd !== 'open_space') return null;
        // rebind_window: routing moves first, then the event.
        trail.push('open_space');
        rebound = true;
        win.__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID = args.appId ?? '';
        setTimeout(() =>
          window.dispatchEvent(
            new CustomEvent('holochain-rebound', { detail: { installedAppId: args.appId } })
          )
        );
        return null;
      },
    };

    // A started store whose bus fails as the conductor would after the
    // rebind.
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock });
    const inner = fakes.bus;
    const bus: SignalBus = {
      myPubKey: inner.myPubKey,
      onSignal: handler => inner.onSignal(handler),
      sendMessage: async (to, msgType, payload) => {
        if (rebound) {
          trail.push(`refused:${msgType}`);
          throw new Error('dna is not part of the app this window is bound to');
        }
        trail.push(`sent:${msgType}`);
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

    // The lobby's back control path: host.leaveSpace.
    await app.host.leaveSpace();
    // The rebound that follows swaps the tree out; any send the removal
    // makes is refused, as it would be by the conductor.
    await vi.waitFor(() => expect(app.isConnected).toBe(false));

    expect(trail).toContain('sent:LeaveUi');
    expect(trail.indexOf('sent:LeaveUi')).toBeLessThan(trail.indexOf('open_space'));
    expect(logger.endSession).toHaveBeenCalled();
    expect(clock.pendingTimerCount).toBe(0);
  });
});
