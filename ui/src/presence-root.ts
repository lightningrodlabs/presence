/* eslint-disable no-console */
/**
 * The page's top element. It decides which host Presence runs in
 * (`decideHostKind`, `ui/src/host/host-kind.ts`), from input gathered here
 * and nowhere else (`_gatherEnv`), builds that host, and renders:
 *
 * - Moss, or a stand-alone window bound to a space: `<presence-app>` with
 *   the host. The same element renders in both hosts.
 * - A stand-alone window bound to no space: the home screen
 *   (`<standalone-home>`).
 * - Anything else: a message that Presence needs Moss or the app.
 *
 * In the stand-alone app the window is rebound to another space, or to
 * none, without a reload; the plugin then dispatches `holochain-rebound`
 * on `window`, and the decision is taken again. `<presence-app>` is keyed
 * on the app id, so a rebind removes the old element: a call in progress
 * ends through the element's own teardown (room-container disconnects the
 * store, which sends `LeaveUi`, and ends and destroys the logger), as on
 * Leave.
 */
import { LitElement, css, html } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { encodeHashToBase64, getTauriHolochainEnvironment } from '@holochain/client';
import { AppletServices, initializeHotReload } from '@theweave/api';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiDoor } from '@mdi/js';

import './presence-app';
import './standalone/standalone-home';
import type { GroupRoomInfo, PresenceApp } from './presence-app';
import type { PresenceHost } from './host/host';
import { decideHostKind } from './host/host-kind';
import { connectMossHost, inMossContext } from './host/moss-host';
import {
  connectStandaloneHost,
  tauriBridge,
  type StandaloneBridge,
} from './host/standalone-host';
import { RoomClient } from './room/room-client';
import { getCellTypes } from './utils';

type RootView =
  | { kind: 'loading' }
  | { kind: 'app'; key: string; host: PresenceHost }
  | { kind: 'home'; bridge: StandaloneBridge }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string };

/**
 * What Moss asks Presence about its assets. `groupRooms` is the lobby's
 * list of shared rooms, read when Moss asks, so a room not joined yet
 * still gets its name.
 */
function mossAppletServices(groupRooms: () => GroupRoomInfo[]): AppletServices {
  return {
    creatables: {},
    getAssetInfo: async (appletClient, wal, _recordInfo) => {
      const appInfo = await appletClient.appInfo();
      if (!appInfo) throw new Error('AppInfo undefined.');
      const cellTypes = getCellTypes(appInfo as any);
      const dnaHashB64 = encodeHashToBase64(wal.hrl[0]);
      const mainRoomCell = cellTypes.provisioned;
      if (encodeHashToBase64(mainRoomCell.cell_id[0]) === dnaHashB64) {
        return { name: 'Main Room', icon_src: wrapPathInSvg(mdiDoor) };
      }
      // take room info from cached value if it exists
      const maybeRoomInfo = groupRooms().find(
        roomInfo => encodeHashToBase64(roomInfo.room.dna_hash) === dnaHashB64
      );
      if (maybeRoomInfo) {
        return { name: maybeRoomInfo.room.name, icon_src: wrapPathInSvg(mdiDoor) };
      }
      const maybeClonedCell = cellTypes.cloned.find(
        cell => encodeHashToBase64(cell.cell_id[0]) === dnaHashB64
      );
      if (maybeClonedCell) {
        const roomClient = new RoomClient(appletClient as any, maybeClonedCell.clone_id);
        const roomInfo = await roomClient.getRoomInfo();
        if (roomInfo) return { name: roomInfo.name, icon_src: wrapPathInSvg(mdiDoor) };
      }
      return undefined;
    },
    search: () => Promise.resolve([]),
  };
}

@customElement('presence-root')
export class PresenceRoot extends LitElement {
  @state() _view: RootView = { kind: 'loading' };

  /** Bumped by each decision and on disconnect; a host connect that
   *  resolves after a newer decision is dropped. */
  private _generation = 0;

  private _onRebound = () => {
    void this._decide();
  };

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('holochain-rebound', this._onRebound);
    void this._decide();
  }

  disconnectedCallback(): void {
    window.removeEventListener('holochain-rebound', this._onRebound);
    this._generation += 1;
    super.disconnectedCallback();
  }

  /** The ONE read of what the page finds about its host. The plugin
   *  updates `INSTALLED_APP_ID` in place before it dispatches
   *  `holochain-rebound`, so a read after the event sees the new id. */
  private _gatherEnv() {
    return { weaveContext: inMossContext(), tauriEnv: getTauriHolochainEnvironment() };
  }

  private async _decide(): Promise<void> {
    const generation = ++this._generation;
    const current = () => generation === this._generation;
    const decision = decideHostKind(this._gatherEnv());
    try {
      switch (decision.kind) {
        case 'moss': {
          if ((import.meta as any).env.DEV) {
            try {
              await initializeHotReload();
            } catch (e) {
              console.warn(
                'Could not initialize applet hot-reloading. This is only expected to work in a We context in dev mode.'
              );
            }
          }
          const host = await connectMossHost(
            mossAppletServices(
              () =>
                (this.renderRoot.querySelector('presence-app') as PresenceApp | null)?._groupRooms ?? []
            )
          );
          if (current()) this._view = { kind: 'app', key: 'moss', host };
          return;
        }
        case 'standalone-home': {
          const bridge = tauriBridge();
          if (!bridge) throw new Error('The Presence app bridge is missing.');
          this._view = { kind: 'home', bridge };
          return;
        }
        case 'standalone-space': {
          const bridge = tauriBridge();
          if (!bridge) throw new Error('The Presence app bridge is missing.');
          // Already showing this space: nothing to replace.
          if (this._view.kind === 'app' && this._view.key === decision.appId) return;
          // The previous space's element goes now, before the connect.
          this._view = { kind: 'loading' };
          const host = await connectStandaloneHost({
            bridge,
            storage: window.localStorage,
            mediaDevices: navigator.mediaDevices,
          });
          if (current()) this._view = { kind: 'app', key: decision.appId, host };
          return;
        }
        case 'unsupported':
          this._view = { kind: 'unsupported' };
          return;
        default: {
          const unreachable: never = decision;
          return unreachable;
        }
      }
    } catch (e) {
      console.error('Presence could not connect to its host', e);
      if (current()) {
        this._view = { kind: 'error', message: e instanceof Error ? e.message : String(e) };
      }
    }
  }

  render() {
    const view = this._view;
    switch (view.kind) {
      case 'loading':
        return html`<div class="notice">loading...</div>`;
      case 'app':
        return keyed(view.key, html`<presence-app .host=${view.host}></presence-app>`);
      case 'home':
        return html`<standalone-home
          .bridge=${view.bridge}
          .storage=${window.localStorage}
        ></standalone-home>`;
      case 'unsupported':
        return html`<div class="notice unsupported">
          Presence needs Moss or the Presence app.
        </div>`;
      case 'error':
        return html`<div class="notice error">${view.message}</div>`;
      default: {
        const unreachable: never = view;
        return unreachable;
      }
    }
  }

  static styles = css`
    :host {
      display: flex;
      flex: 1;
      width: 100%;
      min-height: 100vh;
      background: #2b304a;
    }
    .notice {
      margin: auto;
      padding: 16px;
      color: #c8ddf9;
      font-family: sans-serif;
      font-size: 18px;
      text-align: center;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'presence-root': PresenceRoot;
  }
}
