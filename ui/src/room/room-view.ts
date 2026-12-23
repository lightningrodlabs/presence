/* eslint-disable no-console */
import { LitElement, css, html, nothing, render as litRender } from 'lit';
import { resonanceSkinTokens } from '../resonance/tokens';
import type { Skin } from '../resonance/skin';
import { rzIcon, type RzIconName } from '../resonance/icon';
import { currentDevice } from '../resonance/call-phone-policy';
import { customElement, property, query, state } from 'lit/decorators.js';
import {
  encodeHashToBase64,
  AgentPubKeyB64,
  decodeHashFromBase64,
  EntryHash,
} from '@holochain/client';

import { AsyncStatus, StoreSubscriber, derived } from '@holochain-open-dev/stores';
import {
  mdiAccount,
  mdiForumOutline,
  mdiChartBar,
  mdiChevronDown,
  mdiChevronUp,
  mdiDotsHorizontal,
  mdiTextBoxOutline,
  mdiClose,
  mdiEyeOffOutline,
  mdiEyeOutline,
  mdiCog,
  mdiFullscreen,
  mdiFullscreenExit,
  mdiLock,
  mdiMicrophone,
  mdiMicrophoneOff,
  mdiCubeOutline,
  mdiPaperclip,
  mdiPhoneHangup,
  mdiArrowCollapse,
  mdiArrowExpand,
  mdiPencilCircleOutline,
  mdiSubtitlesOutline,
  mdiVideo,
  mdiVideoOff,
  mdiSwapHorizontal,
  mdiCameraFlipOutline,
} from '@mdi/js';
import { selfViewMirrored, showCameraFlip } from '../camera-facing';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { localized, msg } from '@lit/localize';
import { consume } from '@lit/context';
import { repeat } from 'lit/directives/repeat.js';
import { html as staticHtml, unsafeStatic } from 'lit/static-html.js';

import '@shoelace-style/shoelace/dist/components/icon/icon.js';
import '@shoelace-style/shoelace/dist/components/icon-button/icon-button.js';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';
import '@shoelace-style/shoelace/dist/components/dropdown/dropdown.js';
import '@shoelace-style/shoelace/dist/components/menu/menu.js';
import '@shoelace-style/shoelace/dist/components/menu-item/menu-item.js';
import { AssetStoreContent, WAL, weaveUrlFromWal } from '@theweave/api';
import './elements/shared-wal-embed';

import { roomStoreContext, streamsStoreContext } from '../contexts';
import { sharedStyles } from '../sharedStyles';
import './elements/avatar-with-nickname';
import '../lobby/agent-avatar';
import { RoomInfo, SharedWalPayload, StoreEventPayload, StreamAndTrackInfo } from '../types';
import { RoomStore } from './room-store';
import './elements/attachment-element';
import './elements/agent-connection-status';
import './elements/agent-connection-status-icon';
import './elements/audio-level-meter';
import './elements/peer-stats-panel';
import './elements/own-stats-panel';
import './elements/peer-filmstrip';
import './elements/peer-screen-filmstrip';
import './elements/toggle-switch';
import { filmstripController } from './modules/video-filmstrip';
import { screenFilmstripController } from './modules/screen-filmstrip';
import {
  FILMSTRIP_FPS_OPTIONS,
  FILMSTRIP_CAPTURE_SIZES,
  FILMSTRIP_AUTO_SIDES,
  type FilmstripFps,
  type FilmstripCaptureSize,
} from '@lightningrodlabs/signals-media';
import { clampPanelPosition, dragPosition, type PanelPos } from './floating-panel';
import { startTileDrag } from './tile-drag';
import './elements/transcription-request-dialog';
import './elements/speech-models-menu';
import './transcripts/transcript-view';
import { pubkeyPrefixLabel, transcriptLines } from './transcripts/export';
import { SpeakerLabels, profileNicknameFetcher } from './transcripts/speaker-labels';
import { isTranscribing, transcribingAgents } from './transcripts/transcribing-policy';
import {
  saveJsonFile,
  formattedDate,
  readLocalStorage,
  sortConnectionStatuses,
  writeLocalStorage,
} from '../utils';
import { StreamsStore } from '../streams-store';
import type { PeerPlaybackState } from '../carrier-stats-log';
import { OBSERVER_FRESHNESS_MS } from '../presence-policy';
import { AgentInfo, ConnectionStatuses, ModuleStateEnvelope, OpenConnectionInfo } from '../types';
import {
  getAllModules,
  getModule,
  getShareModules,
  shareAccentColor,
  shareMaximizeKey,
  isShareMaximizeKey,
} from './modules/registry';
import type { ModuleIconDefinition, ModuleRenderContext } from './modules/types';
import { MY_OWN_SCREEN_VIDEO_ID, peerScreenVideoId } from './modules/screen-share';
import {
  AUTO_ACCEPT_KEY,
  DEFAULT_TRANSCRIPTION_PAYLOAD,
  TranscriptionPayload,
  parseTranscriptionPayload,
  transcriptionController,
} from './modules/transcription';
import './modules'; // side-effect: registers all modules
import {
  bestColumns,
  gridTileCount,
  selfTilePlacement,
  decideSelfViewMode,
  decideLayoutMaximized,
  ownTileInStrip,
  partitionVideoOff,
  VIDEO_OFF_STRIP_HEIGHT,
  type LayoutMaximized,
  OWN_TILE_ID,
  type SelfViewMode,
  GRID_MIN_TILE_WIDTH,
  GRID_TOOLBAR_RESERVE,
  phoneGridShape,
  decideTileFill,
  toolbarReserve,
  SIDE_PANEL_DEFAULT_WIDTH,
  placeSidePanel,
  type MinimizedFrameShape,
} from './layout';
import { orderTiles, OrderedTile } from './tile-order-policy';
import { countAudiblePeers, decidePairRelay, relayReportsFor } from '../peer-link-policy';
import type { PairRelay } from '../peer-link-policy';
import type { PeerTileState } from '../peer-tile-policy';
import {
  describeAbsentPerson,
  describePresentPerson,
  groupPeople,
} from './people-list-policy';
import { carrierFor } from '../transport/carrier-coverage';
import type { IntentDiff } from '../intent-diff-policy';
import {
  bindVideoStream,
  MAXIMIZE_REAPPLY_DELAY_MS,
  LAYOUT_SWITCH_REAPPLY_DELAY_MS,
  STREAM_EVENT_DOM_SETTLE_MS,
} from './video-bind';
import { applyAudioSink } from '../audio-sink';
import '../hearth/elements/hearth-panel';
import type { RoomHearth, HearthUnread } from '../hearth/room-hearth';
import { hearthEnabled, setHearthEnabledInMoss } from '../hearth/hearth-enabled';
import { decideAudioMenuLayout, type AudioMenuLayout } from './audio-menu-policy';
import {
  presenceHostContext,
  profilesViewContext,
  type PresenceHost,
  type ProfilesView,
  type SaveFileResult,
} from '../host/host';

declare const __APP_VERSION__: string;

/**
 * The spans a log request can name (2026-11-26). A span of this room's
 * logs means the same thing on every seat, where "the previous call"
 * depended on whose joins were counted. The responder caps a range at
 * `DIAGNOSTIC_RANGE_MAX_MS`. A reporting choice, NOT a liveness window.
 */
const LOG_SPAN_OPTIONS: ReadonlyArray<{ ms: number; label: string }> = [
  { ms: 0, label: 'last 15 minutes' },
  { ms: 30 * 60_000, label: 'last 30 minutes' },
  { ms: 60 * 60_000, label: 'last hour' },
  { ms: 3 * 60 * 60_000, label: 'last 3 hours' },
];

/**
 * The Leave button's budget for transcript finalization (stopAndAnnounce
 * plus the last speaker-label lookup) before the store disconnects. A
 * UI teardown budget, declared NOT-liveness: it bounds how long a wedged
 * ASR sidecar or a degraded conductor can hold the user in the room with
 * mic and camera live, and says nothing about whether a peer is present.
 */
export const QUIT_FINALIZE_MAX_MS = 5000;


const SIDE_PANEL_WIDTH_KEY = 'sidePanelWidth';
/** Docked side panel width in the Resonance skin (design: thread and Hearth panels); layout size, NOT liveness. */
const RESONANCE_SIDE_PANEL_WIDTH = 360;

/** The side panel width this device last dragged to, else the default. */
function readSidePanelWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(SIDE_PANEL_WIDTH_KEY));
    return stored > 0 ? stored : SIDE_PANEL_DEFAULT_WIDTH;
  } catch {
    return SIDE_PANEL_DEFAULT_WIDTH;
  }
}

@localized()
@customElement('room-view')
export class RoomView extends LitElement {
  @consume({ context: roomStoreContext, subscribe: true })
  @state()
  roomStore!: RoomStore;

  @consume({ context: streamsStoreContext, subscribe: true })
  @state()
  streamsStore!: StreamsStore;

  @consume({ context: presenceHostContext })
  @state()
  _host!: PresenceHost;

  /** Profiles store, used to resolve nicknames for the transcript
   *  export (and anywhere else we want a display name for a pubkey). */
  @consume({ context: profilesViewContext, subscribe: true })
  @state()
  private _profilesStore: ProfilesView | undefined;

  @property()
  wal!: WAL;

  @property({ type: Boolean })
  private = false;

  /** The room's Hearth, from room-container; undefined when it is off. */
  @property({ attribute: false })
  hearth: RoomHearth | undefined;

  /** The minimized call's frame (spec 2026-12-19, section 5): one tile
   *  (decideLayoutMaximized with compact) and three buttons, mute, expand
   *  and leave. Set by room-container; reflected so CSS can hide the rest. */
  @property({ type: Boolean, reflect: true })
  compact = false;

  /** The host lets this call minimize: the toolbar shows `.minimize-call`. */
  @property({ type: Boolean })
  canMinimize = false;

  /** Whether the side panel was open when the frame went compact, so
   *  expanding opens it again. */
  private _panelOpenBeforeCompact = false;

  /** The host's save of a received Hearth file; absent where the host has none. */
  @property({ attribute: false })
  saveFile: ((filename: string, bytes: Uint8Array) => Promise<SaveFileResult>) | undefined;

  /** The host's opener of an http(s) link in the Hearth; absent where the host has none. */
  @property({ attribute: false })
  openExternal: ((url: string) => void) | undefined;

  /** The toolbar badge: Hearth messages received while its tab was not shown. */
  @state()
  _hearthUnread: HearthUnread = { count: 0, mentioned: false };

  _hearthUnreadUnsub: (() => void) | undefined;
  private _hearthUnreadOf: RoomHearth | undefined;
  /** What room-view last told the Hearth through `setVisible`. */
  private _hearthShown = false;

  /** Set once the user turned the Moss switch from the panel's menu, to
   *  show that it applies at the next join. */
  @state()
  _hearthTurnedOff = false;

  /** The Hearth tab's gear: whether the Hearth settings show. */
  @state()
  _hearthSettingsOpen = false;

  /** The Hearth image shown large over the room; undefined when none. */
  @state()
  _hearthImage: string | undefined;

  /** The docked side panel's wanted width; `_sidePanelWidthNow` clamps it to the window. */
  @state()
  _sidePanelWidth = readSidePanelWidth();
  private _sidePanelDragging = false;

  @query('#custom-log-textarea')
  _customLogTextarea!: HTMLInputElement;

  @query('#log-timestamp-checkbox')
  _logTimestampCheckbox!: HTMLInputElement;

  @state()
  assetStoreContent: AsyncStatus<AssetStoreContent> | undefined;

  _customLogTimestamp: number | undefined;

  /**
   * Anchor-link join times — the grid-order key read by _orderedTiles.
   * Replaces the never-read `_allAgentsFromAnchor` subscriber, whose only
   * effect was keeping the same anchor poll warm.
   */
  _agentJoinedAt = new StoreSubscriber(
    this,
    () => this.roomStore.agentJoinedAt,
    () => [this.roomStore]
  );

  @state()
  _roomInfo: RoomInfo | undefined;

  _knownAgents = new StoreSubscriber(
    this,
    () => this.streamsStore._knownAgents,
    () => [this.streamsStore]
  );

  _connectionStatuses = new StoreSubscriber(
    this,
    () => this.streamsStore._connectionStatuses,
    () => [this.streamsStore]
  );

  _screenShareConnectionStatuses = new StoreSubscriber(
    this,
    () => this.streamsStore._screenShareConnectionStatuses,
    () => [this.streamsStore]
  );

  _othersConnectionStatuses = new StoreSubscriber(
    this,
    () => this.streamsStore._othersConnectionStatuses,
    () => [this.streamsStore]
  );

  _openConnections = new StoreSubscriber(
    this,
    () => this.streamsStore._openConnections,
    () => [this.streamsStore]
  );

  _activeAgents = new StoreSubscriber(
    this,
    () => this.streamsStore._activeAgents,
    () => [this.streamsStore]
  );

  /**
   * The present predicate (ping-fresh OR media-flowing), in stable tile
   * order. The one authority for tiles and grid counts — see
   * presence-policy.ts.
   */
  _presentPeers = new StoreSubscriber(
    this,
    () => this.streamsStore._presentPeers,
    () => [this.streamsStore]
  );

  /** This user's block list for the call; the people tab's third group. */
  _blockedAgents = new StoreSubscriber(
    this,
    () => this.streamsStore.blockedAgents,
    () => [this.streamsStore]
  );

  _receivedDiagnosticLogs = new StoreSubscriber(
    this,
    () => this.streamsStore._receivedDiagnosticLogs,
    () => [this.streamsStore]
  );

  _pendingDiagnosticRequests = new StoreSubscriber(
    this,
    () => this.streamsStore._pendingDiagnosticRequests,
    () => [this.streamsStore]
  );

  _failedDiagnosticRequests = new StoreSubscriber(
    this,
    () => this.streamsStore._failedDiagnosticRequests,
    () => [this.streamsStore]
  );

  _declinedDiagnosticRequests = new StoreSubscriber(
    this,
    () => this.streamsStore._declinedDiagnosticRequests,
    () => [this.streamsStore]
  );

  _screenShareConnectionsOutgoing = new StoreSubscriber(
    this,
    () => this.streamsStore._screenShareConnectionsOutgoing,
    () => [this.streamsStore]
  );

  _screenShareConnectionsIncoming = new StoreSubscriber(
    this,
    () => this.streamsStore._screenShareConnectionsIncoming,
    () => [this.streamsStore]
  );

  _myModuleStates = new StoreSubscriber(
    this,
    () => this.streamsStore._myModuleStates,
    () => [this.streamsStore]
  );

  _peerModuleStates = new StoreSubscriber(
    this,
    () => this.streamsStore._peerModuleStates,
    () => [this.streamsStore]
  );

  /** Peers muted for this user only (StreamsStore._softMutedPeers). */
  _softMutedPeers = new StoreSubscriber(
    this,
    () => this.streamsStore._softMutedPeers,
    () => [this.streamsStore]
  );

  _receiverModuleOverrides = new StoreSubscriber(
    this,
    () => this.streamsStore._receiverModuleOverrides,
    () => [this.streamsStore]
  );

  _transcriptionPendingRequests = new StoreSubscriber(
    this,
    () => transcriptionController.pendingRequests,
    () => [this.streamsStore],
  );

  _transcriptionStarting = new StoreSubscriber(
    this,
    () => transcriptionController.isStarting,
    () => [this.streamsStore],
  );

  _transcriptionCapturing = new StoreSubscriber(
    this,
    () => transcriptionController.isCapturing,
    () => [this.streamsStore],
  );

  /**
   * Releases the ONE subscription to the controller's `lastError`, taken
   * in firstUpdated. The controller is a module singleton that outlives
   * every room-view, so disconnectedCallback must release it.
   */
  private _transcriptionErrorUnsub: (() => void) | null = null;

  _transcriptLog = new StoreSubscriber(
    this,
    () => this.streamsStore._transcriptLog,
    () => [this.streamsStore],
  );

  /** The visit being recorded, shown in the connection-details pane. */
  _liveVisit = new StoreSubscriber(
    this,
    () => transcriptionController.liveVisit,
    () => [this.streamsStore],
  );

  _audioInputDevices = new StoreSubscriber(
    this,
    () => this.streamsStore.audioInputDevices(),
    () => [this.streamsStore]
  );

  _videoInputDevices = new StoreSubscriber(
    this,
    () => this.streamsStore.videoInputDevices(),
    () => [this.streamsStore]
  );

  /** Android lists call routes as inputs and no outputs
   *  (`audio-menu-policy.ts`); read once, the platform does not change. */
  _audioMenuLayout: AudioMenuLayout = decideAudioMenuLayout(
    typeof navigator === 'undefined' ? '' : navigator.userAgent
  );

  _audioOutputDevices = new StoreSubscriber(
    this,
    () => this.streamsStore.audioOutputDevices(),
    () => [this.streamsStore]
  );

  _audioInputId = new StoreSubscriber(
    this,
    () => this.streamsStore.audioInputId(),
    () => [this.streamsStore]
  );

  _audioOutputId = new StoreSubscriber(
    this,
    () => this.streamsStore.audioOutputId(),
    () => [this.streamsStore]
  );

  _videoInputId = new StoreSubscriber(
    this,
    () => this.streamsStore.videoInputId(),
    () => [this.streamsStore]
  );

  // The durable local intent (Task 1) — the mic/camera toggle buttons
  // render what the user ASKED for, sourced here, not from an event
  // mirror. Replaces the deleted `_microphone`/`_camera` @state fields and
  // their my-audio-*/my-video-* update arms: a wrong button state is now
  // self-correcting, because the button is in front of the user and their
  // click is the corrective intent write.
  _localIntent = new StoreSubscriber(
    this,
    () => this.streamsStore.localIntent,
    () => [this.streamsStore]
  );

  /** The active system-audio share for the mic menu's "Including: …" row. */
  _systemAudio = new StoreSubscriber(
    this,
    () => this.streamsStore.systemAudio,
    () => [this.streamsStore]
  );

  // The unfulfilled-intent diffs (Task 6) — the badge on a toggle button
  // and the carrier banner both read this ONE store source, so a surfaced
  // warning always tracks a reconciliation the store is actually running.
  _intentDiffs = new StoreSubscriber(
    this,
    () => this.streamsStore.intentDiffs,
    () => [this.streamsStore]
  );

  /** The speaker view's floor holder (StreamsStore.speaker). Sampled only
   *  while some wanter asked for tracking (_syncSpeakerTracking). The store
   *  emits on every sample (its confidence moves); the derived id emits
   *  only when the holder changes, so the room does not re-render 10 times
   *  a second. */
  _speaker = new StoreSubscriber(
    this,
    () => derived(this.streamsStore.speaker, s => s.speaker),
    () => [this.streamsStore]
  );

  /** The device setting `presence:speakerView`: the room shows the
   *  speaker's tile alone (decideLayoutMaximized). */
  @state()
  _speakerViewOn = readLocalStorage<boolean>('presence:speakerView', false) === true;

  _setSpeakerView(on: boolean) {
    this._speakerViewOn = on;
    writeLocalStorage('presence:speakerView', on);
    this._syncSpeakerTracking();
  }

  /** Ask the store to sample the speaker while the setting is on. */
  _syncSpeakerTracking() {
    this.streamsStore.setSpeakerTracking('speaker-view', this._speakerViewOn);
  }

  /** The compact frame shows the speaker whatever the setting, so it asks
   *  for tracking of its own while compact. */
  _syncMinimizedTracking() {
    this.streamsStore.setSpeakerTracking('minimized', this.compact);
  }

  /** The maximized tile in effect and why: the decideLayoutMaximized
   *  authority (layout.ts) over this element's live inputs. The hand
   *  state (_maximizedVideo) stays apart, so un-maximizing by hand
   *  returns to the speaker. */
  _layoutMaximizedDecision(): LayoutMaximized {
    const compact = this.compact;
    return decideLayoutMaximized({
      hand: this._maximizedVideo,
      handIsShare: this._maximizedVideo !== undefined && isShareMaximizeKey(this._maximizedVideo),
      speakerViewOn: this._speakerViewOn,
      compact,
      speaker: this._speaker.value,
      visibleShareCount: this._getVisibleShares().length,
      // The first peer in tile order: a phantom is not in the call.
      firstTile: compact
        ? this._orderedTiles().find(t => t.kind === 'present')?.pubkey
        : undefined,
    });
  }

  /** The id every layout read uses in place of _maximizedVideo. */
  _layoutMaximized(): string | undefined {
    return this._layoutMaximizedDecision().id;
  }

  /** The device setting `presence:videoOffStrip`: peers whose camera is
   *  off leave the grid for a strip under it (partitionVideoOff). */
  @state()
  _videoOffStripOn = readLocalStorage<boolean>('presence:videoOffStrip', false) === true;

  _setVideoOffStrip(on: boolean) {
    this._videoOffStripOn = on;
    writeLocalStorage('presence:videoOffStrip', on);
  }

  /** Which present peers are grid tiles and which are in the video-off
   *  strip: the partitionVideoOff authority (layout.ts) over this
   *  element's live inputs. The layout-maximized peer stays in the grid
   *  whatever the source, so a maximized tile never leaves for the strip. */
  _videoOffPartition(): { grid: AgentPubKeyB64[]; strip: AgentPubKeyB64[] } {
    const tiles = this._orderedTiles()
      .filter(t => t.kind === 'present')
      .map(t => t.pubkey);
    const cameraMayBeOn: Record<AgentPubKeyB64, boolean> = {};
    if (this._videoOffStripOn) {
      for (const k of tiles) cameraMayBeOn[k] = this.streamsStore.peerCameraMayBeOn(k);
    }
    const layout = this._layoutMaximizedDecision();
    return partitionVideoOff({
      tiles,
      cameraMayBeOn,
      // The compact frame renders no strip.
      stripOn: this._videoOffStripOn && !this.compact,
      keepInGrid: layout.id !== OWN_TILE_ID ? layout.id : undefined,
      // Read the choice, not _selfPlacement(): _selfPlacement counts the
      // grid peers, which this partition decides (review I1). Our camera
      // is the fact we broadcast as cameraOn (wanted AND live), the same
      // one peerCameraMayBeOn reads for the peers (review M1).
      selfHasVideo:
        this._videoOffStripOn && this._selfView !== 'hidden' && this.streamsStore.ownCameraOn(),
    });
  }

  /** Our own tile is in the video-off strip (ownTileInStrip, layout.ts):
   *  the strip is on, our camera is off and a grid peer has video. */
  _ownInStrip(): boolean {
    if (!this._videoOffStripOn || this.compact) return false;
    const grid = this._videoOffPartition().grid;
    const cameraMayBeOn: Record<AgentPubKeyB64, boolean> = {};
    for (const k of grid) cameraMayBeOn[k] = this.streamsStore.peerCameraMayBeOn(k);
    return ownTileInStrip({
      stripOn: true,
      ownCameraOn: this.streamsStore.ownCameraOn(),
      selfView: this._selfView,
      grid,
      cameraMayBeOn,
    });
  }

  /** The strip shows: a peer or our own tile is in it. */
  _stripShown(strip: AgentPubKeyB64[] = this._videoOffPartition().strip): boolean {
    return strip.length > 0 || this._ownInStrip();
  }

  /** The present peers that are grid tiles (the rest are in the strip). */
  _gridPeers(): AgentPubKeyB64[] {
    return this._videoOffPartition().grid;
  }

  /** The stored "Self view" choice (`presence:selfView`), or null until the
   *  user picks one. Read through `_selfView`. */
  @state()
  _selfViewChoice = readLocalStorage<SelfViewMode | null>('presence:selfView', null);

  /** The "Self view" choice in effect (`decideSelfViewMode`). */
  get _selfView(): SelfViewMode {
    return decideSelfViewMode({
      stored: this._selfViewChoice,
      legacyHidden: readLocalStorage<boolean>('presence:selfViewHidden', false),
      phone: this._phone,
    });
  }

  /** The last visible choice, for turning the own video back on from
   *  "Show my own video" (null until the user hid it from a visible one). */
  _selfViewBeforeHidden: SelfViewMode | null = null;

  set _selfView(mode: SelfViewMode) {
    const current = this._selfView;
    if (mode === 'hidden' && current !== 'hidden') this._selfViewBeforeHidden = current;
    this._selfViewChoice = mode;
    writeLocalStorage('presence:selfView', mode);
  }

  /** Where the user dragged the self-view thumbnail, in viewport px, or
   *  null for its default corner. Kept on the device. */
  @state()
  _selfThumbPos = readLocalStorage<PanelPos | null>('presence:selfThumbnailPos', null);

  /** Ends a thumbnail drag; also called on teardown mid-drag. */
  _releaseSelfThumbDrag: () => void = () => {};

  @state()
  _maximizedVideo: string | undefined; // id of the maximized video if any

  /**
   * Share keys (shareMaximizeKey) this user hid for themselves. Local
   * only: nothing is sent, the share goes on for everyone else. A hidden
   * share renders as a chip (_renderHiddenShareChips) that shows it again.
   * Replaced, never mutated, so Lit sees the change.
   */
  @state()
  _hiddenShares: ReadonlySet<string> = new Set();

  /**
   * Set of peers currently displaying a filmstrip clip. Updated by
   * peer-filmstrip's onActiveChange callback. Used to hide the avatar
   * behind the filmstrip while video is flowing — without this, any
   * transparent moment in the bg-image swap lets the avatar flash
   * through, especially noticeable cross-machine.
   */
  @state()
  _filmstripActivePeers: Set<string> = new Set();

  private _onFilmstripActive(peerB64: string, active: boolean): void {
    const next = new Set(this._filmstripActivePeers);
    if (active) next.add(peerB64);
    else next.delete(peerB64);
    if (next.size !== this._filmstripActivePeers.size) {
      this._filmstripActivePeers = next;
    }
  }

  @state()
  _displayError: string | undefined;

  @state()
  _joinAudio = new Audio('doorbell.mp3');

  @state()
  _leaveAudio = new Audio('percussive-drum-hit.mp3');

  @state()
  _showAttachmentsPanel = false;

  /**
   * A phone: a touch screen under 600px wide (`PHONE_QUERY`). The toolbar
   * is then one row of large buttons with a "More" sheet in place of the
   * chevron menus, and the people grid is one column that scrolls.
   */
  @state()
  _phone = false;

  /** The phone's "More" sheet, and the one section open in it. */
  @state()
  _showMoreSheet = false;

  @state()
  _sheetSection: SheetSection | null = null;

  private _phoneQuery: MediaQueryList | undefined;

  private _onPhoneQueryChange = () => {
    this._phone = !!this._phoneQuery?.matches;
    if (this._phone) {
      // The desktop menus have no place in the phone row: their sections
      // are in the sheet.
      this._showAudioSources = false;
      this._showVideoSources = false;
      this._showConnectionMenu = false;
      this._showTranscriptionMenu = false;
      this._showViewSettings = false;
    } else {
      this._closeMoreSheet();
    }
    if (this.hasUpdated) this._updateGrid();
  };

  _closeMoreSheet(): void {
    this._showMoreSheet = false;
    this._sheetSection = null;
  }

  @state()
  _showAudioSources = false;

  @state()
  _showVideoSources = false;

  @state()
  _showViewSettings = false;

  /** The stored shape choice; `_circleView` is what renders. */
  @state()
  _circleViewStored = readLocalStorage<boolean>('presence:circleView', true);

  /** The Resonance call skin (`skin="resonance"`, stand-alone app only). */
  @property({ reflect: true })
  skin: Skin = 'classic';

  /** The shape that renders: the skin's tiles are always square and the
   *  stored choice is left alone (the setters write the stored value). */
  get _circleView(): boolean {
    return this.skin === 'resonance' ? false : this._circleViewStored;
  }
  set _circleView(v: boolean) {
    this._circleViewStored = v;
  }

  @state()
  _autoJoinAudio = readLocalStorage<boolean>('presence:autoJoinAudio', false);

  @state()
  _autoJoinVideo = readLocalStorage<boolean>('presence:autoJoinVideo', false);

  @state()
  _panelMode: 'assets' | 'people' | 'hearth' = 'people';

  /** "Show stats per person": the stats overlays on every person's tile,
   *  our own included. */
  @state()
  _showConnectionDetails = false;

  /** The live transcript pane (its own choice since 2026-11-20; it rode
   *  on the tile-stats switch and opened under the connection panel). */
  @state()
  _showTranscriptPane = false;

  /** Where the transcript pane was dragged to; null = its default place. */
  @state()
  _transcriptPanePos: PanelPos | null = null;

  /** Removes an in-progress drag's document listeners (no-op otherwise). */
  _releasePanelDrag: () => void = () => {};

  /** The connection button's chevron menu: carrier, video quality,
   *  logging (2026-11-21; it replaced a floating panel). */
  @state()
  _showConnectionMenu = false;

  /** How far back a log request reaches (`LOG_SPAN_OPTIONS`); 0 is the
   *  default window, sent as the plain request every build answers. */
  @state()
  _logSpanMs = 0;

  /** The transcription button's chevron menu: "Show live transcript". */
  @state()
  _showTranscriptionMenu = false;

  @state()
  _splitRatio = 70;

  @state()
  _isResizing = false;

  // Area-maximizing grid shape for the simple people grid. JS only picks the
  // column/row count (which depends on the container's aspect ratio, robust to
  // absolute-measurement error inside the nested iframe). Actual tile sizing is
  // done in CSS with container-query units so tiles can never overflow their
  // box. 0 columns = inactive (split / maximized / single-tile mode).
  @state()
  _gridCols = 0;

  @state()
  _gridRows = 0;

  /** decideTileFill (layout.ts) over the measured room: the grid's tiles
   *  fill it as rectangles. Written by _updateGrid only. */
  @state()
  _fillTiles = false;

  private _onWindowResize = () => {
    // The panel's width is clamped to the window, so it is rendered again.
    if (this._showAttachmentsPanel) this.requestUpdate();
    this._updateGrid();
  };

  @state()
  _showCustomLogDialog = false;

  @state()
  _unsubscribe: (() => void) | undefined;


  /**
   * The ONE toggle of the five toolbar menus (microphone, camera,
   * connection, transcription, call settings). Opening one closes the others: each
   * chevron stops the click from reaching `closeClosables`, so before
   * this a second menu opened beside the first (field report 2026-12-15).
   */
  _toggleToolbarMenu(which: SheetSection): void {
    if (this._phone) {
      // On a phone a menu is a section of the one sheet.
      const open = this._showMoreSheet && this._sheetSection === which;
      this._sheetSection = open ? null : which;
      this._showMoreSheet = true;
      return;
    }
    const open = {
      audio: this._showAudioSources,
      video: this._showVideoSources,
      connection: this._showConnectionMenu,
      transcription: this._showTranscriptionMenu,
      settings: this._showViewSettings,
    }[which];
    this._showAudioSources = which === 'audio' && !open;
    this._showVideoSources = which === 'video' && !open;
    this._showConnectionMenu = which === 'connection' && !open;
    this._showTranscriptionMenu = which === 'transcription' && !open;
    this._showViewSettings = which === 'settings' && !open;
  }

  /** Closes the pop-ups. A docked side panel is not one: it is beside the
   *  room, and only its close button and its toolbar buttons close it. In a
   *  window too narrow to dock, the panel lies over the room and closes here. */
  closeClosables = () => {
    if (this._showMoreSheet) this._closeMoreSheet();
    if (this._showAttachmentsPanel && this._sidePanelPlacement().mode === 'overlay') {
      this._showAttachmentsPanel = false;
    }
    if (this._hearthImage) {
      this._hearthImage = undefined;
    }
    if (this._showAudioSources) {
      this._showAudioSources = false;
    }
    if (this._showVideoSources) {
      this._showVideoSources = false;
    }
    if (this._showViewSettings) {
      this._showViewSettings = false;
    }
    if (this._showConnectionMenu) {
      this._showConnectionMenu = false;
    }
    if (this._showTranscriptionMenu) {
      this._showTranscriptionMenu = false;
    }
    if (this._showCustomLogDialog) {
      this.closeCustomLogDialog();
    }
  };

  closeCustomLogDialog() {
    this._showCustomLogDialog = false;
    this._customLogTimestamp = undefined;
    this._customLogTextarea.value = '';
    this._logTimestampCheckbox.checked = false;
  }

  sideClickListener = () => {
    this.closeClosables();
  };

  keyDownListener = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      this.closeClosables();
    }
  };

  notifyError(msg: string) {
    this._displayError = msg;
    setTimeout(() => {
      this._displayError = undefined;
    }, 4000);
  }

  /**
   * Set by the first Leave click and never cleared on this mount: a second
   * click during the finalize wait (up to QUIT_FINALIZE_MAX_MS) used to run
   * stopAndAnnounce, disconnect and `quit-room` a second time. The Leave
   * button renders disabled while set; a reconnect (Lit DOM reuse) resets
   * it in connectedCallback. Pinned by `__tests__/room-view-quit.test.ts`.
   */
  @state()
  _quitting = false;

  connectedCallback(): void {
    super.connectedCallback();
    this._quitting = false;
    this._quitPromise = undefined;
    this._syncHearthUnread();
    // Here, not in firstUpdated, so a reconnected element listens again.
    this._listenPhoneQuery();
  }

  /** Holds one listener on PHONE_QUERY; disconnectedCallback removes it. */
  _listenPhoneQuery(): void {
    if (this._phoneQuery || typeof window.matchMedia !== 'function') return;
    this._phoneQuery = window.matchMedia(PHONE_QUERY);
    this._phoneQuery.addEventListener('change', this._onPhoneQueryChange);
    this._onPhoneQueryChange();
  }

  willUpdate(changed: Map<string, unknown>) {
    if (changed.has('hearth') && this.isConnected) this._syncHearthUnread();
    if (changed.has('compact')) {
      const wasCompact = changed.get('compact') === true;
      if (this.compact && !wasCompact) {
        // The frame has no side panel; expanding opens it again.
        this._panelOpenBeforeCompact = this._showAttachmentsPanel;
        this._showAttachmentsPanel = false;
      } else if (!this.compact && wasCompact) {
        if (this._panelOpenBeforeCompact) this._showAttachmentsPanel = true;
        this._panelOpenBeforeCompact = false;
      }
      // Not on the first update with compact off: nothing to release.
      if (this.compact || wasCompact) this._syncMinimizedTracking();
    }
    // The Hearth's settings close with its tab.
    if (
      this._hearthSettingsOpen &&
      !(this._showAttachmentsPanel && this._effectivePanelMode() === 'hearth')
    ) {
      this._hearthSettingsOpen = false;
    }
  }

  /** Holds one `unread` subscription, to the current hearth. Called from
   *  connectedCallback and when `hearth` changes; disconnectedCallback
   *  releases it. Not a StoreSubscriber, which does not resubscribe after
   *  a DOM move. */
  _syncHearthUnread(): void {
    if (this._hearthUnreadUnsub && this._hearthUnreadOf === this.hearth) return;
    this._releaseHearthUnread();
    const hearth = this.hearth;
    if (!hearth) return;
    this._hearthUnreadOf = hearth;
    this._hearthUnreadUnsub = hearth.unread.subscribe(unread => {
      this._hearthUnread = unread;
    });
  }

  private _releaseHearthUnread(): void {
    this._hearthUnreadUnsub?.();
    this._hearthUnreadUnsub = undefined;
    this._hearthUnreadOf = undefined;
  }

  /** Tells the Hearth whether its tab is the one shown, when that changes. */
  private _updateHearthVisible(): void {
    const shown =
      !!this.hearth && this._showAttachmentsPanel && this._effectivePanelMode() === 'hearth';
    if (shown === this._hearthShown) return;
    this._hearthShown = shown;
    this.hearth?.setVisible(shown);
  }

  /**
   * Leave the room. While a Leave is already running (`_quitting`) this
   * returns that Leave's promise, so a caller (`RoomContainer.leave`, and
   * through it `PresenceApp.leaveCurrentRoom`) waits for the Leave in
   * flight instead of returning before its LeaveUi was sent.
   */
  quitRoom(): Promise<void> {
    if (this._quitting) return this._quitPromise ?? Promise.resolve();
    this._quitting = true;
    this._quitPromise = this._runQuit();
    return this._quitPromise;
  }

  /** The running Leave, set by `quitRoom`, reset with `_quitting`. */
  private _quitPromise: Promise<void> | undefined;

  private async _runQuit(): Promise<void> {
    // Transcript finalization before leaving: both steps await host round
    // trips (Moss ASR, profile zome calls) with no timeout of their own,
    // so they share one bounded budget, QUIT_FINALIZE_MAX_MS. Past it the
    // user leaves anyway; a closing ASR commit that lands later still
    // reaches the visit, because the controller keeps its store until
    // capture has stopped (see TranscriptionController.unbind).
    const finalize = (async () => {
      // Announce completion so peers can tell our transcript is whole
      // before our signals stop; the visit itself is closed by the
      // controller when the store unbinds.
      const myTx = parseTranscriptionPayload(
        (this._myModuleStates.value || {})['transcription'] ?? null,
      );
      if (myTx?.enabled || myTx?.requested) {
        try {
          await transcriptionController.stopAndAnnounce();
        } catch (e) {
          console.error('transcription: stopAndAnnounce on quit failed', e);
        }
      }
      // One more lookup for every speaker of this visit still unlabelled,
      // re-asking those whose lookup failed, so the labels the controller
      // freezes into the record at the visit's end are as complete as they
      // can be.
      try {
        await this._speakerLabels.refresh(Array.from(this._transcriptLog.value?.keys() ?? []), {
          retryFailed: true,
        });
      } catch (e) {
        console.error('transcription: speaker label lookup on quit failed', e);
      }
    })();
    const clock = this.streamsStore.clock;
    let timer: number | undefined;
    const budget = new Promise<'timeout'>(resolve => {
      timer = clock.setTimeout(() => resolve('timeout'), QUIT_FINALIZE_MAX_MS);
    });
    const outcome = await Promise.race([finalize.then(() => 'done' as const), budget]);
    clock.clearTimeout(timer);
    if (outcome === 'timeout') {
      console.warn(`transcription: finalization on quit exceeded ${QUIT_FINALIZE_MAX_MS}ms; leaving anyway`);
    }
    const leaveSent = this.streamsStore.disconnect('quitRoom-button');
    this.streamsStore.logger.endSession();
    // The view leaves the room at the event below. What remains is for a
    // caller that rebinds the window next (`PresenceRoot.switchSpace`): it
    // must not do so before the conductor has taken our LeaveUi, so
    // `leaveSettled` resolves only once that send settled, bounded by one
    // more QUIT_FINALIZE_MAX_MS on the store's clock (a send that never
    // settles must not hold the switch). This method returns it, and the
    // `quit-room` event carries it (`detail.leaveSettled`) for a Leave
    // click, which nobody awaits.
    let sendTimer: number | undefined;
    const sendBudget = new Promise<void>(resolve => {
      sendTimer = clock.setTimeout(() => resolve(), QUIT_FINALIZE_MAX_MS);
    });
    const leaveSettled: Promise<void> = Promise.race([leaveSent, sendBudget]).then(() => {
      clock.clearTimeout(sendTimer);
    });
    this.dispatchEvent(
      new CustomEvent('quit-room', { bubbles: true, composed: true, detail: { leaveSettled } })
    );
    await leaveSettled;
  }

  /**
   * Nicknames of this call's speakers, so the connection-details pane
   * and the labels frozen into the visit record don't depend on the lazy
   * profiles store being hot at the moment they are read.
   */
  private _speakerLabels = new SpeakerLabels(pk => {
    const store = this._profilesStore;
    if (!store) return Promise.reject(new Error('profiles store not available'));
    return profileNicknameFetcher(store)(pk);
  });

  /**
   * Looks up the nickname of each speaker the transcript log has gained
   * since the last render, so labels are known before the visit ends.
   * Also covers agents currently transcribing but not yet in the log
   * (their first frame hasn't landed), so the pane title's name list
   * doesn't fall back to a truncated pubkey while a lookup is pending.
   * Runs on every render, so failed lookups are left for `quitRoom`.
   */
  private _requestNewSpeakerLabels(): void {
    const log = this._transcriptLog.value;
    if (!log || !this._profilesStore) return;
    const myPubKeyB64 = encodeHashToBase64(this.roomStore.client.client.myPubKey);
    const pks = new Set(log.keys());
    for (const pk of transcribingAgents(
      myPubKeyB64,
      this._myModuleStates.value,
      this._peerModuleStates.value,
    )) {
      if (pk !== myPubKeyB64) pks.add(pk);
    }
    void this._speakerLabels.refresh(Array.from(pks));
  }

  /**
   * Live transcript of the visit in progress, from every speaker,
   * rendered by the same `transcript-view` the transcripts dialog uses.
   * Shown by "Show live transcript" in the transcription button's menu;
   * draggable by its title bar. Auto-scrolls to bottom on update — see the
   * scroll logic in `updated()`.
   */
  private _renderTranscriptionPane() {
    if (!this._showTranscriptPane) return html``;
    const visit = this._liveVisit.value ?? null;
    const labelFor = (pk: AgentPubKeyB64) => this._speakerLabels.get(pk);
    const count = visit ? transcriptLines(visit, labelFor).length : 0;
    const myPubKeyB64 = encodeHashToBase64(this.roomStore.client.client.myPubKey);
    const transcribing = transcribingAgents(
      myPubKeyB64,
      this._myModuleStates.value,
      this._peerModuleStates.value,
    );
    const nameFor = (pk: AgentPubKeyB64) =>
      pk === myPubKeyB64 ? msg('you') : this._speakerLabels.get(pk) ?? pubkeyPrefixLabel(pk);
    return html`
      <div
        class="transcription-pane floating-pane"
        style=${this._transcriptPanePos
          ? `left: ${this._transcriptPanePos.x}px; top: ${this._transcriptPanePos.y}px; right: auto;`
          : ''}
        @click=${(e: Event) => e.stopPropagation()}
      >
        <div
          class="floating-pane-title"
          @pointerdown=${(e: PointerEvent) => this._startPanelDrag(e)}
        >
          <sl-icon .src=${wrapPathInSvg(mdiSubtitlesOutline)}></sl-icon>
          <span>Transcription (${count})</span>
          <span class="transcription-pane-subtitle">
            ${transcribing.length > 0
              ? `· ${msg('transcribing')}: ${transcribing.map(nameFor).join(', ')}`
              : `· ${msg('nobody transcribing')}`}
          </span>
          <button
            class="floating-pane-close"
            title="Close"
            @click=${(e: Event) => {
              e.stopPropagation();
              this._showTranscriptPane = false;
            }}
          >×</button>
        </div>
        <div class="transcription-pane-body">
          <transcript-view
            .transcript=${visit}
            .labelFor=${labelFor}
          ></transcript-view>
        </div>
      </div>
    `;
  }

  /** The Leave button; disabled while `_quitting` (see quitRoom). */
  private _renderLeaveButton() {
    const quitting = this._quitting;
    return html`
      <sl-tooltip content="${msg('Leave Call')}" hoist>
        <div
          class="btn-stop ${quitting ? 'disabled' : ''}"
          tabindex="0"
          aria-disabled=${quitting ? 'true' : nothing}
          @click=${async () => this.quitRoom()}
          @keypress=${async (e: KeyboardEvent) => {
            if (e.key === 'Enter') {
              this.quitRoom();
            }
          }}
        >
          <sl-icon
            class="hangup-icon"
            .src=${wrapPathInSvg(mdiPhoneHangup)}
          ></sl-icon>
        </div>
      </sl-tooltip>
    `;
  }

  /**
   * Header button click — toggle own call-transcription request.
   *
   * Clicking activates the transcription module with both `enabled`
   * and `requested` set; the requester is always also a transcriber.
   * Clicking again deactivates.
   *
   * If the Moss ASR host isn't available the button is rendered
   * disabled, so this handler only fires when activation is viable.
   */
  private async _toggleTranscriptionRequest() {
    const current = parseTranscriptionPayload(
      (this._myModuleStates.value || {})['transcription'] ?? null,
    );
    if (current?.enabled || current?.requested) {
      // stopAndAnnounce broadcasts a finalSeq-carrying payload so
      // peers can distinguish "complete" from "unknown" at save time,
      // then deactivates — which fires onDeactivate → stopCapture.
      await transcriptionController.stopAndAnnounce();
      return;
    }
    const payload: TranscriptionPayload = {
      ...DEFAULT_TRANSCRIPTION_PAYLOAD,
      enabled: true,
      requested: true,
    };
    // `activateModule` fires onActivate, which starts capture. A failed
    // start reverts the module state inside the controller
    // (`startCapture`'s failure arm), the same rule acceptRequest gets.
    await this.streamsStore.activateModule(
      'transcription',
      JSON.stringify(payload),
    );
  }

  private async _handleTranscriptionAccept(e: CustomEvent) {
    const { requester, remember } = e.detail as {
      requester: AgentPubKeyB64;
      remember: boolean;
    };
    if (remember) writeLocalStorage(AUTO_ACCEPT_KEY, true);
    await transcriptionController.acceptRequest(requester);
  }

  private _handleTranscriptionDecline(e: CustomEvent) {
    const { requester, remember } = e.detail as {
      requester: AgentPubKeyB64;
      remember: boolean;
    };
    if (remember) writeLocalStorage(AUTO_ACCEPT_KEY, true);
    transcriptionController.declineRequest(requester);
  }

  /**
   * True if the Moss host exposes a functional ASR pipeline. Checked
   * once on firstUpdated and cached. Controls the header button's
   * enabled state.
   */
  @state()
  private _asrAvailable: boolean | undefined = undefined;

  private async _probeAsrAvailability() {
    // The store is the one authority on the host's local-model seam
    // (bound once in StreamsStore.connect).
    const localModels = this.streamsStore.localModels;
    if (!localModels) {
      this._asrAvailable = false;
      return;
    }
    try {
      const caps = await localModels.capabilities();
      this._asrAvailable = !!caps?.asr?.available;
    } catch {
      this._asrAvailable = false;
    }
    this.requestUpdate();
  }

  private _renderTranscriptionToolbarButton() {
    // A host with no local-model seam (a Moss older than the feature)
    // cannot transcribe, and its settings have no Services →
    // Transcription page to point at. Since 2026-11-21 the button still
    // renders there, because its menu shows the live transcript peers
    // send; a click on it opens that menu.
    const noSeam = !this.streamsStore.localModels;
    // Hide until the capability probe completes; avoids flicker where
    // the button first renders disabled and then enables.
    if (this._asrAvailable === undefined) return nothing;
    const mine = parseTranscriptionPayload(
      (this._myModuleStates.value || {})['transcription'] ?? null,
    );
    const activated = !!(mine?.enabled || mine?.requested);
    const capturing = this._transcriptionCapturing.value === true;
    const starting = this._transcriptionStarting.value === true;
    const asrUnavailable = !this._asrAvailable;

    // Button-color semantics (activated = module is on; capturing =
    // audio is actually flowing to whisper):
    //   - not activated                    → darkened off-state
    //   - activated, not capturing (paused — mic muted)
    //                                      → on-state blue with YELLOW dot
    //   - activated and capturing          → on-state blue with GREEN  dot
    // Pausing is tied to the mic button, not the transcribe button, so
    // the transcribe button must keep signaling "transcription is on"
    // while the mic is muted — with the dot distinguishing paused vs
    // actively flowing.
    const offClass = activated ? '' : 'btn-off';
    const iconOffClass = activated ? '' : 'btn-icon-off';

    const tooltip = noSeam
      ? msg('This Moss cannot transcribe — you can show the live transcript of others')
      : asrUnavailable && this._host?.speechModels
      ? msg('To transcribe, choose a speech model — click for the list')
      : asrUnavailable
      ? msg('Local transcription not enabled in Moss — click for details')
      : starting
        ? msg('Starting transcription…')
        : capturing
          ? msg('Transcribing — click to stop')
          : activated
            ? msg('Transcription on (paused while mic is muted)')
            : msg('Transcribe this call');

    const toggleMenu = (e: Event) => {
      e.stopPropagation();
      this._toggleToolbarMenu('transcription');
    };

    return html`
      <sl-tooltip content=${tooltip} hoist>
        <div
          class="toggle-btn ${offClass}"
          tabindex="0"
          @click=${(e: Event) => this._handleTranscriptionButtonClick(e)}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') this._handleTranscriptionButtonClick(e);
          }}
        >
          <sl-icon
            class="toggle-btn-icon ${iconOffClass}"
            .src=${wrapPathInSvg(mdiSubtitlesOutline)}
          ></sl-icon>
          <div
            class="toggle-sub-btn column center-content"
            tabindex="0"
            @click=${toggleMenu}
            @keypress=${(e: KeyboardEvent) => {
              if (e.key === 'Enter') toggleMenu(e);
            }}
          >
            <sl-icon class="sub-btn-icon" .src=${wrapPathInSvg(mdiChevronUp)}></sl-icon>
          </div>
          ${this._showTranscriptionMenu ? this._renderTranscriptionMenu() : html``}
          ${activated
            ? html`<div
                class="transcription-status-dot ${starting
                  ? 'starting'
                  : capturing
                    ? 'live'
                    : 'paused'}"
                title=${starting
                  ? msg('starting the speech model')
                  : capturing
                    ? msg('transcribing')
                    : msg('paused — unmute mic to resume')}
              ></div>`
            : html``}
        </div>
      </sl-tooltip>
    `;
  }

  /** The transcription button's menu (2026-11-21). Its clicks stop here,
   *  so it stays open; closeClosables closes it. */
  private _renderTranscriptionMenu() {
    const toggle = () => {
      this._showTranscriptPane = !this._showTranscriptPane;
    };
    // The stand-alone app's speech models (download, choose, remove). Moss
    // has no such seam: its models are managed in its own settings.
    const speechModels = this._host?.speechModels;
    return html`
      <div
        class="column audio-input-sources transcription-menu ${speechModels ? 'with-models' : ''} secondary-font"
        @click=${(e: Event) => e.stopPropagation()}
        @keypress=${(e: KeyboardEvent) => e.stopPropagation()}
        @mouseover=${(e: Event) => e.stopPropagation()}
      >
        <div
          class="audio-source column"
          tabindex="0"
          @click=${toggle}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') toggle();
          }}
        >
          <div class="row">
            <div style="${this._showTranscriptPane ? '' : 'color: transparent'}">&#10003;&nbsp;</div>
            <div>Show live transcript</div>
          </div>
        </div>
        ${speechModels
          ? html`<speech-models-menu
              .models=${speechModels}
              @speech-models-changed=${() => this._probeAsrAvailability()}
            ></speech-models-menu>`
          : html``}
      </div>
    `;
  }

  private _handleTranscriptionButtonClick(e: Event) {
    if (!this.streamsStore.localModels) {
      // Nothing to transcribe with: the click opens the menu instead.
      e.stopPropagation();
      this._toggleToolbarMenu('transcription');
      return;
    }
    if (!this._asrAvailable && this._host?.speechModels) {
      // The stand-alone app. A download can finish while the menu is
      // closed, and the menu's change event then reaches nobody, so the
      // click asks again before it decides. With a model chosen it
      // transcribes; with none it opens the menu, where one is downloaded.
      e.stopPropagation();
      void this._probeAsrAvailability().then(() => {
        if (this._asrAvailable) {
          this._handleTranscriptionButtonClick(e);
          return;
        }
        const open = this._phone
          ? this._showMoreSheet && this._sheetSection === 'transcription'
          : this._showTranscriptionMenu;
        if (!open) this._toggleToolbarMenu('transcription');
      });
      return;
    }
    if (!this._asrAvailable) {
      this.notifyError(
        msg(
          'You need to enable Transcription in Moss settings (Services → Transcription).',
        ),
      );
      return;
    }
    this._toggleTranscriptionRequest();
  }

  private _renderTranscriptionRequestPrompt() {
    const pending = this._transcriptionPendingRequests.value;
    if (!pending || pending.size === 0) return html``;
    // Show one requester at a time. The iterator order on a Set is
    // insertion order, so "first requester wins" — subsequent
    // requesters surface after this one is resolved.
    const requester = pending.values().next().value as AgentPubKeyB64;
    const offerRemember = readLocalStorage<boolean>(AUTO_ACCEPT_KEY, false) === false;
    return html`
      <transcription-request-dialog
        .requester=${requester}
        ?offer-remember=${offerRemember}
        @transcription-accept=${(e: CustomEvent) => this._handleTranscriptionAccept(e)}
        @transcription-decline=${(e: CustomEvent) => this._handleTranscriptionDecline(e)}
      ></transcription-request-dialog>
    `;
  }

  // --- Task 6: intent-derived toggle state and the diff surfaces --------
  // These are the authorities the render() consumes; they are unit-driven
  // directly (intent-diff-surfaces.test.ts) rather than through a full
  // room-view mount, which does not exist under jsdom.

  /** Mic button on/off — the user's intent, not an event mirror. On means
   *  the device is wanted AND not muted. */
  private get _micOn(): boolean {
    const i = this._localIntent.value;
    return !!i && i.mic.wanted && !i.mic.muted;
  }

  /** Camera button on/off — the user's intent (camera wanted). */
  private get _cameraOn(): boolean {
    const i = this._localIntent.value;
    return !!i && i.camera.wanted;
  }

  /** The open intent diff for a scope, or undefined when the intent is met. */
  private _intentDiff(
    scope: 'mic' | 'camera' | 'carrier'
  ): IntentDiff | undefined {
    return (this._intentDiffs.value ?? []).find(d => d.scope === scope);
  }

  /**
   * The "Include audio from…" row (spec Section 4). Rendered only when the
   * host offers the seam; disabled while the mic is not wanted (v1 rides
   * the mic track). The active state comes from the store's `systemAudio`
   * readable, the gestures are the store's `systemAudioOn/Off`.
   */
  /**
   * The room-level line for "your microphone is off, but audio from this
   * machine is still going out". Null whenever the microphone itself is
   * sending, since the mic button already says that. Reads the same two
   * authorities the row does: the store's `systemAudio` readable and
   * `localIntent`.
   */
  private _systemAudioNoticeText(): string | null {
    const active = this._systemAudio.value;
    if (!active) return null;
    const intent = this._localIntent.value;
    // Wanted and unmuted is not the same as sending: a denied permission
    // or an unplugged device leaves the intent on with no live track, and
    // the share is then the only audio going out.
    const micSending =
      !!intent &&
      intent.mic.wanted &&
      !intent.mic.muted &&
      this.streamsStore.micSource.lifecycle.state === 'live';
    if (micSending) return null;
    return `${msg('Microphone off — still sending audio from')} ${active.label}`;
  }

  private _renderSystemAudioRow() {
    const active = this._systemAudio.value;
    // One gate: the store refuses `systemAudioOn` on the same decision
    // (`decideSystemAudioRequest`), so the row never offers a click the
    // store would drop. Read at render — the menu re-renders on open and
    // on every presence tick. Whatever the row is doing it says in its
    // own text; nothing important hides in a hover title.
    const request = this.streamsStore.systemAudioRequest;
    const disabled = !active && !request.ok;
    // A host refusal is said in the row too: `unsupported` disables it
    // for the session, `disabled` leaves it a retry (the decision is ok).
    const label = active
      ? `✓ ${msg('Including')}: ${active.label}${active.canExcludeSelf ? '' : ` ${msg('(may echo)')}`}`
      : !request.ok && request.reason === 'request-pending'
        ? msg('Choosing sources…')
        : !request.ok && request.reason === 'host-refused'
          ? msg('This computer cannot capture audio from other apps')
          : request.ok && request.hostRefused === 'disabled'
            ? msg('Audio Sources is off in Moss. Turn it on, then click here to try again')
            : msg('Include audio from…');
    const act = async () => {
      if (disabled) return;
      this.closeClosables();
      if (active) {
        this.streamsStore.systemAudioOff();
        return;
      }
      await this.streamsStore.systemAudioOn();
      // The menu closed under the click, before the host answered. A host
      // refusal is said only in this row's label, so reopen the menu to put
      // it in view: otherwise the click looks like it did nothing.
      const after = this.streamsStore.systemAudioRequest;
      if ('hostRefused' in after && after.hostRefused) this._showAudioSources = true;
    };
    return html`
      <div class="system-audio-divider"></div>
      <div
        class="audio-source column ${disabled ? 'disabled' : ''}"
        tabindex="0"
        @click=${act}
        @keypress=${async (e: KeyboardEvent) => {
          if (e.key === 'Enter') await act();
        }}
      >
        <div class="row">${label}</div>
      </div>
    `;
  }

  /**
   * The audio output section of the mic menu: one row per `audiooutput`
   * device, the checked row being the store's `audioOutputId()`
   * (`undefined` = the default device, as the input rows read it). A
   * platform that enumerates no outputs (WebKitGTK, Firefox without the
   * permission) gets no section at all. A click is the one gesture onto
   * `StreamsStore.changeAudioOutput`; the sink reaches the elements
   * through `_applyAudioOutput` on the re-render that follows.
   */
  private _renderAudioOutputRows() {
    if (this._audioMenuLayout.kind === 'unified') return html``;
    const devices = this._audioOutputDevices.value ?? [];
    if (devices.length === 0) return html``;
    const selectedId = this._audioOutputId.value;
    return html`
      <div class="system-audio-divider"></div>
      <div class="input-source-title">${msg('Audio Output')}</div>
      ${devices.map(device => {
        const isSelected = selectedId
          ? device.deviceId === selectedId
          : device.deviceId === 'default';
        const act = () => {
          this.closeClosables();
          this.streamsStore.changeAudioOutput(device.deviceId);
        };
        return html`
          <div
            class="audio-source audio-output column"
            tabindex="0"
            @click=${act}
            @keypress=${(e: KeyboardEvent) => {
              if (e.key === 'Enter') act();
            }}
          >
            <div class="row">
              <div style="${isSelected ? '' : 'color: transparent'}">
                &#10003;&nbsp;
              </div>
              <div>${deviceLabel(device.label, msg('Default speaker'))}</div>
            </div>
          </div>
        `;
      })}
    `;
  }

  /**
   * Apply the chosen audio output to every media element this view
   * plays through — the peer and screen-share `<video>`s in the shadow
   * root and the two chime `Audio`s — the HTMLMediaElement half of the
   * output selection (`audio-sink.ts`; the AudioContext half is
   * `MicSource.setOutputDevice`). Runs after every render because tiles
   * mount and remount freely; `applyAudioSink` skips an element already
   * on the wanted sink, so the steady-state cost is a property read.
   */
  private _applyAudioOutput() {
    const id = this._audioOutputId.value;
    const warn = (e: unknown) => console.warn('room-view: setSinkId failed', e);
    this.shadowRoot
      ?.querySelectorAll<HTMLMediaElement>('video, audio')
      .forEach(el => applyAudioSink(el, id, warn));
    applyAudioSink(this._joinAudio, id, warn);
    applyAudioSink(this._leaveAudio, id, warn);
  }

  /** Warning-badge class for a capture toggle: '' when met, amber-pulsing
   *  while the reconciler is still trying (`pending`), static red once it
   *  has given up (`failed`). The button's `title` is the diff's copy. */
  private _badgeClassFor(scope: 'mic' | 'camera'): string {
    const diff = this._intentDiff(scope);
    if (!diff) return '';
    return diff.severity === 'failed'
      ? 'intent-badge intent-badge-failed'
      : 'intent-badge intent-badge-pending';
  }

  /** The room-level carrier banner text — the carrier diff's copy plus
   *  whole seconds since it opened — or undefined while the carrier is up.
   *  The per-tick re-render (intentDiffs changes each tick) advances the
   *  elapsed seconds; no separate timer is needed. */
  private _carrierBannerText(): string | undefined {
    const diff = this._intentDiff('carrier');
    if (!diff) return undefined;
    const elapsedS = Math.max(
      0,
      Math.floor((this.streamsStore.clock.now() - diff.since) / 1000)
    );
    return `${diff.copy} ${elapsedS}s`;
  }

  /**
   * The store-event handler, extracted from the firstUpdated closure so
   * the event arms are drivable under jsdom (Round 3 item 4a — the
   * maximize-key pin exercises the real arm, not a copy).
   */
  async _onStoreEvent(event: StoreEventPayload) {
      switch (event.type) {
        case 'error': {
          this.notifyError(event.error);
          break;
        }
        // my-audio-on/off and my-video-off carried only the deleted
        // `_microphone`/`_camera` event mirrors; the buttons now render
        // `localIntent` directly, so those arms are gone. `my-video-on`
        // remains solely for its bindVideoStream side effect.
        case 'my-video-on': {
          const myVideo = this.shadowRoot?.getElementById(
            'my-own-stream'
          ) as HTMLVideoElement | null;
          bindVideoStream(myVideo, this.streamsStore.mainStream, 'restore');
          break;
        }
        case 'my-screen-share-on': {
          // Wait for re-render so the conditionally-rendered video element exists in DOM
          this.requestUpdate();
          await this.updateComplete;
          const myScreenVideo = this.shadowRoot?.getElementById(
            MY_OWN_SCREEN_VIDEO_ID
          ) as HTMLVideoElement | null;
          bindVideoStream(
            myScreenVideo,
            this.streamsStore.screenShareStream,
            'ensure'
          );
          break;
        }
        case 'my-screen-share-off': {
          // The own-share tile is keyed by shareMaximizeKey, exactly like
          // a peer's. The old comparison here was against the <video>
          // element id ('my-own-screen'), a key no tile is ever laid out
          // by — so stopping your own maximized share left
          // `_maximizedVideo` wedged and the room blank (item 4a).
          const myKey = shareMaximizeKey(
            'screen-share',
            encodeHashToBase64(this.roomStore.client.client.myPubKey),
          );
          if (this._maximizedVideo === myKey) {
            this._maximizedVideo = undefined;
          }
          break;
        }
        case 'peer-connected': {
          // Join sound now plays on signal-level presence (agent appears
          // in _activeAgents), not on WebRTC connection establishment.
          break;
        }
        case 'peer-disconnected': {
          // WebRTC disconnect only — pane persists via _activeAgents.
          // No audio or maximize clear needed.
          break;
        }
        case 'peer-leave': {
          // Agent left the room — clear maximize if they were maximized.
          // The leave sound plays on 'peer-left-presence', not here.
          if (this._maximizedVideo === event.pubKeyB64) {
            this._maximizedVideo = undefined;
          }
          break;
        }
        case 'peer-joined-presence': {
          this._joinAudio.play().catch(() => {});
          break;
        }
        case 'peer-left-presence': {
          this._leaveAudio.play().catch(() => {});
          break;
        }
        case 'peer-stream': {
          const onRefused = this._peerPlayRefused(event.pubKeyB64, 'peer-stream');
          // Wait for the tile's first render before binding.
          setTimeout(() => {
            const videoEl = this.shadowRoot?.getElementById(
              `video-${event.pubKeyB64}`
            ) as HTMLVideoElement | undefined;
            const bound = bindVideoStream(videoEl, event.stream, 'ensure', onRefused);
            if (bound.action === 'bound') {
              console.log('@peer-stream: Tracks: ', event.stream.getTracks());
            }
          }, STREAM_EVENT_DOM_SETTLE_MS);
          break;
        }
        case 'peer-screen-share-stream': {
          // Wait for the tile's first render before binding.
          setTimeout(() => {
            const videoEl = this.shadowRoot?.getElementById(
              peerScreenVideoId(event.pubKeyB64)
            ) as HTMLVideoElement | undefined;
            bindVideoStream(videoEl, event.stream, 'ensure');
          }, STREAM_EVENT_DOM_SETTLE_MS);
          break;
        }
        case 'peer-screen-share-disconnected': {
          // Clear maximize if this peer's screen share was maximized.
          // Same key constructor as the tile render (item 4a).
          if (
            this._maximizedVideo ===
            shareMaximizeKey('screen-share', event.pubKeyB64)
          ) {
            this._maximizedVideo = undefined;
          }
          break;
        }
        default:
          break;
      }
  }

  async firstUpdated() {
    this.addEventListener('click', this.sideClickListener);
    document.addEventListener('keydown', this.keyDownListener);
    window.addEventListener('resize', this._onWindowResize);
    this._updateGrid();
    this.streamsStore.onEvent(event => this._onStoreEvent(event));
    this.streamsStore.setPlaybackProbe(this._peerPlaybackState);
    this._syncSpeakerTracking();
    this._probeAsrAvailability();
    // Relay controller-level transcription errors to the error overlay.
    // The controller writes `lastError` on any failure path (session
    // reject, mid-session error, capability change). We surface it and
    // immediately clear so subsequent errors of the same string still
    // trigger a fresh notify.
    this._transcriptionErrorUnsub?.();
    this._transcriptionErrorUnsub = transcriptionController.lastError.subscribe(err => {
      if (err) {
        this.notifyError(err);
        transcriptionController.lastError.set(null);
      }
    });
    this._leaveAudio.volume = 0.05;
    this._joinAudio.volume = 0.07;

    // Join/leave sounds arrive as 'peer-joined-presence' /
    // 'peer-left-presence' store events (see the onEvent handler above),
    // decided by the store against the present predicate with a leave
    // dwell — not by diffing _activeAgents here. Replaces the direct
    // _activeAgents diff, which chimed leave-then-join on a pong gap
    // while media kept flowing.

    this._roomInfo = await this.roomStore.client.getRoomInfo();

    transcriptionController.setVisitRoomName(this.roomName());
    transcriptionController.setSpeakerLabelResolver(pk => this._speakerLabels.get(pk));

    // _unsubscribe is cleared in disconnectedCallback; without retaining
    // it here the callback keeps firing requestUpdate() on the detached
    // element for the life of the asset store. A host with no asset
    // system has no store to subscribe to.
    const assets = this._host.assets;
    if (assets) {
      this._unsubscribe = assets
        .assetStore(this.wal)
        .subscribe(status => {
          console.log('Got asset store update: ', status);
          this.assetStoreContent = status;
          this.requestUpdate();
        });
    }

    // Auto-activate receiver-controlled modules that advertise state (e.g. clock timezone)
    for (const mod of getAllModules()) {
      if (mod.activationControl === 'receiver' && mod.defaultState) {
        this.streamsStore.activateModule(mod.id);
      }
    }

    // Auto-activate modules that should be on by default.
    // The conversation module is always active — it owns mic/video state
    // and carrier routing. The global WebRTC kill switch is a separate
    // flag (webrtcGloballyDisabled) that suppresses WebRTC initiation
    // without deactivating the module.
    this.streamsStore.activateModule('conversation');
    this.streamsStore.activateModule('reactions');
    // Share annotations (spec "Activation"): on by default like reactions;
    // the module has no toolbar button.
    this.streamsStore.activateModule('annotations');

    if (this._autoJoinAudio) {
      this.streamsStore.audioOn(true).catch(() => {});
    }
    if (this._autoJoinVideo) {
      this.streamsStore.videoOn().catch(() => {});
    }
  }

  async addAttachment() {
    const assets = this._host.assets;
    if (!assets) return;
    const dstWal = await assets.userSelectAsset();
    console.log('Got WAL: ', dstWal);
    if (dstWal) {
      assets.addAssetRelation(this.wal, dstWal);
    }
  }

  async removeAttachment(relationHash: EntryHash) {
    await this._host.assets?.removeAssetRelation(relationHash);
  }

  async startShareWal() {
    const assets = this._host.assets;
    if (!assets) return;
    const selectedWal = await assets.userSelectAsset();
    if (!selectedWal) return;

    let assetName: string | undefined;
    let assetIconSrc: string | undefined;
    try {
      const info = await assets.assetInfo(selectedWal);
      if (info) {
        assetName = info.assetInfo.name;
        assetIconSrc = info.assetInfo.icon_src;
      }
    } catch (e) {
      console.warn('Could not resolve asset info for shared WAL:', e);
    }

    const payload: SharedWalPayload = {
      weaveUrl: weaveUrlFromWal(selectedWal),
      assetName,
      assetIconSrc,
    };
    await this.streamsStore.activateModule('wal', JSON.stringify(payload));
  }

  async stopShareWal() {
    await this.streamsStore.deactivateModule('wal');
  }

  openCustomEventLogDialog() {
    this._customLogTimestamp = this.streamsStore.clock.now();
    this._showCustomLogDialog = true;
  }

  logCustomEvent(log: string, timestamp?: number) {
    this.streamsStore.logger.logCustomMessage(log, timestamp);
  }

  toggleMaximized(id: string) {
    if (this._maximizedVideo !== id) {
      this._maximizedVideo = id;
    } else {
      this._maximizedVideo = undefined;
    }
  }

  /** Hide a share for this user only, or show it again. */
  toggleShareHidden(shareKey: string) {
    const next = new Set(this._hiddenShares);
    if (next.has(shareKey)) {
      next.delete(shareKey);
    } else {
      next.add(shareKey);
      if (this._maximizedVideo === shareKey) this._maximizedVideo = undefined;
    }
    this._hiddenShares = next;
  }

  /** The active shares this user has not hidden: the ones that take room. */
  _getVisibleShares() {
    return this._getActiveShares().filter(
      s => !this._hiddenShares.has(shareMaximizeKey(s.moduleId, s.agentPubKeyB64)),
    );
  }

  /**
   * Forget hidden keys whose share ended, so the same person's next share
   * is not born hidden.
   */
  private _pruneHiddenShares() {
    if (this._hiddenShares.size === 0) return;
    const active = new Set(
      this._getActiveShares().map(s => shareMaximizeKey(s.moduleId, s.agentPubKeyB64)),
    );
    const kept = [...this._hiddenShares].filter(k => active.has(k));
    if (kept.length !== this._hiddenShares.size) this._hiddenShares = new Set(kept);
  }

  /**
   * End the maximize of a share that ended. Without this a stopped asset
   * or timer share left _maximizedVideo on a key no tile has, and
   * idToLayout hid every tile (review I4). Screen share also clears it
   * from its own store events; this covers every share kind.
   */
  private _pruneMaximizedShare() {
    const id = this._maximizedVideo;
    if (!id || !isShareMaximizeKey(id)) return;
    const active = this._getActiveShares().some(
      s => shareMaximizeKey(s.moduleId, s.agentPubKeyB64) === id,
    );
    if (!active) this._maximizedVideo = undefined;
  }

  private async _stopOwnShare(moduleId: string) {
    if (moduleId === 'screen-share') {
      await this.streamsStore.stopScreenShare();
    } else {
      await this.streamsStore.deactivateModule(moduleId);
    }
  }

  /** The maximized id at the last updated(), to see a speaker change. */
  private _lastLayoutMaximized: string | undefined;

  /** Resonance skin: each toolbar button carries its short name as
   *  `data-label` (drawn under it) and its full tooltip text as
   *  `aria-label` (taken from its tooltip when it has none of its own),
   *  a Lucide icon in place of the classic one, and `data-skin-on` when
   *  it is a toggle that is on. The slot's `data-skin-key` says which
   *  button it is; a button with no slot keeps its full text as label. */
  _applySkinLabels(root: ParentNode | null | undefined = this.shadowRoot) {
    if (this.skin !== 'resonance' || !root) return;
    for (const b of Array.from(root.querySelectorAll<HTMLElement>('.toggles-panel .toggle-btn, .toggles-panel .btn-stop, .skin-sheet .sheet-grid .toggle-btn'))) {
      // An aria-label the template wrote is the source; one this pass
      // wrote is not, so the tooltip (which toggles) is read again.
      const own = b.hasAttribute('data-skin-aria') ? null : b.getAttribute('aria-label');
      const full =
        own ||
        (b.closest('sl-tooltip') as HTMLElement | null)?.getAttribute('content') ||
        b.getAttribute('title') ||
        '';
      if (!full) continue;
      if (!own) {
        b.setAttribute('data-skin-aria', '');
        if (b.getAttribute('aria-label') !== full) b.setAttribute('aria-label', full);
      }
      const key = (b.closest('[data-skin-key]') as HTMLElement | null)?.dataset.skinKey;
      const off = b.classList.contains('btn-off');
      const spec = key ? skinButton(key, off) : undefined;
      const label = spec?.label ?? full;
      if (b.dataset.label !== label) b.dataset.label = label;
      if (!spec) continue;
      if (spec.toggle && !off) b.setAttribute('data-skin-on', '');
      else b.removeAttribute('data-skin-on');
      let holder = b.querySelector(':scope > .skin-icon') as HTMLElement | null;
      if (!holder) {
        holder = document.createElement('span');
        holder.className = 'skin-icon';
        b.insertBefore(holder, b.firstChild);
      }
      if (holder.dataset.icon !== spec.icon) {
        holder.dataset.icon = spec.icon;
        litRender(rzIcon(spec.icon, 22), holder);
      }
    }
  }

  updated(changedProperties: Map<string, unknown>) {
    this._applySkinLabels();
    // Re-apply video srcObjects after maximize/minimize, which destroys video
    // rendering context via the display:contents transition.
    // The speaker view changes the maximized tile with no property of its
    // own changing, so the id in effect is compared too.
    const layoutMaximized = this._layoutMaximized();
    const layoutChanged = layoutMaximized !== this._lastLayoutMaximized;
    this._lastLayoutMaximized = layoutMaximized;
    if (
      changedProperties.has('_maximizedVideo') ||
      changedProperties.has('_hiddenShares') ||
      layoutChanged
    ) {
      setTimeout(() => this._reapplyVideoStreams(), MAXIMIZE_REAPPLY_DELAY_MS);
    }
    this._pruneHiddenShares();
    this._pruneMaximizedShare();
    // The docked panel's width, read by :host's padding and the toolbar.
    this.style.setProperty('--side-panel-width', `${this._sidePanelWidthNow()}px`);
    // The dock keeps the panel's width while closed, so the panel slides
    // out of and into a box of the right size.
    this.style.setProperty('--side-panel-dock-width', `${this._sidePanelPlacement().width}px`);
    // A panel that closed under a drag ends the drag.
    if (!this._showAttachmentsPanel) this._onSidePanelDragEnd();
    this._updateGrid();
    this._ensurePeerVideoStreams();
    this._applyAudioOutput();
    this._requestNewSpeakerLabels();
    this._updateHearthVisible();
  }

  /**
   * Bind every live peer tile's <video> to its MediaStream. The
   * `peer-stream` event sets srcObject once, when the stream first arrives,
   * but a tile can unmount/remount (presence-roster flap on signaling
   * staleness, maximize, layout/module change) and come back with a fresh
   * <video> that never received that one-shot event — a permanently black
   * tile even though the stream is still live. Re-bind here after every
   * render, but only when the element's srcObject doesn't already match, so
   * we never null-and-reassign (which would interrupt active playback).
   */
  private _ensurePeerVideoStreams() {
    // The own tile's <video> is recreated when it moves between the grid
    // and the phone thumbnail (_renderSelfTile).
    bindVideoStream(
      this.shadowRoot?.getElementById('my-own-stream') as HTMLVideoElement | null,
      this.streamsStore.mainStream,
      'ensure'
    );
    for (const [pubkeyB64, conn] of Object.entries(this._openConnections.value)) {
      if (!conn?.connected) continue;
      bindVideoStream(
        this.shadowRoot?.getElementById(
          `video-${pubkeyB64}`
        ) as HTMLVideoElement | null,
        this.streamsStore._peerRecord(pubkeyB64)?.videoStream,
        'ensure',
        this._peerPlayRefused(pubkeyB64, 'ensure')
      );
    }
    // Auto-scroll the live transcription pane to bottom on every
    // update. Cheap: setting scrollTop to scrollHeight is a no-op
    // when content didn't grow. If the user has manually scrolled
    // up to read, this will fight them — acceptable for a debug
    // pane; revisit if it becomes annoying.
    if (this._showTranscriptPane) {
      const pane = this.shadowRoot?.querySelector(
        '.transcription-pane-body',
      ) as HTMLElement | null;
      if (pane) {
        pane.scrollTop = pane.scrollHeight;
        // transcript-view renders in its own update cycle, after this one.
        const view = pane.querySelector('transcript-view') as LitElement | null;
        void view?.updateComplete.then(() => {
          pane.scrollTop = pane.scrollHeight;
        });
      }
    }
  }

  /**
   * Recompute the area-maximizing grid shape (columns/rows) for the simple
   * people grid. Split mode (screen share) and maximized mode keep their own
   * layouts. Setting state only when it changes avoids re-render loops.
   */
  /**
   * Peers that should have a visible tile: the present predicate
   * (ping-fresh OR media-flowing on either carrier), from the store's
   * `_presentPeers`. One authority for tiles, grid counts and chimes —
   * see presence-policy.ts. This also closes the old divergence where a
   * signals-only peer with stale pongs was audible but tile-less
   * (`_visiblePeers` used to test only `conn?.connected`, contradicting
   * its own docblock).
   */
  private _visiblePeers(): AgentPubKeyB64[] {
    return this._presentPeers.value;
  }

  /**
   * The grid's tiles in render order — `orderTiles` (room/tile-order-policy.ts)
   * over the present set, the phantom set, and the anchor-link join times.
   * Until the anchor poll completes, every peer sorts by pubkey.
   */
  private _orderedTiles(): OrderedTile[] {
    const joined = this._agentJoinedAt.value;
    return orderTiles({
      present: this._visiblePeers(),
      phantoms: this.streamsStore.phantomAgents(),
      joinedAt: joined?.status === 'complete' ? joined.value : {},
    });
  }

  /**
   * Tiles occupying grid slots right now — the gridTileCount authority
   * (layout.ts) over this element's live inputs. Every site that needs
   * the count (_updateGrid, idToLayout, the CSS-var n) calls this;
   * hand-rolling the sum again is pinned red by
   * __tests__/view-count-authorities.test.ts.
   */
  private _tileCount(): number {
    return gridTileCount({
      // Peers in the video-off strip take no grid slot.
      visiblePeerCount: this._gridPeers().length,
      phantomCount: this.streamsStore.phantomAgents().length,
      selfInGrid: this._selfPlacement() === 'grid',
    });
  }

  /** Where the own tile goes: the selfTilePlacement authority (layout.ts)
   *  over this element's live inputs. */
  _selfPlacement() {
    // Grid peers only: peers in the video-off strip are not a tile the own
    // thumbnail could float over, so with every peer in the strip the own
    // tile takes the grid (review I1). No recursion: the partition reads
    // the self view choice, not this placement.
    const peers = this._gridPeers().length;
    const phantoms = this.streamsStore.phantomAgents().length;
    const shares = this._getVisibleShares().length;
    const layout = this._layoutMaximizedDecision();
    return selfTilePlacement({
      // Our tile in the video-off strip is not a tile here.
      selfView: this._ownInStrip() ? 'hidden' : this._selfView,
      otherTileCount: peers + phantoms + shares,
      // The speaker (or the compact frame's tile) fills the room; the own
      // tile then floats as a thumbnail, unless it is that tile.
      speakerViewActive:
        layout.id !== undefined && layout.source !== 'hand' && layout.id !== OWN_TILE_ID,
      ownIsFrameTile: this.compact && layout.id === OWN_TILE_ID,
    });
  }

  private _updateGrid() {
    // Every layout (grid, split, a maximized tile) ends above the toolbar.
    const measuredReserve = this._updateToolbarReserve();
    if (this._layoutMaximized() || this._getVisibleShares().length > 0) {
      this._setGrid(0, 0);
      if (this._fillTiles) this._fillTiles = false;
      return;
    }
    const container = this.shadowRoot?.querySelector(
      '.videos-container'
    ) as HTMLElement | null;
    if (!container) return;
    // Measure only to derive the container's aspect ratio (W/H), which is all
    // the column choice needs. We do NOT use these as pixel sizes — inside the
    // nested iframe the absolute values don't reliably match the visible pane,
    // so CSS sizes the tiles in container-query units against the real box.
    const doc = document.documentElement;
    const W = Math.max(0, doc.clientWidth - this._sidePanelWidthNow());
    const headerHeight = Math.max(
      0,
      container.getBoundingClientRect().top + window.scrollY
    );
    const reserve =
      (measuredReserve ?? GRID_TOOLBAR_RESERVE) +
      (this._stripShown() ? VIDEO_OFF_STRIP_HEIGHT : 0);
    const H = Math.max(0, doc.clientHeight - headerHeight - reserve);

    // Count tiles actually laid out — the one rule is gridTileCount
    // (layout.ts); idToLayout and the CSS-var n read the same authority.
    const n = this._tileCount();

    const fill = decideTileFill({
      circle: this._circleView,
      tileCount: n,
      selfInGrid: this._selfPlacement() === 'grid',
      roomWidth: W,
      roomHeight: H,
    });
    if (fill.fill !== this._fillTiles) this._fillTiles = fill.fill;
    if (fill.fill) {
      // CSS gives each tile 1/cols of the width and 1/rows of the height
      // (.fill-tiles).
      this._setGrid(fill.cols, fill.rows);
      return;
    }

    // A lone tile keeps the existing fill-the-viewport behavior (.single),
    // which sets an explicit height; pinning width too would break it.
    if (n <= 1) {
      this._setGrid(0, 0);
      return;
    }

    // Circle tiles are 1:1, rectangle tiles are 16:9 — this changes which
    // column count maximizes area, so it must feed the computation.
    if (this._phone) {
      const shape = phoneGridShape(n);
      this._setGrid(shape.cols, shape.rows);
      return;
    }

    const aspect = this._circleView ? 1 : 16 / 9;
    const cols = bestColumns(W, H, n, aspect);
    this._setGrid(cols, Math.ceil(n / cols));
  }

  private _toolbarReservePx: number | undefined;

  /** Whether a grid tile is drawn as a circle: circle view, unless the
   *  tiles fill the room (decideTileFill), where every grid tile is a
   *  rectangle. The own thumbnail keeps the view's shape. */
  private _tileIsCircle(inGrid = true): boolean {
    // The compact frame never fills (its tile is maximized), so a _fillTiles
    // left from the full view must not draw one rectangle frame before
    // _updateGrid clears it (review M4).
    return this._circleView && !(inGrid && this._fillTiles && !this.compact);
  }

  /** Writes `--toolbar-reserve` on the host from the toolbar's measured
   *  top (toolbarReserve, layout.ts), only when it changed, and returns it.
   *  A style write, not reactive state, so it cannot loop renders. */
  private _updateToolbarReserve(): number | undefined {
    const bar = this.shadowRoot?.querySelector('.toggles-panel') as HTMLElement | null;
    // A toolbar that is not laid out (display: none) has no height.
    const rect = bar?.getBoundingClientRect();
    const reserve = toolbarReserve(
      document.documentElement.clientHeight,
      rect && rect.height > 0 ? rect.top : undefined,
    );
    if (reserve !== this._toolbarReservePx) {
      this._toolbarReservePx = reserve;
      if (reserve === undefined) this.style.removeProperty('--toolbar-reserve');
      else this.style.setProperty('--toolbar-reserve', `${reserve}px`);
    }
    return reserve;
  }

  // Update grid shape state, only writing when changed to avoid re-render loops.
  private _setGrid(cols: number, rows: number) {
    if (cols !== this._gridCols) this._gridCols = cols;
    if (rows !== this._gridRows) this._gridRows = rows;
  }

  private _reapplyVideoStreams() {
    // Forced null-then-reassign to recover from the display:contents
    // transition — the 'restore' mode of the one bind implementation.
    const restoreVideo = (
      el: HTMLVideoElement | null,
      stream: MediaStream | undefined | null,
      onPlayRefused?: (error: unknown) => void
    ) => bindVideoStream(el, stream, 'restore', onPlayRefused);

    // Own screen share
    restoreVideo(
      this.shadowRoot?.getElementById(MY_OWN_SCREEN_VIDEO_ID) as HTMLVideoElement | null,
      this.streamsStore.screenShareStream,
    );

    // Own camera
    restoreVideo(
      this.shadowRoot?.getElementById('my-own-stream') as HTMLVideoElement | null,
      this.streamsStore.mainStream,
    );

    // Peer screen shares
    for (const [pubkeyB64] of Object.entries(this._screenShareConnectionsIncoming.value)) {
      restoreVideo(
        this.shadowRoot?.getElementById(peerScreenVideoId(pubkeyB64)) as HTMLVideoElement | null,
        this.streamsStore._peerRecord(pubkeyB64)?.screenShareStream,
      );
    }

    // Peer video streams
    for (const [pubkeyB64] of Object.entries(this._openConnections.value)) {
      restoreVideo(
        this.shadowRoot?.getElementById(`video-${pubkeyB64}`) as HTMLVideoElement | null,
        this.streamsStore._peerRecord(pubkeyB64)?.videoStream,
        this._peerPlayRefused(pubkeyB64, 'restore'),
      );
    }
  }

  /**
   * The log line for a refused `play()` on a peer's <video>, which plays
   * that peer's WebRTC audio: without it a refusal is silence with no
   * trace in an export (macOS audio-drop handoff, 2026-12-23). The error
   * name and message are the browser's; no person is named.
   */
  _peerPlayRefused(peer: string, site: 'peer-stream' | 'ensure' | 'restore') {
    return (error: unknown) => {
      const name = (error as { name?: unknown })?.name;
      const message = String((error as { message?: unknown })?.message ?? error).slice(0, 160);
      this.streamsStore.logger.logCustomMessage(
        `VideoPlayRefused peer=${peer} site=${site} name=${typeof name === 'string' ? name : '-'} message=${message}`
      );
    };
  }

  /**
   * The state of a peer's tile <video> for the stats record
   * (`PeerStatsRecord.playback`), or null when no element is mounted.
   * Registered with the store in firstUpdated, cleared in
   * disconnectedCallback.
   */
  _peerPlaybackState = (peer: string): PeerPlaybackState | null => {
    const el = this.shadowRoot?.getElementById(`video-${peer}`) as HTMLVideoElement | null;
    if (!el) return null;
    return {
      paused: el.paused,
      readyState: el.readyState,
      hasSource: !!el.srcObject,
    };
  };

  _onResizeStart = (e: MouseEvent | TouchEvent) => {
    e.preventDefault();
    // Re-entry guard (review F3): a second start while a drag is live —
    // e.g. a second finger's touchstart — would otherwise overwrite
    // `_releaseResizeListeners` and orphan the first drag's four
    // document-level listeners permanently, the exact shape this fix
    // family removes. Release the previous set first.
    this._releaseResizeListeners?.();
    this._isResizing = true;

    const onMove = (e: MouseEvent | TouchEvent) => {
      if (!this._isResizing) return;
      const container = this.shadowRoot?.querySelector(
        '.videos-container'
      ) as HTMLElement;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      // The direction CSS chose (a window rule), not the box's own shape:
      // with the side panel docked the two can differ.
      const isHorizontal = getComputedStyle(container).flexDirection !== 'column';
      const clientX =
        e instanceof MouseEvent ? e.clientX : e.touches[0].clientX;
      const clientY =
        e instanceof MouseEvent ? e.clientY : e.touches[0].clientY;

      if (isHorizontal) {
        this._splitRatio = ((clientX - rect.left) / rect.width) * 100;
      } else {
        // column: screen shares on top, people on bottom
        this._splitRatio = ((clientY - rect.top) / rect.height) * 100;
      }

      this._splitRatio = Math.max(5, Math.min(95, this._splitRatio));
    };

    const onEnd = () => {
      this._isResizing = false;
      this._releaseResizeListeners?.();
    };

    // Retained on the instance so disconnectedCallback can release the
    // four document-level listeners when the element is torn down
    // mid-drag — the happy-path onEnd was the only removal before
    // (leak #1's shape; Round 3 item 4b(2)).
    this._releaseResizeListeners = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onEnd);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      this._releaseResizeListeners = undefined;
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);
    document.addEventListener('touchmove', onMove);
    document.addEventListener('touchend', onEnd);
  };

  /** Set while a split-ratio drag is live; releasing removes the four
   *  document-level drag listeners exactly once. */
  _releaseResizeListeners: (() => void) | undefined;

  disconnectedCallback(): void {
    // The ping interval is owned by StreamsStore (cleared in disconnect()
    // below); room-view's own never-assigned handle and its no-op
    // clearInterval are gone (PR #4 F7).
    window.removeEventListener('resize', this._onWindowResize);
    this._phoneQuery?.removeEventListener('change', this._onPhoneQueryChange);
    this._phoneQuery = undefined;
    document.removeEventListener('keydown', this.keyDownListener);
    // A teardown mid-drag must not leave the four document-level drag
    // listeners attached (item 4b(2)).
    this._releaseResizeListeners?.();
    if (this._unsubscribe) this._unsubscribe();
    this._transcriptionErrorUnsub?.();
    this._transcriptionErrorUnsub = null;
    this._releasePanelDrag();
    this._releaseSelfThumbDrag();
    this._releaseHearthUnread();
    if (this._hearthShown) {
      this._hearthShown = false;
      this.hearth?.setVisible(false);
    }
    this.removeEventListener('click', this.sideClickListener);
    // Before the disconnect: setSpeakerTracking is a no-op after it.
    this.streamsStore.setSpeakerTracking('speaker-view', false);
    this.streamsStore.setSpeakerTracking('minimized', false);
    this.streamsStore.setPlaybackProbe(null);
    this.streamsStore.disconnect('room-view-disconnectedCallback');
    // The super call is what runs hostDisconnected on the reactive
    // controllers — without it every StoreSubscriber on this element
    // outlives the element.
    super.disconnectedCallback();
  }

  idToLayout(id: string, isShared: boolean = false) {
    const maximized = this._layoutMaximized();
    if (id === maximized) return 'maximized';
    if (maximized) return 'hidden';
    // Hidden shares take no room, so they do not count.
    const activeShareCount = this._getVisibleShares().length;
    const hasShared = activeShareCount > 0;

    // Phantom tiles (reported-by-others but not connected to us) render
    // alongside active tiles in the same grid and must be counted toward
    // layout sizing — gridTileCount includes them. Same authority as
    // _updateGrid and the CSS-var n (PR #4 F7 was these sums drifting).
    const videoOnlyCount = this._tileCount();
    const totalCount = videoOnlyCount + activeShareCount;

    // In split mode, size items based on their panel's count
    const num = isShared
      ? activeShareCount
      : hasShared
        ? videoOnlyCount
        : totalCount;

    if (num === 1) {
      return 'single';
    }
    if (num <= 2) {
      return 'double';
    }
    if (num === 3) {
      return 'triplett';
    }
    if (num <= 4) {
      return 'quartett';
    }
    if (num <= 6) {
      return 'sextett';
    }
    if (num <= 8) {
      return 'octett';
    }
    return 'unlimited';
  }

  roomName() {
    if (this.roomStore.client.roleName === 'presence') return msg('Main Room');
    if (this._roomInfo) return this._roomInfo.name;
    return '[unknown]';
  }

  /**
   * Drags the transcript pane by its title bar (2026-11-20). Positions are viewport coordinates, kept on screen by
   * `clampPanelPosition`. The document listeners live only for the drag;
   * `_releasePanelDrag` removes them, also on teardown mid-drag.
   */
  _startPanelDrag(e: PointerEvent) {
    if ((e.target as HTMLElement).closest?.('button')) return;
    e.preventDefault();
    this._releasePanelDrag();
    const panel = (e.currentTarget as HTMLElement).parentElement as HTMLElement;
    const rect = panel.getBoundingClientRect();
    const start = this._transcriptPanePos ?? { x: rect.left, y: rect.top };
    const pointerStart = { x: e.clientX, y: e.clientY };
    const move = (ev: PointerEvent) => {
      const pos = clampPanelPosition(
        dragPosition(start, pointerStart, { x: ev.clientX, y: ev.clientY }),
        { w: rect.width, h: rect.height },
        { w: window.innerWidth, h: window.innerHeight },
      );
      this._transcriptPanePos = pos;
    };
    const up = () => this._releasePanelDrag();
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    this._releasePanelDrag = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      this._releasePanelDrag = () => {};
    };
  }


  /** The thumbnail's last measured size, for keeping it on screen. */
  _selfThumbSize = { w: 200, h: 200 };

  /** Drags the self-view thumbnail (`startTileDrag`). The position is kept
   *  on the device and clamped on screen at every render. */
  _startSelfThumbDrag(e: PointerEvent) {
    this._releaseSelfThumbDrag();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this._selfThumbSize = { w: rect.width, h: rect.height };
    this._releaseSelfThumbDrag = startTileDrag(e, {
      onMove: (pos) => {
        this._selfThumbPos = pos;
      },
      onDrop: () => writeLocalStorage('presence:selfThumbnailPos', this._selfThumbPos),
    });
  }

  /**
   * The Hearth's toolbar button: opens the side panel on the Hearth tab (a
   * second click closes it) and shows the unread count, colored while one
   * of the unread messages mentions us. Renders only while the room has a
   * Hearth.
   */
  _renderHearthToolbarButton() {
    const hearth = this.hearth;
    if (!hearth) return nothing;
    const { count, mentioned } = this._hearthUnread;
    const open = this._showAttachmentsPanel && this._effectivePanelMode() === 'hearth';
    const toggle = (e: Event) => {
      e.stopPropagation();
      if (open) {
        this._showAttachmentsPanel = false;
      } else {
        this._panelMode = 'hearth';
        this._showAttachmentsPanel = true;
        // On a phone an open sheet would cover the panel this opens.
        this._closeMoreSheet();
      }
    };
    return html`
      <sl-tooltip content=${msg('Hearth')} hoist>
        <div
          class="toggle-btn hearth-button ${open ? '' : 'btn-off'}"
          tabindex="0"
          role="button"
          aria-label=${count > 0 ? `${msg('Hearth')}, ${count} ${msg('unread')}` : msg('Hearth')}
          @click=${toggle}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') toggle(e);
          }}
        >
          <sl-icon
            class="toggle-btn-icon ${open ? '' : 'btn-icon-off'}"
            .src=${wrapPathInSvg(mdiForumOutline)}
          ></sl-icon>
          ${count > 0
            ? html`<div class="hearth-unread ${mentioned ? 'mentioned' : ''}">${count}</div>`
            : html``}
        </div>
      </sl-tooltip>
    `;
  }

  /** Where the panel goes in this window (`placeSidePanel`, the authority). */
  _sidePanelPlacement() {
    // The Resonance skin's panel is the design's 360px.
    const wanted = this.skin === 'resonance' ? RESONANCE_SIDE_PANEL_WIDTH : this._sidePanelWidth;
    return placeSidePanel(wanted, document.documentElement.clientWidth);
  }

  /** The width the room gives the panel now: 0 while it is closed and while
   *  it lies over the room (a narrow window), else the docked width. */
  _sidePanelWidthNow(): number {
    if (!this._showAttachmentsPanel) return 0;
    const placement = this._sidePanelPlacement();
    return placement.mode === 'docked' ? placement.width : 0;
  }

  /** The panel's resize bar. The pointer is captured, so the moves and the
   *  release come to the bar itself and no document listener is held. */
  private _onSidePanelDragStart(e: PointerEvent) {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this._sidePanelDragging = true;
    // No slide while the bar is dragged: the room follows the pointer.
    this.toggleAttribute('side-panel-dragging', true);
  }

  private _onSidePanelDragMove(e: PointerEvent) {
    if (!this._sidePanelDragging) return;
    const right = this.getBoundingClientRect().right;
    this._sidePanelWidth = placeSidePanel(
      right - e.clientX,
      document.documentElement.clientWidth
    ).width;
  }

  private _onSidePanelDragEnd() {
    if (!this._sidePanelDragging) return;
    this._sidePanelDragging = false;
    this.toggleAttribute('side-panel-dragging', false);
    try {
      window.localStorage.setItem(SIDE_PANEL_WIDTH_KEY, String(this._sidePanelWidth));
    } catch {
      /* the width then lasts for this visit only */
    }
  }

  /** The Hearth tab's content. Its settings open from the tab's gear; the
   *  Moss off switch is one of them. */
  _renderHearthPanel() {
    if (!this.hearth) return html``;
    return html`
      <hearth-panel
        class="hearth-panel"
        .hearth=${this.hearth}
        .saveFile=${this.saveFile}
        .openExternal=${this.openExternal}
        .settingsOpen=${this._hearthSettingsOpen}
        .skin=${this.skin === 'resonance' ? 'resonance' : undefined}
        .sendIcon=${this.skin === 'resonance' ? rzIcon('send', 20) : undefined}
        .attachIcon=${this.skin === 'resonance' ? rzIcon('plus', 20) : undefined}
        @hearth-show-image=${(e: CustomEvent<{ dataUrl: string }>) => {
          this._hearthImage = e.detail.dataUrl;
        }}
      >
        ${this._host.kind === 'moss'
          ? html`<button
              slot="settings"
              class="hearth-off"
              ?disabled=${this._hearthTurnedOff}
              @click=${() => {
                setHearthEnabledInMoss(window.localStorage, false);
                this._hearthTurnedOff = true;
              }}
            >
              ${this._hearthTurnedOff
                ? msg('Applies the next time you join a room.')
                : msg('Turn off the room Hearth')}
            </button>`
          : ''}
      </hearth-panel>
    `;
  }

  /** A Hearth image, large, over the whole room. The close button, a click
   *  anywhere or Escape closes it (`closeClosables`). */
  _renderHearthImage() {
    if (!this._hearthImage) return html``;
    const close = () => {
      this._hearthImage = undefined;
    };
    return html`
      <div class="hearth-image-view" role="dialog" aria-modal="true" aria-label=${msg('Image')} @click=${close}>
        <div class="hearth-image-frame">
          <img src=${this._hearthImage} alt=${msg('Image in the message')} />
          <button class="hearth-image-close" title=${msg('Close')} aria-label=${msg('Close')}>
            <sl-icon .src=${wrapPathInSvg(mdiClose)}></sl-icon>
          </button>
        </div>
      </div>
    `;
  }

  /** The Moss switch in the call settings menu (the stand-alone app always
   *  has the Hearth). It is read when a room is joined, not now. */
  _renderHearthSwitch() {
    const on = hearthEnabled('moss', window.localStorage).enabled;
    const flip = () => {
      setHearthEnabledInMoss(window.localStorage, !on);
      this.requestUpdate();
    };
    return html`
      <div class="input-source-title" style="margin-top: 6px;">${msg('Room Hearth')}</div>
      <div
        class="audio-source column hearth-switch"
        tabindex="0"
        role="switch"
        aria-checked=${on ? 'true' : 'false'}
        @click=${flip}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          flip();
        }}
      >
        <div class="row">
          <div style="${on ? '' : 'color: transparent'}">&#10003;&nbsp;</div>
          <div>${msg('Room Hearth')}</div>
        </div>
        <div class="hearth-switch-note">${msg('Applies the next time you join a room.')}</div>
      </div>
    `;
  }

  /**
   * The connection button (2026-11-21), in the bottom toolbar before the
   * settings gear. Like the other toolbar buttons, its click toggles the
   * thing it names ("Show stats per person") and it is lit while that is
   * on; its chevron opens the menu with the carrier, video quality and
   * logging. The menu stops its own clicks, so it stays open while its
   * controls are used; an outside click or Escape closes it
   * (closeClosables). A dot on the button shows a log request in flight
   * (amber) or logs ready to download (green), which the closed menu
   * would otherwise hide.
   */
  _renderConnectionButton() {
    const on = this._showConnectionDetails;
    const toggleStats = () => {
      this._showConnectionDetails = !this._showConnectionDetails;
    };
    const toggleMenu = (e: Event) => {
      e.stopPropagation();
      this._toggleToolbarMenu('connection');
    };
    const pending = Object.keys(this._pendingDiagnosticRequests?.value ?? {}).length;
    const received = Object.keys(this._receivedDiagnosticLogs?.value ?? {}).length;
    const logsDot = pending > 0 ? 'pending' : received > 0 ? 'ready' : null;
    return html`
      <sl-tooltip content=${on ? 'Hide stats per person' : 'Show stats per person'} hoist>
        <div
          class="toggle-btn connection-button ${on ? '' : 'btn-off'}"
          tabindex="0"
          @click=${toggleStats}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') toggleStats();
          }}
        >
          <sl-icon
            class="toggle-btn-icon ${on ? '' : 'btn-icon-off'}"
            .src=${wrapPathInSvg(mdiChartBar)}
          ></sl-icon>
          ${logsDot
            ? html`<div
                class="logs-status-dot ${logsDot}"
                title=${logsDot === 'pending' ? 'requesting logs' : 'logs ready to download'}
              ></div>`
            : html``}
          <div
            class="toggle-sub-btn column center-content"
            tabindex="0"
            title="Connection"
            @click=${toggleMenu}
            @keypress=${(e: KeyboardEvent) => {
              if (e.key === 'Enter') toggleMenu(e);
            }}
          >
            <sl-icon class="sub-btn-icon" .src=${wrapPathInSvg(mdiChevronUp)}></sl-icon>
          </div>
          ${this._showConnectionMenu ? this._renderConnectionMenu() : html``}
        </div>
      </sl-tooltip>
    `;
  }

  _renderConnectionMenu() {
    return html`
      <div
        class="column audio-input-sources connection-menu secondary-font"
        @click=${(e: Event) => e.stopPropagation()}
        @keypress=${(e: KeyboardEvent) => e.stopPropagation()}
        @mouseover=${(e: Event) => e.stopPropagation()}
      >
        <div class="cp-body">
          <div class="cp-section">Carrier</div>
          ${this._renderCarrierSelector()}

          <div class="cp-section">Video</div>
          ${this._renderReceiveVideoRow()}
          ${this._renderFilmstripRateControls()}

          <div class="cp-section">Logging</div>
          ${this._renderDiagnosticLogsButton()}
          <div class="cp-row">
            <button
              class="cp-button"
              @click=${(e: Event) => {
                e.stopPropagation();
                this.openCustomEventLogDialog();
              }}
            >Log a custom event</button>
          </div>
        </div>
      </div>
    `;
  }

  /** The receive-video switch (`StreamsStore.setReceiveVideo`). */
  private _renderReceiveVideoRow() {
    const on = this._localIntent.value.receiveVideo;
    return html`
      <label
        class="cp-row receive-video-row"
        title="Off asks everyone to stop sending you camera video, which saves incoming bandwidth. Audio and screen shares continue."
      >
        <span class="cp-label">Receive</span>
        <input
          type="checkbox"
          .checked=${on}
          @change=${(e: Event) => {
            void this.streamsStore.setReceiveVideo((e.target as HTMLInputElement).checked);
          }}
        />
        video from others
      </label>
    `;
  }

  /** In the connection details: this peer asked to be sent no video. */
  private _renderNoVideoMarker(pubkeyB64: AgentPubKeyB64) {
    if (this.streamsStore.peerReceivesVideo(pubkeyB64)) return html``;
    return html`
      <sl-tooltip
        hoist
        class="tooltip-filled"
        placement="top"
        content="Not receiving video: this person turned off incoming video"
      >
        <sl-icon
          class="no-video-marker"
          style="color: #e7a008; height: 24px; width: 24px;"
          .src=${wrapPathInSvg(mdiVideoOff)}
        ></sl-icon>
      </sl-tooltip>
    `;
  }

  /**
   * The diagnostic-logs button (in the connection menu since 2026-11-21;
   * it left the toolbar 2026-11-20): request every peer's logs, wait, then download the
   * merged file. Its label states which of those it will do.
   */
  private _renderDiagnosticLogsButton() {
    const received = this._receivedDiagnosticLogs?.value ?? {};
    const pending = this._pendingDiagnosticRequests?.value ?? {};
    const failed = this._failedDiagnosticRequests?.value ?? {};
    const receivedCount = Object.keys(received).length;
    const pendingCount = Object.keys(pending).length;
    const failedKeys = Object.keys(failed);
    const declinedCount = Object.keys(this._declinedDiagnosticRequests?.value ?? {}).length;
    const plural = (n: number) => `${n} peer${n === 1 ? '' : 's'}`;
    // A peer that refused (it does not share diagnostics) is not a
    // failure: retrying will not change its answer.
    const notShared = declinedCount > 0 ? `, ${declinedCount} not shared` : '';
    const label =
      pendingCount > 0
        ? `Requesting logs from ${plural(pendingCount)}…`
        : receivedCount > 0
          ? `Download logs (${plural(receivedCount)} + local${notShared})`
          : failedKeys.length > 0
            ? 'Request logs again'
            : declinedCount > 0
              ? `Logs not shared (${plural(declinedCount)})`
              : 'Request logs from everyone';
    const color =
      pendingCount > 0 ? '#e7a008' : receivedCount > 0 ? '#7adc7a' : failedKeys.length > 0 ? '#e07070' : '';
    return html`
      <div class="cp-row">
        <button
          class="cp-button"
          style=${color ? `border-color: ${color}; color: ${color};` : ''}
          @click=${(e: Event) => {
            e.stopPropagation();
            if (pendingCount > 0) return;
            if (receivedCount > 0) {
              // Results consumed once saved: reset the button to requestable.
              saveJsonFile(
                this._host,
                `Presence_merged_${__APP_VERSION__}_${formattedDate()}.json`,
                JSON.stringify(this.streamsStore.exportMergedLogsAll(), undefined, 2)
              ).then(
                () => this.streamsStore.clearReceivedDiagnostics(),
                () => {}
              );
            } else if (this._logSpanMs > 0) {
              this.streamsStore.requestRoomLogs(this._logSpanMs);
            } else {
              // The default window: the plain request every build answers.
              this.streamsStore.requestDiagnosticLogs();
            }
          }}
        >${label}</button>
      </div>
      <div class="cp-row">
        <select
          class="log-span cp-select"
          title="How far back the request reaches, in this room's logs"
          ?disabled=${pendingCount > 0 || receivedCount > 0}
          @click=${(e: Event) => e.stopPropagation()}
          @change=${(e: Event) => {
            this._logSpanMs = Number((e.target as HTMLSelectElement).value);
          }}
        >
          ${LOG_SPAN_OPTIONS.map(
            o => html`<option value=${String(o.ms)} ?selected=${o.ms === this._logSpanMs}>${o.label}</option>`,
          )}
        </select>
      </div>
      ${failedKeys.length > 0
        ? html`<div class="cp-row cp-value"
            >${plural(failedKeys.length)} did not answer: ${failedKeys.map(k => k.slice(0, 8)).join(', ')}</div
          >`
        : html``}
    `;
  }

  /**
   * 2-way carrier selector. Since Phase 3 deleted SimplePeer there is one
   * WebRTC implementation, so the choice is the honest pair: WebRTC on,
   * or signals-only.
   */
  /**
   * Filmstrip quality (spec 2026-11-19, D4): Auto, the default, adapts fps
   * and size to the link within the two maximums; Fixed pins both. The
   * one-in-flight cap applies in both modes.
   */
  private _renderFilmstripRateControls() {
    const mode = filmstripController.getRateMode();
    const sending = filmstripController.getSendingRate();
    const label = (text: string) => html`<span class="cp-label">${text}</span>`;
    const select = (
      title: string,
      value: number | string,
      options: readonly (number | string)[],
      onChange: (v: string) => void,
    ) => html`
      <select
        class="cp-select"
        title=${title}
        .value=${String(value)}
        @change=${(e: Event) => {
          onChange((e.target as HTMLSelectElement).value);
          this.requestUpdate();
        }}
      >
        ${options.map(
          v => html`<option value=${v} ?selected=${String(v) === String(value)}>${v}</option>`
        )}
      </select>
    `;
    const modeSelect = select(
      'Filmstrip quality: Auto adapts to the link, Fixed uses the values you pick',
      mode.mode,
      ['auto', 'fixed'],
      v => {
        if (v === mode.mode) return;
        filmstripController.setRateMode(
          v === 'fixed'
            ? {
                mode: 'fixed',
                fps: sending.fps as FilmstripFps,
                side: sending.side as FilmstripCaptureSize,
              }
            : { mode: 'auto', maxFps: 15, maxSide: 384 },
        );
      },
    );
    if (mode.mode === 'auto') {
      return html`
        <div class="cp-row">${label('Quality')} ${modeSelect}</div>
        <div class="cp-row">
          ${label('Max')}
          ${select('Most frames per second Auto may send', mode.maxFps, FILMSTRIP_FPS_OPTIONS, v =>
            filmstripController.setRateMode({
              mode: 'auto',
              maxFps: Number(v) as FilmstripFps,
              maxSide: mode.maxSide,
            }),
          )}
          fps
          ${select('Largest capture size Auto may send', mode.maxSide, FILMSTRIP_AUTO_SIDES, v =>
            filmstripController.setRateMode({
              mode: 'auto',
              maxFps: mode.maxFps,
              maxSide: Number(v) as FilmstripCaptureSize,
            }),
          )}
          px
        </div>
      `;
    }
    return html`
      <div class="cp-row">${label('Quality')} ${modeSelect}</div>
      <div class="cp-row">
        ${label('Fixed')}
        ${select('Frames per second (sender)', mode.fps, FILMSTRIP_FPS_OPTIONS, v =>
          filmstripController.setRateMode({
            mode: 'fixed',
            fps: Number(v) as FilmstripFps,
            side: mode.side,
          }),
        )}
        fps
        ${select('Capture size in px (sender)', mode.side, FILMSTRIP_CAPTURE_SIZES, v =>
          filmstripController.setRateMode({
            mode: 'fixed',
            fps: mode.fps,
            side: Number(v) as FilmstripCaptureSize,
          }),
        )}
        px
      </div>
    `;
  }

  private _renderCarrierSelector() {
    const mode = this.streamsStore.carrierMode();
    const options: Array<{
      value: 'webrtc' | 'signals';
      label: string;
      color: string;
      title: string;
    }> = [
      {
        value: 'webrtc',
        label: 'WebRTC',
        color: '#7adc7a',
        title: 'WebRTC media connections (default)',
      },
      {
        value: 'signals',
        label: 'Signals',
        color: '#e7a008',
        title: 'No WebRTC — audio (Opus) and low-bandwidth video (JPEG filmstrip) flow via Holochain remote signals',
      },
    ];
    return html`
      <div class="cp-row">
        ${options.map(opt => {
          const active = mode === opt.value;
          return html`
            <button
              class="secondary-font"
              title=${opt.title}
              style="
                cursor: pointer;
                padding: 3px 10px;
                border-radius: 4px;
                border: 1px solid ${active ? opt.color : 'rgba(255,255,255,0.3)'};
                background: ${active ? `${opt.color}22` : 'transparent'};
                color: ${active ? opt.color : '#e4e8ff'};
                font-weight: ${active ? 600 : 400};
              "
              @click=${async (e: Event) => {
                e.stopPropagation();
                if (active) return;
                await this.streamsStore.setCarrierMode(opt.value);
                this.requestUpdate();
              }}
            >${opt.label}</button>
          `;
        })}
      </div>
    `;
  }

  /** The people/attachments button's click. Under the skin it is the
   *  toolbar's People button, so it opens the People tab, as the Thread
   *  button opens Thread. Classic keeps its mode (the tab strip changes it). */
  _openAttachmentsButtonPanel() {
    if (this.skin === 'resonance') this._panelMode = 'people';
    this._showAttachmentsPanel = true;
  }

  renderAttachmentButton(where: 'room' | 'room-split' | 'panel' = 'room') {
    const numAttachments =
      this.assetStoreContent && this.assetStoreContent.status === 'complete'
        ? this.assetStoreContent.value.linkedFrom.length
        : undefined;
    const numPeople = this._peopleGroups().present.length;
    return html`
      <div
        tabindex="0"
        class="attachments-btn ${where} row center-content"
        @click=${(e: MouseEvent) => {
          this._openAttachmentsButtonPanel();
          e.stopPropagation();
        }}
        @keypress=${(e: KeyboardEvent) => {
          if (e.key === 'Enter' || e.key === ' ') {
            this._openAttachmentsButtonPanel();
          }
        }}
      >
        ${this._host.assets
          ? html`<div
                class="attachment-count"
                style="margin-bottom: -2px; margin-left: 2px;"
              >
                ${numAttachments || numAttachments === 0 ? numAttachments : ''}
              </div>
              <sl-icon
                .src=${wrapPathInSvg(mdiPaperclip)}
                style="transform: rotate(5deg); margin-left: -2px;"
              ></sl-icon>`
          : ''}
        <div class="people-count" style="margin-bottom: -2px; margin-left: 2px;">${numPeople}</div>
        <sl-icon
          .src=${wrapPathInSvg(mdiAccount)}
          style="transform: rotate(3deg); margin-left: -2px;"
        ></sl-icon>
      </div>
    `;
  }

  renderAttachments() {
    if (!this.assetStoreContent) return html`loading...`;
    switch (this.assetStoreContent.status) {
      case 'pending':
        return html`loading...`;
      case 'error':
        console.error(
          'Failed to load attachments: ',
          this.assetStoreContent.error
        );
        return html`Failed to load attachments: ${this.assetStoreContent.error}`;
      case 'complete': {
        return html`
          <div class="column attachments-list">
            ${repeat(
              this.assetStoreContent.value.linkedFrom.sort(
                (walRelationAndTags_a, walRelationAndTags_b) =>
                  walRelationAndTags_a.createdAt -
                  walRelationAndTags_b.createdAt
              ),
              walRelationAndTags =>
                encodeHashToBase64(walRelationAndTags.relationHash),
              walRelationAndTags => html`
                <attachment-element
                  style="margin-bottom: 8px;"
                  .walRelationAndTags=${walRelationAndTags}
                ></attachment-element>
              `
            )}
          </div>
        `;
      }
      default:
        return html`unkown territory...`;
    }
  }

  /**
   * The people tab: present people, then known agents who are not
   * present, then blocked agents. The groups are `groupPeople` and the row
   * line is `describePresentPerson` (`room/people-list-policy.ts`).
   */
  /** The people tab's groups; the panel button counts the first. */
  _peopleGroups() {
    return groupPeople({
      self: this.streamsStore.myPubKeyB64,
      known: Object.keys(this._knownAgents.value),
      present: this._presentPeers.value,
      blocked: this._blockedAgents.value,
    });
  }

  renderConnectionStatuses() {
    const groups = this._peopleGroups();
    const self = this.streamsStore.myPubKeyB64;
    const row = (pubkey: AgentPubKeyB64, present: boolean, statusLine: string) => html`
      <agent-connection-status
        .agentPubKey=${decodeHashFromBase64(pubkey)}
        .present=${present}
        .badges=${present ? this.streamsStore.personBadgesFor(pubkey) : []}
        .isSelf=${pubkey === self}
        .statusLine=${statusLine}
        .appVersion=${pubkey === self
          ? __APP_VERSION__
          : this._knownAgents.value[pubkey]?.appVersion}
      ></agent-connection-status>
    `;
    const group = (
      cls: string,
      title: string,
      keys: AgentPubKeyB64[],
      render: (pubkey: AgentPubKeyB64) => unknown
    ) =>
      keys.length === 0
        ? html``
        : html`
            <div class="column people-group ${cls}" style="width: 100%;">
              <div class="column" style="align-items: flex-end; align-self: flex-start;">
                <div class="connectivity-title">${title}</div>
                <hr class="divider" />
              </div>
              ${repeat(keys, pubkey => pubkey, render)}
            </div>
          `;
    return html`
      <div
        class="column people-tab"
        style="padding: 0 10px; box-sizing: border-box; width: 100%; align-items: stretch; margin-top: 10px; flex: 1 1 auto; min-height: 0; overflow-y: auto;"
      >
        ${group('present', msg('In the room'), groups.present, pubkey =>
          row(
            pubkey,
            true,
            pubkey === self
              ? msg('You')
              : describePresentPerson({
              carrier: carrierFor(this._openConnections.value[pubkey]).carrier,
              tile: this.streamsStore.peerTileFor(pubkey),
            })
          )
        )}
        ${groups.present.length === 1
          ? html`<span
              style="color: #c3c9eb; font-size: 20px; font-style: italic; margin-top: 10px; opacity: 0.8;"
              >${msg('Nobody else is here.')}</span
            >`
          : html``}
        ${group('absent', msg('Not in the room'), groups.absent, pubkey =>
          row(
            pubkey,
            false,
            describeAbsentPerson(
              this._knownAgents.value[pubkey]?.lastSeen,
              this.streamsStore.clock.now()
            )
          )
        )}
        ${group('blocked', msg('Blocked'), groups.blocked, pubkey =>
          row(pubkey, false, msg('blocked'))
        )}
      </div>
    `;
  }

  renderAttachmentPanel() {
    return html`
      <div
        class="column attachment-panel secondary-font"
        style="align-items: flex-start; justify-content: flex-start;"
        @click=${(e: MouseEvent) => e.stopPropagation()}
        @keypress=${() => undefined}
      >
        <div
          class="side-panel-resize"
          title=${msg('Drag to resize')}
          @pointerdown=${this._onSidePanelDragStart}
          @pointermove=${this._onSidePanelDragMove}
          @pointerup=${this._onSidePanelDragEnd}
          @pointercancel=${this._onSidePanelDragEnd}
          @lostpointercapture=${this._onSidePanelDragEnd}
        ></div>
        ${this.skin === 'resonance'
          ? this._renderSkinPanelHeader()
          : html`
        <div class="row close-panel">
          <div
            tabindex="0"
            class="close-btn"
            style="margin-right: 10px;"
            @click=${() => {
              this._showAttachmentsPanel = false;
            }}
            @keypress=${(e: KeyboardEvent) => {
              if (e.key === 'Enter' || e.key === ' ') {
                this._showAttachmentsPanel = false;
              }
            }}
          >
            ${msg('close X')}
          </div>
        </div>
        <div class="row sidepanel-tabs">
          <div
            class="sidepanel-tab ${this._effectivePanelMode() === 'people'
              ? 'tab-selected'
              : ''}"
            tabindex="0"
            @click=${() => {
              this._panelMode = 'people';
            }}
            @keypress=${(e: KeyboardEvent) => {
              if (e.key === 'Enter' || e.key === ' ')
                this._panelMode = 'people';
            }}
          >
            <div class="row center-content">
              <sl-icon
                .src=${wrapPathInSvg(mdiAccount)}
                style="transform: rotate(2deg); margin-right: 2px;"
              ></sl-icon>
              people
            </div>
          </div>
          ${this._host.assets
            ? html`<div
                class="sidepanel-tab assets-tab ${this._effectivePanelMode() ===
                'assets'
                  ? 'tab-selected'
                  : ''}"
                tabindex="0"
                @click=${() => {
                  this._panelMode = 'assets';
                }}
                @keypress=${(e: KeyboardEvent) => {
                  if (e.key === 'Enter' || e.key === ' ')
                    this._panelMode = 'assets';
                }}
              >
                <div class="row center-content">
                  <sl-icon
                    .src=${wrapPathInSvg(mdiPaperclip)}
                    style="transform: rotate(5deg); margin-right: 2px;"
                  ></sl-icon>
                  assets
                </div>
              </div>`
            : ''}
          ${this.hearth ? html`<div class="sidepanel-tab hearth-tab ${this._effectivePanelMode() ===
              'hearth'
                ? 'tab-selected'
                : ''}"
                tabindex="0"
                role="tab"
                aria-selected=${this._effectivePanelMode() === 'hearth' ? 'true' : 'false'}
                @click=${() => {
                  this._panelMode = 'hearth';
                }}
                @keypress=${(e: KeyboardEvent) => {
                  if (e.key === 'Enter' || e.key === ' ')
                    this._panelMode = 'hearth';
                }}
              >
                <div class="row center-content">
                  <sl-icon
                    .src=${wrapPathInSvg(mdiForumOutline)}
                    style="margin-right: 2px;"
                  ></sl-icon>
                  ${msg('hearth')}
                  ${this._hearthUnread.count > 0
                    ? html`<span class="hearth-tab-count">${this._hearthUnread.count}</span>`
                    : ''}
                  ${this._effectivePanelMode() === 'hearth'
                    ? html`<sl-icon
                        class="hearth-tab-gear ${this._hearthSettingsOpen ? 'open' : ''}"
                        .src=${wrapPathInSvg(mdiCog)}
                        tabindex="0"
                        role="button"
                        aria-label=${msg('Hearth settings')}
                        aria-expanded=${this._hearthSettingsOpen ? 'true' : 'false'}
                        title=${msg('Hearth settings')}
                        @click=${(e: Event) => {
                          e.stopPropagation();
                          this._hearthSettingsOpen = !this._hearthSettingsOpen;
                        }}
                        @keydown=${(e: KeyboardEvent) => {
                          if (e.key !== 'Enter' && e.key !== ' ') return;
                          e.preventDefault();
                          e.stopPropagation();
                          this._hearthSettingsOpen = !this._hearthSettingsOpen;
                        }}
                      ></sl-icon>`
                    : ''}
                </div>
              </div>`
            : ''}
        </div>
`}
        ${this.renderAttachmentPanelContent()}
      </div>
    `;
  }

  /** The side panel's header under the skin, in every tab: the design's
   *  segmented control (Call-people-desktop: People and Thread, plus Assets
   *  where the host has assets), the Hearth settings gear while Thread is
   *  selected, and a close X. It replaces the classic close row and tab
   *  strip, whose colours and sizes suit only classic's light-blue panel. */
  _renderSkinPanelHeader() {
    const mode = this._effectivePanelMode();
    const tab = (
      key: 'people' | 'assets' | 'hearth',
      label: string,
      icon: RzIconName,
      extra: unknown = nothing
    ) => html`
      <button
        class="skin-tab ${key}-tab"
        role="tab"
        aria-selected=${mode === key ? 'true' : 'false'}
        @click=${() => {
          this._panelMode = key;
        }}
      >
        ${rzIcon(icon, 15)}<span>${label}</span>${extra}
      </button>
    `;
    return html`
      <div class="skin-panel-head">
        <div class="skin-panel-row">
          <div class="skin-tabs" role="tablist">
            ${tab('people', msg('People'), 'users')}
            ${this._host.assets ? tab('assets', msg('Assets'), 'clip') : nothing}
            ${this.hearth
              ? tab(
                  'hearth',
                  msg('Thread'),
                  'chat',
                  this._hearthUnread.count > 0
                    ? html`<span class="skin-tab-count">${this._hearthUnread.count}</span>`
                    : nothing
                )
              : nothing}
          </div>
          ${mode === 'hearth'
            ? html`<button
                class="thread-btn thread-gear ${this._hearthSettingsOpen ? 'open' : ''}"
                aria-label=${msg('Hearth settings')}
                title=${msg('Hearth settings')}
                aria-expanded=${this._hearthSettingsOpen ? 'true' : 'false'}
                @click=${() => {
                  this._hearthSettingsOpen = !this._hearthSettingsOpen;
                }}
              >
                ${rzIcon('settings', 20)}
              </button>`
            : nothing}
          <button
            class="thread-btn thread-close"
            aria-label=${msg('Close')}
            title=${msg('Close')}
            @click=${() => {
              this._showAttachmentsPanel = false;
            }}
          >
            ${rzIcon('x', 20)}
          </button>
        </div>
        ${mode === 'hearth'
          ? html`<span class="thread-subtitle">${msg('Only people here now get these messages')}</span>`
          : nothing}
      </div>
    `;
  }

  /** The side panel's tab: 'hearth' only while the room has a Hearth;
   *  'people' on a host with no asset system, which has no assets tab. */
  _effectivePanelMode(): 'assets' | 'people' | 'hearth' {
    if (this._panelMode === 'hearth' && this.hearth) return 'hearth';
    const mode = this._panelMode === 'hearth' ? 'assets' : this._panelMode;
    return this._host.assets ? mode : 'people';
  }

  renderAttachmentPanelContent() {
    switch (this._effectivePanelMode()) {
      case 'assets':
        return html`
          <div
            class="column"
            style="margin-top: 18px; padding: 0 20px; align-items: flex-start; position: relative; height: 100%;"
          >
            <div
              tabindex="0"
              class="add-attachment-btn"
              @click=${() => this.addAttachment()}
              @keypress=${async (e: KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  await this.addAttachment();
                }
              }}
            >
              + attach asset
            </div>
            ${this.renderAttachments()}
          </div>
        `;
      case 'people':
        return this.renderConnectionStatuses();
      case 'hearth':
        return this._renderHearthPanel();
      default:
        return html`unknown tab`;
    }
  }

  /** The body of a toolbar menu. On a phone it renders in the sheet. */
  _renderAudioSourcesMenu() {
    const unified = this._audioMenuLayout.kind === 'unified';
    return html`
                  <div
                    class="column audio-input-sources secondary-font"
                    @click=${(e: any) => {
                      e.stopPropagation();
                    }}
                    @keypress=${(e: KeyboardEvent) => {
                      if (e.key === 'Enter') {
                        e.stopPropagation();
                      }
                    }}
                    @mouseover=${(e: any) => e.stopPropagation()}
                    @focus=${() => {}}
                  >
                    <div class="input-source-title">
                      ${unified ? msg('Audio via') : msg('Audio Input Source')}
                    </div>
                    ${this._audioInputDevices.value.map(device => {
                      let isSelected = false;
                      if (
                        !this._audioInputId.value &&
                        device.deviceId === 'default'
                      ) {
                        isSelected = true;
                      }
                      if (
                        this._audioInputId.value &&
                        device.deviceId === this._audioInputId.value
                      ) {
                        isSelected = true;
                      }
                      return html`
                        <div
                          class="audio-source column"
                          tabindex="0"
                          @click=${async () => {
                            this.closeClosables();
                            await this.streamsStore.changeAudioInput(
                              device.deviceId
                            );
                          }}
                          @keypress=${async (e: KeyboardEvent) => {
                            if (e.key === 'Enter') {
                              this.closeClosables();
                              await this.streamsStore.changeAudioInput(
                                device.deviceId
                              );
                            }
                          }}
                        >
                          <div class="row">
                            <div
                              style="${isSelected ? '' : 'color: transparent'}"
                            >
                              &#10003;&nbsp;
                            </div>
                            <div>${deviceLabel(
                              device.label,
                              unified ? msg('Default') : msg('Default microphone')
                            )}</div>
                          </div>
                        </div>
                      `;
                    })}
                    ${this.streamsStore.canCaptureAudioSources
                      ? this._renderSystemAudioRow()
                      : html``}
                    ${this._renderAudioOutputRows()}
                  </div>
    `;
  }

  /** The body of a toolbar menu. On a phone it renders in the sheet. */
  _renderVideoSourcesMenu() {
    return html`
                  <div
                    class="column audio-input-sources secondary-font"
                    @click=${(e: any) => {
                      e.stopPropagation();
                    }}
                    @keypress=${(e: KeyboardEvent) => {
                      if (e.key === 'Enter') {
                        e.stopPropagation();
                      }
                    }}
                    @mouseover=${(e: any) => e.stopPropagation()}
                    @focus=${() => {}}
                  >
                    <div class="input-source-title">
                      ${msg('Video Input Source')}
                    </div>
                    ${this._videoInputDevices.value.map((device, idx) => {
                      let isSelected = false;
                      if (!this._videoInputId.value && idx === 0) {
                        isSelected = true;
                      }
                      if (
                        this._videoInputId.value &&
                        device.deviceId === this._videoInputId.value
                      ) {
                        isSelected = true;
                      }
                      return html`
                        <div
                          class="audio-source column"
                          tabindex="0"
                          @click=${async () => {
                            this.closeClosables();
                            await this.streamsStore.changeVideoInput(
                              device.deviceId
                            );
                          }}
                          @keypress=${async (e: KeyboardEvent) => {
                            if (e.key === 'Enter') {
                              this.closeClosables();
                              await this.streamsStore.changeVideoInput(
                                device.deviceId
                              );
                            }
                          }}
                        >
                          <div class="row">
                            <div
                              style="${isSelected ? '' : 'color: transparent'}"
                            >
                              &#10003;&nbsp;
                            </div>
                            <div>${deviceLabel(device.label, msg('Default camera'))}</div>
                          </div>
                        </div>
                      `;
                    })}
                  </div>
    `;
  }

  /** The body of a toolbar menu. On a phone it renders in the sheet. */
  _renderViewSettingsMenu() {
    return html`
                  <div
                    class="column audio-input-sources view-settings-menu secondary-font"
                    @click=${(e: any) => {
                      e.stopPropagation();
                    }}
                    @keypress=${(e: KeyboardEvent) => {
                      if (e.key === 'Enter') {
                        e.stopPropagation();
                      }
                    }}
                    @mouseover=${(e: any) => e.stopPropagation()}
                    @focus=${() => {}}
                  >
                    <div class="input-source-title">
                      ${msg('Layout')}
                    </div>
                    ${this.skin === 'resonance'
                      ? ''
                      : html`
                    <div
                      class="audio-source column view-shape-option"
                      data-shape="circle"
                      role="menuitemradio"
                      aria-checked=${this._circleView ? 'true' : 'false'}
                      tabindex="0"
                      @click=${() => {
                        this._circleView = true;
                        writeLocalStorage('presence:circleView', true);
                        this.closeClosables();
                      }}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') {
                          this._circleView = true;
                          writeLocalStorage('presence:circleView', true);
                          this.closeClosables();
                        }
                      }}
                    >
                      <div class="row">
                        <div style="${this._circleView ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${msg('Circle')}</div>
                      </div>
                    </div>
                    <div
                      class="audio-source column view-shape-option"
                      data-shape="rectangle"
                      role="menuitemradio"
                      aria-checked=${!this._circleView ? 'true' : 'false'}
                      tabindex="0"
                      @click=${() => {
                        this._circleView = false;
                        writeLocalStorage('presence:circleView', false);
                        this.closeClosables();
                      }}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') {
                          this._circleView = false;
                          writeLocalStorage('presence:circleView', false);
                          this.closeClosables();
                        }
                      }}
                    >
                      <div class="row">
                        <div style="${!this._circleView ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${msg('Rectangle')}</div>
                      </div>
                    </div>
                    `}
                    <div
                      class="audio-source column speaker-view-option"
                      role="menuitemcheckbox"
                      aria-checked=${this._speakerViewOn ? 'true' : 'false'}
                      tabindex="0"
                      style="margin-top: 6px;"
                      @click=${() => this._setSpeakerView(!this._speakerViewOn)}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') this._setSpeakerView(!this._speakerViewOn);
                      }}
                    >
                      <div class="row">
                        <div style="${this._speakerViewOn ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${msg('Speaker view')}</div>
                      </div>
                    </div>

                    <div
                      class="audio-source column video-off-strip-option"
                      role="menuitemcheckbox"
                      aria-checked=${this._videoOffStripOn ? 'true' : 'false'}
                      tabindex="0"
                      @click=${() => this._setVideoOffStrip(!this._videoOffStripOn)}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') this._setVideoOffStrip(!this._videoOffStripOn);
                      }}
                    >
                      <div class="row">
                        <div style="${this._videoOffStripOn ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${msg('Hide when video off')}</div>
                      </div>
                    </div>

                    <div class="input-source-title" style="margin-top: 6px;">${msg('Self View')}</div>
                    ${(
                      [
                        ['grid', msg('Full size')],
                        ['thumbnail', msg('Thumbnail')],
                        ['hidden', msg('Hidden')],
                      ] as const
                    ).map(
                      ([mode, label]) => html`
                    <div
                      class="audio-source column self-view-option"
                      data-mode=${mode}
                      role="menuitemradio"
                      aria-checked=${this._selfView === mode ? 'true' : 'false'}
                      tabindex="0"
                      @click=${() => {
                        this._selfView = mode;
                      }}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') this._selfView = mode;
                      }}
                    >
                      <div class="row">
                        <div style="${this._selfView === mode ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${label}</div>
                      </div>
                    </div>`,
                    )}

                    <div class="input-source-title" style="margin-top: 6px;">
                      ${msg('Auto-join')}
                    </div>
                    <div
                      class="audio-source column"
                      tabindex="0"
                      @click=${() => {
                        this._autoJoinAudio = !this._autoJoinAudio;
                        writeLocalStorage('presence:autoJoinAudio', this._autoJoinAudio);
                      }}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') {
                          this._autoJoinAudio = !this._autoJoinAudio;
                          writeLocalStorage('presence:autoJoinAudio', this._autoJoinAudio);
                        }
                      }}
                    >
                      <div class="row">
                        <div style="${this._autoJoinAudio ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${msg('Audio')}</div>
                      </div>
                    </div>
                    <div
                      class="audio-source column"
                      tabindex="0"
                      @click=${() => {
                        this._autoJoinVideo = !this._autoJoinVideo;
                        writeLocalStorage('presence:autoJoinVideo', this._autoJoinVideo);
                      }}
                      @keypress=${(e: KeyboardEvent) => {
                        if (e.key === 'Enter') {
                          this._autoJoinVideo = !this._autoJoinVideo;
                          writeLocalStorage('presence:autoJoinVideo', this._autoJoinVideo);
                        }
                      }}
                    >
                      <div class="row">
                        <div style="${this._autoJoinVideo ? '' : 'color: transparent'}">
                          &#10003;&nbsp;
                        </div>
                        <div>${msg('Video')}</div>
                      </div>
                    </div>

                    ${this._host.kind === 'moss' ? this._renderHearthSwitch() : ''}
                  </div>
    `;
  }

  /** The camera button with its chevron menu. */
  _renderCameraButton() {
    return html`
        <sl-tooltip
          content="${this._cameraOn
            ? msg('Turn Camera Off')
            : msg('Turn Camera On')}"
          hoist
        >
          <div
            class="toggle-btn ${this._cameraOn ? '' : 'btn-off'} ${this._badgeClassFor(
              'camera'
            )}"
            title="${this._intentDiff('camera')?.copy ?? ''}"
            tabindex="0"
            @click=${async () => {
              if (this._cameraOn) {
                await this.streamsStore.videoOff();
              } else {
                await this.streamsStore.videoOn();
              }
            }}
            @keypress=${async (e: KeyboardEvent) => {
              if (e.key === 'Enter') {
                if (this._cameraOn) {
                  await this.streamsStore.videoOff();
                } else {
                  await this.streamsStore.videoOn();
                }
              }
            }}
          >
            <sl-icon
              class="toggle-btn-icon ${this._cameraOn ? '' : 'btn-icon-off'}"
              .src=${this._cameraOn
                ? wrapPathInSvg(mdiVideo)
                : wrapPathInSvg(mdiVideoOff)}
            ></sl-icon>

            <!-- Video input toggle -->
            <div
              class="toggle-sub-btn column center-content"
              tabindex="0"
              @click=${async (e: any) => {
                e.stopPropagation();
                this._toggleToolbarMenu('video');
                await this.streamsStore.updateMediaDevices();
              }}
              @keypress=${async (e: KeyboardEvent) => {
                if (e.key === 'Enter') {
                  e.stopPropagation();
                  this._toggleToolbarMenu('video');
                  await this.streamsStore.updateMediaDevices();
                }
              }}
              @mouseover=${(e: any) => e.stopPropagation()}
              @focus=${() => {}}
            >
              <sl-icon
                class="sub-btn-icon"
                .src=${wrapPathInSvg(mdiChevronUp)}
              ></sl-icon>
            </div>

            <!-- Video Input Sources -->
            ${this._showVideoSources ? this._renderVideoSourcesMenu() : html``}
          </div>
        </sl-tooltip>
    `;
  }

  /** The microphone toggle: the toolbar's mic button and the compact
   *  frame's mute button. */
  async _toggleMic() {
    if (this._micOn) {
      await this.streamsStore.audioOff();
    } else {
      await this.streamsStore.audioOn(true);
    }
  }

  /** The minimize button, beside Leave, when the host lets the call
   *  minimize (`canMinimize`). Fires `minimize-call`. */
  /** Fires `minimize-call`. The frame takes the tile's shape: room-view's
   *  view-shape choice is the ONE read of it, sent with the event (review M4). */
  private _minimizeCall() {
    this.dispatchEvent(
      new CustomEvent<{ shape: MinimizedFrameShape }>('minimize-call', {
        detail: { shape: this._circleView ? 'circle' : 'rectangle' },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Resonance skin: the design's back arrow beside the room name ("back to
   *  the space, the call keeps going"), which minimizes the call. Only where
   *  the host lets the call minimize. */
  _renderSkinBack() {
    if (this.skin !== 'resonance' || !this.canMinimize) return nothing;
    return html`<button
      class="skin-back"
      aria-label=${msg('Back to the space, the call keeps going')}
      title=${msg('Back to the space, the call keeps going')}
      @click=${(e: Event) => {
        e.stopPropagation();
        this._minimizeCall();
      }}
    >${rzIcon('back', 20)}</button>`;
  }

  private _renderMinimizeButton() {
    if (!this.canMinimize) return html``;
    const minimize = () => this._minimizeCall();
    return html`
      <sl-tooltip content="${msg('Minimize call')}" hoist>
        <div
          class="toggle-btn minimize-call"
          tabindex="0"
          role="button"
          aria-label=${msg('Minimize call')}
          @click=${minimize}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') minimize();
          }}
        >
          <sl-icon class="toggle-btn-icon" .src=${wrapPathInSvg(mdiArrowCollapse)}></sl-icon>
        </div>
      </sl-tooltip>
    `;
  }

  /** The compact frame's controls: mute, expand, leave, and a badge while
   *  a share is on (the frame keeps the speaker; expanding shows the share). */
  private _renderCompactControls() {
    // Visible shares only: one this user hid is not news.
    const sharing = this._getVisibleShares().length > 0;
    const micOn = this._micOn;
    const expand = () =>
      this.dispatchEvent(new CustomEvent('expand-call', { bubbles: true, composed: true }));
    return html`
      ${sharing
        ? html`<div class="compact-share-badge secondary-font${this._tileIsCircle() ? ' circle' : ''}">${msg('Screen shared')}</div>`
        : html``}
      <div class="compact-controls${this._tileIsCircle() ? ' circle' : ''}">
        <button
          class="compact-btn compact-mute ${micOn ? '' : 'btn-off'}"
          aria-label=${micOn ? msg('Turn Audio Off') : msg('Turn Audio On')}
          title=${micOn ? msg('Turn Audio Off') : msg('Turn Audio On')}
          @click=${() => this._toggleMic()}
        >
          <sl-icon .src=${wrapPathInSvg(micOn ? mdiMicrophone : mdiMicrophoneOff)}></sl-icon>
        </button>
        <button
          class="compact-btn compact-expand"
          aria-label=${msg('Expand call')}
          title=${msg('Expand call')}
          @click=${expand}
        >
          <sl-icon .src=${wrapPathInSvg(mdiArrowExpand)}></sl-icon>
        </button>
        <button
          class="compact-btn compact-leave"
          aria-label=${msg('Leave Call')}
          title=${msg('Leave Call')}
          ?disabled=${this._quitting}
          @click=${() => this.quitRoom()}
        >
          <sl-icon .src=${wrapPathInSvg(mdiPhoneHangup)}></sl-icon>
        </button>
      </div>
    `;
  }

  /** The microphone button with its chevron menu. */
  _renderMicButton() {
    return html`
        <sl-tooltip
          content="${this._micOn
            ? msg('Turn Audio Off')
            : msg('Turn Audio On')}"
          hoist
        >
          <div
            class="toggle-btn ${this._micOn ? '' : 'btn-off'} ${this._badgeClassFor(
              'mic'
            )}"
            title="${this._intentDiff('mic')?.copy ?? ''}"
            tabindex="0"
            @click=${() => this._toggleMic()}
            @keypress=${async (e: KeyboardEvent) => {
              if (e.key === 'Enter') await this._toggleMic();
            }}
          >
            <sl-icon
              class="toggle-btn-icon ${this._micOn ? '' : 'btn-icon-off'}"
              .src=${this._micOn
                ? wrapPathInSvg(mdiMicrophone)
                : wrapPathInSvg(mdiMicrophoneOff)}
            ></sl-icon>

            <!-- Audio input toggle -->
            <div
              class="toggle-sub-btn column center-content"
              tabindex="0"
              @click=${async (e: any) => {
                e.stopPropagation();
                this._toggleToolbarMenu('audio');
                await this.streamsStore.updateMediaDevices();
              }}
              @keypress=${async (e: KeyboardEvent) => {
                if (e.key === 'Enter') {
                  e.stopPropagation();
                  this._toggleToolbarMenu('audio');
                  await this.streamsStore.updateMediaDevices();
                }
              }}
              @mouseover=${(e: any) => e.stopPropagation()}
              @focus=${() => {}}
            >
              <sl-icon
                class="sub-btn-icon"
                .src=${wrapPathInSvg(mdiChevronUp)}
              ></sl-icon>
            </div>

            <!-- Audio input sources -->
            ${this._showAudioSources ? this._renderAudioSourcesMenu() : html``}
          </div>
        </sl-tooltip>
    `;
  }

  /** The call settings button with its menu. */
  _renderSettingsButton() {
    return html`
        <sl-tooltip content="${msg('Call Settings')}" hoist>
          <div
            class="toggle-btn"
            tabindex="0"
            @click=${(e: any) => {
              e.stopPropagation();
              this._toggleToolbarMenu('settings');
            }}
            @keypress=${(e: KeyboardEvent) => {
              if (e.key === 'Enter') {
                e.stopPropagation();
                this._toggleToolbarMenu('settings');
              }
            }}
          >
            <sl-icon
              class="toggle-btn-icon"
              .src=${wrapPathInSvg(mdiCog)}
            ></sl-icon>

            <!-- View settings menu -->
            ${this._showViewSettings ? this._renderViewSettingsMenu() : html``}
          </div>
        </sl-tooltip>
    `;
  }

  /** The share-asset button. Nothing on a host with no asset system. */
  _renderWalButton() {
    return this._host.assets ? (() => {
          const walActive = !!(this._myModuleStates.value || {})['wal'];
          return html`
        <sl-tooltip
          content="${walActive
            ? msg('Stop Sharing Asset')
            : msg('Share Asset')}"
          hoist
        >
          <div
            class="toggle-btn share-asset-btn ${walActive ? '' : 'btn-off'}"
            tabindex="0"
            @click=${async () => {
              if (walActive) {
                await this.stopShareWal();
              } else {
                await this.startShareWal();
              }
            }}
            @keypress=${async (e: KeyboardEvent) => {
              if (e.key === 'Enter') {
                if (walActive) {
                  await this.stopShareWal();
                } else {
                  await this.startShareWal();
                }
              }
            }}
          >
            <sl-icon
              class="toggle-btn-icon ${walActive ? '' : 'btn-icon-off'}"
              .src=${wrapPathInSvg(mdiCubeOutline)}
            ></sl-icon>
          </div>
        </sl-tooltip>
        `;})() : '';
  }

  /**
   * The phone toolbar: one row, no chevrons (CSS hides them here):
   * microphone, camera, the Hearth (when the room has one), raise hand,
   * More, Leave. What the desktop row holds beyond these is in the sheet.
   * The Hearth button carries its own unread count, so More has none.
   */
  _renderPhoneToolbar() {
    const toggleMore = (e: Event) => {
      e.stopPropagation();
      this._showMoreSheet = !this._showMoreSheet;
      this._sheetSection = null;
    };
    return html`
      <div class="toggles-panel phone">
        ${this._skinSlot('mic', this._renderMicButton())}
        ${this._skinSlot('camera', this._renderCameraButton())}
        ${this._skinSlot('hearth', this._renderHearthToolbarButton())}
        ${this._skinSlot('hand', this._renderModuleToolbarButton('raise-hand'))}
        ${this._skinSlot('more', html`<div
          class="toggle-btn more-btn ${this._showMoreSheet ? '' : 'btn-off'}"
          tabindex="0"
          role="button"
          aria-expanded=${this._showMoreSheet ? 'true' : 'false'}
          aria-label=${msg('More')}
          title=${msg('More')}
          @click=${toggleMore}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') toggleMore(e);
          }}
        >
          <sl-icon
            class="toggle-btn-icon ${this._showMoreSheet ? '' : 'btn-icon-off'}"
            .src=${wrapPathInSvg(mdiDotsHorizontal)}
          ></sl-icon>
        </div>`)}
        ${this.skin === 'resonance' ? nothing : this._renderMinimizeButton()}
        ${this._skinSlot('leave', this._renderLeaveButton())}
      </div>
      ${this._showMoreSheet ? this._renderMoreSheet() : html``}
    `;
  }

  /**
   * The phone's sheet: the buttons the row has no room for, then one row
   * per menu. A menu's body is the desktop menu's own template, laid out
   * in the sheet by CSS (.more-sheet .audio-input-sources). One section
   * is open at a time (_sheetSection).
   */
  async _toggleSheetSection(which: SheetSection) {
    const open = this._sheetSection === which;
    this._sheetSection = open ? null : which;
    if (!open && (which === 'audio' || which === 'video')) {
      await this.streamsStore.updateMediaDevices();
    }
  }

  /**
   * The phone's sheet under the Resonance skin (Call-more-phone): a grabber
   * and the title, a grid of the toolbar's other buttons (each with its
   * short label under its icon), then Devices and This call rows. A row
   * opens the desktop menu's own body below it, as the classic sheet does.
   * Only what Presence has: a button that renders nothing has no tile.
   */
  _renderSkinMoreSheet() {
    const tile = (key: string, content: unknown) =>
      content === '' || content === undefined || content === null || content === nothing
        ? nothing
        : html`<div class="sheet-tile" data-skin-key=${key}>${content}</div>`;
    const row = (which: SheetSection, icon: RzIconName, title: string, sub: string) => {
      const open = this._sheetSection === which;
      return html`
        <div
          class="skin-row"
          data-section=${which}
          tabindex="0"
          role="button"
          aria-expanded=${open ? 'true' : 'false'}
          @click=${() => void this._toggleSheetSection(which)}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') void this._toggleSheetSection(which);
          }}
        >
          <span class="row-tile">${rzIcon(icon, 20)}</span>
          <span class="row-text"
            ><span class="row-title">${title}</span><span class="row-sub">${sub}</span></span
          >
        </div>
        ${open ? html`<div class="sheet-section">${this._sheetSectionBody(which)}</div>` : nothing}
      `;
    };
    const mic = currentDevice(this._audioInputDevices.value ?? [], this._audioInputId.value, 'audio');
    const cam = currentDevice(this._videoInputDevices.value ?? [], this._videoInputId.value, 'video');
    const ownVideo = this._selfView !== 'hidden';
    const toggleStats = () => {
      this._showConnectionDetails = !this._showConnectionDetails;
    };
    const pending = Object.keys(this._pendingDiagnosticRequests?.value ?? {}).length;
    const received = Object.keys(this._receivedDiagnosticLogs?.value ?? {}).length;
    const logsDot = pending > 0 ? 'pending' : received > 0 ? 'ready' : null;
    const toggleOwnVideo = () => {
      this._selfView = ownVideo ? 'hidden' : (this._selfViewBeforeHidden ?? 'thumbnail');
    };
    return html`
      <div class="sheet-scrim" @click=${() => this._closeMoreSheet()}></div>
      <div class="more-sheet skin-sheet secondary-font" @click=${(e: Event) => e.stopPropagation()}>
        <div class="sheet-grabber"></div>
        <div class="sheet-title">${msg('More')}</div>
        <div class="sheet-grid">
          ${tile('share', this._renderScreenShareToolbarButton())}
          ${tile('timer', this._renderModuleToolbarButton('timer'))}
          ${tile('transcribe', this._renderTranscriptionToolbarButton())}
          ${tile('wal', this._renderWalButton())}
        </div>
        <div class="sheet-heading">${msg('Devices')}</div>
        ${row('audio', 'mic', msg('Microphone'), mic ? deviceLabel(mic.label, msg('Default')) : msg('Default'))}
        ${row('video', 'video', msg('Camera'), cam ? deviceLabel(cam.label, msg('Default camera')) : msg('Default camera'))}
        <div class="sheet-heading">${msg('This call')}</div>
        <div
          class="skin-row own-video"
          tabindex="0"
          role="switch"
          aria-checked=${ownVideo ? 'true' : 'false'}
          @click=${toggleOwnVideo}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') toggleOwnVideo();
          }}
        >
          <span class="row-tile">${rzIcon('eye', 20)}</span>
          <span class="row-text"><span class="row-title">${msg('Show my own video')}</span></span>
          <span class="switch ${ownVideo ? 'on' : ''}"><span class="knob"></span></span>
        </div>
        <div
          class="skin-row show-stats"
          tabindex="0"
          role="switch"
          aria-checked=${this._showConnectionDetails ? 'true' : 'false'}
          @click=${toggleStats}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') toggleStats();
          }}
        >
          <span class="row-tile">${rzIcon('activity', 20)}</span>
          <span class="row-text"
            ><span class="row-title">${msg('Show stats per person')}</span
            >${logsDot
              ? html`<span class="row-sub logs-status ${logsDot}"
                  >${logsDot === 'pending' ? msg('Requesting logs') : msg('Logs ready to download')}</span
                >`
              : nothing}</span
          >
          <span class="switch ${this._showConnectionDetails ? 'on' : ''}"><span class="knob"></span></span>
        </div>
        ${row('transcription', 'file', msg('Transcript'), msg('Live and past transcripts'))}
        ${row('connection', 'activity', msg('Connection'), msg('Details and logs, for troubleshooting'))}
        ${row('settings', 'settings', msg('Call settings'), msg('Self view and more'))}
      </div>
    `;
  }

  /** A sheet section's body: the desktop menu's own template. */
  _sheetSectionBody(which: SheetSection) {
    switch (which) {
      case 'audio':
        return this._renderAudioSourcesMenu();
      case 'video':
        return this._renderVideoSourcesMenu();
      case 'transcription':
        return this._renderTranscriptionMenu();
      case 'connection':
        return this._renderConnectionMenu();
      case 'settings':
        return this._renderViewSettingsMenu();
    }
  }

  _renderMoreSheet() {
    if (this.skin === 'resonance') return this._renderSkinMoreSheet();
    const section = (which: SheetSection, label: string, icon: string, body: () => unknown) => {
      const open = this._sheetSection === which;
      const toggle = () => this._toggleSheetSection(which);
      return html`
        <div
          class="sheet-row ${open ? 'open' : ''}"
          data-section=${which}
          tabindex="0"
          role="button"
          aria-expanded=${open ? 'true' : 'false'}
          @click=${toggle}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') void toggle();
          }}
        >
          <sl-icon class="sheet-row-icon" .src=${wrapPathInSvg(icon)}></sl-icon>
          <span class="sheet-row-label">${label}</span>
          <sl-icon
            class="sheet-row-chevron"
            .src=${wrapPathInSvg(open ? mdiChevronUp : mdiChevronDown)}
          ></sl-icon>
        </div>
        ${open ? html`<div class="sheet-section">${body()}</div>` : html``}
      `;
    };
    return html`
      <div
        class="more-sheet secondary-font"
        @click=${(e: Event) => e.stopPropagation()}
      >
        <div class="sheet-buttons">
          ${this._renderWalButton()}
          ${this._renderScreenShareToolbarButton()}
          ${this._renderModuleToolbarButton('timer')}
          ${this._renderTranscriptionToolbarButton()}
          ${this._renderConnectionButton()}
        </div>
        ${section('audio', msg('Microphone and speaker'), mdiMicrophone, () => this._renderAudioSourcesMenu())}
        ${section('video', msg('Camera'), mdiVideo, () => this._renderVideoSourcesMenu())}
        ${section('transcription', msg('Transcript'), mdiTextBoxOutline, () => this._renderTranscriptionMenu())}
        ${section('connection', msg('Connection'), mdiChartBar, () => this._renderConnectionMenu())}
        ${section('settings', msg('Call settings'), mdiCog, () => this._renderViewSettingsMenu())}
      </div>
    `;
  }

  renderToggles() {
    // Toolbar buttons are explicitly listed (and explicitly ordered) instead
    // of being collected from getAllModules().filter(m => m.renderToolbarButton).
    // Reasons: (1) the embedded webview blocks window.prompt() in some module
    // toolbars (e.g. timer, wal), so each one needs bespoke activation glue
    // here; (2) we care about left-to-right ordering of mic / video / hand /
    // wal / screen / timer / hide-self / leave for muscle memory. Adding a
    // new module's toolbar button means adding one line below, not nothing.
    if (this._phone) return this._renderPhoneToolbar();
    if (this.skin === 'resonance') return this._renderSkinToggles();
    return html`
      <div class="toggles-panel">
        ${this._renderMicButton()}

        ${this._renderCameraButton()}

        <!-- raise-hand toolbar button (between video and wal) -->
        ${this._renderModuleToolbarButton('raise-hand')}

        <!-- WAL bypasses _renderModuleToolbarButton because activation
             routes through the host's asset picker (host.assets), which
             lives on room-view (not the module). Absent on a host with no
             asset system. -->
        ${this._renderWalButton()}

        <!-- screen-share, timer -->
        ${this._renderScreenShareToolbarButton()}
        ${this._renderModuleToolbarButton('timer')}

        ${this._renderHearthToolbarButton()}

        ${this._renderTranscriptionToolbarButton()}

        ${this._renderConnectionButton()}

        ${this._renderSettingsButton()}

        ${this._renderMinimizeButton()}

        ${this._renderLeaveButton()}
      </div>
    `;
  }

  /** A toolbar button's column under the skin (`data-skin-key` names it for
   *  `_applySkinLabels`); the content itself with the skin off. A button that
   *  renders nothing (e.g. assets on a host without them) gets no column, or
   *  its empty column is a gap in the bar. */
  _skinSlot(key: string, content: unknown) {
    return this.skin !== 'resonance'
      ? content
      : content === '' || content === undefined || content === null || content === nothing
        ? nothing
        : html`<div class="skin-slot" data-skin-key=${key}>${content}</div>`;
  }

  /** The desktop toolbar under the Resonance skin: the same buttons in the
   *  same order, each in a column slot that names it (`data-skin-key`), so
   *  `_applySkinLabels` can give it its short label, icon and state. */
  _renderSkinToggles() {
    const slot = (key: string, content: unknown) => this._skinSlot(key, content);
    return html`
      <div class="toggles-panel">
        ${slot('mic', this._renderMicButton())}

        ${slot('camera', this._renderCameraButton())}

        <!-- raise-hand toolbar button (between video and wal) -->
        ${slot('hand', this._renderModuleToolbarButton('raise-hand'))}

        <!-- WAL bypasses _renderModuleToolbarButton because activation
             routes through the host's asset picker (host.assets), which
             lives on room-view (not the module). Absent on a host with no
             asset system. -->
        ${slot('wal', this._renderWalButton())}

        <!-- screen-share, timer -->
        ${slot('share', this._renderScreenShareToolbarButton())}
        ${slot('timer', this._renderModuleToolbarButton('timer'))}

        ${slot('hearth', this._renderHearthToolbarButton())}

        ${slot('transcribe', this._renderTranscriptionToolbarButton())}

        ${slot('stats', this._renderConnectionButton())}

        ${slot('settings', this._renderSettingsButton())}

        ${slot('minimize', this._renderMinimizeButton())}

        ${slot('leave', this._renderLeaveButton())}
      </div>
    `;
  }

  // ===========================================================================================
  // MODULE RENDERING HELPERS
  // ===========================================================================================

  /**
   * Renders a module-switcher dropdown for a peer's pane.
   * Lists available replace modules the receiver can switch to.
   * Only shown when the peer has receiver-activated modules with renderReplace.
   */
  renderModuleSwitcher(pubkeyB64: AgentPubKeyB64, isMe = false) {
    const peerModules = isMe
      ? (this._myModuleStates.value || {})
      : (this._peerModuleStates.value?.[pubkeyB64] || {});
    const currentOverride = this._receiverModuleOverrides.value?.[pubkeyB64];

    // Find modules with renderReplace that the receiver can switch to:
    // - receiver-activated modules (always switchable when active)
    // - sender-activated modules that also have an overlay (replace is an optional deeper view)
    const hasReplace = (mod: NonNullable<ReturnType<typeof getModule>>) => !!mod.renderReplace || !!mod.replaceElement;
    const hasOverlay = (mod: NonNullable<ReturnType<typeof getModule>>) => !!mod.renderOverlay || !!mod.overlayElement;
    const switchableModules = Object.entries(peerModules)
      .map(([moduleId, _envelope]) => getModule(moduleId))
      .filter((mod): mod is NonNullable<typeof mod> =>
        !!mod && hasReplace(mod) && (
          mod.activationControl === 'receiver' ||
          (mod.activationControl === 'sender' && hasOverlay(mod))
        )
      );

    if (switchableModules.length === 0) return html``;

    return html`
      <sl-dropdown placement="top" distance="4" hoist>
        <sl-icon-button
          slot="trigger"
          style="font-size: 20px; margin-left: 4px; margin-bottom: -5px;"
          src=${wrapPathInSvg(switchableModules.length > 0 && currentOverride
            ? (getModule(currentOverride)?.icon || mdiVideo)
            : mdiVideo)}
        ></sl-icon-button>
        <sl-menu class="reconnect-menu secondary-font">
          <sl-menu-item
            class="reconnect-menu-item"
            @click=${() => {
              this.streamsStore.setReceiverOverride(pubkeyB64, null);
              // Switching back to video creates a new <video> element — reapply srcObject
              setTimeout(
                () => this._reapplyVideoStreams(),
                LAYOUT_SWITCH_REAPPLY_DELAY_MS
              );
            }}
          >
            <sl-icon slot="prefix" .src=${wrapPathInSvg(mdiVideo)} style="font-size: 16px;"></sl-icon>
            Video/Audio${!currentOverride ? ' ✓' : ''}
          </sl-menu-item>
          ${switchableModules.map(mod => html`
            <sl-menu-item
              class="reconnect-menu-item"
              @click=${() => this.streamsStore.setReceiverOverride(pubkeyB64, mod.id)}
            >
              <sl-icon slot="prefix" .src=${wrapPathInSvg(mod.icon)} style="font-size: 16px;"></sl-icon>
              ${mod.label}${currentOverride === mod.id ? ' ✓' : ''}
            </sl-menu-item>
          `)}
        </sl-menu>
      </sl-dropdown>
    `;
  }

  /**
   * Determines the active replace module for an agent's pane.
   * Priority: receiver override > sender-activated replace modules > null (default video).
   * Returns { moduleId, html } or null if default video should show.
   *
   * If the module defines replaceElement, the returned html uses that custom element
   * with data passed as properties (independent re-render boundary).
   * Otherwise falls back to calling renderReplace() directly.
   */
  _getActiveReplaceModule(
    pubkeyB64: AgentPubKeyB64,
    context: ModuleRenderContext,
  ): { moduleId: string; html: unknown } | null {
    const modules = context.isMe
      ? (this._myModuleStates.value || {})
      : (this._peerModuleStates.value?.[pubkeyB64] || {});

    const renderForModule = (mod: ReturnType<typeof getModule>, moduleState: ModuleStateEnvelope | null) => {
      if (mod!.replaceElement) {
        const tag = unsafeStatic(mod!.replaceElement);
        return staticHtml`<${tag}
          .agentPubKeyB64=${pubkeyB64}
          .moduleState=${moduleState}
          .context=${context}
        ></${tag}>`;
      }
      return mod!.renderReplace!(pubkeyB64, moduleState, context);
    };

    // Check receiver override first (works for both receiver- and sender-activated modules)
    const override = this._receiverModuleOverrides.value?.[pubkeyB64];
    if (override) {
      const mod = getModule(override);
      if (mod?.renderReplace || mod?.replaceElement) {
        const state = (modules as Record<string, ModuleStateEnvelope>)[override] || null;
        return { moduleId: override, html: renderForModule(mod, state) };
      }
    }

    // Check sender-activated replace-only modules (no overlay = forces replace)
    for (const [moduleId, envelope] of Object.entries(modules)) {
      const mod = getModule(moduleId);
      if ((mod?.renderReplace || mod?.replaceElement) && !mod?.renderOverlay && !mod?.overlayElement && mod?.activationControl === 'sender' && envelope.active) {
        return { moduleId, html: renderForModule(mod, envelope) };
      }
    }

    return null;
  }

  /**
   * Renders the standardized icon strip for all active modules on an agent's pane.
   * Collects icons from all active modules, filters hidden ones, renders in a row.
   */
  private _renderModuleIcon(icon: ModuleIconDefinition) {
    const stateInfo = icon.states[icon.currentState!];
    if (icon.menuItems && icon.menuItems.length > 0) {
      return html`
        <sl-dropdown placement="top" distance="4" hoist>
          <sl-icon
            slot="trigger"
            style="color: ${stateInfo.color || 'white'}; height: 30px; width: 30px; cursor: pointer;"
            title="${stateInfo.tooltip || ''}"
            .src=${wrapPathInSvg(stateInfo.icon)}
          ></sl-icon>
          <sl-menu class="reconnect-menu secondary-font">
            ${icon.menuItems.map(item => html`
              <sl-menu-item
                class="reconnect-menu-item"
                @click=${() => item.action()}
              >${item.label}</sl-menu-item>
            `)}
          </sl-menu>
        </sl-dropdown>
      `;
    }
    const clickable = !!icon.onSelect;
    return html`
      <sl-icon
        style="color: ${stateInfo.color || 'white'}; height: 30px; width: 30px;${clickable ? ' cursor: pointer;' : ''}"
        title="${stateInfo.tooltip || ''}"
        .src=${wrapPathInSvg(stateInfo.icon)}
        @click=${clickable ? () => icon.onSelect!(icon.currentState!) : undefined}
      ></sl-icon>
    `;
  }

  /** The screen-share toolbar button, only on a host that can acquire a
   *  screen (`StreamsStore.canShareScreen`). Moss always can. */
  _renderScreenShareToolbarButton() {
    if (!this.streamsStore.canShareScreen) return nothing;
    return this._renderModuleToolbarButton('screen-share');
  }

  _renderModuleToolbarButton(moduleId: string) {
    const mod = getModule(moduleId);
    if (!mod?.renderToolbarButton) return nothing;
    const myState = this._myModuleStates.value?.[moduleId] || null;
    const toggle = async () => {
      if (myState) {
        await this.streamsStore.deactivateModule(moduleId);
      } else {
        await this.streamsStore.activateModule(moduleId);
      }
    };
    return mod.renderToolbarButton(myState, toggle, this.streamsStore);
  }

  renderModuleIconStrip(
    pubkeyB64: AgentPubKeyB64,
    context: ModuleRenderContext,
    onlyModule?: string,
  ) {
    const modules = context.isMe
      ? (this._myModuleStates.value || {})
      : (this._peerModuleStates.value?.[pubkeyB64] || {});
    const allIcons: ModuleIconDefinition[] = [];

    for (const [moduleId, envelope] of Object.entries(modules)) {
      if (onlyModule !== undefined && moduleId !== onlyModule) continue;
      // Peer-facing acquiring envelopes are filtered at the dispatch surface:
      // a self-view of a loading module can show a local "acquiring" badge,
      // but peers should not yet believe the module is live.
      if (!context.isMe && envelope.phase === 'acquiring') continue;
      const mod = getModule(moduleId);
      if (mod?.getStateIcons) {
        allIcons.push(...mod.getStateIcons(pubkeyB64, envelope, context));
      }
    }

    const visibleIcons = allIcons.filter(icon => icon.currentState !== undefined);
    if (visibleIcons.length === 0) return html``;

    return html`
      ${visibleIcons.map(icon => this._renderModuleIcon(icon))}
    `;
  }

  /**
   * Renders all active overlay modules for an agent's pane.
   */
  private _renderOverlayForModule(
    mod: ReturnType<typeof getModule>,
    pubkeyB64: string,
    envelope: ModuleStateEnvelope,
    context: ModuleRenderContext,
  ): unknown {
    if (mod!.overlayElement) {
      const tag = unsafeStatic(mod!.overlayElement);
      return staticHtml`<${tag}
        .agentPubKeyB64=${pubkeyB64}
        .moduleState=${envelope}
        .context=${context}
      ></${tag}>`;
    }
    return mod!.renderOverlay!(pubkeyB64, envelope, context);
  }

  renderModuleOverlays(pubkeyB64: AgentPubKeyB64, context: ModuleRenderContext) {
    const modules = context.isMe
      ? (this._myModuleStates.value || {})
      : (this._peerModuleStates.value?.[pubkeyB64] || {});
    const overlays: unknown[] = [];

    for (const [moduleId, envelope] of Object.entries(modules)) {
      // Peer-facing acquiring envelopes are filtered here; self views still
      // get to render a loading overlay if the module wants one.
      if (!context.isMe && envelope.phase === 'acquiring') continue;
      const mod = getModule(moduleId);
      if (mod?.renderOverlay || mod?.overlayElement) {
        overlays.push(this._renderOverlayForModule(mod, pubkeyB64, envelope, context));
      }
    }

    return overlays;
  }

  /**
   * Enumerate all active share-type module instances across self and peers.
   * Returns one entry per (active share-module, agent) pair.
   */
  _getActiveShares(): Array<{
    moduleId: string;
    agentPubKeyB64: AgentPubKeyB64;
    state: ModuleStateEnvelope;
    isMe: boolean;
  }> {
    const myPubKeyB64 = encodeHashToBase64(this.roomStore.client.client.myPubKey);
    const shareModuleIds = new Set(getShareModules().map(m => m.id));
    const result: Array<{
      moduleId: string;
      agentPubKeyB64: AgentPubKeyB64;
      state: ModuleStateEnvelope;
      isMe: boolean;
    }> = [];

    // Self shares. Acquiring envelopes are included so the initiator's
    // <video>/DOM hooks mount before the stream bytes arrive.
    const myStates = this._myModuleStates.value || {};
    for (const [moduleId, envelope] of Object.entries(myStates)) {
      if (shareModuleIds.has(moduleId) && envelope.active) {
        result.push({ moduleId, agentPubKeyB64: myPubKeyB64, state: envelope, isMe: true });
      }
    }

    // Peer shares. Acquiring envelopes are skipped — peers should not see
    // an "establishing connection…" tile for the initiator's picker gap.
    const peerStates = this._peerModuleStates.value || {};
    for (const [pubkeyB64, modules] of Object.entries(peerStates)) {
      for (const [moduleId, envelope] of Object.entries(modules)) {
        if (
          shareModuleIds.has(moduleId) &&
          envelope.active &&
          envelope.phase !== 'acquiring'
        ) {
          result.push({ moduleId, agentPubKeyB64: pubkeyB64, state: envelope, isMe: false });
        }
      }
    }

    return result;
  }

  /**
   * Render a single share tile via the module's renderShare or shareElement.
   */
  private _renderShareForModule(
    mod: NonNullable<ReturnType<typeof getModule>>,
    pubkeyB64: string,
    envelope: ModuleStateEnvelope,
    context: ModuleRenderContext,
  ): unknown {
    if (mod.shareElement) {
      const tag = unsafeStatic(mod.shareElement);
      return staticHtml`<${tag}
        .agentPubKeyB64=${pubkeyB64}
        .moduleState=${envelope}
        .context=${context}
      ></${tag}>`;
    }
    if (mod.renderShare) {
      return mod.renderShare(pubkeyB64, envelope, context);
    }
    return null;
  }

  /**
   * Every registered module's `shareOverlayElement` (modules/types.ts),
   * mounted into one share tile. Share annotations is the first consumer
   * (modules/annotations.ts). Rendered after the share content and the
   * diagnostics overlay, inside .share-body (under the share header).
   */
  private _renderShareOverlays(
    shareModuleId: string,
    sharerPubKeyB64: AgentPubKeyB64,
    context: ModuleRenderContext,
  ): unknown[] {
    return getAllModules()
      .filter(m => !!m.shareOverlayElement)
      .map(m => {
        const tag = unsafeStatic(m.shareOverlayElement!);
        return staticHtml`<${tag}
          .sharerPubKeyB64=${sharerPubKeyB64}
          .shareModuleId=${shareModuleId}
          .context=${context}
        ></${tag}>`;
      });
  }

  /**
   * Chips for the shares this user hid, one per share: kind icon in the
   * kind's color, the sharer, and an eye. A click shows the share again.
   * Rendered as the first child of .screen-share-panel, and not at all
   * while a tile is maximized by hand.
   */
  private _renderHiddenShareChips() {
    // Only a hand maximize hides the chips. Under the speaker view they
    // stay: hidden shares do not stop the speaker view, and the chips are
    // the only way back to a hidden share.
    if (this._maximizedVideo) return html``;
    const hidden = this._getActiveShares().filter(s =>
      this._hiddenShares.has(shareMaximizeKey(s.moduleId, s.agentPubKeyB64)),
    );
    if (hidden.length === 0) return html``;
    return html`<div class="hidden-shares">
      ${hidden.map(({ moduleId, agentPubKeyB64 }) => {
        const mod = getModule(moduleId);
        if (!mod) return html``;
        const shareKey = shareMaximizeKey(moduleId, agentPubKeyB64);
        return html`<button
          class="hidden-share-chip"
          style="--share-accent: ${shareAccentColor(moduleId)};"
          title="${msg('Show')} ${mod.label}"
          @click=${() => this.toggleShareHidden(shareKey)}
        >
          <sl-icon class="share-kind-icon" .src=${wrapPathInSvg(mod.icon)}></sl-icon>
          <avatar-with-nickname
            .size=${20}
            .nicknameSize=${16}
            .agentPubKey=${decodeHashFromBase64(agentPubKeyB64)}
            style="height: 20px;"
          ></avatar-with-nickname>
          <sl-icon .src=${wrapPathInSvg(mdiEyeOutline)}></sl-icon>
        </button>`;
      })}
    </div>`;
  }

  /**
   * Render the shared panel from active share-type modules. Each share is
   * a frame (.shared-panel-frame, border in the kind's color) of two
   * parts: a header strip (.share-header) and the content (.share-body).
   *
   * The header holds everything that is not the shared content, so
   * nothing floats over a shared asset's own UI: the kind icon, maximize,
   * hide-for-me, one action slot (the sharer's stop button, or the
   * module's renderShareHeaderActions), then the annotation tools (drawn
   * by the overlay element, which positions its strip into the header:
   * modules/annotations.ts) and the sharer on the right. The left group
   * is a fixed width (.share-header-left) so the tools have a fixed
   * offset; annotations-overlay-render.test.ts pins the two together.
   *
   * Maximize uses the `share-${moduleId}-${pubkey}` keying scheme.
   */
  renderSharedPanel() {
    const myPubKeyB64 = encodeHashToBase64(this.roomStore.client.client.myPubKey);
    const shares = this._getActiveShares();
    if (shares.length === 0) return html``;

    // Use repeat() with a stable key per share so Lit moves existing DOM
    // nodes instead of recreating them when the share list reorders.
    // Without this, locally adding a share (which inserts at the front)
    // tears down peer screen-share <video> elements and loses srcObject.
    // A hidden share stays mounted (class hidden) for the same reason.
    return html`${this._renderHiddenShareChips()}${repeat(
      shares,
      ({ moduleId, agentPubKeyB64 }) => shareMaximizeKey(moduleId, agentPubKeyB64),
      ({ moduleId, agentPubKeyB64, state, isMe }) => {
        const mod = getModule(moduleId);
        if (!mod) return html``;
        const shareKey = shareMaximizeKey(moduleId, agentPubKeyB64);
        const layout = this._hiddenShares.has(shareKey)
          ? 'hidden'
          : this.idToLayout(shareKey, true);
        const wrapperClass = mod.shareWrapperClass ?? 'video-container screen-share';
        const context: ModuleRenderContext = {
          isMe,
          connected: true,
          circleView: false,
          streamsStore: this.streamsStore,
          myPubKeyB64,
        };
        const content = this._renderShareForModule(mod, agentPubKeyB64, state, context);
        // Screen-share diagnostic overlay: legacy behavior gated by
        // _showConnectionDetails. A viewer's also holds the tile's stats
        // panel in share mode: the "signals ↓ screen" row while the screen
        // comes over signals, the "webrtc ↓ screen" row while it comes over
        // the WebRTC screen link (pinned in peer-stats-panel-screen.test.ts).
        // Kept as an inline special-case rather than
        // a ModuleRenderContext extension because only screen-share needs
        // per-tile connection statuses today.
        const diagnosticsOverlay =
          moduleId === 'screen-share' && this._showConnectionDetails
            ? html`<div
                style="display: flex; flex-direction: row; align-items: center; position: absolute; top: 10px; left: 10px; background: none;"
              >
                ${this.renderAgentConnectionStatuses(
                  isMe ? 'my-screen-share' : 'their-screen-share',
                  isMe ? undefined : agentPubKeyB64,
                )}
                ${isMe
                  ? html``
                  : html`<peer-stats-panel
                      .streamsStore=${this.streamsStore}
                      .agentPubKeyB64=${agentPubKeyB64}
                      .filmstrip=${screenFilmstripController}
                      .videoOnly=${true}
                      videoLabel="signals ↓ screen"
                    ></peer-stats-panel>`}
              </div>`
            : html``;
        const maximized = this._maximizedVideo === shareKey;
        const onKey = (fn: () => void) => (e: KeyboardEvent) => {
          if (e.key === 'Enter') fn();
        };
        return html`
          <div
            class="${wrapperClass} shared-panel-frame ${layout}"
            style="--share-accent: ${shareAccentColor(moduleId)};"
            @dblclick=${() => this.toggleMaximized(shareKey)}
          >
            <div class="share-header">
              <div
                class="share-header-left"
                @dblclick=${(e: Event) => e.stopPropagation()}
              >
                <sl-icon
                  class="share-kind-icon"
                  title="${mod.label}"
                  .src=${wrapPathInSvg(mod.icon)}
                ></sl-icon>
                <sl-icon
                  class="share-header-btn share-maximize"
                  title="${maximized ? 'minimize' : 'maximize'}"
                  .src=${maximized
                    ? wrapPathInSvg(mdiFullscreenExit)
                    : wrapPathInSvg(mdiFullscreen)}
                  tabindex="0"
                  @click=${() => this.toggleMaximized(shareKey)}
                  @keypress=${onKey(() => this.toggleMaximized(shareKey))}
                ></sl-icon>
                <sl-icon
                  class="share-header-btn share-hide"
                  title="${msg('Hide for me')}"
                  .src=${wrapPathInSvg(mdiEyeOffOutline)}
                  tabindex="0"
                  @click=${() => this.toggleShareHidden(shareKey)}
                  @keypress=${onKey(() => this.toggleShareHidden(shareKey))}
                ></sl-icon>
                ${isMe
                  ? html`<sl-icon
                      class="share-header-btn share-stop"
                      title="${msg('Stop sharing')}"
                      .src=${wrapPathInSvg(mdiClose)}
                      tabindex="0"
                      @click=${() => this._stopOwnShare(moduleId)}
                      @keypress=${onKey(() => this._stopOwnShare(moduleId))}
                    ></sl-icon>`
                  : (mod.renderShareHeaderActions?.(agentPubKeyB64, state, context) ?? html``)}
              </div>
              <div class="share-header-sharer">
                <avatar-with-nickname
                  .size=${24}
                  .nicknameSize=${17}
                  .agentPubKey=${decodeHashFromBase64(agentPubKeyB64)}
                  style="height: 24px;"
                ></avatar-with-nickname>
              </div>
            </div>
            <div class="share-body">
              ${content}
              ${diagnosticsOverlay}
              ${this._renderShareOverlays(moduleId, agentPubKeyB64, context)}
            </div>
          </div>
        `;
      },
    )}`;
  }

  /**
   * The video-off strip (spec 2026-12-19, section 4): one small avatar per
   * peer whose camera is off (partitionVideoOff), with the tile's mute
   * icon (the conversation module's icon, which also toggles soft mute)
   * and its level meter. Rendered under .videos-container; the room keeps
   * its height free (--video-off-strip-reserve). Nothing when empty.
   */
  _renderVideoOffStrip(strip: AgentPubKeyB64[] = this._videoOffPartition().strip) {
    const own = this._ownInStrip();
    if (strip.length === 0 && !own) return html``;
    const myPubKeyB64 = encodeHashToBase64(this.roomStore.client.client.myPubKey);
    // Our own tile, first, when our camera is off (ownTileInStrip).
    const ownItem = own
      ? html`<div class="video-off-strip-item" role="listitem" data-agent=${myPubKeyB64}>
          <agent-avatar .agentPubKey=${decodeHashFromBase64(myPubKeyB64)} .size=${44} .nameTooltip=${true}></agent-avatar>
        </div>`
      : nothing;
    return html`
      <div class="video-off-strip" role="list" aria-label=${msg('Camera off')}
        style="height: ${VIDEO_OFF_STRIP_HEIGHT}px;">
        ${ownItem}
        ${repeat(
          strip,
          k => k,
          k => {
            const tile = this.streamsStore.peerTileFor(k);
            const context: ModuleRenderContext = {
              isMe: false,
              connected: true,
              circleView: true,
              streamsStore: this.streamsStore,
              myPubKeyB64,
              // No connection: the strip shows the mic icon only, not the
              // tile's reconnect controls.
              extra: {},
            };
            return html`
              <div class="video-off-strip-item" role="listitem" data-agent=${k}>
                <agent-avatar .agentPubKey=${decodeHashFromBase64(k)} .size=${44} .nameTooltip=${true}></agent-avatar>
                <div class="row video-off-strip-meta">
                  ${this.renderModuleIconStrip(k, context, 'conversation')}
                  ${this._renderAudioLevelMeter(k, tile)}
                </div>
              </div>
            `;
          },
        )}
      </div>
    `;
  }

  /**
   * The tile's audio indicator: the level meter while the peer's mic is
   * on (lit while audio flows, dark while it does not), and nothing while
   * they are muted — there is no level to show, and the module icon
   * strip's red mic-off glyph (`conversation.ts`) is the muted indicator.
   * This is the behavior from before the peer-tile round, restored
   * 2026-10-01: that round's final review first added a second muted
   * glyph here, then kept the meter mounted for a muted peer, which
   * surfaced a frozen level. The frame reads `tile.quality` only.
   */
  private _renderAudioLevelMeter(pubkeyB64: AgentPubKeyB64, tile: PeerTileState) {
    if (tile.audio === 'muted') return html``;
    return html`
      <audio-level-meter style="margin-left:3px"
        .streamsStore=${this.streamsStore}
        .agentPubKeyB64=${pubkeyB64}
        .quality=${tile.quality}
      ></audio-level-meter>
    `;
  }

  /** The tile's one status line, or nothing. Copy and attention come
   *  from `describePeerTile`; this only maps attention to a class. */
  private _renderTileStatusLine(tile: PeerTileState) {
    if (!tile.statusLine) return html``;
    const cls =
      tile.attention === 'act'
        ? 'tile-status tile-status-act'
        : tile.attention === 'wait'
          ? 'tile-status tile-status-wait'
          : 'tile-status';
    return html`<div class=${cls}>${tile.statusLine}</div>`;
  }

  /**
   * Render a per-peer carrier selector. Only shown when connection
   * details are visible. Lets the user force this link onto signals or
   * leave it on 'inherit' to follow the global carrier.
   *
   * When the peer has disabled WebRTC from their side, the link is
   * forced to signals regardless of our choice — we show a static
   * indicator instead of the dropdown.
   */
  private _renderCarrierToggle(pubkeyB64: AgentPubKeyB64) {
    // Is WebRTC off for this link? ONE authority —
    // `StreamsStore.webrtcDisabled` — the same predicate the carrier
    // gate applies (Round 3 item 5). The raw payload re-parse this
    // replaces omitted our OWN disableWebrtcWith list and skipped the
    // legacy-encoding normalization in conversation.ts, so the icon and
    // the actual gate could disagree (declared change: they now agree —
    // the forced-signals indicator also shows when WE disabled the
    // link, hence the side-neutral tooltip).
    if (this.streamsStore.webrtcDisabled(pubkeyB64)) {
      return html`
        <sl-tooltip
          hoist
          class="tooltip-filled"
          placement="top"
          content="Carrier forced to signals for this link"
        >
          <sl-icon
            style="color: #e7a008; height: 24px; width: 24px; opacity: 0.6;"
            .src=${wrapPathInSvg(mdiSwapHorizontal)}
          ></sl-icon>
        </sl-tooltip>
      `;
    }

    const selected = this.streamsStore.myPeerCarrier(pubkeyB64);
    const options: Array<{
      value: 'inherit' | 'signals';
      label: string;
    }> = [
      { value: 'inherit', label: 'Inherit global' },
      { value: 'signals', label: 'Signals' },
    ];
    // Icon colour: amber when pinned to signals, neutral when inheriting
    // the global carrier.
    const color = selected === 'signals' ? '#e7a008' : '#c3c9eb';
    const opacity = selected === 'inherit' ? '0.6' : '1';

    return html`
      <sl-dropdown placement="top" distance="4" hoist>
        <sl-icon
          slot="trigger"
          title="Select carrier for this peer"
          style="color: ${color}; height: 24px; width: 24px; cursor: pointer; opacity: ${opacity};"
          .src=${wrapPathInSvg(mdiSwapHorizontal)}
        ></sl-icon>
        <sl-menu class="reconnect-menu secondary-font">
          ${options.map(opt => html`
            <sl-menu-item
              class="reconnect-menu-item"
              @click=${() => {
                this.streamsStore.setPeerCarrier(pubkeyB64, opt.value);
              }}
            >
              ${opt.label}${selected === opt.value ? ' ✓' : ''}
            </sl-menu-item>
          `)}
        </sl-menu>
      </sl-dropdown>
    `;
  }

  /**
   * Subtitles icon shown next to a tile's other connection-detail status
   * icons when that agent (self or peer, same module-state shape either
   * way) has transcription `enabled`. One rendering for both the self
   * tile and peer tiles — `isTranscribing` is the one predicate.
   */
  private _renderTranscribingIcon(states: Record<string, ModuleStateEnvelope> | undefined) {
    if (!isTranscribing(states)) return html``;
    return html`
      <sl-tooltip hoist class="tooltip-filled" placement="top" content="${msg('Transcribing')}">
        <sl-icon
          class="transcribing-icon"
          .src=${wrapPathInSvg(mdiSubtitlesOutline)}
        ></sl-icon>
      </sl-tooltip>
    `;
  }

  /**
   * One present peer's tile. Body lifted verbatim from the former inline
   * repeat() callback in render(); ordering lives in _orderedTiles.
   */
  private _renderPeerTile(pubkeyB64: AgentPubKeyB64) {
    const conn = this._openConnections.value[pubkeyB64] as OpenConnectionInfo | undefined;
    const tile = this.streamsStore.peerTileFor(pubkeyB64);
    const moduleContext: ModuleRenderContext = {
      isMe: false,
      connected: true,
      circleView: this._tileIsCircle(),
      streamsStore: this.streamsStore,
      myPubKeyB64: encodeHashToBase64(this.roomStore.client.client.myPubKey),
      extra: { conn },
    };
    // Determine active replace module for this peer's pane
    const activeReplaceModule = this._getActiveReplaceModule(pubkeyB64, moduleContext);
    const videoElId = `video-${pubkeyB64}`;

    // The avatar shows unless something covers it: WebRTC video or a
    // filmstrip clip (paint-hold from the element, plus the policy's
    // background). An establishing link no longer hides it — audio may
    // well be flowing (peer-tile spec decision 1).
    const filmstripActive = this._filmstripActivePeers.has(pubkeyB64);
    const avatarHidden = filmstripActive || tile.background !== 'avatar';
    return html`
    <div
      class="video-container ${this.idToLayout(pubkeyB64)}${this._tileIsCircle() ? '' : ' square-view'}"
      @dblclick=${() => this.toggleMaximized(pubkeyB64)}
    >
      <!--
        Avatar and peer-filmstrip are rendered at FIXED positions in
        this template (not inside the conditional branches below) so
        Lit preserves them across renders. When conn flickers between
        defined and undefined during WebRTC reconnect attempts, the
        conditional sections rebuild, but these two elements stay
        mounted — no unmount/remount window during which the avatar
        or container background would flash through.
      -->
      <avatar-with-nickname
        .hideNickname=${true}
        .agentPubKey=${decodeHashFromBase64(pubkeyB64)}
        style="width: 35%;${avatarHidden ? ' display: none;' : ''}"
      ></avatar-with-nickname>
      <peer-filmstrip
        .agentPubKeyB64=${pubkeyB64}
        .onActiveChange=${(active: boolean) => this._onFilmstripActive(pubkeyB64, active)}
        .held=${tile.videoHeld}
      ></peer-filmstrip>

      <!--
        Layering over the always-mounted avatar+filmstrip: the
        avatar is in-flow, so every positioned sibling paints
        above it; among the positioned siblings document order
        decides. WebRTC video (.video-el is position: relative —
        pinned by video-el-paint-order.test.ts) is rendered after
        the filmstrip host, so an active video covers it;
        replace-module covers everything via
        .module-replace-content's z-index.
      -->
      ${activeReplaceModule
        ? html`<div class="module-replace-content">${activeReplaceModule.html}</div>`
        : html``}
      ${conn
        ? html`
            <video
              style="${tile.background === 'video' ? '' : 'display: none;'}"
              id="${videoElId}"
              class="video-el"
              .muted=${!!this._softMutedPeers.value?.has(pubkeyB64)}
            ></video>
          `
        : html``}
      ${this._renderTileStatusLine(tile)}

      <!-- Connection detail statuses (debug) -->
      ${this._showConnectionDetails
        ? html`<div
            style="display: flex; flex-direction: column; align-items: flex-start; gap: 2px; position: absolute; top: 10px; left: 10px; background: none;"
          >
            <div style="display: flex; flex-direction: row; align-items: center; gap: 6px;">
              ${this.renderAgentConnectionStatuses('video', pubkeyB64)}
              ${!this._activeAgents.value[pubkeyB64]
                ? html`<sl-tooltip hoist class="tooltip-filled" placement="top"
                    content="signals: stale — this peer is held present on live media">
                    <div style="width: 10px; height: 10px; border-radius: 50%; background: #e7a008; opacity: 0.85;"></div>
                  </sl-tooltip>`
                : html``}
              ${this._renderCarrierToggle(pubkeyB64)}
              ${this._renderNoVideoMarker(pubkeyB64)}
              ${this._renderTranscribingIcon(this._peerModuleStates.value?.[pubkeyB64])}
            </div>
            <peer-stats-panel
              .streamsStore=${this.streamsStore}
              .agentPubKeyB64=${pubkeyB64}
            ></peer-stats-panel>
          </div>`
        : html``}

      <!-- Module overlays -->
      ${this.renderModuleOverlays(pubkeyB64, moduleContext)}

      <!-- Pane chrome: icons + avatar + maximize -->
      ${this._tileIsCircle()
        ? html`
            <div
              class="tile-meta circle"
              style="display: flex; flex-direction: column; align-items: center; position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); background: none; white-space: nowrap;"
            >
              <div class="row" style="margin-bottom: 4px;">
                ${this.compact ? nothing : html`
                <sl-icon
                  title="${this._maximizedVideo === pubkeyB64
                    ? 'minimize'
                    : 'maximize'}"
                  .src=${this._maximizedVideo === pubkeyB64
                    ? wrapPathInSvg(mdiFullscreenExit)
                    : wrapPathInSvg(mdiFullscreen)}
                  tabindex="0"
                  style="color: #ffe100; height: 30px; width: 30px; cursor: pointer;"
                  @click=${() => {
                    this.toggleMaximized(pubkeyB64);
                  }}
                  @keypress=${(e: KeyboardEvent) => {
                    if (e.key === 'Enter') {
                      this.toggleMaximized(pubkeyB64);
                    }
                  }}
                ></sl-icon>
                `}
                ${this.renderModuleIconStrip(pubkeyB64, moduleContext)}
              </div>
              <div class="row" style="align-items: center;">
                <avatar-with-nickname
                  .size=${36}
                  .hideAvatar=${tile.background !== 'video'}
                  .agentPubKey=${decodeHashFromBase64(pubkeyB64)}
                  style="height: 36px; display: flex; align-items: center;"
                ></avatar-with-nickname>
                ${this.renderModuleSwitcher(pubkeyB64)}
                ${this._renderAudioLevelMeter(pubkeyB64, tile)}
                ${this._showConnectionDetails
                  ? html`
                      <sl-tooltip
                        content="log stream info"
                        class="tooltip-filled"
                      >
                        <sl-icon-button
                          src=${wrapPathInSvg(mdiPencilCircleOutline)}
                          style="margin-bottom: -5px;"
                          @click=${() => {
                            const videoEl = this.shadowRoot?.getElementById(
                              videoElId
                            ) as HTMLVideoElement;
                            if (videoEl) {
                              const stream = videoEl.srcObject;
                              const tracks = stream
                                ? (stream as MediaStream).getTracks()
                                : null;
                              console.log(
                                '\nSTREAMINFO:',
                                stream,
                                '\nTRACKS: ',
                                tracks
                              );
                              const tracksInfo: any[] = [];
                              tracks?.forEach(track => {
                                tracksInfo.push({
                                  kind: track.kind,
                                  enabled: track.enabled,
                                  muted: track.muted,
                                  readyState: track.readyState,
                                });
                              });
                              const streamInfo = stream
                                ? {
                                    active: (stream as MediaStream).active,
                                  }
                                : null;
                              navigator.clipboard.writeText(
                                JSON.stringify(
                                  { stream: streamInfo, tracks: tracksInfo },
                                  undefined,
                                  2
                                )
                              );
                            }
                          }}
                        ></sl-icon-button>
                      </sl-tooltip>
                    `
                  : html``}
              </div>
            </div>
          `
        : html`
            <div
              class="tile-meta square"
              style="display: flex; flex-direction: row; align-items: center; position: absolute; bottom: 10px; right: 10px; background: none;"
            >
              ${this.renderModuleIconStrip(pubkeyB64, moduleContext)}
              <avatar-with-nickname
                .size=${36}
                .agentPubKey=${decodeHashFromBase64(pubkeyB64)}
                style="height: 36px;"
              ></avatar-with-nickname>
              ${this.renderModuleSwitcher(pubkeyB64)}
              ${this.compact ? nothing : html`
              <sl-icon
                title="${this._maximizedVideo === pubkeyB64
                  ? 'minimize'
                  : 'maximize'}"
                .src=${this._maximizedVideo === pubkeyB64
                  ? wrapPathInSvg(mdiFullscreenExit)
                  : wrapPathInSvg(mdiFullscreen)}
                tabindex="0"
                style="color: #ffe100; height: 24px; width: 24px; cursor: pointer; margin-left: 4px;"
                @click=${() => {
                  this.toggleMaximized(pubkeyB64);
                }}
                @keypress=${(e: KeyboardEvent) => {
                  if (e.key === 'Enter') {
                    this.toggleMaximized(pubkeyB64);
                  }
                }}
              ></sl-icon>
              `}
              ${this._renderAudioLevelMeter(pubkeyB64, tile)}
              ${this._showConnectionDetails
                ? html`
                    <sl-tooltip
                      content="log stream info"
                      class="tooltip-filled"
                    >
                      <sl-icon-button
                        src=${wrapPathInSvg(mdiPencilCircleOutline)}
                        style="margin-bottom: -5px;"
                        @click=${() => {
                          const videoEl = this.shadowRoot?.getElementById(
                            videoElId
                          ) as HTMLVideoElement;
                          if (videoEl) {
                            const stream = videoEl.srcObject;
                            const tracks = stream
                              ? (stream as MediaStream).getTracks()
                              : null;
                            console.log(
                              '\nSTREAMINFO:',
                              stream,
                              '\nTRACKS: ',
                              tracks
                            );
                            const tracksInfo: any[] = [];
                            tracks?.forEach(track => {
                              tracksInfo.push({
                                kind: track.kind,
                                enabled: track.enabled,
                                muted: track.muted,
                                readyState: track.readyState,
                              });
                            });
                            const streamInfo = stream
                              ? {
                                  active: (stream as MediaStream).active,
                                }
                              : null;
                            navigator.clipboard.writeText(
                              JSON.stringify(
                                { stream: streamInfo, tracks: tracksInfo },
                                undefined,
                                2
                              )
                            );
                          }
                        }}
                      ></sl-icon-button>
                    </sl-tooltip>
                  `
                : html``}
            </div>
          `}
    </div>
    `;
  }

  /**
   * One phantom tile (an agent in `phantomAgents()`) — agents
   * other peers report as in-room with a working audio link, but who we
   * cannot see directly. Suppresses the normal tile chrome (no video
   * element, no module overlays, no audio meter, no per-tile connection
   * details) since none of that data exists for an unconnected peer.
   * Lists the observers who DO see them so the user can tell whether
   * the issue is the peer or our own connectivity.
   */
  private _renderPhantomTile(pk: AgentPubKeyB64) {
    const seeing = this.streamsStore.observersSeeing(pk);
    const hearing = this.streamsStore.observersHearing(pk);
    // Prefer the "heard by" framing when any observer reports live
    // audio; fall back to "last seen by" when presence is only
    // ping-level (impolite close in progress, link broken
    // everywhere). "connected" is reserved for ICE + DTLS up and is
    // not a claim this tile can make (Phase 4 item 4).
    const label = hearing.length > 0 ? 'heard by' : 'last seen by';
    const observers = seeing;
    return html`
      <div
        class="video-container ${this.idToLayout(pk)}${this._tileIsCircle() ? '' : ' square-view'}"
        style="opacity: 0.7;"
        title="Reported in room by ${observers.length} peer${observers.length === 1 ? '' : 's'} — not reachable by you"
      >
        <avatar-with-nickname
          .hideNickname=${true}
          .agentPubKey=${decodeHashFromBase64(pk)}
          style="width: 35%;"
        ></avatar-with-nickname>
        <div
          class="secondary-font"
          style="position: absolute; top: 10px; left: 50%; transform: translateX(-50%); color: #ffd900; font-size: 14px; text-align: center; max-width: 80%;"
        >
          reported in room — not reachable by you
        </div>
        ${observers.length > 0
          ? html`<div
              style="position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: 4px;"
            >
              <span
                class="secondary-font"
                style="color: #c3c9eb; font-size: 18px; opacity: 0.85;"
                >${label}</span
              >
              <div style="display: flex; flex-direction: row; gap: 4px;">
                ${repeat(
                  observers,
                  obs => obs,
                  obs => html`<div
                    style="width: 24px; height: 24px; display: inline-block;"
                  >
                    <avatar-with-nickname
                      .hideNickname=${true}
                      .agentPubKey=${decodeHashFromBase64(obs)}
                    ></avatar-with-nickname>
                  </div>`,
                )}
              </div>
            </div>`
          : html``}
      </div>
    `;
  }

  renderAgentConnectionStatuses(
    type: 'video' | 'my-video' | 'my-screen-share' | 'their-screen-share',
    pubkeyb64?: AgentPubKeyB64
  ) {
    let knownAgents: Record<AgentPubKeyB64, AgentInfo> | undefined;
    let staleInfo: boolean;
    let connectionStatuses: ConnectionStatuses;
    let perceivedStreamInfo: StreamAndTrackInfo | undefined;

    if (type === 'my-screen-share') {
      knownAgents = this._knownAgents.value;
      staleInfo = false;
      connectionStatuses = this._screenShareConnectionStatuses.value;
    } else if (type === 'my-video') {
      knownAgents = this._knownAgents.value;
      staleInfo = false;
      connectionStatuses = this._connectionStatuses.value;
    } else {
      if (!pubkeyb64)
        throw Error(
          "For rendering connection statuses of type 'video' or 'their-screen-share', a public key must be provided."
        );
      const statuses = this._othersConnectionStatuses.value[pubkeyb64];
      if (!statuses)
        return html`<span
          class="tertiary-font"
          style="color: #c3c9eb; font-size: 16px;"
          >Unkown connection statuses</span
        >`;

      knownAgents = statuses.knownAgents;
      perceivedStreamInfo = statuses.perceivedStreamInfo;
      // statuses.lastUpdated is stamped from the store's clock, so the
      // freshness comparison must read the same clock.
      const now = this.streamsStore.clock.now();
      staleInfo = now - statuses.lastUpdated > OBSERVER_FRESHNESS_MS;

      switch (type) {
        case 'video': {
          connectionStatuses = statuses.statuses;
          break;
        }
        case 'their-screen-share': {
          if (!statuses.screenShareStatuses)
            return html`<span
              class="tertiary-font"
              style="color: #c3c9eb; font-size: 16px;"
              >Unkown connection statuses</span
            >`;
          connectionStatuses = statuses.screenShareStatuses;
          break;
        }
        default:
          throw new Error(`Unknown connection type: ${type}`);
      }
    }

    const myPubKeyB64 = encodeHashToBase64(
      this.roomStore.client.client.myPubKey
    );

    // Observer's broadcast per-peer link snapshots (or undefined for
    // my-video / my-screen-share where the observer is us).
    const observerLinks: Record<AgentPubKeyB64, import('../types').PeerLinkSnapshot> | undefined =
      type === 'my-video' || type === 'my-screen-share'
        ? undefined
        : this._othersConnectionStatuses.value[pubkeyb64!]?.peerLinks;

    // Count peers this observer can actually hear — countAudiblePeers
    // (peer-link-policy.ts) owns the rule, including the declared
    // legacy 'Connected' fallback for observers that broadcast no
    // peerLinks.
    const audibleCount = countAudiblePeers({
      selfLinks:
        type === 'my-video'
          ? Object.keys(connectionStatuses).map(pk =>
              this.streamsStore.audioLinkFor(pk),
            )
          : undefined,
      observerLinks: observerLinks
        ? Object.values(observerLinks)
        : undefined,
      observerStatusTypes: Object.values(connectionStatuses).map(
        s => s.type,
      ),
    }).count;

    // Iteration set is the global presence union, with the observer
    // themselves removed — an icon strip is "this observer's view of
    // OTHERS", so the observer's own pubkey would render as e.g.
    // "Gaston (Disconnected from Gaston)", which is meaningless.
    const observerPubKey: AgentPubKeyB64 | undefined =
      type === 'my-video' || type === 'my-screen-share'
        ? myPubKeyB64
        : pubkeyb64;
    const presenceSet = this.streamsStore.globalPresenceSet();
    // Both reports about the pair (observer, observed), oriented by the
    // one authority (relayReportsFor, peer-link-policy.ts).
    const relayReports = (observer: AgentPubKeyB64, observed: AgentPubKeyB64) =>
      relayReportsFor({
        observer,
        observed,
        me: myPubKeyB64,
        ownLink: about => this.streamsStore.peerLinkFor(about),
        broadcastLinks: of => this._othersConnectionStatuses.value[of]?.peerLinks,
      });
    const sortedStatuses = Array.from(presenceSet)
      .filter(pk => pk !== observerPubKey)
      .map(pk => [
        pk,
        connectionStatuses[pk] ?? { type: 'Disconnected' },
      ] as [AgentPubKeyB64, import('../types').ConnectionStatus])
      .sort(sortConnectionStatuses);
    return html`
      <div class="row" style="align-items: center; flex-wrap: wrap; line-height: 1;">
        ${repeat(
          sortedStatuses,
          ([pubkeyb64, _status]) => pubkeyb64,
          ([innerPubkey, status]) => {
            // Check whether the agent for which the statuses are rendered has only been told by others that
            // the rendered agent exists. `type === 'told'` alone is insufficient:
            // per types.ts AgentInfo, 'told' also covers "received a Pong from
            // that agent themselves" — so it stays 'told' forever once we've
            // had direct contact. Gate on `lastSeen === undefined` so the
            // indicator clears as soon as a direct pong arrives (pong handler
            // in streams-store stamps `lastSeen = clock.now()`; agents learned
            // only via another peer's knownAgents metadata are written with
            // `lastSeen: undefined`).
            const onlyToldAbout = !!(
              knownAgents &&
              knownAgents[innerPubkey] &&
              knownAgents[innerPubkey].type === 'told' &&
              knownAgents[innerPubkey].lastSeen === undefined
            );

            const lastSeen = knownAgents
              ? knownAgents[innerPubkey]?.lastSeen
              : undefined;

            // Pair-wise (observer, observed) link. For my-video the
            // observer is us — derive locally. For peer tiles, read the
            // observer's broadcast peerLinks. Falls back to the
            // perceivedStreamInfo-based derivation only when the observer
            // is on older code and never broadcasts peerLinks.
            let audioStatus:
              | 'live'
              | 'stale'
              | 'muted'
              | 'off'
              | undefined;
            let videoStatus: 'live' | 'muted' | 'off' | undefined;
            let audioCarrier:
              | 'webrtc'
              | 'signals'
              | 'none'
              | undefined;
            let audioLink: import('../types').AudioLinkState | undefined;
            let lastSeenBucket:
              | import('../types').LastSeenBucket
              | undefined;
            // TURN relay on the pair (observer, observed), joined from
            // both sides' reports (decidePairRelay, peer-link-policy.ts),
            // so both sides' overlays agree.
            let relay: PairRelay | undefined;

            if (type === 'my-screen-share') {
              // Our own view of this peer: bucket it here, where the store
              // clock is available. Leaving it undefined pushed the icon
              // onto its wall-clock fallback against a clock-stamped
              // local `lastSeen` — two timebases (PR #4 F2). The icon's
              // remaining fallback now only ever sees a remote peer's
              // stamp, which is a legitimate wire comparison.
              lastSeenBucket = this.streamsStore.lastSeenBucket(innerPubkey);
            } else if (type === 'my-video') {
              const snap = this.streamsStore.peerLinkFor(innerPubkey);
              audioStatus = snap.audio;
              videoStatus = snap.video;
              audioCarrier = snap.carrier;
              audioLink = snap.audioLink;
              lastSeenBucket = this.streamsStore.lastSeenBucket(innerPubkey);
              relay = decidePairRelay(relayReports(myPubKeyB64, innerPubkey));
            } else if (type === 'video') {
              const snap = observerLinks?.[innerPubkey];
              relay = decidePairRelay(relayReports(pubkeyb64!, innerPubkey));
              if (snap) {
                audioStatus = snap.audio;
                videoStatus = snap.video;
                audioCarrier = snap.carrier;
                audioLink = snap.audioLink;
                lastSeenBucket = snap.lastSeen;
              } else if (innerPubkey === myPubKeyB64) {
                // Legacy fallback for peers on older code that don't
                // broadcast peerLinks but do broadcast perceivedStreamInfo.
                const legacyAudio = streamInfoToTrackStatus(
                  perceivedStreamInfo,
                  'audio',
                );
                const legacyVideo = streamInfoToTrackStatus(
                  perceivedStreamInfo,
                  'video',
                );
                audioStatus =
                  legacyAudio === 'on'
                    ? 'live'
                    : legacyAudio === 'muted'
                      ? 'muted'
                      : legacyAudio === 'off'
                        ? 'off'
                        : undefined;
                videoStatus =
                  legacyVideo === 'on'
                    ? 'live'
                    : legacyVideo === 'muted'
                      ? 'muted'
                      : legacyVideo === 'off'
                        ? 'off'
                        : undefined;
              }
            }

            return html`<agent-connection-status-icon
              style="margin-right: 2px; margin-bottom: 2px; ${staleInfo
                ? 'opacity: 0.5;'
                : ''}"
              .agentPubKey=${decodeHashFromBase64(innerPubkey)}
              .connectionStatus=${status}
              .audioLink=${audioLink}
              .onlyToldAbout=${onlyToldAbout}
              .lastSeen=${lastSeen}
              .lastSeenBucket=${lastSeenBucket}
              .audioStatus=${audioStatus}
              .videoStatus=${videoStatus}
              .audioCarrier=${audioCarrier}
              .relay=${relay}
              .relayObserver=${observerPubKey === myPubKeyB64
                ? undefined
                : decodeHashFromBase64(observerPubKey!)}
              .relayObservedIsYou=${innerPubkey === myPubKeyB64}
            ></agent-connection-status-icon>`;
          }
        )}
        <span
          class="tertiary-font"
          style="color: #c3c9eb; font-size: 18px; margin-left: 5px; line-height: 1;"
          title="peers I can hear (webrtc + signals)"
          >(${audibleCount})</span
        >
      </div>
    `;
  }

  /** True while a camera flip is opening the other camera. */
  _cameraFlipping = false;

  /**
   * The front/back camera button on the self-view thumbnail
   * (`showCameraFlip`). A press on it starts no thumbnail drag.
   */
  _renderCameraFlipButton() {
    if (
      !showCameraFlip({
        phone: this._phone,
        cameraOn: this._cameraOn,
        videoInputCount: this._videoInputDevices.value?.length ?? 0,
      })
    ) {
      return html``;
    }
    const flip = async () => {
      if (this._cameraFlipping) return;
      this._cameraFlipping = true;
      this.requestUpdate();
      try {
        await this.streamsStore.flipCamera();
      } finally {
        this._cameraFlipping = false;
        this.requestUpdate();
      }
    };
    return html`
      <button
        class="camera-flip"
        title=${msg('Switch camera')}
        aria-label=${msg('Switch camera')}
        ?disabled=${this._cameraFlipping}
        @pointerdown=${(e: PointerEvent) => e.stopPropagation()}
        @dblclick=${(e: Event) => e.stopPropagation()}
        @click=${(e: Event) => {
          e.stopPropagation();
          flip();
        }}
      >
        <sl-icon .src=${wrapPathInSvg(mdiCameraFlipOutline)}></sl-icon>
      </button>
    `;
  }

  /**
   * The own tile. In the grid it renders inside .videos-container; as a
   * thumbnail (selfTilePlacement) it renders after it, because the
   * grid is a layout container (`contain: layout`) that would hold a fixed
   * child and scroll it with the tiles.
   */
  _renderSelfTile() {
    const myPubKeyB64 = encodeHashToBase64(this.roomStore.client.client.myPubKey);
    const myModuleContext: ModuleRenderContext = {
      isMe: true,
      connected: true,
      circleView: this._tileIsCircle(this._selfPlacement() !== 'thumbnail'),
      streamsStore: this.streamsStore,
      myPubKeyB64,
    };
    const myActiveReplace = this._getActiveReplaceModule(myPubKeyB64, myModuleContext);
    const selfPlacement = this._selfPlacement();
    const thumbPos =
      selfPlacement === 'thumbnail' && this._selfThumbPos
        ? clampPanelPosition(
            this._selfThumbPos,
            this._selfThumbSize,
            { w: window.innerWidth, h: window.innerHeight },
          )
        : null;
    return html`
  <div
    style="${selfPlacement === 'hidden' ? 'display: none;' : ''}${thumbPos
      ? `left: ${thumbPos.x}px; top: ${thumbPos.y}px;`
      : ''}"
    class="video-container ${selfPlacement === 'thumbnail' ? 'self-thumbnail' : this.idToLayout('my-own-stream')}${this._tileIsCircle(selfPlacement !== 'thumbnail') ? '' : ' square-view'}"
    @pointerdown=${selfPlacement === 'thumbnail'
      ? (e: PointerEvent) => this._startSelfThumbDrag(e)
      : undefined}
    @dblclick=${() => {
      if (selfPlacement !== 'thumbnail') this.toggleMaximized('my-own-stream');
    }}
  >
    ${myActiveReplace
      ? html`
        <div class="module-replace-content">${myActiveReplace.html}</div>
        <video
          muted
          style="display: none;"
          id="my-own-stream"
          class="video-el"
        ></video>
      `
      : html`
        <video
          muted
          style="${this._cameraOn
            ? ''
            : 'display: none;'}${selfViewMirrored(this.streamsStore.cameraSource?.facing)
            ? '; transform: scaleX(-1);'
            : ''}"
          id="my-own-stream"
          class="video-el"
        ></video>
        <avatar-with-nickname
          .hideNickname=${true}
          .agentPubKey=${this.roomStore.client.client.myPubKey}
          style="width: 35%;${this._cameraOn ? ' display: none;' : ''}"
        ></avatar-with-nickname>
      `}

    <!-- Connection states indicators -->
    ${this._showConnectionDetails
      ? html`<div
          style="display: flex; flex-direction: row; align-items: center; gap: 6px; position: absolute; top: 10px; left: 10px; z-index: 10; background: none;"
        >
          <div style="display: flex; flex-direction: column; align-items: flex-start; gap: 2px;">
            <div style="display: flex; flex-direction: row; align-items: center; gap: 6px;">
              ${this.renderAgentConnectionStatuses('my-video')}
              ${this._renderTranscribingIcon(this._myModuleStates.value)}
            </div>
            <own-stats-panel .streamsStore=${this.streamsStore}></own-stats-panel>
          </div>
        </div>`
      : html``}

    <!-- Module overlays (self) -->
    ${this.renderModuleOverlays(myPubKeyB64, myModuleContext)}

    ${selfPlacement === 'thumbnail' ? this._renderCameraFlipButton() : html``}

    <!-- Icons and Avatar/nickname for circle view (centered, stacked) -->
    ${this._tileIsCircle(selfPlacement !== 'thumbnail')
      ? html`
          <div
            class="tile-meta circle"
            style="display: flex; flex-direction: column; align-items: center; position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); background: none; white-space: nowrap;"
          >
            <div class="row" style="margin-bottom: 4px;">
              ${this.compact ? nothing : html`
              <sl-icon
                title="${this._maximizedVideo === 'my-own-stream'
                  ? 'minimize'
                  : 'maximize'}"
                .src=${this._maximizedVideo === 'my-own-stream'
                  ? wrapPathInSvg(mdiFullscreenExit)
                  : wrapPathInSvg(mdiFullscreen)}
                tabindex="0"
                style="color: #ffe100; height: 30px; width: 30px; cursor: pointer;"
                @click=${() => {
                  this.toggleMaximized('my-own-stream');
                }}
                @keypress=${(e: KeyboardEvent) => {
                  if (e.key === 'Enter') {
                    this.toggleMaximized('my-own-stream');
                  }
                }}
              ></sl-icon>
              `}
              ${this.renderModuleIconStrip(myPubKeyB64, myModuleContext)}
            </div>
            <div class="row" style="align-items: center;">
              <avatar-with-nickname
                .size=${36}
                .hideAvatar=${!this._cameraOn}
                .agentPubKey=${this.roomStore.client.client.myPubKey}
                style="height: 36px; display: flex; align-items: center;"
              ></avatar-with-nickname>
              ${this.renderModuleSwitcher(myPubKeyB64, true)}
            </div>
          </div>
        `
      : html`
          <div
            class="tile-meta square"
            style="display: flex; flex-direction: row; align-items: center; position: absolute; bottom: 10px; right: 10px; background: none;"
          >
            ${this.renderModuleIconStrip(myPubKeyB64, myModuleContext)}
            <avatar-with-nickname
              .size=${36}
              .agentPubKey=${this.roomStore.client.client.myPubKey}
              style="height: 36px;"
            ></avatar-with-nickname>
            ${this.renderModuleSwitcher(myPubKeyB64, true)}
            ${this.compact ? nothing : html`
            <sl-icon
              title="${this._maximizedVideo === 'my-own-stream'
                ? 'minimize'
                : 'maximize'}"
              .src=${this._maximizedVideo === 'my-own-stream'
                ? wrapPathInSvg(mdiFullscreenExit)
                : wrapPathInSvg(mdiFullscreen)}
              tabindex="0"
              style="color: #ffe100; height: 24px; width: 24px; cursor: pointer; margin-left: 4px;"
              @click=${() => {
                this.toggleMaximized('my-own-stream');
              }}
              @keypress=${(e: KeyboardEvent) => {
                if (e.key === 'Enter') {
                  this.toggleMaximized('my-own-stream');
                }
              }}
            ></sl-icon>
            `}
          </div>
        `}
  </div>
    `;
  }

  render() {
    const activeShares = this._getActiveShares();
    const hasShared = activeShares.length > 0;
    // Shares this user hid take no room: with every share hidden the room
    // is the plain people grid and the panel holds only the chips.
    const layoutMaximized = this._layoutMaximized();
    const splitMode = this._getVisibleShares().length > 0 && !layoutMaximized;
    // Simple people grid (no screen share, not maximized): JS picks the grid
    // shape (--cols/--rows) and CSS sizes tiles in cqw/cqh to maximize area.
    const autoGrid = !splitMode && !layoutMaximized;
    const videoOff = this._videoOffPartition();
    const inStrip = new Set(videoOff.strip);
    // The minimized call's frame: one tile and its three buttons; no
    // toolbar, side panel, room name, banners or transcription pane.
    const compact = this.compact;
    return html`
      <div
        class="custom-log-dialog"
        style="${this._showCustomLogDialog ? '' : 'display: none;'}"
      >
        <div
          class="panel"
          @click=${(e: any) => e.stopPropagation()}
          @keypress=${() => undefined}
        >
          <div class="column secondary-font">
            <div style="font-size: 23px; margin-bottom: 10px;">
              ${msg('Log a custom event:')}
            </div>
            <textarea id="custom-log-textarea"></textarea>
            <div class="row items-center">
              <input type="checkbox" id="log-timestamp-checkbox" />
              <div
                style="margin-left: 5px; font-size: 14px; max-width: 220px; line-height: 16px; margin: 5px; text-align: left;"
              >
                ${msg(
                  'take timestamp at the time of logging (default is timestamp when dialog opened)'
                )}
              </div>
            </div>
            <button
              @click=${() => {
                const value = this._customLogTextarea.value;
                this.logCustomEvent(
                  value,
                  this._logTimestampCheckbox.checked
                    ? undefined
                    : this._customLogTimestamp
                );
                this.closeCustomLogDialog();
              }}
            >
              Log!
            </button>
          </div>
        </div>
      </div>
      ${compact ? html`` : html`
      ${this._renderTranscriptionPane()}
      <div class="row center-content room-name">
        ${this._renderSkinBack()}
        ${this.private
          ? html`<sl-icon
              .src=${wrapPathInSvg(mdiLock)}
              style="font-size: 28px; margin-right: 3px;"
            ></sl-icon>`
          : html``}
        ${this.roomName()}
        ${this.skin === 'resonance'
          ? html`<div class="room-people">${this._presentPeers.value.length + 1} ${this._presentPeers.value.length + 1 === 1 ? msg('person') : msg('people')}</div>`
          : nothing}
      </div>
      ${this._renderTranscriptionRequestPrompt()}
      ${(() => {
        // Task 6 surface 3 (absorbs field-plan Task 9): a room-level
        // carrier banner while the signal carrier is down. Copy + elapsed
        // seconds live in _carrierBannerText, sourced from the ONE
        // intentDiffs store; purely local, no wire change.
        const banner = this._carrierBannerText();
        return banner
          ? html`<div class="carrier-banner">${banner}</div>`
          : html``;
      })()}
      ${(() => {
        // The microphone button reads "off" while an included share is
        // still going out, because muting silences your voice and not the
        // share (MicSource.setMuted). Say so where it cannot be missed:
        // the button alone would tell the user nothing is leaving the
        // machine, which would be false.
        const notice = this._systemAudioNoticeText();
        return notice
          ? html`<div class="carrier-banner system-audio-banner">${notice}</div>`
          : html``;
      })()}
      `}
      <div
        class="videos-container${splitMode ? ' split-mode' : ''}${autoGrid
          ? ' auto-grid'
          : ''}${autoGrid && this._fillTiles ? ' fill-tiles' : ''}${this._stripShown(videoOff.strip)
          ? ' with-video-off-strip'
          : ''}"
        style="${this._stripShown(videoOff.strip)
          ? `--video-off-strip-reserve: ${VIDEO_OFF_STRIP_HEIGHT}px; `
          : ''}${autoGrid && this._gridCols > 0
          ? (() => {
              // Same tile-count authority as _updateGrid and idToLayout.
              const n = this._tileCount();
              const lastK = ((n - 1) % this._gridCols) + 1;
              // When the last row has a single item (the common odd-n / cols=2
              // case), let it span the row so justify-items:center centers it
              // across the columns above. Otherwise normal one-cell placement.
              const lastSpans = lastK === 1 && this._gridCols > 1 ? this._gridCols : 1;
              return `--cols: ${this._gridCols}; --rows: ${this._gridRows}; --tile-aspect: ${
                this._circleView ? '1' : '1.7778'
              }; --tile-min: ${GRID_MIN_TILE_WIDTH}px; --last-spans: ${lastSpans};`;
            })()
          : ''}"
      >
        ${this._isResizing ? html`<div class="resize-overlay"></div>` : html``}
        ${hasShared ? html`
        <div class="screen-share-panel" style="${splitMode ? `flex-basis: ${this._splitRatio}%` : ''}">
        <!-- All shares: screen-share, WAL, timer, etc. -->
        ${this.renderSharedPanel()}

        </div>
        ${splitMode ? html`<div class="resize-handle" @mousedown=${this._onResizeStart} @touchstart=${this._onResizeStart}></div>` : html``}
        ` : html``}
        <div class="${splitMode ? 'people-panel' : 'layout-transparent'}">
        <!-- My own video stream (here unless it is the phone thumbnail) -->
        ${this._selfPlacement() === 'thumbnail' ? html`` : this._renderSelfTile()}

        <!-- Peer and phantom tiles: ONE repeat keyed by pubkey in orderTiles
             order (room/tile-order-policy.ts — anchor-link join time), so a
             peer keeps its slot across present/phantom and ping-fresh/media-only
             transitions. Membership is still the present predicate. -->
        ${repeat(
          this._orderedTiles(),
          tile => tile.pubkey,
          tile =>
            // A peer in the video-off strip renders there, not here.
            inStrip.has(tile.pubkey)
              ? nothing
              : tile.kind === 'present'
                ? this._renderPeerTile(tile.pubkey)
                : this._renderPhantomTile(tile.pubkey)
        )}
        <!-- In split mode the panel button is rendered twice and CSS shows
             one: in a portrait window (share above, people below) the one
             in the people panel, so it does not cover the share's header;
             in a landscape window the one at the room's top right, because
             there the people panel can be dragged narrower than the button
             and clips it (review I2). Pinned in host-without-assets.test.ts. -->
        ${splitMode && !this._showAttachmentsPanel
          ? this.renderAttachmentButton('panel')
          : undefined}
        </div>
      </div>
      ${compact ? this._renderCompactControls() : this._renderVideoOffStrip(videoOff.strip)}
      ${this._selfPlacement() === 'thumbnail' && !compact ? this._renderSelfTile() : html``}
      ${compact ? html`` : this.renderToggles()}
      <!-- Always mounted, so the panel slides: the dock clips the slide,
           which moves in from the right when the panel opens. -->
      <div class="side-panel-dock ${this._showAttachmentsPanel ? 'open' : ''}">
        <div class="side-panel-slide">
          ${this._showAttachmentsPanel && !compact ? this.renderAttachmentPanel() : undefined}
        </div>
      </div>
      ${compact ? undefined : this._renderHearthImage()}
      ${this._showAttachmentsPanel || compact
        ? undefined
        : this.renderAttachmentButton(splitMode ? 'room-split' : 'room')}

      <div
        class="error-message secondary-font"
        style="${this._displayError ? '' : 'display: none;'}"
      >
        ${this._displayError}
      </div>
    `;
  }

  static styles = [
    resonanceSkinTokens,
    sharedStyles,
    css`
      /* Fill .room-container (a flex row) and lay our own children out in a
         column. The only in-flow child is .videos-container (the room-name and
         toolbar are absolutely/fixed positioned), so it gets all the height via
         flex:1 — no viewport units needed, which avoids the 100vw/100vh
         scrollbar deadlock. */
      :host {
        display: flex;
        flex-direction: column;
        flex: 1;
        min-width: 0;
        min-height: 0;
        /* The docked side panel takes its width out of the room: the room's
           content ends where the panel starts. updated() writes the
           variable (0px while the panel is closed). */
        box-sizing: border-box;
        padding-right: var(--side-panel-width, 0px);
        transition: padding-right var(--side-panel-slide-time) ease;
        /* A paint time for the panel's slide; not a liveness window. */
        --side-panel-slide-time: 200ms;
      }
      :host([side-panel-dragging]) {
        --side-panel-slide-time: 0s;
      }

      /* The minimized call's frame (compact): the one tile fills the host
         and the three buttons float over its bottom. No toolbar to keep
         free; shares and the side panel are not shown (render() leaves
         out the rest). */
      :host([compact]) {
        position: relative;
        width: 100%;
        height: 100%;
        padding-right: 0;
        --toolbar-reserve: 0px;
      }
      /* The frame (presence-app's .call-layer.minimized) is the tile's
         edge, with its own radius and shadow: the tile fills it with no
         border or margin of its own. Its grid border made the rectangle
         tile 4px taller than the frame, so only the side borders showed. */
      :host([compact]) .video-container.maximized {
        box-sizing: border-box;
        border: none;
        margin: 0;
      }
      :host([compact]) .screen-share-panel,
      :host([compact]) .side-panel-dock {
        display: none;
      }
      .compact-controls {
        position: absolute;
        bottom: 8px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        gap: 8px;
        z-index: 5;
      }
      /* In the 180px circle frame the row (124px) must sit where the
         circle is wide enough: its lower edge 60px below the centre. */
      .compact-controls.circle {
        bottom: 30px;
      }
      .compact-btn {
        width: 36px;
        height: 36px;
        padding: 0;
        border: none;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.6);
        color: #fff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      .compact-btn sl-icon {
        width: 20px;
        height: 20px;
      }
      .compact-btn.btn-off {
        background: rgba(170, 30, 30, 0.8);
      }
      .compact-btn.compact-leave {
        background: #b71c1c;
      }
      .compact-btn:disabled {
        opacity: 0.5;
        cursor: default;
      }
      .compact-share-badge {
        position: absolute;
        top: 6px;
        left: 6px;
        z-index: 5;
        padding: 2px 8px;
        border-radius: 10px;
        background: rgba(0, 0, 0, 0.6);
        color: #fff;
        font-size: 12px;
        pointer-events: none;
      }
      /* The circle frame cuts the corners: centred at the top. */
      /* At 22px from the top the circle is about 118px wide, so a longer
         translation is cut with an ellipsis, not wrapped or clipped. */
      .compact-share-badge.circle {
        top: 22px;
        left: 50%;
        transform: translateX(-50%);
        max-width: 110px;
        box-sizing: border-box;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      @media (prefers-reduced-motion: reduce) {
        :host {
          --side-panel-slide-time: 0s;
        }
      }

      main {
        flex-grow: 1;
        margin: 0;
        background: #2b304a;
      }

      /* Docked at the room's right edge, over :host's padding, so it
         covers no tile. The dock is always there and clips the slide;
         closed, it is empty and takes no clicks. */
      .side-panel-dock {
        position: absolute;
        /* Absolute against the viewport (no positioned ancestor), so
           <presence-root>'s safe-area padding does not move it: start
           below the status bar and camera cut-out (viewport-fit=cover). */
        top: env(safe-area-inset-top, 0px);
        bottom: 0;
        right: 0;
        width: var(--side-panel-dock-width, 400px);
        overflow: hidden;
        pointer-events: none;
        z-index: 3;
      }
      .side-panel-slide {
        height: 100%;
        background: #6f7599;
        transform: translateX(100%);
        transition: transform var(--side-panel-slide-time) ease;
      }
      .side-panel-dock.open {
        pointer-events: auto;
      }
      .side-panel-dock.open .side-panel-slide {
        transform: none;
      }
      /* The dock reaches the screen's bottom and right edges, so its
         content clears the home indicator and a landscape cut-out, as
         the toolbar and the More sheet do (viewport-fit=cover). */
      .attachment-panel {
        position: relative;
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        padding-left: 6px;
        padding-right: env(safe-area-inset-right, 0px);
        padding-bottom: env(safe-area-inset-bottom, 0px);
      }

      .side-panel-resize {
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 6px;
        cursor: col-resize;
        background: #0e142c55;
        touch-action: none;
        z-index: 1;
      }
      .side-panel-resize:hover {
        background: #c6d2ff;
      }

      /* The Hearth as the design's "Call thread" panel (Call-desktop): the
         docked panel's ground is --bg-chrome with a --line left border, and
         its header replaces the tab strip. The width is the design's 360px
         (RESONANCE_SIDE_PANEL_WIDTH), so the resize bar is not shown. */
      :host([skin='resonance']) .side-panel-slide {
        background: var(--bg-chrome);
        border-left: 1px solid var(--line);
      }
      :host([skin='resonance']) .side-panel-resize {
        display: none;
      }
      :host([skin='resonance']) .attachment-panel {
        padding-left: 0;
      }
      /* The people list's headings and dividers on --bg-chrome. Classic
         colours them #0d1543 for its light-blue panel, unreadable on the
         skin's dark one. (The skin draws its own header,
         _renderSkinPanelHeader, in place of the close row and tab strip.) */
      :host([skin='resonance']) .connectivity-title {
        color: var(--mute);
      }
      :host([skin='resonance']) .divider {
        background: var(--line);
      }
      /* The skin's side panel header (Call-people-desktop): the segmented
         control on --surface with the selected segment --accent, as the
         space panel's Channels and Rooms. */
      .skin-panel-head {
        align-self: stretch;
        box-sizing: border-box;
        padding: 12px 8px 8px 12px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-family: var(--font);
      }
      .skin-panel-row {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .skin-tabs {
        flex: 1;
        min-width: 0;
        display: flex;
        gap: 4px;
        padding: 4px;
        border-radius: 14px;
        background: var(--surface);
      }
      .skin-tab {
        all: unset;
        box-sizing: border-box;
        flex: 1 1 0;
        min-width: 0;
        height: 34px;
        border-radius: 10px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        font: 700 13.5px/1 var(--font);
        color: var(--ink-2);
        cursor: pointer;
      }
      .skin-tab > span:first-of-type {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .skin-tab[aria-selected='true'] {
        background: var(--accent);
        color: var(--on-accent);
      }
      .skin-tab:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      .skin-tab-count {
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        box-sizing: border-box;
        border-radius: 9px;
        background: var(--accent);
        color: var(--on-accent);
        font: 700 11px/18px var(--font);
        text-align: center;
      }
      .skin-tab[aria-selected='true'] .skin-tab-count {
        background: var(--on-accent);
        color: var(--accent);
      }
      .thread-subtitle {
        padding-left: 4px;
        font: 400 12px/1.3 var(--font);
        color: var(--mute);
      }
      .thread-btn {
        all: unset;
        box-sizing: border-box;
        flex: none;
        display: grid;
        place-items: center;
        width: 40px;
        height: 40px;
        border-radius: var(--r-md);
        color: var(--ink-2);
        cursor: pointer;
      }
      .thread-btn:hover,
      .thread-btn.open {
        background: var(--raised);
        color: var(--ink);
      }
      .thread-btn:focus-visible {
        outline: 2px solid var(--accent);
      }

      .hearth-tab-gear {
        margin-left: 8px;
        font-size: 20px;
        border-radius: 50%;
        cursor: pointer;
      }
      .hearth-tab-gear.open,
      .hearth-tab-gear:hover {
        color: #fff;
      }

      .hearth-off {
        font: inherit;
        padding: 4px 8px;
        border-radius: 6px;
        border: 1px solid #ffffff40;
        background: #2b304a;
        color: #fff;
        cursor: pointer;
      }
      .hearth-off:disabled {
        cursor: default;
        opacity: 0.7;
      }

      .hearth-image-view {
        display: flex;
        align-items: center;
        justify-content: center;
        position: fixed;
        top: 0;
        right: 0;
        bottom: 0;
        left: 0;
        z-index: 20;
        /* Fixed, so it pads the safe area itself (viewport-fit=cover). */
        padding: calc(20px + env(safe-area-inset-top, 0px))
          calc(20px + env(safe-area-inset-right, 0px))
          calc(20px + env(safe-area-inset-bottom, 0px))
          calc(20px + env(safe-area-inset-left, 0px));
        box-sizing: border-box;
        background: #050b21e0;
        cursor: zoom-out;
      }
      .hearth-image-frame {
        position: relative;
        display: flex;
        max-width: 100%;
        max-height: 100%;
        box-sizing: border-box;
        border: 3px solid #c6d2ff;
        border-radius: 10px;
        background: #0e142c;
        box-shadow: 0 6px 30px #000a;
      }
      .hearth-image-view img {
        display: block;
        max-width: 100%;
        max-height: calc(100vh - 46px);
        object-fit: contain;
        border-radius: 7px;
      }
      .hearth-image-close {
        position: absolute;
        top: -14px;
        right: -14px;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 30px;
        height: 30px;
        padding: 0;
        border: 2px solid #c6d2ff;
        border-radius: 50%;
        background: #0e142c;
        color: #fff;
        font-size: 18px;
        cursor: pointer;
      }
      .hearth-image-close:hover {
        background: #c6d2ff;
        color: #0e142c;
      }

      .sidepanel-tabs {
        width: 100%;
        align-items: center;
        margin-top: 10px;
        /* #ffffff80 */
      }

      .sidepanel-tab {
        /* Equal shares of the row: two or three tabs. */
        flex: 1 1 0;
        min-width: 0;
        height: 40px;
        /* background: #ffffff10; */
        background: linear-gradient(#6f7599c4, #6f759900);
        cursor: pointer;
        font-size: 24px;
        color: #0d1543;
        font-weight: 600;
        padding-top: 4px;
      }

      .sidepanel-tab:hover {
        /* background: #ffffff80; */
        background: linear-gradient(#c6d2ff87, #6f759900);
      }

      .hearth-tab-count {
        margin-left: 6px;
        font-size: 14px;
        padding: 0 6px;
        border-radius: 8px;
        background: #17529f;
        color: #facece;
      }

      .hearth-panel {
        flex: 1;
        min-height: 0;
        width: 100%;
      }

      .hearth-unread {
        position: absolute;
        top: -5px;
        right: -5px;
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        height: 24px;
        padding: 0 5px;
        box-sizing: border-box;
        border-radius: 12px;
        border: 2px solid #0e142c;
        background: #6482c9;
        color: #fff;
        font-family: sans-serif;
        font-size: 14px;
        font-weight: 600;
        line-height: 1;
      }

      .hearth-unread.mentioned {
        background: #d0342c;
      }

      .hearth-switch-note {
        font-size: 12px;
        opacity: 0.8;
        margin-left: 18px;
      }

      .tab-selected {
        /* background: #ffffff80; */
        background: linear-gradient(#c6d2ff87, #6f759900);
      }

      .attachments-list {
        justify-content: flex-start;
        align-items: flex-start;
        overflow-y: auto;
        position: absolute;
        top: 45px;
        bottom: 5px;
        left: 6px;
        right: 0;
        box-sizing: border-box;
        padding: 2px;
      }

      .attachments-list::-webkit-scrollbar {
        display: none;
      }

      .close-panel {
        /* background: linear-gradient(-90deg, #2f3052, #6f7599c4); */
        color: #0d1543;
        font-weight: bold;
        width: 100%;
        height: 40px;
        justify-content: flex-end;
        align-items: center;
        /* font-family: 'Ubuntu', sans-serif; */
        font-size: 22px;
      }

      .close-btn {
        cursor: pointer;
      }

      .close-btn:hover {
        color: #c3c9eb;
        /* background: linear-gradient(-90deg, #a0a1cb, #6f7599c4); */
      }

      .add-attachment-btn {
        all: unset;
        text-align: center;
        color: #c3c9eb;
        /* font-family: 'Baloo 2 Variable', sans-serif; */
        /* font-family: 'Ubuntu'; */
        font-size: 22px;
        cursor: pointer;
        margin-bottom: 15px;
        font-weight: 600;
      }

      .add-attachment-btn:hover {
        color: white;
      }

      .add-attachment-btn:focus {
        color: white;
      }

      .divider {
        height: 1px;
        border: 0;
        width: 100%;
        background: #0d1543;
        margin: 0 0 5px 0;
      }

      .connectivity-title {
        font-style: italic;
        font-weight: bold;
        font-size: 16px;
        margin-bottom: -3px;
        color: #0d1543;
      }

      .room-name {
        position: absolute;
        bottom: 5px;
        left: 15px;
        color: #6f7599;
      }


      /* The connection button's log-request dot, placed like the
         transcription button's status dot. */
      .logs-status-dot {
        position: absolute;
        top: 2px;
        right: 2px;
        width: 12px;
        height: 12px;
        border-radius: 50%;
        border: 2px solid #0e142c;
        box-sizing: border-box;
      }

      .logs-status-dot.pending {
        background: #e7a008;
      }

      .logs-status-dot.ready {
        background: #7adc7a;
      }

      .cp-body {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px 12px 10px;
        overflow: auto;
      }

      .cp-button {
        padding: 3px 10px;
        border: 1px solid rgba(255, 255, 255, 0.3);
        border-radius: 4px;
        background: transparent;
        color: #e4e8ff;
        font: inherit;
        cursor: pointer;
      }

      /* appearance: none, because WebKitGTK paints a native select with
         the light GTK theme and ignores the background, which left the
         light text unreadable. The two gradients draw the arrow. */
      .cp-select {
        appearance: none;
        -webkit-appearance: none;
        color-scheme: dark;
        cursor: pointer;
        padding: 3px 22px 3px 8px;
        border: 1px solid rgba(255, 255, 255, 0.3);
        border-radius: 4px;
        background-color: #2a2d45;
        background-image: linear-gradient(45deg, transparent 50%, #e4e8ff 50%),
          linear-gradient(135deg, #e4e8ff 50%, transparent 50%);
        background-position: calc(100% - 12px) 50%, calc(100% - 8px) 50%;
        background-size: 4px 4px, 4px 4px;
        background-repeat: no-repeat;
        color: #e4e8ff;
        font: inherit;
        font-family: system-ui, sans-serif;
      }
      .cp-select:disabled {
        cursor: default;
        opacity: 0.5;
      }
      .cp-select option {
        background-color: #2a2d45;
        color: #e4e8ff;
      }

      .cp-section {
        margin-top: 6px;
        font-size: 12px;
        letter-spacing: 0.5px;
        text-transform: uppercase;
        color: #a4c3ff;
      }

      .cp-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }

      .cp-label {
        min-width: 64px;
        max-width: 140px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #a4c3ff;
      }

      .connection-menu option {
        background: #0e142c;
        color: #e4e8ff;
      }

      .cp-value {
        font-family: monospace;
        font-size: 13px;
      }

      .toggle-switch {
        opacity: 0.6;
      }

      /* .toggle-switch:hover {
        opacity: 1;
      } */

      .active {
        opacity: 1;
      }

      .attachments-btn {
        position: absolute;
        top: 10px;
        right: 10px;
        /* background: #c3c9eb; */
        background: linear-gradient(#c3c9ebd6, #a7b0dfd6);
        opacity: 0.8;
        font-weight: 500;
        border-radius: 20px;
        font-family: 'Baloo 2 Variable', sans-serif;
        font-size: 24px;
        padding: 3px 10px;
        cursor: pointer;
        box-shadow: 0px 0px 5px 2px #0b0f28;
      }

      /* Split mode has two panel buttons and shows one. The media
         conditions mirror the split direction rules (.videos-container
         .split-mode): at exactly 1/1 the later, portrait rule wins there,
         so the panel's button shows here. */
      .attachments-btn.panel {
        z-index: 2;
      }
      /* The room-level buttons are absolute against the viewport (no
         positioned ancestor), so they clear the status bar and a landscape
         cut-out themselves, like .self-thumbnail (viewport-fit=cover). */
      .attachments-btn.room,
      .attachments-btn.room-split {
        top: calc(10px + env(safe-area-inset-top, 0px));
        right: calc(10px + env(safe-area-inset-right, 0px));
      }
      @media not (max-aspect-ratio: 1/1) {
        .attachments-btn.panel { display: none; }
      }
      @media (max-aspect-ratio: 1/1) {
        .attachments-btn.room-split { display: none; }
      }

      .attachments-btn:hover {
        /* background: #dbdff9; */
        background: linear-gradient(#c3c9eb, #a7b0df);
      }

      .attachments-btn:focus {
        /* background: #dbdff9; */
        background: linear-gradient(#d4d9f3, #bac2e9);
      }

      .shared-wal-container {
        display: flex;
        flex-direction: column;
        width: 100%;
        flex: 1;
        min-height: 150px;
        position: relative;
      }

      /* The video-off strip (_renderVideoOffStrip): just above the fixed
         toolbar, as wide as the room. Its height is VIDEO_OFF_STRIP_HEIGHT
         (layout.ts), which .videos-container keeps free through
         --video-off-strip-reserve, so no tile runs under it. */
      .video-off-strip {
        position: fixed;
        left: 0;
        right: var(--side-panel-width, 0px);
        bottom: var(--toolbar-reserve, 90px);
        box-sizing: border-box;
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: safe center;
        gap: 12px;
        padding: 0 10px;
        overflow-x: auto;
        overflow-y: hidden;
        z-index: 3;
      }
      .video-off-strip-item {
        display: flex;
        flex-direction: column;
        align-items: center;
        flex: none;
        /* The avatar's name tooltip lives in agent-avatar's shadow root,
           out of reach of .tooltip-filled: the item takes the same rule
           (below), and the variables inherit. */
      }
      .video-off-strip-meta {
        align-items: center;
        height: 20px;
      }
      /* The module icon carries an inline 30px size; the strip's is smaller. */
      .video-off-strip-meta sl-icon {
        height: 20px !important;
        width: 20px !important;
      }
      /* A maximized people tile (speaker view) ends above the strip too. */
      .videos-container.with-video-off-strip:not(.split-mode):not(.auto-grid) {
        box-sizing: border-box;
        padding-bottom: calc(var(--toolbar-reserve, 90px) + var(--video-off-strip-reserve, 0px));
      }

      .error-message {
        position: fixed;
        bottom: 10px;
        right: calc(10px + var(--side-panel-width, 0px));
        padding: 5px 10px;
        border-radius: 10px;
        color: #f8c7c7;
        background: linear-gradient(#8b1616, #8b1616 30%, #6e0a0a);
        /* background: #7b0e0e; */
        box-shadow: 0 0 3px 1px #721c1c;
      }

      .videos-container {
        display: flex;
        flex: 1;
        flex-direction: row;
        align-items: center;
        justify-content: center;
        flex-wrap: wrap;
        /* Fill the host (width:100% of the now-stretched chain, height via
           flex:1) instead of 100vw/100vh, which included the scrollbar gutter
           and forced both scrollbars. */
        width: 100%;
        min-width: 0;
        min-height: 0;
        margin: 0;
        align-content: center;
        position: relative;
      }

      .video-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        position: relative;
        aspect-ratio: 1 / 1;
        border-radius: 50%;
        border: 2px solid #7291c9;
        margin: 5px;
        overflow: hidden;
        background: black;
        user-select: none;
        -webkit-user-select: none;
        container-type: inline-size;
        /* Seen by floating-ui (hoisted tooltips): container-type-containment.test.ts */
        contain: layout;
      }

      .video-container:not(.square-view):not(.screen-share) {
        overflow: visible;
        /* overflow: visible makes this tile a non-scroll container, so
           its min-height: auto becomes the content-based automatic
           minimum css-sizing-4 imposes on aspect-ratio boxes: whenever
           the in-flow stack (.video-el at height:100% plus a status
           line -- the video-and-not-yet-connected slot during
           establishment) is taller than the ratio height, the tile
           grows taller than wide. Square view keeps overflow:hidden and
           never ovals. Pinned by the "circle tile stays 1:1" case in
           harness/layout.spec.ts. (No backticks in this comment: the
           sheet is a css tagged template.) */
        min-height: 0;
      }

      .module-replace-content {
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        border-radius: inherit;
        overflow: hidden;
        z-index: 1;
      }

      .module-icon-strip {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 8px;
      }

      .tile-meta {
        z-index: 5;
      }

      .tile-status {
        color: #b9a884;
        font-size: 0.8em;
        text-align: center;
      }
      .tile-status-wait {
        color: #e7a008;
      }
      .tile-status-act {
        color: #e07070;
      }

      /* Pane chrome (icons, avatar, name) on a narrow tile: the name goes
         first, then the chrome shrinks, and only a very small tile shows
         none. One rule set for both shapes and every panel; the query
         reads the tile's own width (.video-container is the container).
         The name is hidden through a custom property because it is
         inside avatar-with-nickname's shadow root. The chrome shrinks
         with a transform, which floating-ui (hoisted tooltips) reads,
         and keeps its anchor: bottom centre in a circle, bottom right in
         a rectangle. !important because the four tile-meta sites set
         transform inline. Pinned by the tile chrome case in
         harness/layout.spec.ts. */
      .tile-meta { --chrome-scale: 1; }
      .tile-meta.circle { transform-origin: 50% 100%; }
      .tile-meta.square { transform-origin: 100% 100%; }
      @container (max-width: 320px) {
        .tile-meta {
          --nickname-display: none;
        }
      }
      @container (max-width: 260px) {
        .tile-meta { --chrome-scale: 0.75; }
        .tile-meta.circle { transform: translateX(-50%) scale(0.75) !important; }
        .tile-meta.square { transform: scale(0.75) !important; }
      }
      @container (max-width: 200px) {
        .tile-meta { --chrome-scale: 0.6; }
        .tile-meta.circle { transform: translateX(-50%) scale(0.6) !important; }
        .tile-meta.square { transform: scale(0.6) !important; }
      }
      /* The chrome's menus and tooltips are its descendants and would
         shrink with it: scale them back to full size (review I1). The
         origin suits a popup that opens upward, which the chrome's do. */
      .tile-meta sl-dropdown::part(panel),
      .tile-meta sl-tooltip::part(body) {
        transform: scale(calc(1 / var(--chrome-scale)));
        transform-origin: 50% 100%;
      }
      @container (max-width: 110px) {
        .tile-meta {
          display: none !important;
        }
      }

      .video-container:not(.square-view):not(.screen-share) .video-el {
        border-radius: 50%;
      }

      .video-container.square-view {
        aspect-ratio: 16 / 9;
        border-radius: 20px;
      }

      .maximized {
        height: 100%;
        width: 100%;
        margin: 0;
      }

      /* The own tile as an overlay (selfTilePlacement 'thumbnail'):
         top left of the room (the panel button is top right), inside the
         safe area, over the grid. Rendered outside .videos-container
         (_renderSelfTile). The tile chrome hides itself at this width (the
         110px container query on .tile-meta). */
      .video-container.self-thumbnail {
        position: fixed;
        cursor: grab;
        /* A touch drag moves the tile, not the page (tile-drag.ts). No
           text selection or iOS callout on a long press. */
        touch-action: none;
        user-select: none;
        -webkit-user-select: none;
        -webkit-touch-callout: none;
        top: calc(10px + env(safe-area-inset-top, 0px));
        left: calc(10px + env(safe-area-inset-left, 0px));
        /* Above the split line between shares and people (.resize-handle,
           10), below the sheet and dialogs (20). Field report 2026-12-17. */
        z-index: 12;
        /* 96px on a phone, larger in a wide window. */
        width: clamp(96px, 15vw, 200px);
        height: auto;
        margin: 0;
        box-shadow: 0 0 6px 2px #050b21;
      }
      /* The front/back camera button (_renderCameraFlipButton), top
         right of the thumbnail, above the video and the tile chrome. */
      .video-container.self-thumbnail .camera-flip {
        position: absolute;
        top: 6px;
        right: 6px;
        z-index: 11;
        width: 30px;
        height: 30px;
        padding: 0;
        border: none;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.55);
        color: #fff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        touch-action: manipulation;
      }
      .video-container.self-thumbnail .camera-flip sl-icon {
        width: 20px;
        height: 20px;
      }
      .video-container.self-thumbnail .camera-flip:disabled {
        opacity: 0.5;
        cursor: default;
      }
      .video-container.self-thumbnail.square-view {
        width: clamp(81px, 12.5vw, 170px);
        aspect-ratio: 3 / 4;
        border-radius: 12px;
      }

      .video-container.screen-share.maximized {
        width: 100%;
        min-width: 0;
      }

      /* A maximized circle is the largest circle that fits the pane, in
         either window orientation. Sized in cqw/cqh against
         .videos-container, which is a size container here (below) as it
         is in the auto grid. With the plain .maximized rule the circle
         took the pane's width as its diameter and ran off the bottom of
         a landscape window. Pinned by "a maximized circle tile fits the
         pane" in harness/layout.spec.ts. */
      .videos-container:not(.split-mode):not(.auto-grid) {
        container-type: size;
        /* Seen by floating-ui (hoisted tooltips): container-type-containment.test.ts */
        contain: layout;
      }
      .video-container.maximized:not(.square-view):not(.screen-share) {
        box-sizing: border-box;
        width: min(100cqw, 100cqh);
        height: auto;
        min-width: 0;
        flex: none;
      }

      .hidden {
        display: none;
      }

      .video-container.screen-share {
        aspect-ratio: auto;
      }

      /* A share frame: header strip on top, content below. The border
         and the header's kind icon take the share kind's color
         (--share-accent, set per frame from shareAccentColor). */
      .shared-panel-frame {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        justify-content: flex-start;
        border: 4px solid var(--share-accent, #ffe100) !important;
        border-radius: 20px !important;
        overflow: hidden;
        box-sizing: border-box;
        background: black;
        margin: 0 !important;
        /* A query container, so the header can drop the sharer's name in
           a narrow frame (below). */
        container-type: inline-size;
        /* Seen by floating-ui (hoisted tooltips): container-type-containment.test.ts */
        contain: layout;
      }
      /* Narrow frame: the avatar alone names the sharer. The custom
         property reaches the nickname inside avatar-with-nickname's
         shadow root (elements/avatar-with-nickname.ts). */
      @container (max-width: 420px) {
        .share-header-sharer {
          --nickname-display: none;
        }
      }
      .screen-share-panel > .shared-panel-frame {
        min-height: 0;
      }
      /* The frame's own display rule comes after .hidden in this sheet:
         say it again, or a hidden frame (hidden for me, or another tile
         maximized) stays on screen. Pinned by the maximized-tile click
         case in harness/layout.spec.ts. */
      .shared-panel-frame.hidden {
        display: none;
      }
      .share-header {
        flex: none;
        height: 36px;
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
        padding: 0 8px;
        box-sizing: border-box;
        background: #1b2036;
        color: #e6e9f8;
        /* A thin line in the kind's color between the header and the
           shared content. */
        border-bottom: 1px solid var(--share-accent, #ffe100);
        user-select: none;
        -webkit-user-select: none;
      }
      /* Fixed width (kind icon and three 30px slots): the annotation
         strip starts at a fixed offset right of it (modules/annotations.ts,
         .strip left). */
      .share-header-left {
        flex: none;
        width: 126px;
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 2px;
      }
      .share-kind-icon {
        flex: none;
        width: 30px;
        font-size: 24px;
        color: var(--share-accent, #ffe100);
      }
      .share-header-btn {
        flex: none;
        width: 30px;
        font-size: 24px;
        color: #c3c9eb;
        cursor: pointer;
        border-radius: 6px;
      }
      .share-header-btn:hover,
      .share-header-btn:focus-visible {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.15);
      }
      .share-header-btn.share-stop {
        color: #ff6b6b;
      }
      .share-header-btn.share-stop:hover,
      .share-header-btn.share-stop:focus-visible {
        color: #ffffff;
        background: #b60606;
      }
      .share-header-sharer {
        flex: none;
        min-width: 0;
        overflow: hidden;
        display: flex;
        align-items: center;
      }
      /* The annotations overlay fills this box and puts its tool strip
         just above it, in the header: no overflow clip here. */
      .share-body {
        flex: 1;
        min-height: 0;
        position: relative;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
      }
      .shared-wal-container .share-body {
        align-items: stretch;
      }

      /* Chips for shares this user hid (_renderHiddenShareChips). */
      .hidden-shares {
        flex: none;
        align-self: flex-start;
        display: flex;
        flex-direction: row;
        flex-wrap: wrap;
        gap: 6px;
        padding: 6px;
      }
      .hidden-share-chip {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 6px;
        height: 32px;
        padding: 0 10px;
        border: 2px solid var(--share-accent, #ffe100);
        border-radius: 16px;
        background: #1b2036;
        color: #e6e9f8;
        font: inherit;
        font-size: 20px;
        cursor: pointer;
      }
      .hidden-share-chip:hover,
      .hidden-share-chip:focus-visible {
        background: #2c3358;
      }

      .video-container.screen-share .video-el {
        object-fit: contain;
      }

      /* A screen share received over signals (peer-screen-filmstrip,
         light DOM). The element is a bounded flex box filling the column
         flex .share-body, and the canvas fills it under object-fit:
         contain, as .video-el does: the picture is scaled up or down to
         the frame, so it is where the annotations overlay's
         surfaceBox('contained-video', ...) puts it (annotations.ts
         _measure; pinned in harness/screen-share-signals.spec.ts with a
         frame larger than the clip). The
         canvas is hidden until a frame painted (and again after a stop),
         so the annotations overlay finds the shown surface by computed
         display; the hide rule carries the three-class prefix so it
         outranks the display: block rule (source-pinned in
         screen-share-render.test.ts). A held frame is dimmed. */
      .video-container.screen-share peer-screen-filmstrip {
        flex: 1;
        min-height: 0;
        width: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
      }
      .video-container.screen-share .share-canvas {
        width: 100%;
        height: 100%;
        min-height: 0;
        object-fit: contain;
        display: block;
      }
      .video-container.screen-share peer-screen-filmstrip:not([painted]) .share-canvas {
        display: none;
      }
      peer-screen-filmstrip[held] .share-canvas {
        filter: brightness(0.6);
      }
      peer-screen-filmstrip[painted] .share-establishing {
        display: none;
      }
      peer-screen-filmstrip .share-establishing {
        color: #b98484;
      }

      /* Split-mode layout for screen shares */
      .videos-container.split-mode {
        flex-wrap: nowrap;
        align-items: stretch;
        padding-top: 5px;
        /* The fixed toolbar's strip: shares, the resize handle and the
           people panel all end above it, so the toolbar covers none of
           them. Same reserve as the auto grid. */
        padding-bottom: calc(var(--toolbar-reserve, 90px) + var(--video-off-strip-reserve, 0px));
        box-sizing: border-box;
      }
      @media (min-aspect-ratio: 1/1) {
        .videos-container.split-mode { flex-direction: row; }
      }
      @media (max-aspect-ratio: 1/1) {
        .videos-container.split-mode {
          flex-direction: column;
          height: 100%;
        }
      }

      .screen-share-panel, .people-panel {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        align-content: center;
        overflow: hidden;
        container-type: size;
        /* Seen by floating-ui (hoisted tooltips): container-type-containment.test.ts */
        contain: layout;
      }

      .screen-share-panel {
        position: static;
        min-width: 0;
        min-height: 0;
        box-sizing: border-box;
        flex-direction: column;
        flex-wrap: nowrap;
        align-items: stretch;
      }

      /* When not in split mode (e.g. maximized), fill the viewport.
         Avoid display:contents which destroys video rendering context on transition. */
      .videos-container:not(.split-mode) .screen-share-panel {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        /* A maximized share ends above the fixed toolbar. */
        padding-bottom: calc(var(--toolbar-reserve, 90px) + var(--video-off-strip-reserve, 0px));
        z-index: 2;
        /* With a PEOPLE tile maximized every share in here is hidden and
           the panel is an empty box over that tile: it must not take the
           tile's clicks. A maximized share takes its own (rule below).
           Pinned by "a maximized people tile takes clicks" in
           harness/layout.spec.ts. */
        pointer-events: none;
        /* With every share hidden the chips row is the only child: it
           sits at the top, not centred over a people tile (review I1). */
        justify-content: flex-start;
      }
      /* A maximized share and the chips take their own clicks. Pinned by
         "a maximized share takes clicks" in harness/layout.spec.ts. */
      .videos-container:not(.split-mode) .screen-share-panel > * {
        pointer-events: auto;
      }

      .people-panel {
        flex: 1;
        padding: 3px;
      }
      @media (min-aspect-ratio: 1/1) {
        .people-panel {
          min-width: 50px;
          min-height: 0;
          align-content: center;
        }
      }
      @media (max-aspect-ratio: 1/1) {
        .people-panel {
          min-height: 100px;
          min-width: 0;
          align-content: flex-start;
        }
      }

      .people-panel .video-container {
        margin: 2px;
      }

      .layout-transparent {
        display: contents;
      }

      .resize-overlay {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 100;
        cursor: col-resize;
      }

      .resize-handle {
        flex-shrink: 0;
        background: #4a5568;
        z-index: 10;
      }
      .resize-handle:hover {
        background: #667eea;
      }
      @media (min-aspect-ratio: 1/1) {
        .resize-handle { width: 6px; cursor: col-resize; }
      }
      @media (max-aspect-ratio: 1/1) {
        .resize-handle { height: 6px; cursor: row-resize; }
      }

      .video-el {
        width: 100%;
        height: 100%;
        object-fit: cover;
        /* Positioned (z-index auto) so the video joins the positioned
           paint group, where document order applies: it then covers the
           earlier peer-filmstrip host (position: absolute) instead of
           sitting below it — un-positioned content paints under ALL
           positioned siblings regardless of document order. z-index
           stays auto so .module-replace-content (z-index: 1) still
           covers it. Pinned by video-el-paint-order.test.ts. */
        position: relative;
      }

      .identicon canvas {
        width: 180px;
        height: 180px;
      }

      .single {
        height: min(98vh, 100%);
        width: min(98vw, 100%);
        max-height: 98vh;
        border: none;
      }

      .double {
        width: min(48.5%, 48.5vw);
        min-width: max(50px, 48.5vw);
      }

      .triplett {
        width: min(48.5%, 48.5vw, 84vh);
        min-width: min(84vh, max(50px, 48.5vw));
      }

      .quartett {
        width: min(48.5%, 48.5vw, 84vh);
        min-width: min(84vh, max(50px, 48.5vw));
      }

      .sextett {
        width: min(32.5%, 32.5vw);
        min-width: max(50px, 32.5vw);
      }

      .octett {
        width: min(32.5%, 32.5vw, 55vh);
        min-width: min(55vh, max(50px, 32.5vw));
      }

      .unlimited {
        width: min(24%, 24vw, 42vh);
        min-width: min(42vh, max(50px, 24vw));
      }

      /* Circle mode: 1:1 aspect ratio means height = width, so use
         tighter vh constraints to prevent vertical overflow.
         Triplett uses max(min(),min()) to auto-pick the better layout:
         wide viewport -> 3-per-row (32vw), square/tall -> 2+1 (47vh) */
      .video-container:not(.square-view):not(.screen-share).triplett {
        width: max(min(32%, 32vw, 95vh), min(48.5%, 48.5vw, 47vh));
        min-width: max(50px, min(32vw, 95vh), min(48.5vw, 47vh));
      }

      .video-container:not(.square-view):not(.screen-share).quartett {
        width: min(48.5%, 48.5vw, 47vh);
        min-width: min(47vh, max(50px, 48.5vw));
      }

      .video-container:not(.square-view):not(.screen-share).sextett {
        width: min(32.5%, 32.5vw, 47vh);
        min-width: min(47vh, max(50px, 32.5vw));
      }

      .video-container:not(.square-view):not(.screen-share).octett {
        width: min(32.5%, 32.5vw, 31vh);
        min-width: min(31vh, max(50px, 32.5vw));
      }

      .video-container:not(.square-view):not(.screen-share).unlimited {
        width: min(24%, 24vw, 23vh);
        min-width: min(23vh, max(50px, 24vw));
      }

      /* The people grid now fills a real, flex-sized box (no viewport units),
         so make it a size query container: tiles below can size themselves in
         cqw/cqh against this box, which tracks the visible pane and resizing.
         padding-bottom reserves the fixed toolbar's strip so the bottom tile
         clears it (and the cq basis excludes it). safe-center keeps centring
         while tiles fit, falling back to scrollable top-alignment when they
         don't. */
      .videos-container.auto-grid {
        /* Real CSS grid: exactly --cols per row, rows created as needed. Unlike
           flex-wrap this can never bump a tile to an extra row when the usable
           width drops (e.g. a classic scrollbar stealing ~14px) -- columns just
           narrow, the tile re-sizes in cqw, and no scrollbar feedback loop can
           form. scrollbar-gutter:stable keeps the width constant either way. */
        display: grid;
        grid-template-columns: repeat(var(--cols, 1), 1fr);
        /* Rows hug their tile (max-content) so short tiles (e.g. 16:9 in a
           tall window) don't sit alone in a 1fr row with huge gaps above and
           below. The grid block as a whole is then centered vertically by
           align-content. The min-tile floor is enforced by the tile's own
           width-formula max(--tile-min, ...). */
        grid-auto-rows: max-content;
        justify-items: center;
        align-items: center;
        justify-content: center;
        align-content: safe center;
        container-type: size;
        /* Seen by floating-ui (hoisted tooltips): container-type-containment.test.ts */
        contain: layout;
        box-sizing: border-box;
        /* The fixed toolbar's strip (toolbarReserve, layout.ts). */
        padding-bottom: calc(var(--toolbar-reserve, 90px) + var(--video-off-strip-reserve, 0px));
        overflow-y: auto;
        overflow-x: hidden;
        /* both-edges: the strip a classic scrollbar takes (Linux, Windows)
           is kept on the left too, so the tiles stay centered; with it on
           the right only, the right margin was 15px wider (2026-12-17). */
        scrollbar-gutter: stable both-edges;
      }

      /* Area-maximizing tile size. JS picks --cols/--rows (from the container
         aspect ratio) and --tile-aspect; CSS makes each tile the largest that
         fits both a 1/cols-wide and a 1/rows-tall slice of the container, in
         cqw/cqh so it can never overflow it and shrinks with the pane down to
         --tile-min (60px), below which the grid scrolls. 14px = per-tile
         margin+border. Higher specificity than the per-count classes. */
      .videos-container.auto-grid
        .video-container:not(.maximized):not(.screen-share) {
        /* Largest aspect-correct tile that fits its grid cell, sized in
           cqw/cqh so it tracks the real pane; centered in the cell by the
           grid's justify/align-items. 14px = per-tile margin+border. */
        width: max(
          var(--tile-min, 60px),
          min(
            calc(100cqw / var(--cols, 1) - 14px),
            calc((100cqh / var(--rows, 1) - 14px) * var(--tile-aspect, 1))
          )
        );
        min-width: 0;
        max-width: 100cqw;
      }

      /* Tiles that fill the room (decideTileFill, layout.ts): 1/cols of
         the width and 1/rows of the height, the video cropped by
         object-fit: cover. A filled tile is always a rectangle
         (_tileIsCircle). aspect-ratio: auto drops 16:9; the selector
         outranks the auto-grid width rule above and .single. Field reports
         2026-12-17. */
      /* Filled tiles fit the room, so nothing scrolls and no scrollbar
         strip is kept: the margins are equal and the tiles use the full
         width. */
      .videos-container.auto-grid.fill-tiles {
        overflow-y: hidden;
        scrollbar-gutter: auto;
      }
      .videos-container.auto-grid.fill-tiles
        .video-container.square-view:not(.self-thumbnail):not(.maximized):not(.screen-share) {
        aspect-ratio: auto;
        width: calc(100cqw / var(--cols, 1) - 14px);
        height: calc(100cqh / var(--rows, 1) - 14px);
        min-width: 0;
        max-width: none;
        max-height: none;
      }

      /* When the last row has a single item (JS sets --last-spans=cols), have
         it span the full row so justify-items:center centers it between the
         columns above instead of leaving it left-anchored in column 1.
         Descendant combinator (not >) because the tiles live inside a
         display:contents wrapper (.layout-transparent), so they aren't direct
         children of .videos-container in the DOM. :last-child still matches
         the last .video-container in its DOM parent (the wrapper). */
      .videos-container.auto-grid
        .video-container:last-child:not(.maximized):not(.screen-share) {
        grid-column: span var(--last-spans, 1);
      }

      /* People panel: use container query units so videos size
         relative to the panel, not the full viewport.
         Tiles use reduced margins (2px) inside the panel, so
         percentage widths fit tightly with minimal gaps. */
      .people-panel .single {
        height: min(98cqh, 100%);
        width: min(98cqw, 100%);
        max-height: 98cqh;
      }
      .people-panel .double {
        width: min(98%, 98cqw);
        min-width: 0;
        max-height: 49cqh;
      }
      .people-panel .triplett {
        width: min(98%, 98cqw);
        min-width: 0;
        max-height: 32cqh;
      }
      .people-panel .quartett {
        width: min(49%, 49cqw);
        min-width: 0;
        max-height: 49cqh;
      }
      .people-panel .sextett {
        width: min(49%, 49cqw);
        min-width: 0;
        max-height: 32cqh;
      }
      .people-panel .octett {
        width: min(49%, 49cqw);
        min-width: 0;
        max-height: 24cqh;
      }
      .people-panel .unlimited {
        width: min(32%, 32cqw);
        min-width: 0;
        max-height: 24cqh;
      }

      /* Screen share panel: screen shares are 16:9, so stack vertically
         for 2 (full width, 49% height each) to maximize visible area.
         For 3+, use a grid that constrains both dimensions. */
      .screen-share-panel > * {
        flex: 1;
        min-height: 0;
        width: 100%;
      }

      /* The chips row is not a share: it keeps its own height and width
         (the rule above would give it an equal part of the panel, which
         left a hidden share's room empty). Pinned by the hidden-share
         case in harness/layout.spec.ts. */
      .screen-share-panel > .hidden-shares {
        flex: none;
        width: auto;
      }

      .screen-share-panel .single {
        height: min(98cqh, 100%);
        //width: min(98cqw, 100%);
        max-height: 98cqh;
      }
      .screen-share-panel .double {
        width: 100%;
        min-width: 0;
        max-height: 49cqh;
      }
      /* Panel is column-stacked (flex-direction: column, nowrap); width is
         supplied by the .screen-share-panel > * rule above. Per-count rules
         only need to cap height. */
      .screen-share-panel .triplett {
        min-width: 0;
        max-height: 32cqh;
      }
      .screen-share-panel .quartett {
        min-width: 0;
        max-height: 24cqh;
      }
      .screen-share-panel .sextett {
        min-width: 0;
        max-height: 16cqh;
      }
      .screen-share-panel .octett {
        min-width: 0;
        max-height: 12cqh;
      }
      .screen-share-panel .unlimited {
        min-width: 0;
        max-height: 9cqh;
      }

      /* People panel, circle tiles: each circle takes the largest size
         that some columns-by-rows arrangement of the class's tile count
         allows in the panel (max over the arrangements of the smaller of
         the cell's width and height), and flex-wrap then lays out that
         arrangement. So a wide, short panel (portrait window, panel
         under the share) puts the circles side by side and a tall one
         stacks them. The 9px is a tile's border and margin (8px) plus
         1px against rounding. A class that covers two counts (sextett:
         5 and 6) uses the larger; unlimited sizes for 12 as before.
         max-height: none takes off the generic per-count height caps
         above, which would make an oval. min-width: 0 is needed because
         the base circle rules set a min-width in viewport units at
         higher specificity than the generic people-panel rules.
         Pinned by "people-panel circles use the panel in either
         direction" in harness/layout.spec.ts. */
      .people-panel .video-container:not(.square-view):not(.screen-share).double {
        width: max(
          min(calc(100cqw / 1 - 9px), calc(100cqh / 2 - 9px)),
          min(calc(100cqw / 2 - 9px), calc(100cqh / 1 - 9px))
        );
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container:not(.square-view):not(.screen-share).triplett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc(100cqh / 3 - 9px)),
          min(calc(100cqw / 2 - 9px), calc(100cqh / 2 - 9px)),
          min(calc(100cqw / 3 - 9px), calc(100cqh / 1 - 9px))
        );
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container:not(.square-view):not(.screen-share).quartett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc(100cqh / 4 - 9px)),
          min(calc(100cqw / 2 - 9px), calc(100cqh / 2 - 9px)),
          min(calc(100cqw / 4 - 9px), calc(100cqh / 1 - 9px))
        );
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container:not(.square-view):not(.screen-share).sextett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc(100cqh / 6 - 9px)),
          min(calc(100cqw / 2 - 9px), calc(100cqh / 3 - 9px)),
          min(calc(100cqw / 3 - 9px), calc(100cqh / 2 - 9px)),
          min(calc(100cqw / 6 - 9px), calc(100cqh / 1 - 9px))
        );
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container:not(.square-view):not(.screen-share).octett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc(100cqh / 8 - 9px)),
          min(calc(100cqw / 2 - 9px), calc(100cqh / 4 - 9px)),
          min(calc(100cqw / 3 - 9px), calc(100cqh / 3 - 9px)),
          min(calc(100cqw / 4 - 9px), calc(100cqh / 2 - 9px)),
          min(calc(100cqw / 8 - 9px), calc(100cqh / 1 - 9px))
        );
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container:not(.square-view):not(.screen-share).unlimited {
        width: max(
          min(calc(100cqw / 1 - 9px), calc(100cqh / 12 - 9px)),
          min(calc(100cqw / 2 - 9px), calc(100cqh / 6 - 9px)),
          min(calc(100cqw / 3 - 9px), calc(100cqh / 4 - 9px)),
          min(calc(100cqw / 4 - 9px), calc(100cqh / 3 - 9px)),
          min(calc(100cqw / 6 - 9px), calc(100cqh / 2 - 9px)),
          min(calc(100cqw / 12 - 9px), calc(100cqh / 1 - 9px))
        );
        min-width: 0;
        max-height: none;
      }

      /* People panel, rectangle tiles: the same rule as the circles above
         at 16:9. Each tile takes the largest width that some
         columns-by-rows arrangement allows, where a cell's height limits
         the width to 16/9 of it. height: auto and max-height: none let
         aspect-ratio set the height: the generic per-count rules set a
         full width and capped the height, which made a wide, short strip
         and cropped the video (field report 2026-12-17). Pinned by
         "people-panel rectangles keep 16:9" in harness/layout.spec.ts. */
      .people-panel .video-container.square-view.single {
        width: min(calc(100cqw / 1 - 9px), calc((100cqh / 1 - 9px) * 16 / 9));
        height: auto;
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container.square-view.double {
        width: max(
          min(calc(100cqw / 1 - 9px), calc((100cqh / 2 - 9px) * 16 / 9)),
          min(calc(100cqw / 2 - 9px), calc((100cqh / 1 - 9px) * 16 / 9))
        );
        height: auto;
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container.square-view.triplett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc((100cqh / 3 - 9px) * 16 / 9)),
          min(calc(100cqw / 2 - 9px), calc((100cqh / 2 - 9px) * 16 / 9)),
          min(calc(100cqw / 3 - 9px), calc((100cqh / 1 - 9px) * 16 / 9))
        );
        height: auto;
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container.square-view.quartett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc((100cqh / 4 - 9px) * 16 / 9)),
          min(calc(100cqw / 2 - 9px), calc((100cqh / 2 - 9px) * 16 / 9)),
          min(calc(100cqw / 4 - 9px), calc((100cqh / 1 - 9px) * 16 / 9))
        );
        height: auto;
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container.square-view.sextett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc((100cqh / 6 - 9px) * 16 / 9)),
          min(calc(100cqw / 2 - 9px), calc((100cqh / 3 - 9px) * 16 / 9)),
          min(calc(100cqw / 3 - 9px), calc((100cqh / 2 - 9px) * 16 / 9)),
          min(calc(100cqw / 6 - 9px), calc((100cqh / 1 - 9px) * 16 / 9))
        );
        height: auto;
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container.square-view.octett {
        width: max(
          min(calc(100cqw / 1 - 9px), calc((100cqh / 8 - 9px) * 16 / 9)),
          min(calc(100cqw / 2 - 9px), calc((100cqh / 4 - 9px) * 16 / 9)),
          min(calc(100cqw / 3 - 9px), calc((100cqh / 3 - 9px) * 16 / 9)),
          min(calc(100cqw / 4 - 9px), calc((100cqh / 2 - 9px) * 16 / 9)),
          min(calc(100cqw / 8 - 9px), calc((100cqh / 1 - 9px) * 16 / 9))
        );
        height: auto;
        min-width: 0;
        max-height: none;
      }
      .people-panel .video-container.square-view.unlimited {
        width: max(
          min(calc(100cqw / 1 - 9px), calc((100cqh / 12 - 9px) * 16 / 9)),
          min(calc(100cqw / 2 - 9px), calc((100cqh / 6 - 9px) * 16 / 9)),
          min(calc(100cqw / 3 - 9px), calc((100cqh / 4 - 9px) * 16 / 9)),
          min(calc(100cqw / 4 - 9px), calc((100cqh / 3 - 9px) * 16 / 9)),
          min(calc(100cqw / 6 - 9px), calc((100cqh / 2 - 9px) * 16 / 9)),
          min(calc(100cqw / 12 - 9px), calc((100cqh / 1 - 9px) * 16 / 9))
        );
        height: auto;
        min-width: 0;
        max-height: none;
      }

      .btn-stop {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        background: #9c0f0f;
        margin: 0 3px;
        border-radius: 50%;
        width: 52px;
        flex: 0 1 auto;
        min-width: 18px;
        aspect-ratio: 1;
        cursor: pointer;
      }

      .btn-stop:hover {
        background: #dc4a4a;
      }

      .btn-stop.disabled,
      .btn-stop.disabled:hover {
        background: #9c0f0f;
        opacity: 0.5;
        cursor: not-allowed;
      }

      .hangup-icon {
        width: 48%;
        height: auto;
        aspect-ratio: 1;
        color: #facece;
      }

      .toggle-btn-icon {
        width: 66%;
        height: auto;
        aspect-ratio: 1;
        /* color: #e7d9aa; */
        color: #facece;
      }

      .btn-icon-off {
        color: #6482c9;
      }

      .toggle-btn {
        position: relative;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        background: #17529f;
        margin: 0 3px;
        border-radius: 50%;
        /* 52px by default, smaller when the row is short of room. */
        width: 52px;
        flex: 0 1 auto;
        min-width: 18px;
        aspect-ratio: 1;
        cursor: pointer;
      }

      .toggle-sub-btn {
        background: #22365c;
        border-radius: 50%;
        /* Scales with the button, 16px at the default size. */
        width: 31%;
        height: 31%;
        max-width: 16px;
        max-height: 16px;
        box-sizing: content-box;
        position: absolute;
        bottom: 0px;
        right: 0px;
        border: 2px solid #0e142c;
        color: #6482c9;
      }

      .toggle-sub-btn:hover {
        background: #17529f;
      }

      /* Transcription-button status dot. Sits in the top-right of
         the toolbar circle. Yellow = module activated but mic muted
         (paused); green = actively transcribing. Only rendered when
         the transcription module is activated, so the button-color
         stays blue throughout and the dot tells the user whether
         audio is really flowing. */
      .transcription-status-dot {
        position: absolute;
        top: 2px;
        right: 2px;
        width: 12px;
        height: 12px;
        border-radius: 50%;
        border: 2px solid #0e142c;
        box-sizing: border-box;
      }

      .transcription-status-dot.paused {
        background: #e7a008;
      }
      .transcription-status-dot.starting {
        background: #6aa7ff;
        animation: transcription-dot-pulse 0.8s ease-in-out infinite;
      }

      .transcription-status-dot.live {
        background: #7adc7a;
        /* gentle pulse so the user gets a live indicator */
        animation: transcription-dot-pulse 1.6s ease-in-out infinite;
      }

      @keyframes transcription-dot-pulse {
        0%, 100% { box-shadow: 0 0 0 0 rgba(122, 220, 122, 0.5); }
        50% { box-shadow: 0 0 0 4px rgba(122, 220, 122, 0); }
      }

      .btn-off {
        background: #22365c;
      }

      /* Task 6 surface 1: unfulfilled-intent badge on a toggle button.
         The button already shows what the user ASKED for; the badge shows
         reality lags — amber-pulsing while the reconciler is still trying
         (pending), static red once it has given up (failed). */
      .intent-badge::after {
        content: '';
        position: absolute;
        top: 2px;
        right: 2px;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        border: 2px solid #0e142c;
        box-sizing: border-box;
      }

      .intent-badge-pending::after {
        background: #f0a500;
        animation: intent-badge-pulse 1.2s ease-in-out infinite;
      }

      .intent-badge-failed::after {
        background: #d0342c;
      }

      @keyframes intent-badge-pulse {
        0%,
        100% {
          opacity: 1;
        }
        50% {
          opacity: 0.3;
        }
      }

      /* Task 6 surface 3: room-level carrier banner (signal carrier down). */
      .carrier-banner {
        margin: 4px auto 0;
        padding: 4px 12px;
        border-radius: 6px;
        background: #5a3a00;
        color: #ffd27f;
        font-size: 14px;
        text-align: center;
        max-width: 90%;
      }

      /* After .carrier-banner, whose colours it overrides: the element
         carries both classes and this is not a carrier warning. */
      .system-audio-banner {
        background: #123a2a;
        color: #9be8c4;
      }

      .audio-input-sources {
        position: absolute;
        align-items: flex-start;
        bottom: 20px;
        left: calc(100% - 20px);
        z-index: 1;
        background: #0e142c;
        color: #e4e8ff;
        border-radius: 8px;
        font-size: 15px;
        width: 170px;
        padding: 6px;
        cursor: default;
        /* Menu opens upward from the bottom toolbar; cap height to the
           viewport so it scrolls instead of clipping off the top of the
           window in short/embedded panes. */
        max-height: calc(100vh - 90px);
        overflow-y: auto;
      }

      /* The gear sits at the far-right of the toolbar, so open its menu
         leftward (anchored to the button's right edge) and lift it up a bit
         to keep it clear of the window edge. */
      .view-settings-menu {
        left: auto;
        right: 8px;
        bottom: 34px;
        width: 130px;
      }

      /* The connection and transcription buttons sit at the right of the
         toolbar, so their menus open leftward, like the gear's. After
         .audio-input-sources, whose left they override. */
      .connection-menu,
      .transcription-menu {
        left: auto;
        right: 8px;
        bottom: 34px;
        text-align: left;
      }

      .connection-menu {
        width: max-content;
        max-width: min(380px, calc(100vw - 32px));
        padding: 0;
        font-size: 14px;
      }

      .transcription-menu {
        width: 180px;
      }

      /* With the stand-alone app's speech model list below the toggle. */
      .transcription-menu.with-models {
        width: 290px;
        max-width: calc(100vw - 32px);
      }

      /* Title flush left; items flush left but indented under it. */
      .view-settings-menu .input-source-title {
        text-align: left;
      }

      .view-settings-menu .audio-source {
        box-sizing: border-box;
        padding-left: 14px;
      }

      .input-source-title {
        text-align: right;
        width: 100%;
        font-size: 12px;
        color: white;
        margin-top: -3px;
        color: #a4c3ff;
      }

      .audio-source {
        width: calc(100% - 6px);
        flex: 1;
        align-items: flex-start;
        text-align: left;
        padding: 3px;
        border-radius: 5px;
        cursor: pointer;
      }

      .audio-source:hover {
        background: #263368;
      }

      .system-audio-divider {
        height: 1px;
        margin: 6px 0;
        background: rgba(255, 255, 255, 0.25);
      }
      .audio-source.disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      /*
      .toggle-btn:hover {
        background: #17529f;
      }

      .toggle-btn:hover:not(.btn-off) {
        background: #22365c;
      }
      */

      .toggles-panel {
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: center;
        position: fixed;
        font-size: 19px;
        /* Above a phone's home indicator; env() is 0 elsewhere. */
        bottom: calc(10px + env(safe-area-inset-bottom, 0px));
        /* Beside the docked side panel, not under it. */
        right: calc(10px + var(--side-panel-width, 0px));
        transition: right var(--side-panel-slide-time) ease;
        padding: 7px 10px;
        box-sizing: border-box;
        max-width: calc(100vw - 20px - var(--side-panel-width, 0px));
        border-radius: 37px;
        background: #0e142c;
        color: #facece;
        box-shadow: 0 0 3px 2px #050b21;
        /* left: calc(50% - 150px); */
      }

      /* A button inside a dropdown (the timer's start button): the
         <sl-dropdown> is the flex item, so it takes the button's size and
         shrink and margins, and the button fills it. Without
         this the dropdown kept 52px while the row's other buttons shrank. */
      .toggles-panel sl-dropdown {
        display: block;
        width: 52px;
        margin: 0 3px;
        flex: 0 1 auto;
        min-width: 18px;
      }
      .toggles-panel sl-dropdown > .toggle-btn {
        width: auto;
        margin: 0;
      }

      /*
       * Toolbar sizing. The buttons are 52px wide (.toggle-btn) when the
       * row has room and shrink together when it does not: the panel is
       * at most the window's width and never wraps, each button is a
       * shrinkable flex item, its height follows its width
       * (aspect-ratio), and the icons are a fraction of the button. So
       * the size at which the row fits does not depend on how many
       * buttons there are. This replaces three window-width steps
       * (600/460/380px), which were chosen for fewer buttons and left one
       * or two buttons on a second row at the widths between them.
       * Pinned by "the toolbar stays on one row" in harness/layout.spec.ts.
       */

      /*
       * A phone (_phone, PHONE_QUERY): one row of five or six large
       * buttons and a sheet. Shrinking the full row, as above, left about
       * 26px buttons on a 400px screen, and a tap on a button opened its
       * chevron menu (Android test build, 2026-12-15). Wrapping it took
       * two rows of the screen. The buttons are 54px and shrink to 44px
       * (the smallest touch target iOS asks for) on a narrow screen; six
       * fit at 360px. Pinned by "on a phone" in harness/layout.spec.ts
       * and by __tests__/phone-toolbar.test.ts.
       */
      .toggles-panel.phone {
        left: calc(10px + env(safe-area-inset-left, 0px));
        right: calc(10px + env(safe-area-inset-right, 0px));
        max-width: none;
        justify-content: space-between;
        padding: 6px;
      }
      .toggles-panel.phone .toggle-btn,
      .toggles-panel.phone .btn-stop {
        width: 54px;
        min-width: 44px;
        flex: 0 1 auto;
        margin: 0 2px;
      }
      .toggles-panel.phone .toggle-sub-btn,
      .more-sheet .toggle-sub-btn {
        display: none;
      }
      .more-sheet {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 20;
        box-sizing: border-box;
        max-height: 70vh;
        overflow-y: auto;
        padding: 14px 14px calc(18px + env(safe-area-inset-bottom, 0px));
        border-radius: 20px 20px 0 0;
        background: #0e142c;
        color: #e4e8ff;
        box-shadow: 0 -2px 10px 2px #050b21;
        font-size: 17px;
      }
      .sheet-buttons {
        display: flex;
        flex-direction: row;
        justify-content: space-evenly;
        align-items: center;
        padding-bottom: 10px;
      }
      .sheet-buttons:empty {
        display: none;
      }
      .more-sheet .toggle-btn,
      .more-sheet sl-dropdown {
        width: 54px;
        flex: 0 0 auto;
      }
      .sheet-row {
        display: flex;
        flex-direction: row;
        align-items: center;
        min-height: 48px;
        padding: 0 6px;
        border-top: 1px solid #22365c;
        cursor: pointer;
      }
      .sheet-row-icon {
        font-size: 22px;
        color: #a4c3ff;
        margin-right: 14px;
      }
      .sheet-row-label {
        flex: 1;
        text-align: left;
      }
      .sheet-row-chevron {
        font-size: 22px;
        color: #6482c9;
      }
      .sheet-section {
        padding: 0 6px 10px 42px;
      }
      /* A desktop menu body inside the sheet: in the flow, full width. */
      .more-sheet .audio-input-sources {
        position: static;
        width: auto;
        max-height: none;
        overflow: visible;
        padding: 0;
        background: none;
        font-size: 16px;
        align-items: stretch;
      }
      .more-sheet .input-source-title {
        text-align: left;
        font-size: 13px;
        margin: 8px 0 2px;
      }
      .more-sheet .audio-source {
        width: auto;
        padding: 10px 4px;
      }

      /* The room's draggable pane (the live transcript): its container,
         title bar and close button. */
      .floating-pane {
        position: fixed;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        background: rgba(14, 20, 44, 0.96);
        border: 1px solid #2a3660;
        border-radius: 8px;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
        /* Unselected items read as plain text, not as disabled ones
           (disabled keeps opacity 0.5, as in the source menus). */
        color: #e4e8ff;
        font-family: system-ui, sans-serif;
        text-align: left;
      }

      .floating-pane-title {
        display: flex;
        flex-shrink: 0;
        align-items: center;
        gap: 6px;
        padding: 6px 6px 6px 10px;
        background: rgba(42, 54, 96, 0.6);
        font-size: 14px;
        font-weight: 500;
        white-space: nowrap;
        cursor: move;
        user-select: none;
        touch-action: none;
      }

      .floating-pane-title sl-icon {
        flex-shrink: 0;
        font-size: 16px;
      }

      .floating-pane-close {
        flex-shrink: 0;
        margin-left: auto;
        padding: 0 4px;
        border: none;
        background: transparent;
        color: #e4e8ff;
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }

      .transcription-pane {
        /* Top right by default;
           dragging writes left/top inline. */
        top: 60px;
        right: 10px;
        z-index: 9;
        width: 360px;
        max-height: 260px;
        font-size: 12px;
      }

      .transcription-pane-subtitle {
        min-width: 0;
        color: #9aa5c9;
        font-weight: 400;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .transcribing-icon {
        color: #5ee69c;
        height: 24px;
        width: 24px;
      }

      .transcription-pane-body {
        overflow-y: auto;
        padding: 6px 0;
        max-height: 220px;
        scroll-behavior: smooth;
      }

      .transcription-pane-body transcript-view {
        padding: 0 8px;
        --transcript-text-color: #d8dce8;
        --transcript-muted-color: #7a88b0;
      }

      .custom-log-dialog {
        display: flex;
        align-items: center;
        justify-content: center;
        position: fixed;
        top: 0;
        right: 0;
        bottom: 0;
        left: 0;
        z-index: 20;
      }

      .custom-log-dialog .panel {
        background: white;
        padding: 30px;
        border-radius: 10px;
        box-shadow: 0 0 2px 2px #c3c3c3;
      }

      sl-icon-button::part(base) {
        color: #24d800;
      }
      sl-icon-button::part(base):hover,
      sl-icon-button::part(base):focus {
        color: #8dff76;
      }
      sl-icon-button::part(base):active {
        color: #8dff76;
      }

      /* The room's tooltip colors. The video-off strip item carries them
         too, for the name tooltip in agent-avatar's shadow root. */
      .tooltip-filled,
      .video-off-strip-item {
        --sl-tooltip-background-color: #c3c9eb;
        --sl-tooltip-arrow-size: 6px;
        --sl-tooltip-border-radius: 5px;
        --sl-tooltip-padding: 4px;
        --sl-tooltip-font-size: 14px;
        --sl-tooltip-color: #0d1543;
        --sl-tooltip-font-family: 'Ubuntu', sans-serif;
      }

      .reconnect-menu {
        background: #0e142c;
        border-radius: 8px;
        padding: 4px 0;
        font-size: 15px;
        color: #c3c9eb;
      }

      .reconnect-menu-item::part(base) {
        font-size: 14px;
        color: #c3c9eb;
        padding: 2px 10px;
        text-align: left;
      }

      .reconnect-menu-item::part(prefix) {
        margin-inline-end: 8px;
      }

      .reconnect-menu-item::part(base):hover {
        background: #263368;
        color: white;
      }

      /* sl dialog styles below */
      sl-dialog::part(panel) {
        background: white;
        min-width: 600px;
      }

      /* The Resonance call skin (stand-alone app). resonanceSkinTokens sets the
         dark token values on this host, under the skin only, and the page's appearance never
         reaches the call: it stays dark in both. */
      /* The design's bar: full width along the bottom of the call area (left
         of the docked side panel), flush to the edge. toolbarReserve reads
         its measured top, so the layout follows its height. */
      :host([skin='resonance']) .toggles-panel {
        left: 0;
        right: var(--side-panel-width, 0px);
        bottom: 0;
        max-width: none;
        justify-content: center;
        background: var(--bg-chrome);
        border-top: 1px solid var(--line);
        border-radius: 0;
        box-shadow: none;
        padding: 8px 10px calc(24px + env(safe-area-inset-bottom, 0px));
        font-family: var(--font);
      }
      :host([skin='resonance']) {
        font-family: var(--font);
        background: var(--bg);
      }
      :host([skin='resonance']) main,
      :host([skin='resonance']) .videos-container {
        background: var(--bg);
      }
      :host([skin='resonance']) .primary-font,
      :host([skin='resonance']) .secondary-font,
      :host([skin='resonance']) .tertiary-font,
      :host([skin='resonance']) avatar-with-nickname {
        font-family: var(--font);
      }
      :host([skin='resonance']) .room-name {
        font-family: var(--font);
        /* Absolute against the viewport (no positioned ancestor), so
           <presence-root>'s safe-area padding does not move it: start
           below the status bar and a landscape cut-out (viewport-fit=cover). */
        top: calc(14px + env(safe-area-inset-top, 0px));
        bottom: auto;
        left: calc(16px + env(safe-area-inset-left, 0px));
        flex-direction: column;
        align-items: flex-start;
        font-size: 15px;
        font-weight: 700;
        line-height: 1.2;
        white-space: nowrap;
        color: var(--ink);
        z-index: 2;
      }
      /* The design's back arrow, on the room name's left (_renderSkinBack). */
      :host([skin='resonance']) .room-name:has(.skin-back) {
        padding-left: 32px;
      }
      :host([skin='resonance']) .skin-back {
        position: absolute;
        left: 0;
        top: 0;
        width: 28px;
        height: 28px;
        padding: 0;
        border: none;
        border-radius: 50%;
        background: transparent;
        color: var(--ink);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      :host([skin='resonance']) .skin-back:hover {
        background: var(--line, rgba(127, 127, 127, 0.15));
      }
      :host([skin='resonance']) .room-people {
        font-size: 12px;
        font-weight: 500;
        color: var(--mute);
      }
      /* A button's column: wide enough for its label, which sits under it. */
      :host([skin='resonance']) .skin-slot {
        display: flex;
        flex-direction: column;
        align-items: center;
        flex: 0 1 74px;
        width: 74px;
        min-width: 40px;
      }
      /* A button that rendered nothing (an html\`\` stub, a seam that is absent)
         leaves its column or tile empty: it takes no room. */
      :host([skin='resonance']) .skin-slot:empty,
      .skin-sheet .sheet-tile:empty {
        display: none !important;
      }
      :host([skin='resonance']) .toggle-btn {
        width: 48px;
        margin: 0;
        border-radius: 16px;
        background: var(--raised);
        color: var(--ink);
      }
      :host([skin='resonance']) .toggles-panel sl-dropdown {
        width: 48px;
        margin: 0;
      }
      :host([skin='resonance']) .toggles-panel sl-dropdown > .toggle-btn {
        width: 48px;
      }
      :host([skin='resonance']) .toggle-btn:hover {
        background: var(--line-strong);
      }
      /* A toggle that is on (panel open, hand raised) takes the accent. */
      :host([skin='resonance']) .toggle-btn[data-skin-on] {
        background: var(--accent);
        color: var(--on-accent);
      }
      :host([skin='resonance']) .toggle-btn[data-skin-on]:hover {
        background: var(--accent-hover);
      }
      /* Lucide icons replace the classic ones. */
      :host([skin='resonance']) .toggle-btn-icon,
      :host([skin='resonance']) .hangup-icon {
        display: none;
      }
      :host([skin='resonance']) .skin-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        line-height: 0;
      }
      :host([skin='resonance']) .toggle-sub-btn {
        background: var(--line-strong);
        color: var(--ink-2);
        border-color: var(--surface);
        bottom: -3px;
        right: -3px;
      }
      :host([skin='resonance']) .toggle-btn::before,
      :host([skin='resonance']) .btn-stop::before {
        content: attr(data-label);
        position: absolute;
        top: calc(100% + 6px);
        left: 50%;
        transform: translateX(-50%);
        width: 74px;
        text-align: center;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        font-size: 11px;
        font-weight: 600;
        color: var(--ink-2);
        pointer-events: none;
      }
      :host([skin='resonance']) .btn-stop {
        width: 48px;
        margin: 0;
        border-radius: 16px;
        background: var(--danger);
        color: #fff;
        position: relative;
      }
      :host([skin='resonance']) .video-container {
        border-radius: 16px;
        border: none;
        background: var(--tile-gradient);
      }
      :host([skin='resonance']) .tile-meta.square avatar-with-nickname {
        background: #000000b3;
        border-radius: 8px;
      }

      /* The phone under the skin (_phone): the design's row of six, labels
         under the buttons, and the More sheet as a bottom sheet on --surface
         (Call-phone, Call-more-phone). The call keeps room-view's own phone
         decision (PHONE_QUERY), not the skin's width rule. */
      :host([skin='resonance']) .toggles-panel.phone {
        justify-content: space-around;
        padding: 8px 4px calc(24px + env(safe-area-inset-bottom, 0px));
      }
      :host([skin='resonance']) .toggles-panel.phone .skin-slot {
        flex: 1 1 0;
        width: auto;
        min-width: 0;
      }
      :host([skin='resonance']) .toggles-panel.phone .toggle-btn,
      :host([skin='resonance']) .toggles-panel.phone .btn-stop {
        width: 48px;
        min-width: 44px;
        margin: 0;
      }
      :host([skin='resonance']) .sheet-scrim {
        position: fixed;
        inset: 0;
        z-index: 19;
        background: var(--scrim);
      }
      :host([skin='resonance']) .more-sheet.skin-sheet {
        background: var(--surface);
        color: var(--ink);
        box-shadow: none;
        font: 400 14px/1.2 var(--font);
        padding: 8px 16px calc(18px + env(safe-area-inset-bottom, 0px));
      }
      .skin-sheet .sheet-grabber {
        width: 36px;
        height: 4px;
        margin: 0 auto 12px;
        border-radius: 2px;
        background: var(--line-strong);
      }
      .skin-sheet .sheet-title {
        font: 800 18px/1.2 var(--font);
        margin-bottom: 12px;
      }
      .skin-sheet .sheet-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
      }
      .skin-sheet .sheet-tile {
        min-width: 0;
      }
      .skin-sheet .sheet-tile sl-tooltip,
      .skin-sheet .sheet-tile sl-dropdown {
        display: block;
        width: 100%;
      }
      :host([skin='resonance']) .skin-sheet .sheet-tile .toggle-btn {
        position: relative;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        width: 100%;
        height: 66px;
        border-radius: var(--r-md);
        background: var(--raised);
      }
      :host([skin='resonance']) .skin-sheet .sheet-tile .toggle-btn[data-skin-on] {
        background: var(--accent);
        color: var(--on-accent);
      }
      :host([skin='resonance']) .skin-sheet .sheet-tile .toggle-btn::before {
        position: static;
        transform: none;
        order: 2;
        width: auto;
        max-width: 100%;
        font-size: 13px;
        font-weight: 700;
        color: inherit;
      }
      .skin-sheet .sheet-heading {
        margin: 20px 0 6px;
        font: 700 12px/1 var(--font);
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--mute);
      }
      .skin-sheet .skin-row {
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: 52px;
        padding: 4px 4px;
        cursor: pointer;
      }
      .skin-sheet .row-tile {
        flex: none;
        width: 36px;
        height: 36px;
        border-radius: var(--r-md);
        background: var(--raised);
        color: var(--ink-2);
        display: grid;
        place-items: center;
      }
      .skin-sheet .row-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .skin-sheet .row-title {
        font: 700 15px/1.2 var(--font);
      }
      .skin-sheet .row-sub {
        font: 400 13px/1.2 var(--font);
        color: var(--mute);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .skin-sheet .sheet-section {
        padding: 0 4px 10px 52px;
      }
      .skin-sheet .switch {
        flex: none;
        width: 40px;
        height: 24px;
        border-radius: 12px;
        background: var(--line-strong);
        position: relative;
      }
      .skin-sheet .switch.on {
        background: var(--accent);
      }
      .skin-sheet .switch .knob {
        position: absolute;
        top: 3px;
        left: 3px;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background: var(--ink);
      }
      .skin-sheet .switch.on .knob {
        left: 19px;
        background: var(--on-accent);
      }
    `,
  ];
}

/** The Resonance toolbar's short labels and icons (design: Style-sheet-2
 *  call controls), by slot key. `toggle` buttons show the accent when on;
 *  mic, camera, More and Leave never do. */
function skinButton(
  key: string,
  off: boolean,
): { label: string; icon: RzIconName; toggle: boolean } | undefined {
  switch (key) {
    case 'mic': return { label: off ? msg('Unmute') : msg('Mute'), icon: off ? 'micoff' : 'mic', toggle: false };
    case 'camera': return { label: msg('Camera'), icon: off ? 'videooff' : 'video', toggle: false };
    case 'hand': return { label: msg('Hand'), icon: 'hand', toggle: true };
    case 'wal': return { label: msg('Asset'), icon: 'clip', toggle: true };
    case 'share': return { label: msg('Share screen'), icon: 'share', toggle: true };
    case 'timer': return { label: msg('Timer'), icon: 'timer', toggle: true };
    case 'hearth': return { label: msg('Thread'), icon: 'chat', toggle: true };
    case 'transcribe': return { label: msg('Transcribe'), icon: 'file', toggle: true };
    case 'stats': return { label: msg('Stats'), icon: 'activity', toggle: true };
    case 'settings': return { label: msg('More'), icon: 'more', toggle: false };
    case 'more': return { label: msg('More'), icon: 'more', toggle: false };
    case 'minimize': return { label: msg('Minimize'), icon: 'minimize', toggle: false };
    case 'leave': return { label: msg('Leave'), icon: 'leave', toggle: false };
    default: return undefined;
  }
}

function streamInfoToTrackStatus(
  info: StreamAndTrackInfo | undefined,
  kind: 'audio' | 'video'
): 'on' | 'muted' | 'off' {
  if (!info || !info.stream) return 'off';
  const track = info.tracks.find(t => t.kind === kind);
  if (!track) return 'off';
  return track.muted ? 'muted' : 'on';
}

/**
 * A device's row text. `fallback` names a device the browser gives no
 * label: Android's WebView lists its default microphone and speaker with
 * an empty label, which showed as a check mark beside nothing.
 */
function deviceLabel(label: string, fallback: string): string {
  if (label === 'Default') return 'System Default';
  return label || fallback;
}

/** A touch screen under 600px wide. See `RoomView._phone`. */
export const PHONE_QUERY = '(pointer: coarse) and (max-width: 600px)';

type SheetSection = 'audio' | 'video' | 'connection' | 'transcription' | 'settings';
