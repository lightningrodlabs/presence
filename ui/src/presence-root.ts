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
import { warmMediaEngine } from './host/media-engine-warmup';
import { connectMossHost, inMossContext } from './host/moss-host';
import {
  connectStandaloneHost,
  spacesApi,
  tauriBridge,
  type StandaloneBridge,
} from './host/standalone-host';
import { RoomClient } from './room/room-client';
import { getCellTypes } from './utils';
import { RZ_OPENING_MAX_MS, readSkin, type Skin } from './resonance/skin';
import { systemClock } from './clock';
import './resonance/rz-switch-frame';
import { cachedSpaces, setCachedSpaces, openingLabel } from './resonance/spaces-cache';
import { getTranscriptStore } from './room/transcripts/store';
import { transcriptAppletServices } from './room/transcripts/moss-search';

type RootView =
  | { kind: 'loading' }
  | { kind: 'app'; key: string; host: PresenceHost }
  | { kind: 'home'; bridge: StandaloneBridge }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string; canGoHome: boolean };

/**
 * What Moss asks Presence about its assets. `groupRooms` is the lobby's
 * list of shared rooms, read when Moss asks, so a room not joined yet
 * still gets its name.
 */
function mossAppletServices(groupRooms: () => GroupRoomInfo[]): AppletServices {
  const transcripts = transcriptAppletServices(getTranscriptStore);
  return {
    creatables: {},
    getAssetInfo: async (appletClient, wal, _recordInfo) => {
      const transcriptInfo = await transcripts.assetInfo(wal);
      if (transcriptInfo) return transcriptInfo;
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
        const roomClient = new RoomClient(appletClient, maybeClonedCell.clone_id);
        const roomInfo = await roomClient.getRoomInfo();
        if (roomInfo) return { name: roomInfo.name, icon_src: wrapPathInSvg(mdiDoor) };
      }
      return undefined;
    },
    search: (_client, _applet, _services, query) => transcripts.search(query),
    searchAssets: (_client, _applet, _services, query, options) =>
      transcripts.searchAssets(query, options),
  };
}

@customElement('presence-root')
export class PresenceRoot extends LitElement {
  @state() _view: RootView = { kind: 'loading' };

  /** Under the Resonance skin: the space being opened (null = home), shown
   *  as an overlay until the next view reports ready (`presence-ready`). */
  @state() _opening: { appId: string | null } | undefined;

  /** The overlay's bound ran out (`RZ_OPENING_MAX_MS`): the frame's sidebar
   *  takes clicks again. Reset by the next switch. */
  @state() _openingTimedOut = false;
  private _openingTimer: number | undefined;

  /** The ONE write of `_opening`: it also arms and disarms the bound. */
  private _setOpening(next: { appId: string | null } | undefined): void {
    systemClock.clearTimeout(this._openingTimer);
    this._openingTimer = undefined;
    this._opening = next;
    if (!next) return;
    this._openingTimedOut = false;
    this._openingTimer = systemClock.setTimeout(() => {
      this._openingTimer = undefined;
      this._opening = undefined;
      this._openingTimedOut = true;
    }, RZ_OPENING_MAX_MS);
  }

  /** The look, read ONCE when the element is built (once per page load: the
   *  About box's Look select reloads the page to change it). Everything
   *  below, and the skin handed to the home screen, reads this field. */
  private readonly _skin: Skin = readSkin(window.localStorage);

  private get _skinOn(): boolean {
    return this._skin === 'resonance';
  }

  /** Starts the overlay; a no-op with the skin off. Reads the spaces list
   *  again in the background so the sidebar and the name stay current. */
  private _beginOpening(appId: string | null): void {
    if (!this._skinOn) return;
    // Already showing the target: nothing will report ready.
    if (appId === null ? this._view.kind === 'home' : this._view.kind === 'app' && this._view.key === appId)
      return;
    this._setOpening({ appId });
    const bridge = tauriBridge();
    if (bridge)
      void spacesApi(bridge)
        .listSpaces()
        .then(list =>
          setCachedSpaces(window.localStorage, list.map(s => ({ appId: s.app_id, name: s.name })))
        )
        .catch(() => {});
  }

  /** A view reports ready. Only the view the switch opens ends the overlay:
   *  the view being left (a late render) must not, or the overlay would drop
   *  before the target is open. `key` is the app id, or null for the home. */
  private _onViewReady(key: string | null): void {
    if (!this._opening || this._opening.appId !== key) return;
    this._setOpening(undefined);
  }

  /** Bumped by each decision and on disconnect; a host connect that
   *  resolves after a newer decision is dropped. */
  private _generation = 0;

  /**
   * A rebind the page did not start (one the app's Rust side made) lands
   * here. Declared gap: the plugin's `rebind_window` (runtime-tauri
   * `crates/tauri-plugin-holochain/src/lib.rs:402-439`, at the pinned rev)
   * moves the window's routing first and emits `holochain://rebound` only
   * after, so by this event the old room's `LeaveUi` can no longer be sent
   * (a direct signal for a dna the window's app no longer has). The keyed
   * swap below still ends the call locally (store, timers, logger); peers
   * drop us when our presence times out. A page-started switch goes
   * through `switchSpace`, which leaves first.
   */
  private _onRebound = () => {
    void this._decide();
  };

  connectedCallback(): void {
    super.connectedCallback();
    // The skin is read once per page load; with it on, bundle the font (no
    // network font request).
    if (this._skinOn) {
      import('./resonance/fonts').catch((e) => console.warn('Resonance font failed to load', e));
    }
    window.addEventListener('holochain-rebound', this._onRebound);
    void this._decide();
  }

  disconnectedCallback(): void {
    window.removeEventListener('holochain-rebound', this._onRebound);
    this._generation += 1;
    this._setOpening(undefined);
    this._setView({ kind: 'loading' });
    super.disconnectedCallback();
  }

  /**
   * The page's ONE path to `open_space`: bind the window to `appId`, or to
   * no space (`null`, the home screen). An open room is left first, by
   * the Leave path, awaited until the conductor took its `LeaveUi` send
   * (or the send's `QUIT_FINALIZE_MAX_MS` budget ran out), while the
   * window is still bound to the room's app. After a plain Leave the
   * switch waits the same way for that Leave's send
   * (`PresenceApp.leaveCurrentRoom`). The host's `leaveSpace` and the home
   * screen both call this.
   */
  switchSpace(appId: string | null): Promise<void> {
    // One switch at a time. A second call while one runs gets the first
    // call's promise, and its own appId is ignored. So no `open_space`
    // goes out before the first call's leave settled (a second `quitRoom`
    // returns at once on its `_quitting` guard, without the send).
    if (this._switching) return this._switching;
    const run = this._runSwitch(appId).finally(() => {
      if (this._switching === run) this._switching = undefined;
    });
    this._switching = run;
    return run;
  }

  /** The switch in flight, if any (`switchSpace`). */
  private _switching: Promise<void> | undefined;

  private async _runSwitch(appId: string | null): Promise<void> {
    this._beginOpening(appId);
    try {
      await this._doSwitch(appId);
    } catch (e) {
      this._setOpening(undefined);
      throw e;
    }
  }

  private async _doSwitch(appId: string | null): Promise<void> {
    const app = this.renderRoot?.querySelector('presence-app') as PresenceApp | null | undefined;
    // Resolves once the room's LeaveUi send has settled, or its budget
    // ran out (`RoomView.quitRoom`).
    if (app) await app.leaveCurrentRoom();
    const bridge = tauriBridge();
    if (!bridge) throw new Error('The Presence app bridge is missing.');
    await spacesApi(bridge).openSpace(appId);
  }

  /** Every view change goes here, so a host that leaves the view is
   *  disposed exactly once. */
  private _setView(next: RootView): void {
    const prev = this._view;
    if (prev.kind === 'app' && !(next.kind === 'app' && next.host === prev.host)) {
      prev.host.dispose?.();
    }
    this._view = next;
  }

  /** The ONE read of what the page finds about its host. The plugin
   *  updates `INSTALLED_APP_ID` in place before it dispatches
   *  `holochain-rebound`, so a read after the event sees the new id. */
  private _gatherEnv() {
    return { weaveContext: inMossContext(), tauriEnv: getTauriHolochainEnvironment() };
  }

  /**
   * A dev build served to Moss from localhost (`npm run start:moss`) has
   * no Moss API until `initializeHotReload` fetches the applet iframe
   * script and runs it; the page's protocol is not `applet:` either. So
   * this runs BEFORE the host decision: `inMossContext()` is false until
   * it did, and the decision was `unsupported` ("Presence needs Moss or
   * the Presence app") when the call sat inside the `moss` case. Pinned in
   * __tests__/presence-root.test.ts. Outside Moss the call rejects at once
   * (no encoded iframe kind in the URL) and the decision goes on.
   */
  private async _loadDevMossApi(): Promise<void> {
    if (!(import.meta as any).env.DEV) return;
    const env = this._gatherEnv();
    if (env.weaveContext || env.tauriEnv) return;
    try {
      await initializeHotReload();
    } catch (e) {
      console.warn(
        'Could not initialize applet hot-reloading. This is only expected to work in a We context in dev mode.'
      );
    }
  }

  private async _decide(): Promise<void> {
    const generation = ++this._generation;
    const current = () => generation === this._generation;
    await this._loadDevMossApi();
    if (!current()) return;
    const decision = decideHostKind(this._gatherEnv());
    /** Show a connected host, or dispose it if a newer decision won. */
    const showHost = (key: string, host: PresenceHost) => {
      if (current()) this._setView({ kind: 'app', key, host });
      else host.dispose?.();
    };
    try {
      switch (decision.kind) {
        case 'moss': {
          const host = await connectMossHost(
            mossAppletServices(
              () =>
                (this.renderRoot.querySelector('presence-app') as PresenceApp | null)?._groupRooms ?? []
            )
          );
          showHost('moss', host);
          return;
        }
        case 'standalone-home': {
          // GStreamer's plugin scan, off the main thread and before a room
          // needs a device (`host/media-engine-warmup.ts`). Once per page.
          warmMediaEngine();
          const bridge = tauriBridge();
          if (!bridge) throw new Error('The Presence app bridge is missing.');
          if (this._view.kind !== 'home' && !this._opening) this._beginOpening(null);
          this._setView({ kind: 'home', bridge });
          return;
        }
        case 'standalone-space': {
          warmMediaEngine();
          const bridge = tauriBridge();
          if (!bridge) throw new Error('The Presence app bridge is missing.');
          // Already showing this space: nothing to replace.
          if (this._view.kind === 'app' && this._view.key === decision.appId) return;
          // The previous space's element goes now, before the connect.
          if (!this._opening) this._beginOpening(decision.appId);
          this._setView({ kind: 'loading' });
          const host = await connectStandaloneHost({
            bridge,
            storage: window.localStorage,
            mediaDevices: navigator.mediaDevices,
            switchSpace: appId => this.switchSpace(appId),
          });
          showHost(decision.appId, host);
          return;
        }
        case 'unsupported':
          this._setView({ kind: 'unsupported' });
          return;
        default: {
          const unreachable: never = decision;
          return unreachable;
        }
      }
    } catch (e) {
      console.error('Presence could not connect to its host', e);
      this._setOpening(undefined);
      if (current()) {
        this._setView({
          kind: 'error',
          message: e instanceof Error ? e.message : String(e),
          canGoHome: decision.kind !== 'moss' && tauriBridge() !== undefined,
        });
      }
    }
  }

  private async _goHome(): Promise<void> {
    try {
      await this.switchSpace(null);
    } catch (e) {
      console.error('Could not go back to the spaces', e);
    }
  }

  render() {
    return html`${this._renderView()}${this._renderOpening()}`;
  }

  private _renderOpening() {
    const opening = this._opening;
    if (!opening || !this._skinOn) return '';
    const label = openingLabel(cachedSpaces(window.localStorage), opening.appId);
    return html`<rz-opening-overlay role="status" .label=${label}></rz-opening-overlay>`;
  }

  private _isStandalone(): boolean {
    const kind = decideHostKind(this._gatherEnv()).kind;
    return kind === 'standalone-home' || kind === 'standalone-space';
  }

  /** A space chosen in a frame's sidebar (only clickable after the overlay's
   *  bound ran out). */
  private _onFrameSpace = (e: Event) => {
    e.stopPropagation();
    const { appId } = (e as CustomEvent<{ appId: string | null }>).detail;
    this.switchSpace(appId).catch(err => console.error('Space switch failed', err));
  };

  private _renderView() {
    const view = this._view;
    switch (view.kind) {
      case 'loading':
        // The Resonance frame is the stand-alone app's; Moss has no spaces
        // (the origin may still hold the skin key).
        if (this._skinOn && this._isStandalone())
          return html`<rz-switch-frame
            .spaces=${cachedSpaces(window.localStorage)}
            .current=${this._opening?.appId ?? ''}
            ?interactive=${this._openingTimedOut}
            @rz-open-space=${this._onFrameSpace}
          ></rz-switch-frame>`;
        return html`<div class="notice">loading...</div>`;
      case 'app':
        return keyed(view.key, html`<presence-app .host=${view.host} .spaceKey=${view.key} .skin=${this._skin} .stalled=${this._openingTimedOut} @presence-ready=${() => this._onViewReady(view.key)}
            @rz-open-space=${this._onFrameSpace}></presence-app>`);
      case 'home':
        return html`<standalone-home
          .bridge=${view.bridge}
          .storage=${window.localStorage}
          .switchSpace=${(appId: string | null) => this.switchSpace(appId)}
          @presence-ready=${() => this._onViewReady(null)}
          skin=${this._skin}
        ></standalone-home>`;
      case 'unsupported':
        return html`<div class="notice unsupported">
          Presence needs Moss or the Presence app.
        </div>`;
      case 'error':
        return html`<div class="notice error">
          <div class="error-message">${view.message}</div>
          ${view.canGoHome
            ? html`<button class="home-btn" @click=${() => this._goHome()}>
                Back to your spaces
              </button>`
            : ''}
        </div>`;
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
      /* viewport-fit=cover (index.html) draws the page under a phone's
         status bar, camera cut-out and rounded corners: keep the content
         inside the safe area. env() is 0 where there is no inset. The
         bottom inset is left to the fixed toolbar and sheet in room-view,
         so video may run under the home indicator. */
      box-sizing: border-box;
      padding-top: env(safe-area-inset-top, 0px);
      padding-left: env(safe-area-inset-left, 0px);
      padding-right: env(safe-area-inset-right, 0px);
    }
    .home-btn {
      margin-top: 16px;
      background: linear-gradient(#2a4a8f, #1a3060);
      color: #ffffff;
      border: none;
      border-radius: 20px;
      padding: 8px 16px;
      font-size: 16px;
      cursor: pointer;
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
