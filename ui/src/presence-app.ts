/* eslint-disable no-console */
import '@fontsource/pacifico';
import '@fontsource/gabriela';
import '@fontsource-variable/noto-sans-sc';
// Supports weights 400-800
import '@fontsource-variable/baloo-2';
import '@fontsource/ubuntu/300-italic.css';
import '@fontsource/ubuntu/400-italic.css';
import '@fontsource/ubuntu/500-italic.css';
import '@fontsource/ubuntu/700-italic.css';
import '@fontsource/ubuntu/300.css';
import '@fontsource/ubuntu/400.css';
import '@fontsource/ubuntu/500.css';
import '@fontsource/ubuntu/700.css';
import { LitElement, PropertyValues, css, html, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import {
  AppClient,
  AppInfo,
  ClonedCell,
  RoleName,
  encodeHashToBase64,
  decodeHashFromBase64,
  AgentPubKey,
  ProvisionedCell,
  ActionHash,
} from '@holochain/client';
import { provide } from '@lit/context';
import { GroupProfile, NULL_HASH, WAL } from '@theweave/api';
import { generateSillyPassword } from 'silly-password-generator';
import { msg, str } from '@lit/localize';
import { v4 as uuidv4 } from 'uuid';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import {
  mdiAccountGroup,
  mdiArrowLeft,
  mdiQrcode,
  mdiClose,
  mdiCog,
  mdiLock,
  mdiLockOpenOutline,
  mdiRefresh,
} from '@mdi/js';

import '@shoelace-style/shoelace/dist/components/input/input';
import '@shoelace-style/shoelace/dist/components/icon/icon';
import '@shoelace-style/shoelace/dist/components/dialog/dialog';
import './shared/wal-to-pocket-btn';

import { clientContext } from './contexts';
import {
  presenceHostContext,
  profilesViewContext,
  type PresenceHost,
  type ProfilesView,
} from './host/host';

import './room/room-container';
import type { RoomContainer } from './room/room-container';
import './room/elements/toggle-switch';
import './lobby/private-room-card';
import './lobby/shared-room-card';
import './lobby/list-online-agents';
import './lobby/room-online-agents';
import './lobby/share-code-dialog';
import './room/transcripts/transcripts-button';
import { sharedStyles } from './sharedStyles';
import { RoomClient } from './room/room-client';
import { exportLogs, clearAllLogs } from './logging';
import { saveJsonFile, formattedDate, readLocalStorage, writeLocalStorage } from './utils';
import { startTileDrag } from './room/tile-drag';
import { clampPanelPosition, type PanelPos } from './room/floating-panel';
import { MINIMIZED_FRAME_SIZE, type MinimizedFrameShape } from './room/layout';
import { fetchCloudflareTurnCredentials } from './cloudflare-turn';
import { DescendentRoom } from './types';
import { systemClock } from './clock';
import {
  RoomOwnership,
  TAKEOVER_LOCK_WAIT_MS,
  type LockManagerLike,
  type RoomChannelLike,
} from './room-ownership';
import {
  PassiveParticipant,
  PassivePresenceTracker,
} from './passive-presence';
import { RoomStore } from './room/room-store';
import { roomTranscriptKey } from './room/transcripts/store';
import type { TranscriptReveal } from './room/transcripts/reveal';
import { AUTO_ACCEPT_KEY } from './room/modules/transcription';
import { readDiagnosticSharing, writeDiagnosticSharing } from './diagnostic-sharing';
import type { Skin } from './resonance/skin';
import { startSpaceChannels } from './resonance/space-channels';
import { channelStorage, type ChannelStorage } from './resonance/channel-storage';
import { loadSpaceRooms, resolveRzRoom, type RzRoom } from './resonance/space-rooms';
import './resonance/rz-shell';
import { cachedSpaces } from './resonance/spaces-cache';
import type { RoomHearth } from './hearth/room-hearth';
import { CellTypes, getCellTypes, groupRoomNetworkSeed } from './utils';

declare const __APP_VERSION__: string;

/** Presses on these inside the minimized frame start no drag. */
const MINIMIZED_CALL_CONTROLS = 'button, sl-dropdown, sl-icon-button, a, input';

export enum PageView {
  Loading,
  Home,
  Room,
  // Generic "enter this room" pane. Shown as the initial state when a room is
  // opened as an embedded asset (instead of auto-entering), and after a room is
  // closed or taken over by another pane.
  EnterRoom,
}

export type GroupRoomInfo = {
  room: DescendentRoom;
  creator: AgentPubKey;
  linkActionHash: ActionHash;
};

@customElement('presence-app')
export class PresenceApp extends LitElement {
  @provide({ context: clientContext })
  @property({ type: Object })
  client!: AppClient;

  /** The host this element runs in, set by `<presence-root>` before the
   *  element connects; the element never connects one itself. */
  @provide({ context: presenceHostContext })
  @property({ attribute: false })
  host!: PresenceHost;

  @provide({ context: profilesViewContext })
  @property({ type: Object })
  _profilesStore!: ProfilesView;

  @state()
  _pageView: PageView = PageView.Loading;

  @state()
  _shareInfo: { appInfo: AppInfo | null } | undefined;

  @state()
  _personalRooms: ClonedCell[] = [];

  @state()
  _groupRooms: GroupRoomInfo[] = [];

  @state()
  _selectedRoleName: RoleName | undefined;

  @state()
  _selectedWal: WAL | undefined;

  @state()
  _roomAlreadyOpen = false;

  /** A call is open: the `room-container` is mounted, in the call layer.
   *  `_pageView` says which page shows; a call open behind the lobby is
   *  `_pageView === PageView.Home && _callOpen`. */
  @state()
  _callOpen = false;

  /** How the open call shows: the whole window, or a small frame over the
   *  page (spec 2026-12-19 section 5). */
  @state()
  _callView: 'full' | 'minimized' = 'full';

  /** The open call's room, kept from when the call opened. The call layer
   *  binds these, never the lobby's `_selectedRoleName`/`_selectedWal`,
   *  which a room card click changes while the call is minimized. */
  @state()
  _callRoleName: RoleName | undefined;

  @state()
  _callWal: WAL | undefined;

  /** Counts the guarded `_enterRoom` calls, so the latest click wins. */
  private _enterRoomAsk = 0;

  /** The open leave-to-join question (`_confirmLeaveCall`), if any. A new
   *  question answers the open one as Cancel, so at most one is pending. */
  @state()
  _leaveConfirm: { text: string; answer: (leave: boolean) => void } | undefined;

  /** The minimized frame's dragged position, kept on the device. */
  @state()
  _minimizedCallPos = readLocalStorage<PanelPos | null>('presence:minimizedCallPos', null);

  /** The minimized frame's shape, as room-view sent it with `minimize-call`
   *  (the tile's shape; room-view's view-shape choice is the one read). */
  @state()
  _minimizedShape: MinimizedFrameShape = 'rectangle';

  private _releaseMinimizedCallDrag: () => void = () => {};

  /** The call can minimize over the lobby: the stand-alone app only, and not
   *  a room in its own window (Moss opens each room in its own window). */
  get _canMinimize(): boolean {
    return this.host?.kind === 'standalone' && !this.externalWindow;
  }

  /**
   * The cross-pane ownership protocol (room-ownership.ts) over the
   * production seams. Live navigator.locks read per acquire; the
   * BroadcastChannel cast is the RoomChannelLike slice documented on
   * the type.
   */
  private _roomOwnership = new RoomOwnership({
    getLocks: () => (navigator as { locks?: LockManagerLike }).locks,
    openChannel: name =>
      new BroadcastChannel(name) as unknown as RoomChannelLike,
    clock: systemClock,
  });

  private _currentRoomDnaB64: string | undefined;

  @state()
  _currentRoomName: string | undefined;

  /** The transcript a Moss search hit opened this room's page at; the
   *  enter pane opens its transcripts dialog there. Cleared on close. */
  @state()
  _transcriptReveal: TranscriptReveal | null = null;

  @state()
  _takingOver = false;

  @state()
  _displayError: string | undefined;

  @state()
  _groupProfile: GroupProfile | undefined;

  @state()
  _mainRoomStore: RoomStore | undefined;

  @state()
  _showGroupRooms = true;

  @state()
  _provisionedCell: ProvisionedCell | undefined;

  /** The space's channels (Resonance skin, stand-alone app only). */
  _spaceChannels: RoomHearth | undefined;

  /** The space channels' Hearth was tried and did not start. */
  @state()
  _channelsFailed = false;
  private _stopSpaceChannels: (() => void) | undefined;

  /** The skin, read once per page load by `<presence-root>` and passed
   *  down; this element is rebuilt on every space switch, so it must not
   *  read the store itself. */
  @property({ attribute: false })
  skin: Skin = 'classic';

  /** Resonance shell state: this device's channel storage for the space,
   *  the space's rooms and its member count (main cell agents plus us). */
  @state()
  _channelStore: ChannelStorage | undefined;

  @state()
  _rzRooms: RzRoom[] = [];

  @state()
  _rzMemberCount = 1;

  /** The skin renders only in the stand-alone app (the host has spaces). */
  private _resonanceShell(): boolean {
    return this.skin === 'resonance' && !!this.host.spaces;
  }

  @state()
  _activeMainRoomParticipants: PassiveParticipant[] = [];

  private _mainRoomPresence = new PassivePresenceTracker(list => {
    this._activeMainRoomParticipants = list;
  });

  @state()
  _refreshing = false;

  @state()
  _showSettings = false;

  @state()
  _logCleared = false;

  @state()
  _showAdvancedSettings = false;

  @state()
  _trickleICE = JSON.parse(window.localStorage.getItem('trickleICE') ?? 'true');

  @state()
  _autoAcceptTranscription = JSON.parse(
    window.localStorage.getItem(AUTO_ACCEPT_KEY) ?? 'false'
  );

  @state()
  _turnUrl = window.localStorage.getItem('turnUrl') ?? '';

  @state()
  _turnUsername = window.localStorage.getItem('turnUsername') ?? '';

  @state()
  _turnCredential = window.localStorage.getItem('turnCredential') ?? '';

  // Cloudflare-issued TURN. When a TURN key ID + API token are present, the app
  // calls Cloudflare's generate-ice-servers endpoint and stores the resulting
  // relay URL/username/credential under separate cfTurn* localStorage keys
  // (independent of the manual TURN server above — both are offered as ICE
  // candidates). Provisioning happens automatically on app load and refreshes
  // before the TTL lapses. No manual action required.
  @state()
  _cfTurnKeyId = window.localStorage.getItem('cfTurnKeyId') ?? '';

  @state()
  _cfTurnApiToken = window.localStorage.getItem('cfTurnApiToken') ?? '';

  @state()
  _cfTurnTtl =
    parseInt(window.localStorage.getItem('cfTurnTtl') ?? '86400', 10) || 86400;

  // Epoch ms at which the current Cloudflare credentials expire (0 = none yet).
  @state()
  _cfTurnExpiry =
    parseInt(window.localStorage.getItem('cfTurnExpiry') ?? '0', 10) || 0;

  @state()
  _cfTurnStatus:
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'ok'; message: string }
    | { kind: 'error'; message: string } = { kind: 'idle' };

  // setTimeout handle for the pre-expiry refresh.
  _cfTurnRefreshTimer: number | undefined;

  // Force-TURN: when on, ICE is restricted to TURN relay candidates
  // (iceTransportPolicy='relay'), forcing all media through the configured
  // TURN server. Only meaningful when a TURN server is set; the store
  // auto-disarms 'relay' if no turnUrl is present.
  @state()
  _forceTurn = window.localStorage.getItem('iceTransportPolicy') === 'relay';

  @state()
  _signalDelayMs = parseInt(window.localStorage.getItem('signalDelayMs') ?? '0', 10) || 0;

  @state()
  _showCreateForm = false;

  @state()
  _creatingRoom = false;

  @state()
  externalWindow = false;

  @state()
  _unsubscribe: (() => void) | undefined;

  /** Resonance skin, stand-alone app only: one Hearth on the main cell for
   *  the space's channels. Start failures leave the app without channels. */
  private _startSpaceChannels(cell: ProvisionedCell): void {
    if (this._stopSpaceChannels) return;
    if (!this._resonanceShell()) return;
    if (!this._mainRoomStore) return;
    const spaceKey = roomTranscriptKey(encodeHashToBase64(cell.cell_id[0]), 'presence');
    this._channelStore = channelStorage(window.localStorage, spaceKey);
    const unsubscribeMembers = this._mainRoomStore.allAgents.subscribe(status => {
      if (status.status === 'complete') this._rzMemberCount = status.value.length + 1;
    });
    this._stopSpaceChannels = unsubscribeMembers;
    void this._loadRzRooms();
    try {
      const started = startSpaceChannels({
        roomClient: this._mainRoomStore.client,
        spaceKey,
        profiles: this.host.profiles,
        allAgents: this._mainRoomStore.allAgents,
        local: window.localStorage,
        session: window.sessionStorage,
        idb: window.indexedDB,
        clock: systemClock,
        log: line => console.debug(line),
      });
      this._spaceChannels = started.hearth;
      this._stopSpaceChannels = () => {
        started.stop();
        unsubscribeMembers();
      };
    } catch (e) {
      this._channelsFailed = true;
      console.warn('Space channels start failed', e instanceof Error ? e.name : '');
    }
  }

  private async _loadRzRooms(): Promise<void> {
    try {
      const rooms = await loadSpaceRooms({
        client: this.client,
        spaceName: await this.host.spaceName(),
        groupRooms: this._groupRooms,
      });
      if (this.isConnected) this._rzRooms = rooms;
    } catch (e) {
      console.warn('Space rooms load failed', e instanceof Error ? e.name : '');
    }
  }

  /** The shell's New room: the classic lobby's creation, then the
   *  shell's list reloads so the room shows. A failure is reported the way
   *  the classic form reports it (notifyError) and logged. */
  private async _createRzRoom(room: { name: string; private: boolean }): Promise<void> {
    try {
      const made = room.private
        ? await this._createPrivateRoomNamed(room.name)
        : await this._createGroupRoomNamed(room.name);
      if (made) await this._loadRzRooms();
    } catch (e) {
      if (!(e instanceof Error && /Stewards/.test(e.message))) this.notifyError('Could not create the room.');
      console.warn('Create room failed', e instanceof Error ? e.name : '');
    }
  }

  /** A room picked in the shell: the same open-or-enter path as the
   *  lobby's room cards, after resolving (or joining) its cell. */
  private async _enterRzRoom(room: Pick<RzRoom, 'roleName' | 'networkSeed'>): Promise<void> {
    if (this._pageView !== PageView.Home) return;
    const { roleName, dnaHashB64 } = await resolveRzRoom(this.client, this.host, room);
    // A first join made a cell: reload so the row carries its role name
    // and a second click does not clone again.
    void this._loadRzRooms();
    try {
      await this._openRoomWindow({ hrl: [decodeHashFromBase64(dnaHashB64), NULL_HASH] });
    } catch (err) {
      console.warn('Failed to open room in external window: ', err);
      this._selectedRoleName = roleName;
      await this._enterRoom(dnaHashB64);
    }
  }

  disconnectedCallback(): void {
    this._leaveConfirm?.answer(false);
    this._leaveConfirm = undefined;
    this._releaseMinimizedCallDrag();
    this._stopSpaceChannels?.();
    this._stopSpaceChannels = undefined;
    this._spaceChannels = undefined;
    this._mainRoomPresence.stop();
    if (this._unsubscribe) this._unsubscribe();
    if (this._cfTurnRefreshTimer) window.clearTimeout(this._cfTurnRefreshTimer);
    // Release the room Web Lock and close the BroadcastChannel with its
    // live onmessage closure — without this a later 'kick' mutates a
    // detached component and the lock outlives the element (Round 3
    // item 4b(3)). Idempotent when no lock is held.
    this._releaseRoomLock();
    // The super call is what runs hostDisconnected on the reactive
    // controllers (profile/lobby StoreSubscribers).
    super.disconnectedCallback();
  }

  // Refresh interval bookkeeping: refresh this many ms before the TTL lapses so
  // there is never a window of expired credentials handed to a new connection.
  static CF_TURN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

  /** Cloudflare auto-provisioning is active when both API credentials exist. */
  get _cfTurnConfigured(): boolean {
    return (
      this._cfTurnKeyId.trim().length > 0 &&
      this._cfTurnApiToken.trim().length > 0
    );
  }

  /**
   * Whether a currently-valid provisioned credential set exists right now: a
   * stored relay URL plus an unexpired TTL. Drives the Settings indicator.
   * Reads localStorage live; re-renders are triggered by _cfTurnExpiry changes.
   */
  get _cfTurnValid(): boolean {
    return (
      !!window.localStorage.getItem('cfTurnUrl') &&
      this._cfTurnExpiry > systemClock.now()
    );
  }

  /** Number of provisioned relay URLs currently stored (0 if none). */
  get _cfTurnRelayCount(): number {
    const url = window.localStorage.getItem('cfTurnUrl') || '';
    return url
      .split(/[\s,]+/)
      .map(u => u.trim())
      .filter(Boolean).length;
  }

  /**
   * Fetch fresh Cloudflare TURN credentials and store them under the cfTurn*
   * localStorage keys the store reads live (independent of the manual TURN
   * server). Records the expiry and schedules the next refresh.
   */
  async _refreshCloudflareTurn(): Promise<void> {
    if (!this._cfTurnConfigured) return;
    this._cfTurnStatus = { kind: 'loading' };
    console.log('[cf-turn] provisioning credentials…');
    try {
      const creds = await fetchCloudflareTurnCredentials(
        this._cfTurnKeyId,
        this._cfTurnApiToken,
        this._cfTurnTtl
      );
      const urlStr = creds.urls.join(', ');
      window.localStorage.setItem('cfTurnUrl', urlStr);
      window.localStorage.setItem('cfTurnUsername', creds.username);
      window.localStorage.setItem('cfTurnCredential', creds.credential);

      const expiry = systemClock.now() + creds.ttl * 1000;
      window.localStorage.setItem('cfTurnExpiry', String(expiry));
      this._cfTurnExpiry = expiry;
      this._cfTurnStatus = {
        kind: 'ok',
        message: `Provisioned ${creds.urls.length} relay URL${
          creds.urls.length === 1 ? '' : 's'
        }; valid until ${new Date(expiry).toLocaleString()}`,
      };
      console.log(
        `[cf-turn] provisioned ${
          creds.urls.length
        } relay URL(s): ${urlStr}; valid until ${new Date(
          expiry
        ).toISOString()}`
      );
      this._scheduleCloudflareTurnRefresh();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this._cfTurnStatus = { kind: 'error', message };
      console.error('[cf-turn] provisioning failed:', message);
    }
  }

  /** Clear stored Cloudflare credentials + expiry and cancel the refresh. */
  _clearCloudflareTurn(): void {
    if (this._cfTurnRefreshTimer) {
      window.clearTimeout(this._cfTurnRefreshTimer);
      this._cfTurnRefreshTimer = undefined;
    }
    window.localStorage.removeItem('cfTurnUrl');
    window.localStorage.removeItem('cfTurnUsername');
    window.localStorage.removeItem('cfTurnCredential');
    window.localStorage.removeItem('cfTurnExpiry');
    this._cfTurnExpiry = 0;
    this._cfTurnStatus = { kind: 'idle' };
  }

  /** (Re)arm the single pre-expiry refresh timer. */
  _scheduleCloudflareTurnRefresh(): void {
    if (this._cfTurnRefreshTimer) {
      window.clearTimeout(this._cfTurnRefreshTimer);
      this._cfTurnRefreshTimer = undefined;
    }
    if (!this._cfTurnConfigured || !this._cfTurnExpiry) return;
    const delay = Math.max(
      10_000,
      this._cfTurnExpiry - systemClock.now() - PresenceApp.CF_TURN_REFRESH_BUFFER_MS
    );
    this._cfTurnRefreshTimer = window.setTimeout(
      () => this._refreshCloudflareTurn(),
      delay
    );
  }

  /**
   * Ensure Cloudflare TURN credentials are fresh. Called once on app load (so
   * credentials are ready for every room) and whenever the API credentials are
   * edited: if they are present and we have no credentials yet (or they are
   * within the refresh buffer of expiring) it fetches immediately; otherwise it
   * just (re)arms the single pre-expiry refresh timer. No-op when Cloudflare is
   * not configured.
   */
  _ensureCloudflareTurn(): void {
    console.log(
      `[cf-turn] ensure: configured=${this._cfTurnConfigured} keyId=${
        this._cfTurnKeyId.trim() ? 'set' : 'empty'
      } token=${this._cfTurnApiToken.trim() ? 'set' : 'empty'} expiry=${
        this._cfTurnExpiry || 'none'
      } storedUrl=${window.localStorage.getItem('cfTurnUrl') || 'none'}`
    );
    if (!this._cfTurnConfigured) {
      if (this._cfTurnRefreshTimer) {
        window.clearTimeout(this._cfTurnRefreshTimer);
        this._cfTurnRefreshTimer = undefined;
      }
      return;
    }
    // Freshness is gated on an actual stored relay URL, not just the expiry:
    // a recorded expiry with no cfTurnUrl (e.g. left over from an older build
    // that stored credentials elsewhere, or a partial write) must still trigger
    // a fetch rather than be treated as provisioned.
    const hasStoredUrl = !!window.localStorage.getItem('cfTurnUrl');
    if (
      !hasStoredUrl ||
      !this._cfTurnExpiry ||
      this._cfTurnExpiry - systemClock.now() <= PresenceApp.CF_TURN_REFRESH_BUFFER_MS
    ) {
      void this._refreshCloudflareTurn();
    } else {
      this._scheduleCloudflareTurnRefresh();
    }
  }

  /** The client and profiles contexts come from the host, as before the
   *  host moved to `<presence-root>`. */
  willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('host') && this.host) {
      this.client = this.host.appClient;
      this._profilesStore = this.host.profiles;
    }
  }

  /** The space's app id (set by `<presence-root>`), for the switch frame. */
  @property() spaceKey = '';

  private _readyFired = false;

  updated() {
    // Under the skin the root keeps its "Opening ..." overlay until the
    // first page past Loading has rendered.
    if (
      !this._readyFired &&
      this._resonanceShell() &&
      (this._pageView !== PageView.Loading || this._loadFailed)
    ) {
      this._readyFired = true;
      this.dispatchEvent(new CustomEvent('presence-ready', { bubbles: true, composed: true }));
    }
  }

  /** Set by `<presence-root>` when its opening overlay ran out of time. */
  @property({ type: Boolean }) stalled = false;

  /** The load threw. Under the skin the root's overlay then ends (the frame
   *  stays, with its sidebar clickable) instead of covering a page that never
   *  leaves Loading. */
  @state() _loadFailed = false;

  async firstUpdated() {
    try {
      await this._load();
    } catch (e) {
      console.error('Presence failed to load', e);
      this._loadFailed = true;
    }
  }

  private async _load() {
    const start = systemClock.now();
    // Provision/refresh Cloudflare TURN credentials on load if configured.
    this._ensureCloudflareTurn();

    const view = this.host.view;
    if (view.type === 'room') {
      this.externalWindow = true;
      const appInfo = await this.client.appInfo();
      if (!this.isConnected) return;
      if (!appInfo) throw new Error('AppInfo is null');

      const cellTypes = getCellTypes(appInfo);

      const wal = view.wal;
      const dnaHash = wal.hrl[0];
      const dnaHashB64 = encodeHashToBase64(dnaHash);

      this._selectedWal = wal;
      this._transcriptReveal = view.transcript ?? null;

      if (encodeHashToBase64(cellTypes.provisioned.cell_id[0]) === dnaHashB64) {
        this._selectedRoleName = 'presence';
      } else {
        const clonedCell = cellTypes.cloned.find(
          cellInfo => encodeHashToBase64(cellInfo.cell_id[0]) === dnaHashB64
        );
        if (!clonedCell) throw Error('No cell found for WAL');
        this._selectedRoleName = clonedCell.clone_id;
      }
      this._currentRoomDnaB64 = dnaHashB64;
      this._currentRoomName = await this._roomNameForRole(this._selectedRoleName);
      if (!this.isConnected) return;

      // Auto-enter only when the host says so (Moss: the asset is in its own
      // window; see mossHostView). Otherwise show the enter pane, so a room
      // embedded in a group home is not joined on every visit.
      if (view.autoEnter) {
        await this._enterRoom(dnaHashB64);
      } else {
        this._pageView = PageView.EnterRoom;
      }
      return;
    }

    this._mainRoomStore = new RoomStore(
      new RoomClient(this.client, 'presence', 'room')
    );

    const cellTypes = await this.updateRoomLists();
    // Removed while loading (the stand-alone app rebound the window, or
    // Moss closed the view): disconnectedCallback has already run, so
    // nothing below may arm a timer or take a subscription.
    if (!this.isConnected) return;

    this._provisionedCell = cellTypes.provisioned;
    this._startSpaceChannels(cellTypes.provisioned);

    const loadFinished = systemClock.now();
    const timeElapsed = loadFinished - start;
    if (timeElapsed > 3000) {
      this._pageView = PageView.Home;
    } else {
      systemClock.setTimeout(() => {
        this._pageView = PageView.Home;
      }, 3000 - timeElapsed);
    }

    // A PingUi from an agent means they are in the main room; the tracker
    // is the shared passive-presence authority (see passive-presence.ts).
    this._mainRoomPresence.start();
    this._unsubscribe = this._mainRoomStore.client.onSignal(signal =>
      this._mainRoomPresence.handleSignal(signal)
    );
  }

  /**
   * Resolve a human-readable room name from a role name. The provisioned
   * 'presence' cell is the Main Room; cloned cells carry their name in room
   * info. Falls back to a generic label if the lookup fails.
   */
  private async _roomNameForRole(
    roleName: RoleName | undefined
  ): Promise<string> {
    if (roleName === 'presence') return msg('Main Room');
    if (roleName) {
      try {
        const info = await new RoomClient(this.client, roleName).getRoomInfo();
        if (info?.name) return info.name;
      } catch (e) {
        console.warn('Failed to load room info', e);
      }
    }
    return msg('this room');
  }

  /**
   * Enter a room as its exclusive same-origin pane. The whole lock +
   * takeover protocol lives in room-ownership.ts; this method only maps
   * its outcomes onto view state: 'already-open' shows the notice pane
   * instead of a second room-container (which would duplicate
   * signaling/streams), a later kick returns us to the enter pane.
   */
  private async _enterRoom(
    dnaHashB64: string,
    opts: { waitMs?: number } = {}
  ) {
    // Leave-to-join (spec 2026-12-19 section 6). It runs before any state
    // write and before the ownership is asked: with the call still open, an
    // 'already-open' answer would show a notice whose Back releases the open
    // call's lock, and an 'acquired' answer would replace that lock's release.
    if (this._callOpen && this._canMinimize) {
      if (dnaHashB64 === this._currentRoomDnaB64) {
        this._expandCall();
        return;
      }
      // Read at the click: the awaits below let other clicks, or a takeover
      // that ends the call, change the lobby selection and the call fields.
      const ask = ++this._enterRoomAsk;
      const target = { roleName: this._selectedRoleName, wal: this._selectedWal };
      const call = { roleName: this._callRoleName, wal: this._callWal };
      const restoreCallSelection = () => {
        // Only the selection this click wrote goes back, never a later one.
        if (
          this._selectedRoleName === target.roleName &&
          this._selectedWal === target.wal
        ) {
          this._selectedRoleName = call.roleName;
          this._selectedWal = call.wal;
        }
      };
      const name = await this._roomNameForRole(target.roleName);
      // A later click asked to enter another room: the latest click wins.
      if (ask !== this._enterRoomAsk) return;
      const leave = await this._confirmLeaveCall({ kind: 'room', name });
      if (!leave) {
        // The room card set the lobby selection; it goes back to the call's
        // room (the enter pane after a takeover pairs it with that room's DNA).
        restoreCallSelection();
        return;
      }
      await this.leaveCurrentRoom();
      // A Leave that did not end the call: entering now would take a second lock.
      if (this._callOpen) return;
      this._selectedRoleName = target.roleName;
      this._selectedWal = target.wal;
    }
    this._currentRoomDnaB64 = dnaHashB64;
    // Resolve the room name (non-blocking) so the enter pane can show it if the
    // room is later closed or taken over.
    this._roomNameForRole(this._selectedRoleName).then(name => {
      this._currentRoomName = name;
    });
    this._roomAlreadyOpen = false;
    const outcome = await this._roomOwnership.acquire(dnaHashB64, {
      waitMs: opts.waitMs,
      onKicked: () => {
        this._roomAlreadyOpen = false;
        this._closeCall();
        this._pageView = PageView.EnterRoom;
      },
    });
    if (outcome === 'already-open') {
      this._roomAlreadyOpen = true;
    } else {
      this._callOpen = true;
      this._callView = 'full';
      this._callRoleName = this._selectedRoleName;
      this._callWal = this._selectedWal;
    }
    this._pageView = PageView.Room;
  }

  /**
   * Leave the open room the way the Leave button does (`RoomView.quitRoom`
   * through `RoomContainer.leave`), awaited. With no room open it waits
   * only for the LeaveUi send of a Leave just before (`_leaveInFlight`). `<presence-root>` awaits this before it rebinds the window,
   * because after a rebind the old room's `LeaveUi` cannot be sent.
   */
  async leaveCurrentRoom(): Promise<void> {
    if (!this._callOpen) {
      // A plain Leave just before (the button): wait for its LeaveUi too.
      await this._leaveInFlight;
      return;
    }
    const container = this.renderRoot?.querySelector('room-container') as RoomContainer | null | undefined;
    await container?.leave();
  }

  /**
   * The last Leave's LeaveUi send, until it settles: `RoomView.quitRoom`'s
   * `leaveSettled`, already bounded by its `QUIT_FINALIZE_MAX_MS`, handed
   * over by the `quit-room` event. `leaveCurrentRoom` awaits it, so a
   * switch started right after a Leave click does not rebind the window
   * before the conductor took that send.
   */
  private _leaveInFlight: Promise<void> | undefined;

  /** The call ended: the call layer goes, and with it the room-container. */
  private _closeCall(): void {
    this._releaseMinimizedCallDrag();
    this._callOpen = false;
    this._callView = 'full';
    this._callRoleName = undefined;
    this._callWal = undefined;
  }

  private _minimizeCall(shape: MinimizedFrameShape | undefined): void {
    if (!this._callOpen || !this._canMinimize) return;
    this._minimizedShape = shape === 'circle' ? 'circle' : 'rectangle';
    this._callView = 'minimized';
    this._pageView = PageView.Home;
  }

  private _expandCall(): void {
    if (!this._callOpen) return;
    this._releaseMinimizedCallDrag();
    this._callView = 'full';
    this._pageView = PageView.Room;
  }

  /** Drags the minimized frame (`startTileDrag`), as room-view drags the
   *  self-view thumbnail. The position is kept on the device and clamped on
   *  screen at every render. */
  private _startMinimizedCallDrag(e: PointerEvent): void {
    this._releaseMinimizedCallDrag();
    this._releaseMinimizedCallDrag = startTileDrag(e, {
      onMove: pos => {
        this._minimizedCallPos = pos;
      },
      onDrop: () => writeLocalStorage('presence:minimizedCallPos', this._minimizedCallPos),
    });
  }

  /**
   * The open call's one place in the template: after the page, whatever the
   * page or the call view, so the `room-container` is never removed or moved
   * while the call is open (its disconnectedCallback ends the call).
   */
  private _renderCallLayer() {
    if (!this._callOpen || !this.host) return html``;
    const minimized = this._callView === 'minimized';
    // The frame takes the tile's shape, which room-view sent with
    // `minimize-call` (review M4). It is kept on screen at the size of the
    // shape it shows, not a size measured for another shape (review M5).
    const circle = minimized && this._minimizedShape === 'circle';
    const pos =
      minimized && this._minimizedCallPos
        ? clampPanelPosition(this._minimizedCallPos, MINIMIZED_FRAME_SIZE[this._minimizedShape], {
            w: window.innerWidth,
            h: window.innerHeight,
          })
        : null;
    return html`
      <div
        class="call-layer ${minimized ? 'minimized' : 'full'}${circle ? ' circle' : ''}"
        style=${pos ? `left: ${pos.x}px; top: ${pos.y}px; right: auto; bottom: auto;` : ''}
        @pointerdown=${(e: PointerEvent) => {
          if (this._callView !== 'minimized') return;
          // A press on the frame's own buttons is theirs. startTileDrag checks
          // e.target, which the room's shadow root retargets to the container.
          const onControl = e
            .composedPath()
            .some(n => n instanceof Element && n.matches(MINIMIZED_CALL_CONTROLS));
          if (!onControl) this._startMinimizedCallDrag(e);
        }}
      >
        <room-container
          class="room-container"
          .roleName=${this._callRoleName}
          .wal=${this._callWal}
          skin=${this._resonanceShell() ? 'resonance' : 'classic'}
          .compact=${minimized}
          .canMinimize=${this._canMinimize}
          @minimize-call=${(e: CustomEvent<{ shape?: MinimizedFrameShape }>) =>
            this._minimizeCall(e.detail?.shape)}
          @expand-call=${() => this._expandCall()}
          @quit-room=${async (e: CustomEvent<{ leaveSettled?: Promise<void> }>) => {
            this._holdLeave(e.detail?.leaveSettled);
            this._releaseRoomLock();
            this._closeCall();
            if (this.externalWindow) {
              console.log('Closing window.');
              try {
                await this.host.requestClose?.();
              } catch (e) {
                console.warn('requestClose failed', e);
              }
              this._pageView = PageView.EnterRoom;
            } else {
              this._pageView = PageView.Home;
            }
          }}
        ></room-container>
      </div>
    `;
  }

  private _holdLeave(settled: Promise<void> | undefined): void {
    if (!settled) return;
    this._leaveInFlight = settled;
    void settled.finally(() => {
      if (this._leaveInFlight === settled) this._leaveInFlight = undefined;
    });
  }

  /** Opens the share code dialog. `presence-app` is the one reader of
   *  `PresenceHost.appClient`, so it hands the dialog the app info. */
  private async _openShareCode(): Promise<void> {
    let appInfo: AppInfo | null = null;
    try {
      appInfo = await this.client.appInfo();
    } catch (e) {
      console.error('share code: appInfo failed', e);
    }
    this._shareInfo = { appInfo };
  }

  /** Back to the host's list of spaces (`PresenceHost.leaveSpace`). The
   *  host then replaces this element. */
  private async _leaveSpace(): Promise<void> {
    if (this._callOpen && this._canMinimize) {
      const leave = await this._confirmLeaveCall({ kind: 'space', name: msg('your spaces') });
      if (!leave) return;
      await this.leaveCurrentRoom();
      // A Leave that did not end the call: the space stays, as in _enterRoom.
      if (this._callOpen) return;
    }
    try {
      await this.host.leaveSpace?.();
    } catch (e) {
      this.notifyError(msg('Could not go back to the spaces: ') + String(e));
    }
  }

  /** Asks whether to leave the open call for another room or space. Resolves
   *  true on Leave, false on Cancel or when the dialog is closed. A second
   *  question answers the first with false. */
  private _confirmLeaveCall(target: { kind: 'room' | 'space'; name: string }): Promise<boolean> {
    const current = this._currentRoomName ?? msg('this room');
    const text =
      target.kind === 'room'
        ? msg(str`Leave ${current} to join ${target.name}?`)
        : msg(str`Leave ${current} to open ${target.name}?`);
    this._leaveConfirm?.answer(false);
    return new Promise<boolean>(resolve => {
      const confirm = {
        text,
        answer: (leave: boolean) => {
          if (this._leaveConfirm === confirm) this._leaveConfirm = undefined;
          resolve(leave);
        },
      };
      this._leaveConfirm = confirm;
    });
  }

  private _renderLeaveConfirm() {
    const confirm = this._leaveConfirm;
    if (!confirm) return html``;
    return html`<sl-dialog
      class="leave-call-confirm"
      open
      label=${msg('Leave the call?')}
      @sl-hide=${(e: Event) => {
        if (e.target !== e.currentTarget) return;
        confirm.answer(false);
      }}
    >
      <p>${confirm.text}</p>
      <div slot="footer" class="leave-call-buttons">
        <button class="cancel-leave" @click=${() => confirm.answer(false)}>${msg('Cancel')}</button>
        <button class="confirm-leave" @click=${() => confirm.answer(true)}>${msg('Leave')}</button>
      </div>
    </sl-dialog>`;
  }

  private _releaseRoomLock() {
    this._roomOwnership.release();
    this._roomAlreadyOpen = false;
  }

  /**
   * Open a room asset in its own host window. Throws when the host has no
   * asset services, so the caller's catch falls back to entering the room
   * in this pane, as it does when the host refuses.
   */
  private async _openRoomWindow(wal: WAL): Promise<void> {
    const assets = this.host.assets;
    if (!assets) throw new Error('This host has no asset services.');
    await assets.openAsset(wal, 'window');
  }

  notifyError(msg: string) {
    this._displayError = msg;
    systemClock.setTimeout(() => {
      this._displayError = undefined;
    }, 4000);
  }

  async checkPermission(): Promise<void> {
    if (!(await this.host.canCreateSharedRooms())) {
      this.notifyError(
        'Only group Stewards are allowed to create shared rooms.'
      );
      throw new Error(
        'Only group Stewards are allowed to create shared rooms.'
      );
    }
  }

  async updateRoomLists(): Promise<CellTypes> {
    // Get all personal rooms
    const appInfo = await this.client.appInfo();
    if (!appInfo) throw new Error('AppInfo is null');

    const cellTypes = getCellTypes(appInfo);
    // Removed meanwhile: a call by role name would now resolve against
    // whatever app the client's cached app info names (after a rebind, the
    // next space's), so stop here.
    if (!this.isConnected) return cellTypes;

    this._personalRooms = cellTypes.cloned.filter(cell =>
      cell.dna_modifiers.network_seed.startsWith('privateRoom#')
    );

    const allDescendentRooms =
      await this._mainRoomStore!.client.getAllDescendentRooms();
    this._groupRooms = allDescendentRooms.map(
      ([room, creator, linkActionHash]) => ({ room, creator, linkActionHash })
    );

    return cellTypes;
  }

  async createPrivateRoom() {
    if (this._pageView !== PageView.Home) return;
    const roomNameInput = this.shadowRoot?.getElementById(
      'private-room-name-input'
    ) as HTMLInputElement | null | undefined;
    if (!roomNameInput)
      throw new Error('Room name input field not found in DOM.');
    if (roomNameInput.value === '' || !roomNameInput.value) {
      this.notifyError('Room name must not be empty.');
      return;
    }
    if (await this._createPrivateRoomNamed(roomNameInput.value))
      roomNameInput.value = '';
  }

  /** The one private-room creation: the classic form and the Resonance
   *  shell's New room both call it. True when the room was made. */
  private async _createPrivateRoomNamed(name: string): Promise<boolean> {
    if (this._pageView !== PageView.Home) return false;
    this._creatingRoom = true;
    try {
      const randomWords = generateSillyPassword({ wordCount: 5 });
      const clonedCell = await this.host.createCloneCell(
        {
          role_name: 'presence',
          modifiers: {
            network_seed: `privateRoom#${randomWords}`,
          },
        },
        false // This is a private clone
      );
      // Removed while the clone was made: do nothing further here.
      if (!this.isConnected) return false;
      // Get AppInfo to update cachedAppInfo in AppClient (this should be fixed either with
      // a workaround in Moss or in the js-client)
      await this.client.appInfo();
      const roomClient = new RoomClient(this.client, clonedCell.clone_id);
      await roomClient.setRoomInfo({
        name,
        icon_src: undefined,
        meta_data: undefined,
      });
      await this.updateRoomLists();
      this._creatingRoom = false;
      return true;
    } catch (e) {
      this._creatingRoom = false;
      throw e;
    }
  }

  async createGroupRoom() {
    const roomNameInput = this.shadowRoot?.getElementById(
      'group-room-name-input'
    ) as HTMLInputElement | null | undefined;
    if (!roomNameInput)
      throw new Error('Group room name input field not found in DOM.');
    if (roomNameInput.value === '') {
      this.notifyError('Error: Room name input field must not be empty.');
      throw new Error('Room name must not be empty.');
    }
    if (await this._createGroupRoomNamed(roomNameInput.value))
      roomNameInput.value = '';
  }

  /** The one shared-room creation: the classic form and the Resonance
   *  shell's New room both call it. True when the room was made. */
  private async _createGroupRoomNamed(name: string): Promise<boolean> {
    this._creatingRoom = true;
    try {
      await this.checkPermission();
      if (this._pageView !== PageView.Home) {
        this._creatingRoom = false;
        return false;
      }

      if (!this._provisionedCell)
        throw new Error('Provisioned cell not defined.');
      if (!this._mainRoomStore)
        throw new Error('Main Room Store is not defined.');
      // network seed is composed of
      const uuid = uuidv4();
      const appletNetworkSeed =
        this._provisionedCell.dna_modifiers.network_seed;
      const networkSeed = groupRoomNetworkSeed(appletNetworkSeed, uuid);
      const clonedCell = await this.host.createCloneCell(
        {
          role_name: 'presence',
          modifiers: {
            network_seed: networkSeed,
          },
          name,
        },
        true // This is a public clone
      );
      // Removed while the clone was made: do nothing further here.
      if (!this.isConnected) return false;

      // Get AppInfo to update cachedAppInfo in AppClient (this should be fixed either with
      // a workaround in Moss or in the js-client)
      await this.client.appInfo();

      // register it in the main room
      const descendentRoom = {
        network_seed_appendix: uuid,
        dna_hash: clonedCell.cell_id[0],
        name,
        icon_src: undefined,
        meta_data: undefined,
      };
      const linkActionHash =
        await this._mainRoomStore.client.createDescendentRoom(descendentRoom);

      const roomClient = new RoomClient(this.client, clonedCell.clone_id);
      await roomClient.setRoomInfo({
        name,
        icon_src: undefined,
        meta_data: undefined,
      });

      const groupRoomInfo: GroupRoomInfo = {
        room: descendentRoom,
        creator: clonedCell.cell_id[1],
        linkActionHash,
      };
      this._groupRooms = [...this._groupRooms, groupRoomInfo];
      this._creatingRoom = false;
      return true;
    } catch (e) {
      this._creatingRoom = false;
      throw e;
    }
  }

  async joinRoom() {
    if (this._pageView !== PageView.Home) return;
    const secretWordsInput = this.shadowRoot?.getElementById(
      'secret-words-input'
    ) as HTMLInputElement | null | undefined;
    if (!secretWordsInput)
      throw new Error('Secret words input field not found in DOM.');
    if (secretWordsInput.value === '') {
      this.notifyError('Error: Secret words must not be empty.');
      throw new Error('Secret words must not be empty.');
    }
    const clonedCell = await this.host.createCloneCell(
      {
        role_name: 'presence',
        modifiers: {
          network_seed: `privateRoom#${secretWordsInput.value}`,
        },
      },
      false // This is a private clone
    );
    // Removed while the clone was made: do nothing further here.
    if (!this.isConnected) return;
    // Get AppInfo to update cachedAppInfo in AppClient (this should be fixed either with
    // a workaround in Moss or in the js-client)
    await this.client.appInfo();
    this._personalRooms = [clonedCell, ...this._personalRooms];
    secretWordsInput.value = '';
  }

  renderPrivateRooms() {
    return html`
      <div
        class="column"
        style="flex-wrap: wrap; justify-content: center; align-items: center; margin-top: 30px;"
      >
        ${this._showCreateForm
          ? html`<div
              class="column"
              style="margin: 0 10px; align-items: flex-start; color: #e1e5fc;"
            >
              <div class="secondary-font" style="margin-left: 5px;">
                ${msg('+ Create New Private Room')}
              </div>
              <div class="row" style="align-items: center;">
                <input
                  id="private-room-name-input"
                  class="input-field"
                  placeholder="room name"
                  type="text"
                />
                <button
                  class="btn"
                  style="margin-left: 10px;"
                  ?disabled=${this._creatingRoom}
                  @click=${async () => this.createPrivateRoom()}
                >
                  ${this._creatingRoom ? msg('...') : msg('Create')}
                </button>
              </div>
            </div>
            <div
              class="column"
              style="margin: 0 10px; align-items: flex-start; color: #e1e5fc; margin-top: 12px;"
            >
              <div class="row" style="align-items: center;">
                <sl-icon
                  .src=${wrapPathInSvg(mdiLockOpenOutline)}
                  style="margin-right: 3px; margin-bottom: 4px; margin-left: 5px;"
                ></sl-icon>
                <div class="secondary-font">${msg('Join Private Room')}</div>
              </div>
              <div class="row" style="align-items: center;">
                <input
                  id="secret-words-input"
                  class="input-field"
                  placeholder="secret words"
                  type="text"
                />
                <button
                  class="btn"
                  style="margin-left: 10px;"
                  @click=${async () => this.joinRoom()}
                >
                  ${msg('Join')}
                </button>
              </div>
            </div>`
          : html`<button
              class="create-toggle-btn"
              @click=${() => { this._showCreateForm = true; }}
            >
              ${msg('+ Create or Join Private Room')}
            </button>`}
      </div>
      <div
        class="column"
        style="margin-top: 40px; align-items: stretch; margin-bottom: 80px; width: 100%; box-sizing: border-box; padding: 0 16px;"
      >
        ${repeat(
          this._personalRooms.sort((cell_a, cell_b) =>
            encodeHashToBase64(cell_b.cell_id[0]).localeCompare(
              encodeHashToBase64(cell_a.cell_id[0])
            )
          ),
          clonedCell => clonedCell.clone_id,
          clonedCell => html`
            <private-room-card
              .clonedCell=${clonedCell}
              @request-open-room=${async () => {
                try {
                  await this._openRoomWindow({
                    hrl: [clonedCell.cell_id[0], NULL_HASH],
                  });
                } catch (err) {
                  console.warn('Failed to open room in external window: ', err);
                  this._selectedRoleName = clonedCell.clone_id;
                  await this._enterRoom(encodeHashToBase64(clonedCell.cell_id[0]));
                }
              }}
              style="margin: 7px 0;"
            ></private-room-card>
          `
        )}
      </div>
      <span style="display: flex; flex: 1;"></span>
    `;
  }

  renderSharedRoomCards(groupRooms: GroupRoomInfo[]) {
    if (this._refreshing)
      return html`<span style="margin-top: 50px;"
        >Refreshing...<span></span
      ></span>`;
    return repeat(
      groupRooms.sort((info_a, info_b) =>
        info_a.room.name.localeCompare(info_b.room.name)
      ),
      roomInfo => encodeHashToBase64(roomInfo.linkActionHash),
      roomInfo => html`
        <shared-room-card
          .groupRoomInfo=${roomInfo}
          @request-open-room=${async (e: { detail: ClonedCell }) => {
            try {
              await this._openRoomWindow({
                hrl: [e.detail.cell_id[0], NULL_HASH],
              });
            } catch (err) {
              console.warn('Failed to open room in external window: ', err);
              this._selectedRoleName = e.detail.clone_id;
              await this._enterRoom(encodeHashToBase64(e.detail.cell_id[0]));
            }
          }}
          style="margin: 7px 0;"
        ></shared-room-card>
      `
    );
  }

  renderGroupRooms() {
    return html`
      <div
        class="row"
        style="flex-wrap: wrap; justify-content: center; align-items: center; margin-top: 30px;"
      >
        ${this._showCreateForm
          ? html`<div
              class="column"
              style="margin: 0 10px; align-items: flex-start; color: #e1e5fc;"
            >
              <div class="secondary-font" style="margin-left: 5px;">
                ${msg('+ Create New Shared Room')}
              </div>
              <div class="row" style="align-items: center;">
                <input
                  id="group-room-name-input"
                  class="input-field"
                  placeholder="room name"
                  type="text"
                />
                <button
                  class="btn"
                  style="margin-left: 10px;"
                  ?disabled=${this._creatingRoom}
                  @click=${async () => this.createGroupRoom()}
                >
                  ${this._creatingRoom ? msg('...') : msg('Create')}
                </button>
              </div>
            </div>`
          : html`<button
              class="create-toggle-btn"
              @click=${() => { this._showCreateForm = true; }}
            >
              ${msg('+ Create New Shared Room')}
            </button>`}
      </div>
      <div
        class="column"
        style="margin-top: 40px; align-items: stretch; margin-bottom: 80px; width: 100%; box-sizing: border-box; padding: 0 16px;"
      >
        ${this._provisionedCell
          ? html`<shared-room-card
              .isMainRoom=${true}
              .mainRoomCellId=${this._provisionedCell.cell_id}
              .mainRoomParticipants=${this._activeMainRoomParticipants.map(
                info => info.pubkey
              )}
              @request-open-room=${async () => {
                try {
                  await this._openRoomWindow({
                    hrl: [this._provisionedCell!.cell_id[0], NULL_HASH],
                  });
                } catch (err) {
                  console.warn(
                    'Failed to open main room in external window: ',
                    err
                  );
                  this._selectedRoleName = 'presence';
                  await this._enterRoom(
                    encodeHashToBase64(this._provisionedCell!.cell_id[0])
                  );
                }
              }}
              style="margin: 7px 0;"
            ></shared-room-card>`
          : ''}
        ${this.renderSharedRoomCards(this._groupRooms)}
      </div>
      <span style="display: flex; flex: 1;"></span>
    `;
  }

  renderCloudflareTurnSection() {
    const inputStyle =
      'width: 100%; box-sizing: border-box; padding: 6px 10px; background: #2a2f4e; color: #c3c9eb; border: 1px solid #444a6e; border-radius: 4px; font-size: 14px; margin-bottom: 6px;';
    const status = this._cfTurnStatus;
    // Setting/clearing either API field re-evaluates provisioning: a complete
    // pair fetches immediately, clearing either field tears down the stored
    // credentials so they stop being offered as candidates.
    const onCredChange = () => {
      if (this._cfTurnConfigured) {
        this._ensureCloudflareTurn();
      } else {
        this._clearCloudflareTurn();
      }
    };
    // Persistent indicator of the current provisioning state (independent of
    // the transient fetch status above): green = valid credentials stored,
    // amber = configured but provisioning/expired, grey = not configured.
    const indicator = this._cfTurnValid
      ? {
          color: '#7adc7a',
          label: `Active — ${this._cfTurnRelayCount} relay${
            this._cfTurnRelayCount === 1 ? '' : 's'
          }, valid until ${new Date(this._cfTurnExpiry).toLocaleString()}`,
        }
      : this._cfTurnConfigured
        ? status.kind === 'loading'
          ? { color: '#e7a008', label: 'Provisioning…' }
          : {
              color: '#e7a008',
              label: this._cfTurnExpiry
                ? 'Expired — reprovisioning'
                : 'Not provisioned yet',
            }
        : { color: '#888ea8', label: 'Off — enter credentials below' };
    return html`
      <div style="margin-top: 16px; width: 100%;">
        <div class="row items-center" style="gap: 8px;">
          <span class="secondary-font" style="color: #c3c9eb; font-size: 18px;"
            >Cloudflare TURN (auto credentials)</span
          >
        </div>
        <div class="row items-center" style="gap: 6px; margin-top: 4px;">
          <span
            style="width: 9px; height: 9px; border-radius: 50%; background: ${indicator.color}; flex: 0 0 auto;"
          ></span>
          <span
            class="secondary-font"
            style="color: ${indicator.color}; font-size: 13px;"
            >${indicator.label}</span
          >
        </div>
        <div style="margin-top: 6px;">
          <input
            type="text"
            placeholder="TURN key ID"
            .value=${this._cfTurnKeyId}
            @input=${(e: InputEvent) => {
              const val = (e.target as HTMLInputElement).value;
              this._cfTurnKeyId = val;
              window.localStorage.setItem('cfTurnKeyId', val);
              onCredChange();
            }}
            style=${inputStyle}
          />
          <input
            type="password"
            placeholder="API token"
            .value=${this._cfTurnApiToken}
            @input=${(e: InputEvent) => {
              const val = (e.target as HTMLInputElement).value;
              this._cfTurnApiToken = val;
              window.localStorage.setItem('cfTurnApiToken', val);
              onCredChange();
            }}
            style=${inputStyle}
          />
          <div class="row items-center" style="gap: 8px;">
            <input
              type="number"
              min="600"
              step="600"
              placeholder="TTL (seconds)"
              .value=${String(this._cfTurnTtl)}
              @input=${(e: InputEvent) => {
                const val = parseInt((e.target as HTMLInputElement).value, 10);
                const ttl = isNaN(val) ? 86400 : Math.max(600, val);
                this._cfTurnTtl = ttl;
                window.localStorage.setItem('cfTurnTtl', String(ttl));
              }}
              style="flex: 1; box-sizing: border-box; padding: 6px 10px; background: #2a2f4e; color: #c3c9eb; border: 1px solid #444a6e; border-radius: 4px; font-size: 14px;"
            />
          </div>
          <span
            class="secondary-font"
            style="color: #888ea8; font-size: 12px; margin-top: 4px; display: block;"
            >Enter a key ID and API token; credentials are provisioned
            automatically on room open and refreshed before they expire.</span
          >
          <!-- Provisioning/expiry state is shown by the indicator dot above;
               only the error detail is surfaced here. -->
          ${status.kind === 'error'
            ? html`<span
                class="secondary-font"
                style="color: #d23030; font-size: 12px; margin-top: 4px; display: block; word-break: break-word;"
                >${status.message}</span
              >`
            : ''}
        </div>
      </div>
    `;
  }

  renderForceTurnToggle() {
    // Active only when a TURN server is configured: forcing relay with no TURN
    // would gather zero ICE candidates and break every connection. When no TURN
    // is set we dim the row and swallow clicks, and never persist 'relay'.
    // Cloudflare counts as configured once its API credentials are entered —
    // the store still guards 'relay' on an actual relay URL, so relay stays
    // disarmed until provisioning lands, then engages on the next connection.
    const hasManualTurn = this._turnUrl.trim().length > 0;
    const hasTurn = hasManualTurn || this._cfTurnConfigured;
    const on = this._forceTurn && hasTurn;
    // Armed but not yet effective: relay is requested but no relay URL is
    // populated yet (Cloudflare configured but credentials not provisioned).
    // The store silently disarms 'relay' in this state, so warn rather than
    // imply media is being forced through a relay.
    const armedButInactive = on && !hasManualTurn && this._cfTurnExpiry === 0;
    const setForceTurn = (value: boolean) => {
      if (!hasTurn) return;
      this._forceTurn = value;
      if (value) {
        window.localStorage.setItem('iceTransportPolicy', 'relay');
      } else {
        window.localStorage.removeItem('iceTransportPolicy');
      }
    };
    const label = !hasTurn
      ? ' — set a TURN server to enable'
      : armedButInactive
        ? ' — waiting for TURN credentials (not yet active)'
        : '';
    return html`
      <div
        class="row items-center"
        style="margin-top: 12px; ${hasTurn ? '' : 'opacity: 0.4; pointer-events: none;'}"
      >
        <toggle-switch
          class="toggle-switch ${on ? 'active' : ''}"
          .toggleState=${on}
          @toggle-on=${() => setForceTurn(true)}
          @toggle-off=${() => setForceTurn(false)}
        ></toggle-switch>
        <span
          class="secondary-font"
          style="color: ${armedButInactive
            ? '#e7a008'
            : '#c3c9eb'}; margin-left: 10px; font-size: 18px;"
          >force TURN (relay-only)${label}</span
        >
      </div>
    `;
  }

  /** The diagnostic sharing switch (`diagnostic-sharing.ts`): read on
   *  each render, written here only. A change applies to the next pong,
   *  profile answer and log request of an open room. */
  private _renderDiagnosticSharingRow() {
    const on = readDiagnosticSharing(window.localStorage, this.host.kind);
    const set = (value: boolean) => {
      writeDiagnosticSharing(window.localStorage, value);
      this.requestUpdate();
    };
    return html`
      <div class="row items-center diagnostic-sharing-row" style="margin-top: 8px;">
        <toggle-switch
          class="toggle-switch ${on ? 'active' : ''}"
          .toggleState=${on}
          @toggle-on=${() => set(true)}
          @toggle-off=${() => set(false)}
        ></toggle-switch>
        <span
          class="secondary-font"
          style="color: #c3c9eb; margin-left: 10px; font-size: 18px;"
          title="Lets people in your rooms see your Presence version and system, and download your logs when they ask"
          >share my version and logs with people in my rooms</span
        >
      </div>
    `;
  }

  renderSettingsPanel() {
    return html`
      <div class="settings-panel">
        <div class="row" style="justify-content: space-between; align-items: center; margin-bottom: 12px;">
          <span class="secondary-font" style="color: #c3c9eb; font-size: 20px;">Settings</span>
          <sl-icon
            .src=${wrapPathInSvg(mdiClose)}
            class="settings-close-btn"
            @click=${() => { this._showSettings = false; }}
          ></sl-icon>
        </div>
        <div class="row items-center">
          <toggle-switch
            class="toggle-switch ${this._trickleICE ? 'active' : ''}"
            .toggleState=${this._trickleICE}
            @toggle-on=${() => {
              this._trickleICE = true;
              window.localStorage.setItem('trickleICE', 'true');
            }}
            @toggle-off=${() => {
              this._trickleICE = false;
              window.localStorage.setItem('trickleICE', 'false');
            }}
          ></toggle-switch>
          <span
            class="secondary-font"
            style="color: #c3c9eb; margin-left: 10px; font-size: 18px;"
            >trickle ICE (ON by default)</span
          >
        </div>
        <div class="row items-center" style="margin-top: 8px;">
          <toggle-switch
            class="toggle-switch ${this._autoAcceptTranscription ? 'active' : ''}"
            .toggleState=${this._autoAcceptTranscription}
            @toggle-on=${() => {
              this._autoAcceptTranscription = true;
              window.localStorage.setItem(AUTO_ACCEPT_KEY, 'true');
            }}
            @toggle-off=${() => {
              this._autoAcceptTranscription = false;
              window.localStorage.setItem(AUTO_ACCEPT_KEY, 'false');
            }}
          ></toggle-switch>
          <span
            class="secondary-font"
            style="color: #c3c9eb; margin-left: 10px; font-size: 18px;"
            >auto-accept transcription requests</span
          >
        </div>
        ${this._renderDiagnosticSharingRow()}
        ${this.host.openLogFolder
          ? html`<div class="row items-center" style="margin-top: 8px;">
              <button
                class="open-log-folder"
                @click=${() => {
                  this.host.openLogFolder!().catch(e => console.warn('Could not open the log folder:', e));
                }}
              >Open the app's log folder</button>
            </div>`
          : ''}
        <div style="margin-top: 16px; width: 100%;">
          <span
            class="secondary-font"
            style="color: #c3c9eb; font-size: 18px;"
            >Manual TURN Server</span
          >
          <div style="margin-top: 6px;">
            <input
              type="text"
              placeholder="turn:host:3478, turns:host:443?transport=tcp"
              .value=${this._turnUrl}
              @input=${(e: InputEvent) => {
                const val = (e.target as HTMLInputElement).value;
                this._turnUrl = val;
                window.localStorage.setItem('turnUrl', val);
              }}
              style="width: 100%; box-sizing: border-box; padding: 6px 10px; background: #2a2f4e; color: #c3c9eb; border: 1px solid #444a6e; border-radius: 4px; font-size: 14px; margin-bottom: 6px;"
            />
            <input
              type="text"
              placeholder="Username"
              .value=${this._turnUsername}
              @input=${(e: InputEvent) => {
                const val = (e.target as HTMLInputElement).value;
                this._turnUsername = val;
                window.localStorage.setItem('turnUsername', val);
              }}
              style="width: 100%; box-sizing: border-box; padding: 6px 10px; background: #2a2f4e; color: #c3c9eb; border: 1px solid #444a6e; border-radius: 4px; font-size: 14px; margin-bottom: 6px;"
            />
            <input
              type="password"
              placeholder="Credential"
              .value=${this._turnCredential}
              @input=${(e: InputEvent) => {
                const val = (e.target as HTMLInputElement).value;
                this._turnCredential = val;
                window.localStorage.setItem('turnCredential', val);
              }}
              style="width: 100%; box-sizing: border-box; padding: 6px 10px; background: #2a2f4e; color: #c3c9eb; border: 1px solid #444a6e; border-radius: 4px; font-size: 14px;"
            />
            <span
              class="secondary-font"
              style="color: #888ea8; font-size: 12px; margin-top: 4px; display: block;"
              >Applies to connections established after the change; existing
              connections keep their current servers.</span
            >
          </div>
        </div>
        ${this.renderCloudflareTurnSection()}
        <!-- Force-TURN sits below both provisioning sections; it applies to
             whichever TURN server(s) are configured. -->
        ${this.renderForceTurnToggle()}
        <div class="row" style="margin-top: 20px; gap: 10px;">
          <button
            class="btn"
            style="width: auto; padding: 5px 12px; font-size: 16px;"
            @click=${() => {
              saveJsonFile(
                this.host,
                `Presence_${__APP_VERSION__}_logs_${formattedDate()}.json`,
                JSON.stringify(exportLogs(), undefined, 2)
              ).catch(() => {});
            }}
          >
            Export Logs
          </button>
          <button
            class="btn btn-danger"
            style="width: auto; padding: 5px 12px; font-size: 16px;"
            @click=${() => {
              clearAllLogs();
              this._logCleared = true;
              systemClock.setTimeout(() => { this._logCleared = false; }, 2000);
            }}
          >
            ${this._logCleared ? 'Cleared' : 'Clear Logs'}
          </button>
        </div>
        <div style="margin-top: 16px; border-top: 1px solid #444a6e; padding-top: 12px;">
          <button
            class="create-toggle-btn"
            style="font-size: 14px; padding: 4px 14px;"
            @click=${() => { this._showAdvancedSettings = !this._showAdvancedSettings; }}
          >
            ${this._showAdvancedSettings ? msg('Hide Advanced') : msg('Advanced Settings')}
          </button>
          ${this._showAdvancedSettings ? html`
            <div style="margin-top: 12px; width: 100%;">
              <span
                class="secondary-font"
                style="color: #c3c9eb; font-size: 18px;"
                >Signal Delay (ms)</span
              >
              <div style="margin-top: 6px;">
                <input
                  type="number"
                  min="0"
                  step="100"
                  placeholder="0"
                  .value=${String(this._signalDelayMs)}
                  @input=${(e: InputEvent) => {
                    const val = parseInt((e.target as HTMLInputElement).value, 10);
                    const ms = isNaN(val) ? 0 : Math.max(0, val);
                    this._signalDelayMs = ms;
                    window.localStorage.setItem('signalDelayMs', String(ms));
                  }}
                  style="width: 100%; box-sizing: border-box; padding: 6px 10px; background: #2a2f4e; color: #c3c9eb; border: 1px solid #444a6e; border-radius: 4px; font-size: 14px;"
                />
                <span
                  class="secondary-font"
                  style="color: #888ea8; font-size: 12px; margin-top: 4px; display: block;"
                  >Random 0-N ms delay per signal. For testing only.
                  Takes effect on the next room join.</span
                >
              </div>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  render() {
    return html`${this._renderPage()}${this._renderCallLayer()}${this._renderLeaveConfirm()}`;
  }

  /** Which page shows. The open call is not part of it (`_renderCallLayer`). */
  private _renderPage() {
    switch (this._pageView) {
      case PageView.Loading:
        if (this._resonanceShell())
          return html`<rz-switch-frame
            .spaces=${cachedSpaces(window.localStorage)}
            .current=${this.spaceKey}
            ?interactive=${this._loadFailed || this.stalled}
          ></rz-switch-frame>`;
        return html`<div
          class="column center-content"
          style="color: #c8ddf9; height: 100vh;"
        >
          <img src="icon.png" alt="presence logo" class="entry-logo-img" />
          <div class="entry-logo">presence</div>
          <!-- <div>...and see the bigger picture</div> -->
          <div style="position: absolute; bottom: 20px;">loading...</div>
        </div>`;
      case PageView.Home:
        if (this._resonanceShell())
          return html`<rz-shell
            .host=${this.host}
            .channels=${this._spaceChannels}
            .channelsFailed=${this._channelsFailed}
            .channelStore=${this._channelStore}
            .rooms=${this._rzRooms}
            .memberCount=${this._rzMemberCount}
            .callRoleName=${this._callOpen ? this._callRoleName : undefined}
            @rz-enter-room=${(e: CustomEvent<Pick<RzRoom, 'roleName' | 'networkSeed'>>) =>
              this._enterRzRoom(e.detail).catch(err => console.warn('Enter room failed', err))}
            @rz-new-room=${(e: CustomEvent<{ name: string; private: boolean }>) =>
              this._createRzRoom(e.detail)}
          ></rz-shell>`;
        return html`
          <div
            class="error-message secondary-font"
            style="${this._displayError ? '' : 'display: none;'}"
          >
            ${this._displayError}
          </div>
          <div class="home-scroll">
          <div
            class="column home-content"
            style="align-items: center; display: flex; flex: 1; width: 100%; min-width: 240px;"
          >
            <span
              style="position: fixed; bottom: 0; left: 5px; color: #c8ddf9; font-size: 16px;"
              >${__APP_VERSION__}</span
            >
            <div class="top-bar">
              <div class="row" style="align-items: center; gap: 12px;">
                ${this.host.leaveSpace
                  ? html`<button
                      class="back-to-spaces"
                      title=${msg('All spaces')}
                      aria-label=${msg('All spaces')}
                      @click=${() => this._leaveSpace()}
                    >
                      <sl-icon .src=${wrapPathInSvg(mdiArrowLeft)}></sl-icon>
                    </button>`
                  : ''}
                <img src="icon.png" alt="presence logo" class="header-logo" />
                <span class="header-title">presence</span>
              </div>
              <div class="row" style="align-items: center; gap: 12px;">
                <button
                  class="invite-btn"
                  title=${msg('Invite to the stand-alone app')}
                  aria-label=${msg('Invite to the stand-alone app')}
                  @click=${() => this._openShareCode()}
                >
                  <sl-icon .src=${wrapPathInSvg(mdiQrcode)}></sl-icon>
                </button>
                <sl-icon
                  .src=${wrapPathInSvg(mdiCog)}
                  class="header-cog"
                  @click=${() => { this._showSettings = true; }}
                ></sl-icon>
              </div>
              ${this._shareInfo
                ? html`<share-code-dialog
                    .host=${this.host}
                    .appInfo=${this._shareInfo.appInfo}
                    @share-code-close=${() => { this._shareInfo = undefined; }}
                  ></share-code-dialog>`
                : ''}
              ${this._showSettings ? this.renderSettingsPanel() : ''}
            </div>
            <div class="column bottom-panel">
              <button
                class="refresh-btn"
                @click=${async () => {
                  this._refreshing = true;
                  await this.updateRoomLists();
                  systemClock.setTimeout(() => {
                    this._refreshing = false;
                  }, 200);
                }}
              >
                <div class="row center-content">
                  <sl-icon .src=${wrapPathInSvg(mdiRefresh)}></sl-icon>
                  <span style="margin-left: 2px;"> ${msg('refresh')}</span>
                </div>
              </button>
              <div
                class="row center-content"
                style="border-radius: 15px; margin-top: 48px;"
              >
                <div
                  tabindex="0"
                  class="row center-content slider-button ${this._showGroupRooms
                    ? 'btn-selected'
                    : ''}"
                  @click=${() => {
                    this._showGroupRooms = true;
                    this._showCreateForm = false;
                  }}
                  @keypress=${(e: KeyboardEvent) => {
                    if (e.key === 'Enter') {
                      this._showGroupRooms = true;
                      this._showCreateForm = false;
                    }
                  }}
                >
                  <sl-icon
                    .src=${wrapPathInSvg(mdiAccountGroup)}
                    class="slider-icon"
                  ></sl-icon>
                  <div style="margin-bottom: -6px;">${msg('Shared Rooms')}</div>
                </div>
                <div
                  tabindex="0"
                  class="row center-content slider-button ${this._showGroupRooms
                    ? ''
                    : 'btn-selected'}"
                  style="border-radius: 3px 25px 25px 3px;"
                  @click=${() => {
                    this._showGroupRooms = false;
                    this._showCreateForm = false;
                  }}
                  @keypress=${(e: KeyboardEvent) => {
                    if (e.key === 'Enter') {
                      this._showGroupRooms = false;
                      this._showCreateForm = false;
                    }
                  }}
                >
                  <sl-icon
                    .src=${wrapPathInSvg(mdiLock)}
                    class="slider-icon"
                  ></sl-icon>
                  <div style="margin-bottom: -6px;">
                    ${msg('Private Rooms')}
                  </div>
                </div>
              </div>
              ${this._showGroupRooms
                ? this.renderGroupRooms()
                : this.renderPrivateRooms()}
            </div>
          </div>
          </div>
        `;
      case PageView.Room:
        if (!this.host) return html`loading...`;
        if (this._roomAlreadyOpen) {
          return html`
            <div class="room-already-open secondary-font">
              <div class="room-already-open-card">
                <div style="font-size: 28px; margin-bottom: 16px;">
                  ${msg('This room is already open in another window.')}
                </div>
                <div style="font-size: 18px; opacity: 0.85; margin-bottom: 24px;">
                  ${msg(
                    'A presence room can only be open in one place at a time.'
                  )}
                </div>
                <div class="row" style="gap: 14px; justify-content: center; flex-wrap: wrap;">
                  <button
                    class="enter-main-room-btn"
                    ?disabled=${this._takingOver || !this._currentRoomDnaB64}
                    @click=${async () => {
                      if (!this._currentRoomDnaB64) return;
                      this._takingOver = true;
                      try {
                        const ok = await this._roomOwnership.requestTakeover(
                          this._currentRoomDnaB64
                        );
                        if (ok) {
                          await this._enterRoom(this._currentRoomDnaB64, {
                            waitMs: TAKEOVER_LOCK_WAIT_MS,
                          });
                        } else {
                          this.notifyError(
                            msg(
                              'The other window did not respond. Close it manually and try again.'
                            )
                          );
                        }
                      } finally {
                        this._takingOver = false;
                      }
                    }}
                  >
                    ${this._takingOver
                      ? msg('Moving…')
                      : msg('Use it here instead')}
                  </button>
                  ${this.externalWindow
                    ? html`<button
                        class="enter-main-room-btn"
                        @click=${async () => {
                          this._releaseRoomLock();
                          try {
                            await this.host.requestClose?.();
                          } catch (e) {
                            console.warn('requestClose failed', e);
                          }
                          this._pageView = PageView.EnterRoom;
                        }}
                      >
                        ${msg('Close this window')}
                      </button>`
                    : html`<button
                        class="enter-main-room-btn"
                        @click=${() => {
                          this._releaseRoomLock();
                          this._pageView = PageView.Home;
                        }}
                      >
                        ${msg('Back')}
                      </button>`}
                </div>
              </div>
            </div>
          `;
        }
        // The open call renders in the call layer (`_renderCallLayer`).
        return html``;
      case PageView.EnterRoom:
        return html`
          <div class="room-already-open secondary-font">
            <div class="room-already-open-card">
              <img
                src="icon.png"
                alt="presence logo"
                class="entry-logo-img"
              />
              <div style="font-size: 28px; margin-bottom: 16px;">
                ${this._currentRoomName ?? msg('this room')}
              </div>
              ${this._selectedRoleName
                ? html`<div
                    class="row center-content"
                    style="font-size: 18px; opacity: 0.85; margin-bottom: 24px; min-height: 34px;"
                  >
                    <room-online-agents
                      .roleName=${this._selectedRoleName}
                      .avatarSize=${34}
                      .label=${msg('In the room:')}
                    ></room-online-agents>
                  </div>`
                : ''}
              <div class="row center-content" style="gap: 12px;">
                <button
                  class="enter-main-room-btn"
                  ?disabled=${!this._currentRoomDnaB64}
                  @click=${async () => {
                    if (this._currentRoomDnaB64) {
                      await this._enterRoom(this._currentRoomDnaB64);
                    }
                  }}
                >
                  ${msg('Enter')}
                </button>
                ${this._currentRoomDnaB64 && this._selectedRoleName
                  ? html`<transcripts-button
                      class="enter-transcripts-btn"
                      .roomKey=${roomTranscriptKey(
                        this._currentRoomDnaB64,
                        this._selectedRoleName
                      )}
                      .roomName=${this._currentRoomName ?? msg('this room')}
                      .reveal=${this._transcriptReveal}
                      @transcripts-close=${() => (this._transcriptReveal = null)}
                    ></transcripts-button>`
                  : ''}
              </div>
            </div>
          </div>
        `;
      default:
        return PageView.Home;
    }
  }

  static styles = [
    sharedStyles,
    css`
      :host {
        /* Definite height (not min-height) so .home-scroll's flex:1 is
           bounded and scrolls internally instead of growing the host and
           making the document scroll. width:100% (never 100vw) so the host
           tracks the body's content box -- 100vw would include the vertical
           scrollbar gutter and push a document-level horizontal scrollbar.
           Less the top safe-area inset, which <presence-root> pads. */
        height: calc(100vh - env(safe-area-inset-top, 0px));
        width: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-start;
        font-size: calc(10px + 2vmin);
        color: #102a4d;
        margin: 0;
        padding: 0;
        text-align: center;
        background: #2b304a;
        /* background: #383b4d; */
        font-family: 'Pacifico', sans-serif;
        font-size: 30px;
      }

      .error-message {
        position: fixed;
        bottom: 10px;
        right: 10px;
        padding: 5px 10px;
        border-radius: 10px;
        color: #f8c7c7;
        background: linear-gradient(#8b1616, #8b1616 30%, #6e0a0a);
        /* background: #7b0e0e; */
        box-shadow: 0 0 3px 1px #721c1c;
      }

      .entry-logo-img {
        height: 140px;
        width: 140px;
        border-radius: 50%;
        margin-bottom: 10px;
      }

      .entry-logo {
        font-size: 100px;
        font-family: 'Pacifico' sans-serif;
      }

      h2 {
        font-weight: normal;
      }

      .top-bar {
        background: linear-gradient(#a1aad9, #7780af);
        display: flex;
        align-items: center;
        justify-content: space-between;
        height: 56px;
        padding: 0 16px;
        margin: 0;
        width: 100%;
        box-sizing: border-box;
        position: relative;
        box-shadow: 0 0 30px 6px #1e2137;
      }

      .back-to-spaces,
      .invite-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        background: none;
        border: none;
        color: #c8ddf9;
        font-size: 28px;
        padding: 4px;
        cursor: pointer;
      }

      .header-logo {
        height: 40px;
        width: 40px;
        border-radius: 50%;
      }

      .header-title {
        font-family: 'Pacifico', sans-serif;
        font-size: 30px;
        color: #0a1c35;
        line-height: 1;
        /* Pacifico's tall ascenders bias the glyphs above the line-box
           center; nudge down to optically center against the logo. */
        transform: translateY(-3px);
      }

      .header-cog {
        font-size: 24px;
        cursor: pointer;
        color: #0a1c35;
        opacity: 0.8;
      }

      .header-cog:hover {
        opacity: 1;
      }

      .bottom-panel {
        width: 100%;
        position: relative;
        align-items: center;
        color: #bbc4f2;
        /* Query container so the toggle scales to the available width (cqi),
           not the viewport (vw). Container units shrink when a vertical
           scrollbar appears, so the toggle never forces a horizontal one. */
        container-type: inline-size;
        /* Seen by floating-ui (hoisted tooltips): container-type-containment.test.ts */
        contain: layout;
      }

      /* Landing page scrolls inside this container. The two axes are
         independent: a horizontal bar appears only when the pane is
         narrower than .home-content's min-width, a vertical bar only when
         the rooms are taller than the pane.

         scrollbar-gutter: stable is the key: a classic vertical scrollbar
         consumes ~15px of width when it appears, which momentarily makes
         the content "too wide" and triggers a horizontal bar -- which then
         steals height, keeping the vertical bar, locking both on. Reserving
         the gutter at all times means the content width never changes when
         the vertical bar appears, so there is nothing to trigger the
         horizontal one. min-height: 0 keeps the vertical overflow inside
         this box rather than growing the host. */
      .home-scroll {
        flex: 1;
        min-height: 0;
        width: 100%;
        overflow: auto;
        scrollbar-gutter: stable;
      }

      .enter-main-room-btn {
        background: linear-gradient(#2a4a8f, #1a3060);
        border-radius: 40px;
        color: #ffffff;
        border: none;
        padding: 10px 15px;
        padding-right: 25px;
        font-family: 'Pacifico', sans-serif;
        font-size: 35px;
        box-shadow: 0 0 25px 6px rgba(100, 140, 255, 0.3), 1px 1px 4px 2px #03162f;
        cursor: pointer;
      }

      .enter-main-room-btn:hover {
        background: linear-gradient(#3558a0, #1f3870);
        box-shadow: 0 0 30px 8px rgba(100, 140, 255, 0.4), 1px 1px 4px 2px #03162f;
      }

      .enter-main-room-btn:focus-visible {
        background: linear-gradient(#3558a0, #1f3870);
        box-shadow: 0 0 30px 8px rgba(100, 140, 255, 0.4), 1px 1px 4px 2px #03162f;
      }

      .blue-dark {
        color: #0a1c35;
      }

      .create-toggle-btn {
        background: none;
        border: 1px solid #5a6199;
        border-radius: 20px;
        color: #9da3d0;
        padding: 8px 20px;
        font-size: 17px;
        cursor: pointer;
        font-family: 'Baloo 2 Variable', sans-serif;
        font-weight: 600;
        transition: background 0.2s, color 0.2s;
      }

      .create-toggle-btn:hover {
        background: #5a619930;
        color: #c0c5ee;
      }

      .slider-button {
        align-items: center;
        /* background: #383b4d; */
        /* background: #2f3141; */
        background: linear-gradient(#1b1f35, #282b42 30%, #282b42);
        color: #e1e5fc;
        height: 54px;
        border-radius: 25px 3px 3px 25px;
        padding: 2px clamp(6px, 2cqi, 15px);
        box-shadow: 0 0 4px 2px black inset;
        cursor: pointer;
        font-family: 'Baloo 2 Variable', sans-serif;
        font-weight: 600;
        font-size: clamp(11px, 4.5cqi, 26px);
        white-space: nowrap;
      }

      .slider-icon {
        font-size: clamp(13px, 5cqi, 30px);
        margin-right: 5px;
      }

      .slider-button:hover:not(.btn-selected) {
        background: linear-gradient(#4d547a52, #7b82ad52 30%, #7981ad52);
        /* background: #8b90ae52; */
        /* color: #383b4d; */
      }

      .slider-button:focus:not(.btn-selected) {
        background: linear-gradient(#4d547a52, #7b82ad52 30%, #7981ad52);
        /* background: #8b90ae52; */
        /* color: #383b4d; */
      }

      .btn-selected {
        /* background: #b1bbee; */
        /* background: #afb6da; */
        /* background: linear-gradient(#cdd3ec, #afb6da 30%, #afb6da, #929bca); */
        background: linear-gradient(#c2cae8, #a5add8 30%, #a5add8, #8994c7);
        /* background: linear-gradient(#aeb8e5, #96a1d4 30%, #96a1d4, #7a86c3); */
        /* background: linear-gradient(#b3bce4, #9ca6d4 30%, #9ca6d4, #838ec5); */
        color: #1d1f2c;
        padding: 0 15px;
        box-shadow: 0 0 6px 2px black;
      }

      .input-field {
        height: 40px;
        border-radius: 10px;
        border: none;
        font-size: 18px;
        padding-left: 8px;
        min-width: 350px;
        box-shadow: 0 0 2px 1px #1c1e2e inset;
        background: linear-gradient(#eaecf3, #eaecf3 20%, #ffffff);
      }

      .refresh-btn {
        background: transparent;
        color: #e1e5fc;
        font-size: 1.2rem;
        position: absolute;
        top: 20px;
        right: 20px;
        border: none;
        font-weight: 600;
        font-family: 'Baloo 2 Variable', sans-serif;
        cursor: pointer;
      }

      .refresh-btn:active {
        color: #ffffff;
      }

      .btn {
        /* background: linear-gradient(#cdd3ec, #afb6da 30%, #1b1d24, #929bca); */
        background: linear-gradient(#c2cae8, #a5add8 30%, #a5add8, #8994c7);
        /* background: linear-gradient(#aeb8e5, #96a1d4 30%, #96a1d4, #7a86c3); */
        /* background: linear-gradient(#b3bce4, #9ca6d4 30%, #9ca6d4, #838ec5); */
        box-shadow: 0 0 5px 1px #1d1d1d;
        /* background: #bbc4f2; */
        border-radius: 10px;
        color: #081c36;
        border: none;
        padding: 5px 5px;
        /* font-family: 'Pacifico', sans-serif; */
        font-family: 'Baloo 2 Variable', sans-serif;
        font-weight: 600;
        font-size: 20px;
        width: 80px;
        cursor: pointer;
      }

      .btn:hover {
        background: linear-gradient(#e9ecf9, #c8cee8 30%, #c8cee8, #929bca);
      }

      .btn:focus {
        background: #ffffff;
      }

      .btn-danger {
        background: linear-gradient(#5a2a2a, #3a1a1a);
        color: #f8c7c7;
        cursor: pointer;
      }

      .btn-danger:hover {
        background: linear-gradient(#7a3a3a, #5a2a2a);
      }

      .settings-panel {
        position: absolute;
        top: 0;
        right: 0;
        z-index: 100;
        background: #1b1f35;
        border: 1px solid #444a6e;
        border-radius: 0 0 0 8px;
        padding: 16px;
        width: 320px;
        text-align: left;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
        font-family: 'Baloo 2 Variable', sans-serif;
        font-size: 16px;
      }

      .settings-close-btn {
        font-size: 22px;
        cursor: pointer;
        color: #888ea8;
        transition: color 0.15s;
      }

      .settings-close-btn:hover {
        color: #c3c9eb;
      }

      .room-already-open {
        display: flex;
        flex: 1;
        align-items: center;
        justify-content: center;
        width: 100vw;
        min-height: 100vh;
        color: #e1e5fc;
        padding: 20px;
        box-sizing: border-box;
      }

      .enter-transcripts-btn {
        font-size: 20px;
        --bg-color: #2a4a8f;
        --bg-color-hover: #3558a0;
        color: #fff0f0;
      }

      .room-already-open-card {
        background: linear-gradient(#1a3060, #102a4d);
        border-radius: 25px;
        padding: 40px 50px;
        max-width: 560px;
        text-align: center;
        box-shadow: 1px 1px 8px 2px #020b16b8;
      }

      /* The open call. Full: the page's only child, as the room-container
         was before the call layer. */
      .call-layer.full {
        display: flex;
        flex: 1;
        width: 100%;
        min-width: 0;
        min-height: 0;
      }

      /* Minimized: a small frame over the page, bottom-right inside the
         safe-area insets by default, dragged by any point (startTileDrag
         needs touch-action: none). */
      .call-layer.minimized {
        position: fixed;
        right: calc(16px + env(safe-area-inset-right, 0px));
        bottom: calc(16px + env(safe-area-inset-bottom, 0px));
        width: ${unsafeCSS(MINIMIZED_FRAME_SIZE.rectangle.w)}px;
        height: ${unsafeCSS(MINIMIZED_FRAME_SIZE.rectangle.h)}px;
        max-width: calc(100vw - 32px);
        display: flex;
        z-index: 1000;
        border-radius: 12px;
        overflow: hidden;
        box-shadow: 0 4px 16px 2px #020b16b8;
        touch-action: none;
        cursor: grab;
      }
      /* Circle view: the frame is the circle the tile is. */
      .call-layer.minimized.circle {
        width: ${unsafeCSS(MINIMIZED_FRAME_SIZE.circle.w)}px;
        height: ${unsafeCSS(MINIMIZED_FRAME_SIZE.circle.h)}px;
        border-radius: 50%;
      }

      /* The leave-to-join question. Presence loads no Shoelace theme, so
         every theme variable sl-dialog reads is set here (as the share code
         dialog does). Its z-index is above the minimized call (1000). */
      sl-dialog.leave-call-confirm {
        --width: min(420px, calc(100vw - 24px));
        --sl-panel-background-color: #eef0fa;
        --sl-overlay-background-color: rgba(10, 14, 32, 0.6);
        --sl-color-neutral-0: #eef0fa;
        --sl-border-radius-medium: 12px;
        --sl-shadow-x-large: 0 8px 32px rgba(0, 0, 0, 0.45);
        --sl-font-size-large: 20px;
        --sl-font-size-medium: 16px;
        --sl-line-height-dense: 1.4;
        --sl-spacing-2x-small: 2px;
        --sl-spacing-x-small: 8px;
        --sl-spacing-large: 20px;
        --sl-spacing-2x-large: 48px;
        --sl-z-index-dialog: 1100;
        color: #1b2240;
        font-family: system-ui, sans-serif;
      }
      sl-dialog.leave-call-confirm::part(close-button__base) {
        color: #1b2240;
        font-size: 20px;
        padding: 6px;
      }
      .leave-call-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 10px;
      }
      .leave-call-buttons button {
        padding: 8px 20px;
        border: none;
        border-radius: 8px;
        font: inherit;
        cursor: pointer;
      }
      .leave-call-buttons .cancel-leave {
        background: #d4d8ea;
        color: #1b2240;
      }
      .leave-call-buttons .confirm-leave {
        background: #b3261e;
        color: #ffffff;
      }

      .room-container {
        display: flex;
        flex: 1;
        /* presence-app centres its children (align-items:center), so stretch
           this one to the full content-box width (never 100vw — that includes
           the scrollbar gutter) and let room-view fill it. */
        width: 100%;
        min-width: 0;
        margin: 0;
      }
    `,
  ];
}
