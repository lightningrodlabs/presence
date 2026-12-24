import {
  AgentPubKey,
  AgentPubKeyB64,
  decodeHashFromBase64,
  encodeHashToBase64,
} from '@holochain/client';
import { Clock, systemClock } from './clock';
import {
  computeActiveAgents,
  computePresentPeers,
  isMediaLive,
  lastSeenBucket,
  MEDIA_LIVE_WINDOW_MS,
  OBSERVER_FRESHNESS_MS,
  PING_INTERVAL,
  PRESENT_STALENESS_MS,
} from './presence-policy';
import {
  decideSpeaker,
  initialSpeakerState,
  SPEAKER_SAMPLE_INTERVAL_MS,
  type SpeakerSample,
  type SpeakerState,
} from './speaker-policy';
import { buildPeerLinkSnapshot, decideAudioLink } from './peer-link-policy';
import { initialPeerRecord, nextConnectionEpoch, prunePendingInits, type PeerRecord } from './peer-record';
import { PROFILE_MODULE_ID, ProfileExchange } from './profile-exchange';
import { readDiagnosticSharing } from './diagnostic-sharing';
import { buildIdentity, describeBuildIdentity, type BuildIdentity } from './build-identity';
import { FsmTransport } from './transport';
import type { PeerTransport } from './transport';
import {
  computeScreenSignalsTargets,
  computeSignalsTargets,
  decideWebrtcEligibility,
} from './transport/carrier-coverage';
import { describePeerTile, decideSilenceStamps, expectedPeerCamera, peerCameraMayBeOn, webrtcVideoLive } from './peer-tile-policy';
import type { PeerTileState } from './peer-tile-policy';
import {
  decideMeterLevel,
  displayRtt,
  foldSignalsRtt,
  pendingPingAgeMs,
  statsForPeer,
} from './transport/carrier-stats-policy';
import { meterBus, SignalsTraffic } from './signals-traffic';
import { LoopLagMonitor } from './loop-lag';
import { NetworkStatsMonitor } from './network-stats';
import {
  CarrierStatsLog,
  type PeerStatsRecord,
  type PeerPlaybackState,
  type SeatStatsRecord,
} from './carrier-stats-log';
import {
  combineOwnWebrtcSend,
  type OwnWebrtcSend,
  type WebrtcSendStats,
} from './transport/webrtc-send-stats';
import { takeWebrtcAudioRecord, type WebrtcAudioRecord } from './transport/webrtc-audio-stats';
import { decideSignalsMediaCadence } from '@lightningrodlabs/signals-media';
import type { SignalsMediaCadence } from '@lightningrodlabs/signals-media';
import type { PeerStats } from './transport/carrier-stats-policy';
import { decideStaleConnectionCleanup } from './transport/stale-connection-policy';
import { closeCleanupPlan } from './transport/close-cleanup-policy';
import type {
  CloseCleanupContext,
  CloseCleanupPlan,
} from './transport/close-cleanup-policy';
import { decideModuleStateMerge } from './module-state-policy';
import {
  derived,
  get,
  Readable,
  writable,
  Writable,
} from '@holochain-open-dev/stores';
import {
  AgentInfo,
  ConnectionStatus,
  ConnectionStatuses,
  DiagnosticSnapshot,
  OpenConnectionInfo,
  PongMetaData,
  PongMetaDataV1,
  RoomSignal,
  ModuleStateEnvelope,
  StoreEventPayload,
  AudioLinkState,
  LastSeenBucket,
  PeerLinkSnapshot,
  OthersConnectionStatusEntry,
} from './types';
import { getModule } from './room/modules/registry';
import { stampShareAnnotationsEpoch } from './room/annotation-policy';
import {
  DEFAULT_CONVERSATION_PAYLOAD,
  ConversationPayload,
  conversationPayloadCaps,
  parseConversationPayload,
} from './room/modules/conversation';
import {
  CAP_OFFER_REPEAT,
  CAP_SDP_FSM,
  CAP_SDP_FSM_SCREEN,
  CAP_VOICE_BATCH,
  isSignalMsgType,
} from './transport/wire-contract';
import { RoomStore } from './room/room-store';
import type { StreamsStoreDeps } from './store-deps';
import { ScreenShareCropper, browserScreenCropDeps } from './screen-share-crop';
import type { ShareArea } from './screen-share-crop';
import type { PresenceHost } from './host/host';
import { PresenceLogger } from './logging';
import { MicSource } from './mic-source';
import {
  audioSourceRefusalOf,
  decideSystemAudioRequest,
  isLiveTrack,
  type AudioSourceRefusal,
  type SystemAudioRequestDecision,
} from './mic-output-policy';
import { CameraSource } from './camera-source';
import { awaitFirstFrame, CAMERA_NO_FRAMES_ERROR, CAMERA_NO_PICTURE_COPY } from './camera-first-frame';
import { CaptureReconciler } from './capture-reconciler';
import { PeerAudioLevels } from './peer-audio-levels';
import { MediaSettings, type AudioOutputChoice } from './media-settings';
import { DiagnosticsHub } from './diagnostics-hub';
import { TrackHealthMonitor } from './track-health';
import { ScreenShareLinks } from './screen-share-links';
import { MediaLinks } from './media-links';
import { PresenceLoop } from './presence-loop';
import { voiceController, voiceHostFor } from './room/modules/voice';
import { filmstripController, filmstripHostFor } from './room/modules/video-filmstrip';
import { decideSignalsVideoPriority } from './transport/signals-video-priority';
import { screenFilmstripController, screenFilmstripHostFor } from './room/modules/screen-filmstrip';
import {
  parseTranscriptionPayload,
  transcriptionController,
} from './room/modules/transcription';
import { personBadges, type PersonBadge } from './room/people-list-policy';
import type { TranscriptEntry } from './room/modules/transcription';
import { getTranscriptStore } from './room/transcripts/store';
import type { LocalModelsApi } from '@theweave/api';
import { getStreamInfo } from './utils';
import { parseSignalPayload } from './signal-payload';
import { encodeRtcAction } from './rtc-message-policy';
import type { ActionMessage } from './rtc-message-policy';
import { applyIntentGesture, initialLocalIntent } from './intent';
import type { IntentGesture, LocalIntent } from './intent';
import { describeIntentDiffs } from './intent-diff-policy';
import type { IntentDiff } from './intent-diff-policy';
import type { AudioSourceCapture } from '@theweave/api';

declare const __APP_VERSION__: string;
declare const __APP_BUILD__: string;

export type SystemAudioState = { label: string; canExcludeSelf: boolean };

/**
 * Timeout in ms for the SDP exchange phase. If a connection does not progress
 * from SdpExchange to Connected within this duration, the stale peer is destroyed
 * and the connection is reset to Disconnected so the next ping/pong cycle can retry.
 * Used as the no-RTT-sample fallback for `_computeSdpTimeout`.
 */
export const SDP_EXCHANGE_TIMEOUT = 15000;

/**
 * Ceiling for the RTT-scaled SDP-exchange timeout (`_computeSdpTimeout`,
 * now `MediaLinks.computeSdpTimeout`, media-links.ts; the store keeps a
 * bare `_computeSdpTimeout` delegate onto it). Serves the SDP-exchange
 * predicate: how long an initiator's own attempt may go unanswered before
 * it is torn down and retried.
 *
 * Field observation (2026-08-11): 8 consecutive SDP timeouts sat at the
 * former 15s ceiling while measured signals RTT was 20-58s. At K=20 that
 * RTT range needs 400-1160s to clear on its own multiplier — the ceiling
 * was always going to bind, so every attempt was pure teardown-and-reflood
 * with no chance to succeed. Raised to 30s so links in the low end of
 * that range get a timeout retrying can actually complete within.
 */
export const SDP_TIMEOUT_CEILING_MS = 30_000;

/** RTT multiplier for the SDP-exchange timeout (`_computeSdpTimeout`). */
export const SDP_TIMEOUT_RTT_MULTIPLIER = 20;

/** Floor for the RTT-scaled SDP-exchange timeout (`_computeSdpTimeout`),
 *  avoiding an over-tight timeout on very low-RTT links. */
export const SDP_TIMEOUT_FLOOR_MS = 5000;

/**
 * Ceiling for MediaLinks' tracked SDP-exchange backstop timer
 * (`_computeSdpBackstopTimeout`, media-links.ts — store-decomposition
 * round three, Task 4), NOT the same predicate as
 * `SDP_TIMEOUT_CEILING_MS`. The backstop is second-line cleanup for an
 * FSM that wedges without ever emitting a phase transition — it must
 * always leave the FSM's own per-attempt timeout (`_computeSdpTimeout`,
 * passed as `sdpExchangeTimeoutMs`) and that timeout's own first backoff
 * retry undisturbed, so it is pinned strictly greater than the per-attempt
 * timeout (2x, plus `SDP_BACKSTOP_RETRY_HEADROOM_MS`) rather than sharing
 * its value. Sharing the value was Task 9's original defect (review C1,
 * 2026-08-11): the backstop fired in the same tick as the FSM's own
 * timeout, destroying the FSM's in-place Task-4 recovery retry instead of
 * letting it run. Set to 2x `SDP_TIMEOUT_CEILING_MS` plus the same
 * headroom, so the ceiling itself never re-introduces that preemption at
 * the RTT-scaled per-attempt ceiling (final-review wave F1, 2026-08-13).
 */
export const SDP_BACKSTOP_CEILING_MS = 68_000;

/** Multiplier applied to the per-attempt SDP timeout to get MediaLinks'
 *  tracked backstop timeout (`_computeSdpBackstopTimeout`, media-links.ts)
 *  — kept at 2x so the backstop can never fire before the FSM's own
 *  timeout has had a chance to run its first in-place retry. */
export const SDP_BACKSTOP_MULTIPLIER = 2;

/**
 * Headroom (ms) added on top of `SDP_BACKSTOP_MULTIPLIER * perAttempt` in
 * `_computeSdpBackstopTimeout` (media-links.ts). At exactly 2x the per-attempt timeout, the
 * FSM's own attempt-2 deadline is `2 * perAttempt + retryDelay` (its first
 * in-place backoff retry, not `2 * perAttempt`) — `retryDelay` can run up
 * to `maxDelayMs` (7000) + `jitterMs` (1000) under the reconnect policy's
 * default options (`packages/webrtc-peer/src/reconnect-policy.ts`,
 * `DEFAULT_RECONNECT_OPTIONS`), so a bare 2x backstop could fire 0.3-1.3s
 * before that retry completes (final-review wave F1, 2026-08-13). This
 * headroom covers the full maxDelayMs + jitterMs budget so the backstop
 * never preempts the FSM's first in-place retry.
 */
export const SDP_BACKSTOP_RETRY_HEADROOM_MS = 8_000;

/**
 * How long an established peer may sit in iceConnectionState 'disconnected'
 * before the stale-connection net would tear it down. WebRTC treats
 * 'disconnected' as recoverable: it keeps probing the active candidate pair
 * and may transition back to 'connected' if the path heals (e.g. brief
 * packet loss, NAT mapping that resettles). Tearing down at the first
 * 'disconnected' aborts that recovery and forces a full re-establishment on
 * both sides; with no relay candidate available, the new attempt frequently
 * lands on the same broken path and fails the same way.
 *
 * Input to `decideStaleConnectionCleanup` only. Since Phase 3 every live
 * transport owns its recovery (the FSM runs its own grace of the same
 * duration, ConnectionConfig.iceDisconnectedGraceMs), so the net always
 * stands down before this grace is consulted — it is the declared safety
 * net for a future carrier that does not own recovery, not a second live
 * controller. (This comment previously claimed both graces were needed
 * concurrently; that stopped being true when Phase 1 item 4 made the
 * supervisor stand down for recovery-owning transports.)
 */
const ICE_DISCONNECTED_GRACE_MS = 15000;

/**
 * TTL for pending handshake reservations — InitRequests we sent
 * (`PeerRecord.pendingInits`, keyed by `t0`). (`_pendingAccepts` and the
 * screen-share twins were retired in Phase 3: the FSM acceptor creates
 * state lazily from the incoming offer, so nothing needs reserving.)
 * Serves the connection-establishment predicate: an entry older
 * than this belongs to a handshake that will never complete, and only
 * caps state growth — the retry loop is governed by
 * `MediaLinks.INIT_RETRY_THRESHOLD_MS` (media-links.ts, store-
 * decomposition round three, Task 4 — previously this file's
 * `INIT_RETRY_THRESHOLD`), which this deliberately exceeds by 4x so a
 * live retry cycle is never truncated. Swept from `pingAgents` on the
 * ping cadence. (Phase 2 item 7: previously only the accepts had this;
 * pendingInits grew unboundedly against an unresponsive peer.)
 */
const PENDING_HANDSHAKE_TTL_MS = 20000;

/**
 * A store that handles the creation and management of WebRTC streams with
 * holochain peers
 */
export class StreamsStore {
  /**
   * The ambient world, injected (Phase 6 item 1): clock, storage, the
   * signal bus, the transport factory, media devices. `static connect`
   * builds the production record; the wiring tests build fakes. Every
   * ambient read in this class goes through it — a new `window.` /
   * `navigator.` / direct-RoomClient touch outside the declared
   * out-of-scope media paths is a regression against the Phase 6 seam.
   */
  private readonly deps: StreamsStoreDeps;

  /** Cumulative signals-carrier traffic by kind (signals-traffic.ts);
   *  read by our own tile and the periodic stats log. */
  readonly signalsTraffic = new SignalsTraffic();
  /** This page's timer lag, for the stats log (`loop-lag.ts`). Armed in
   *  `_startPresenceTicking`, disarmed in `_teardownTimers`. */
  private _loopLag: LoopLagMonitor | undefined;

  /** The speaker view's floor holder (`speaker-policy.ts`), sampled while
   *  any view wants it (`setSpeakerTracking`). Writable kept private. */
  private _speaker: Writable<{
    speaker: AgentPubKeyB64 | undefined;
    confidence: Record<AgentPubKeyB64, number>;
  }> = writable({ speaker: undefined, confidence: {} });
  readonly speaker: Readable<{
    speaker: AgentPubKeyB64 | undefined;
    confidence: Record<AgentPubKeyB64, number>;
  }> = { subscribe: this._speaker.subscribe };
  private _speakerWanters = new Set<'speaker-view' | 'minimized'>();
  private _speakerInterval: number | undefined;
  private _speakerState: SpeakerState = initialSpeakerState;
  private _speakerClosed = false;

  /** The conductor's connections, for the log (`network-stats.ts`).
   *  Undefined without a `deps.network`. */
  private _networkStats: NetworkStatsMonitor | undefined;

  /**
   * The single time authority (Phase 2 item 1). Every timing read and
   * timer in this class — and in the controllers bound to it — goes
   * through this clock so tests can drive staleness windows and retry
   * cycles deterministically with a ManualClock. Alias of `deps.clock`
   * (kept as a field because controllers and tests read `store.clock`).
   */
  readonly clock: Clock;

  myPubKeyB64: AgentPubKeyB64;

  private signalUnsubscribe: (() => void) | null = null;

  private pingInterval: number | undefined;

  private allAgents: AgentPubKey[] = [];

  private eventCallback: (ev: StoreEventPayload) => any = () => undefined;

  logger: PresenceLogger;

  _pageLifecycleUnsub: (() => void) | null = null;

  // Set by static connect; releasing it is what lets the room store's
  // lazy allAgents polling deactivate after the room is left.
  _allAgentsUnsub: (() => void) | null = null;

  // ICE/TURN settings, device enumeration/selection, and the storage-backed
  // trickle toggle are owned by MediaSettings (store-decomposition round
  // two, Task 2; see media-settings.ts). Bare-forward delegates below.
  get trickleICE(): boolean {
    return this.mediaSettings.trickleICE;
  }

  get turnUrl(): string {
    return this.mediaSettings.turnUrl;
  }

  get turnUsername(): string {
    return this.mediaSettings.turnUsername;
  }

  get turnCredential(): string {
    return this.mediaSettings.turnCredential;
  }

  get cfTurnUrl(): string {
    return this.mediaSettings.cfTurnUrl;
  }

  get cfTurnUsername(): string {
    return this.mediaSettings.cfTurnUsername;
  }

  get cfTurnCredential(): string {
    return this.mediaSettings.cfTurnCredential;
  }

  blockedAgents: Writable<AgentPubKeyB64[]> = writable([]);

  /**
   * The durable record of what the user last asked for — see intent.ts
   * for the type and the write-discipline invariant it documents.
   * Constructed in the constructor from
   * `initialLocalIntent(this.deps.storage.local)`. Read by the capture
   * reconciler (mic/camera wants), `webrtcGloballyDisabled`, and the
   * per-peer WebRTC eligibility conjunct (Task 4).
   */
  _localIntent: Writable<LocalIntent>;

  get localIntent(): Readable<LocalIntent> {
    return this._localIntent;
  }

  /** True iff the host offered `captureAudioSources` — the menu row renders only then. */
  get canCaptureAudioSources(): boolean {
    return this.deps.captureAudioSources !== undefined;
  }

  /** True iff the host offered `acquireScreen` — the screen-share button
   *  renders only then. A seat without WebRTC shares too: its share goes
   *  over signals (spec D9). */
  get canShareScreen(): boolean {
    return this.deps.acquireScreen !== undefined;
  }

  /** Whether this browser can do WebRTC at all (`deps.webrtcSupported`,
   *  absent = true). Without it the store acts as if the kill switch were
   *  on (`webrtcGloballyDisabled`) and declares no `sdp-fsm` capabilities
   *  (`_initialConversationPayload`). It still offers screen share when
   *  the host has `acquireScreen` (`canShareScreen`): the share goes over
   *  signals (spec 2026-12-14-screen-share-over-signals-design.md, D9). */
  get webrtcSupported(): boolean {
    return this.deps.webrtcSupported !== false;
  }

  /**
   * Whether a system-audio request can start right now, and why not. The
   * menu row renders from this (disabled + title) and `systemAudioOn`
   * refuses on it, so they cannot disagree — `decideSystemAudioRequest`
   * is the one gate. Not a reactive store: the row re-renders on every
   * presence tick (`intentDiffs`) and on menu open, which is when it reads.
   */
  get systemAudioRequest(): SystemAudioRequestDecision {
    return decideSystemAudioRequest({
      seamAvailable: this.deps.captureAudioSources !== undefined,
      active: this._systemAudioCapture !== null,
      pending: this._systemAudioPending,
      hostRefused: this._systemAudioRefusal ?? undefined,
    });
  }

  /** The active system-audio share (label + echo warning), or null. */
  get systemAudio(): Readable<SystemAudioState | null> {
    return this._systemAudio;
  }

  /**
   * The user-facing list of unfulfilled-intent diffs (mic/camera/carrier)
   * — Task 6's ONE source for the toggle-button badges, the tile
   * establishment copy, and the carrier banner. Recomputed by
   * `_recomputeIntentDiffs` INSIDE the presence-tick subscription in
   * `start()`, the same site the capture reconciler and signals-encoder
   * reconcilers fire, so the UI can never show a diff the reconciler is
   * not acting on. The list content is decided by the pure
   * `describeIntentDiffs` (intent-diff-policy.ts); this field is only its
   * cache. Empty until `start()` runs.
   */
  private _intentDiffs: Writable<IntentDiff[]> = writable([]);

  get intentDiffs(): Readable<IntentDiff[]> {
    return this._intentDiffs;
  }

  /**
   * Recompute the intent diffs from the current durable intent, both
   * capture-source lifecycles, both reconciler attempt counts, and the
   * signal-carrier-down stamp. Pure decision in `describeIntentDiffs`;
   * this reads the live inputs and publishes the result. Called once per
   * presence tick from the `_signalsTargets` subscription.
   */
  private _recomputeIntentDiffs(): void {
    this._intentDiffs.set(
      describeIntentDiffs({
        intent: get(this._localIntent),
        micLifecycle: this.micSource.lifecycle,
        micAttempts: this.captureReconciler.micAttemptState.attemptsSinceGesture,
        cameraLifecycle: this.cameraSource.lifecycle,
        cameraAttempts:
          this.captureReconciler.cameraAttemptState.attemptsSinceGesture,
        carrierDownSince: this._signalCarrierDownSince,
        signalsCadenceMode: this._signalsCadence.mode,
        signalsTargetCount: get(this._signalsTargets).size,
        webrtcConnectedCount: Object.values(get(this._openConnections)).filter(
          slot => slot.connected,
        ).length,
        now: this.clock.now(),
      }),
    );
  }

  /**
   * The ONE intent writer (pinned by intent-write-sites.test.ts). Called
   * only from user-gesture entry points — see intent.ts's header for the
   * one documented gesture-equivalent exception.
   */
  private _applyIntent(gesture: IntentGesture): void {
    this._localIntent.update(prev => {
      const next = applyIntentGesture(prev, gesture);
      this.logger.logCustomMessage(`IntentChange: ${gesture.type}`);
      return next;
    });
  }

  /**
   * Global WebRTC kill switch. When true, no WebRTC connections are
   * initiated or accepted for any peer. Audio flows via signals only.
   * Independent of the conversation module's active state — you can
   * still talk (mic on, signals carrier) with WebRTC globally disabled.
   * Persisted in localStorage as 'disableAllWebrtc'.
   *
   * ONE authority: `localIntent.webrtc.enabled` (Task 4). This is a
   * getter, not a field — `setCarrierMode` writes intent via
   * `_applyIntent` and keeps the `disableAllWebrtc` storage write
   * alongside it (`initialLocalIntent` reads that key back at
   * construction), but there is no second place this flips.
   */
  get webrtcGloballyDisabled(): boolean {
    return !this.webrtcSupported || !get(this._localIntent).webrtc.enabled;
  }

  /**
   * Max random delay in ms to add before processing each incoming signal.
   * 0 = no delay (production). Set via settings UI to simulate high-latency signaling.
   */
  signalDelayMs = 0;

  private _signalQueue: RoomSignal[] = [];

  private _processingSignal = false;

  /**
   * Transport-agnostic microphone owner. Consumers (WebRTC audio, the
   * voice module, a future transcription module) acquire a track from it
   * rather than calling getUserMedia themselves. See ui/src/mic-source.ts
   * for the full rationale. Assigned in start().
   */
  micSource!: MicSource;

  /**
   * Transport-agnostic camera owner. Mirrors `micSource` for video.
   * Consumers (WebRTC video, the `video-filmstrip` module) acquire a
   * track from it rather than calling getUserMedia themselves. See
   * ui/src/camera-source.ts for the full rationale.
   *
   * Note: unlike MicSource, the binding does NOT do peer-side fanout in
   * its open/close branches. videoOn/videoOff own the keepalive-aware
   * peer wiring directly because the keepalive replaceTrack pattern
   * (NAT-keepalive on videoOff, replaceTrack on videoOn) doesn't fit
   * cleanly into a generic open/close handler. Assigned in start().
   */
  cameraSource!: CameraSource;

  /** The active host grant, or null when no system audio is included. */
  private _systemAudioCapture: AudioSourceCapture | null = null;

  /** True while a `systemAudioOn` picker request is in flight (from just
   *  before `await seam(...)` to the method's end). The host allows one
   *  picker at a time and rejects a second request while one is open —
   *  the store must not ask, so this closes the pre-resolution window
   *  `_systemAudioCapture` alone cannot guard (it is only set AFTER the
   *  picker resolves). */
  private _systemAudioPending = false;

  /** The host's refusal of the last `systemAudioOn` request that reached
   *  the seam, or null: set when that request was refused, cleared by every
   *  other outcome (a grant, a cancel, or any other failure). Lives as long
   *  as the store, which `room-container.ts` rebuilds on every join, so it
   *  lasts one room visit at most. Read only by `systemAudioRequest`. */
  private _systemAudioRefusal: AudioSourceRefusal | null = null;

  /** The active system-audio share's label/echo-warning, or null. */
  private _systemAudio: Writable<SystemAudioState | null> = writable(null);

  /**
   * Whether the voice encoder is currently running (sending audio to
   * peers without WebRTC via Holochain signals). Driven by
   * `_reconcileSignalsAudio` — starts when mic is held AND at least one
   * peer is in `_signalsTargets`; stops when either condition drops.
   */
  private _voiceEncoderRunning = false;

  /**
   * Whether the filmstrip encoder is currently running (sending video
   * clips to peers via signals). Driven by `_reconcileSignalsVideo` —
   * starts when the camera is held AND at least one peer is in
   * `_signalsTargets`; stops when either drops.
   */
  private _filmstripEncoderRunning = false;

  /**
   * Whether the screen filmstrip capture is running (sending our screen
   * share to peers via signals). Driven by `_reconcileSignalsScreen`.
   */
  private _screenFilmstripRunning = false;

  /** Unsubscribe from the _signalsTargets subscription. */
  private _signalsTargetsUnsub: (() => void) | null = null;

  /** The ONE owner of the WebRTC mic/camera acquire handles and their
   *  retry state (Task 3; see capture-reconciler.ts). Assigned in start(). */
  captureReconciler!: CaptureReconciler;

  /**
   * Per-speaker transcript accumulator, written by the transcription
   * module's receive-side handler (and by the local ASR pipeline
   * routing its own finals through the same path so `myPubKey`
   * entries land here too). Consumer: room-view, which reads its
   * speaker keys for nickname lookups during the call and on Leave
   * (`_requestNewSpeakerLabels`, `quitRoom`). The exit-time save
   * prompt that once read it was removed by the room-transcripts
   * work; stored transcripts come from the controller's visit record.
   *
   * Keyed by speaker AgentPubKeyB64. Entries within a speaker are
   * ordered by `tStart`.
   */
  _transcriptLog: Writable<Map<AgentPubKeyB64, TranscriptEntry[]>> = writable(new Map());

  /** The ONE owner of the per-peer WebRTC AnalyserNode surface (store-
   *  decomposition round two, Task 1; see peer-audio-levels.ts). */
  peerAudioLevels: PeerAudioLevels = new PeerAudioLevels({
    ensureAudioContext: () => this.micSource.ensureAudioContext(),
    peerRecord: k => this._peerRecord(k),
    ensurePeerRecord: k => this._ensurePeerRecord(k),
  });

  /** The ONE owner of device enumeration/selection and the storage-backed
   *  ICE/TURN configuration (store-decomposition round two, Task 2; see
   *  media-settings.ts). Constructed in the constructor body, not as a
   *  field initializer, because its bindings dereference `this.deps`
   *  directly (a live storage/mediaDevices handle, not a late-bound
   *  arrow) — field initializers run before `this.deps = deps` in the
   *  constructor body. */
  mediaSettings!: MediaSettings;

  /** The ONE owner of the diagnostic-log request/response pipeline
   *  (store-decomposition round two, Task 3; see diagnostics-hub.ts).
   *  Constructed in the constructor body, not as a field initializer,
   *  for the same reason as `mediaSettings`: its `sendMessage` binding
   *  dereferences `this.deps.bus` directly. */
  diagnosticsHub!: DiagnosticsHub;

  /** The ONE owner of the dead-track detection/recovery surface
   *  (store-decomposition round two, Task 4; see track-health.ts).
   *  Constructed in the constructor body, not as a field initializer,
   *  for the same reason as `mediaSettings`/`diagnosticsHub`: several of
   *  its bindings dereference `this` state assigned later in the
   *  constructor body (or in `start()`). `_applyStaleTeardown` stays on
   *  the store — it is a shared teardown bridge, not track-health-only. */
  trackHealth!: TrackHealthMonitor;
  /** The periodic stats record in the exported log (carrier-stats-log.ts). */
  carrierStatsLog!: CarrierStatsLog;

  /** The ONE owner of the two screen-share FSM transports and their
   *  signal/event wiring (store-decomposition round two, Task 5; see
   *  screen-share-links.ts). Constructed in the constructor body, not as
   *  a field initializer, for the same reason as the other owners above.
   *  `screenShareOn`/`screenShareOff`/`stopScreenShare` stay on the store
   *  (pinned by `intent-write-sites.test.ts`); `_applyCloseCleanup` stays
   *  too, as the shared teardown bridge. */
  screenShareLinks!: ScreenShareLinks;

  /** The ONE owner of the media transport's event glue, the shared
   *  connection-teardown kernel, and the ICE/SDP forensics pipeline
   *  (store-decomposition round three, Task 3; see media-links.ts).
   *  Constructed in the constructor body, not as a field initializer,
   *  for the same reason as `mediaSettings` et al: `_videoMaxBitrate`'s
   *  binding dereferences `this.deps.storage.local` directly. Constructed
   *  BEFORE the other four round-two owners (deviating from their
   *  "constructed after" convention) because `_activeAgents`/
   *  `_presentPeers`/`_signalsTargets`'s `derived(...)` calls below read
   *  `this._openConnections` — now a getter onto this owner — at
   *  constructor time; every binding into the other owners stays
   *  late-bound, so their own construction order is unaffected. */
  mediaLinks!: MediaLinks;

  /** The ONE owner of the presence roster state, the signal-carrier-down
   *  forensics authority, the per-ping-cycle roster sweep/merge
   *  fragments, and the join/leave sound subscription (store-
   *  decomposition round four, Task 1; see presence-loop.ts). Constructed
   *  in the constructor body, immediately after `mediaLinks`, for the
   *  same reason: `_activeAgents`/`_presentPeers`/`_signalsTargets`'s
   *  `derived(...)` calls below read this owner's state through
   *  delegating getters/accessors, so the owner must already exist. */
  presenceLoop!: PresenceLoop;

  /** Peers' profiles by a hash in pong data (`profile-exchange.ts`).
   *  Built only when the deps carry both `ownProfile` and `peerProfiles`;
   *  absent, the pong carries no `profileHash` and an ask gets no answer.
   *  Reached by the `profile` module's `onData` (`room/modules/profile.ts`)
   *  and by the presence loop's pong roster merge. */
  readonly profileExchange: ProfileExchange | undefined;

  /**
   * WebRTC transports. Three instances by purpose:
   *  - mediaTransport: bidirectional mic+camera (one connection per peer).
   *  - screenShareOutTransport: outgoing screen share (we are the sharer).
   *  - screenShareInTransport: incoming screen share (we are the recipient).
   *
   * All three are FSM transports (SimplePeer was retired in Phase 3).
   * Media signals over the 'SdpFsm' Holochain message type; the two
   * screen-share transports signal over 'SdpFsmScreen'. Because the FSM
   * allocates its own connectionId per side, incoming screen signals are
   * routed by the sender's declared role (`dir: 'sharer' | 'viewer'`),
   * not by connectionId — see
   * `screen-share-links.ts:ScreenShareLinks.handleSdpFsmScreen`.
   */
  // Typed as the interface, not the implementation (Phase 4 item 3 made
  // `PeerTransport` a real annotation): the store can only use the
  // declared transport surface, so an impl-specific reach-in — the
  // escape hatch this codebase spent three phases removing — is a
  // compile error here, not a code-review catch.
  mediaTransport!: PeerTransport;
  screenShareOutTransport!: PeerTransport;
  screenShareInTransport!: PeerTransport;

  /**
   * The host's on-device model surface, if the Moss this store runs
   * inside provides one. Read by the transcription controller to open
   * ASR sessions; undefined on hosts without local models, in which
   * case transcription reports itself unavailable rather than failing.
   */
  readonly localModels: LocalModelsApi | undefined;
  /** Transcript persistence for this room; undefined when not wired. */
  readonly transcripts: StreamsStoreDeps['transcripts'];

  constructor(deps: StreamsStoreDeps, logger: PresenceLogger) {
    // The one wire seam, metered: every send and every received Message
    // is counted by kind (signals-traffic.ts).
    this.deps = { ...deps, bus: meterBus(deps.bus, this.signalsTraffic) };
    this.logger = logger;
    this.clock = deps.clock;
    this.localModels = deps.localModels;
    this.transcripts = deps.transcripts;
    this.myPubKeyB64 = encodeHashToBase64(deps.bus.myPubKey);
    this._localIntent = writable(initialLocalIntent(this.deps.storage.local));
    this.mediaSettings = new MediaSettings({
      storage: this.deps.storage.local,
      mediaDevices: this.deps.mediaDevices,
      changeMicDevice: id => this.micSource.changeDevice(id),
      changeCameraDevice: id => this.cameraSource.changeDevice(id),
      flipCamera: () => this.cameraSource.flipFacing(),
      setPlayoutSink: id => this.micSource.setOutputDevice(id),
      hostAudioOutputs: this.deps.audioOutputs,
      broadcastRtcAction: a => this._broadcastRtcAction(a),
      logAgentEvent: e => this.logger.logAgentEvent(e),
      now: () => this.clock.now(),
      myPubKeyB64: () => this.myPubKeyB64,
    });
    // Constructed here, before the derived stores below: `_presentPeers`/
    // `_signalsTargets` read `this._openConnections` — now a getter onto
    // this owner — at construction time, so the owner backing it must
    // already exist. Every binding into the four owners constructed
    // later stays late-bound, so this earlier construction point doesn't
    // need them to exist yet.
    this.mediaLinks = new MediaLinks({
      mediaTransport: () => this.mediaTransport,
      screenShareOutTransport: () => this.screenShareOutTransport,
      screenShareInTransport: () => this.screenShareInTransport,
      screenShareConnectionsOutgoing: () => this.screenShareLinks._screenShareConnectionsOutgoing,
      screenShareConnectionsIncoming: () => this.screenShareLinks._screenShareConnectionsIncoming,
      updateScreenShareConnectionStatus: (peer, status) =>
        this.screenShareLinks.updateScreenShareConnectionStatus(peer, status),
      othersConnectionStatuses: () => this._othersConnectionStatuses,
      webrtcStats: this.webrtcStats,
      webrtcSendStats: this.webrtcSendStats,
      peerRecord: k => this._peerRecord(k),
      ensurePeerRecord: k => this._ensurePeerRecord(k),
      setPeerRecord: (k, r) => { this._peerRecords.set(k, r); },
      eventCallback: e => this.eventCallback(e),
      logger: this.logger,
      now: () => this.clock.now(),
      setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms),
      clearTimeout: id => this.clock.clearTimeout(id),
      storage: this.deps.storage.local,
      readIceTransportPolicy: () => this._readIceTransportPolicy(),
      turnUrl: () => this.turnUrl,
      cfTurnUrl: () => this.cfTurnUrl,
      setupPeerAudioAnalyser: (peer, stream) => this.peerAudioLevels.setupPeerAudioAnalyser(peer, stream),
      refreshTracksForPeer: peer => this.trackHealth.refreshTracksForPeer(peer),
      noteConversationParticipant: peer => this.diagnosticsHub.noteConversationParticipant(peer),
      mainStream: () => this.mainStream,
      // -- Establishment + pong drive (Task 4) --
      myPubKeyB64: () => this.myPubKeyB64,
      sendMessage: (agents, msgType, payload) =>
        this.deps.bus.sendMessage(agents, msgType, payload),
      connectionStatuses: () => this._connectionStatuses,
      myModuleStates: () => this._myModuleStates,
      peerModuleStates: () => this._peerModuleStates,
      webrtcDisabled: peerB64 => this.webrtcDisabled(peerB64),
      webrtcGloballyDisabled: () => this.webrtcGloballyDisabled,
      webrtcAvailableFor: peerB64 => this.webrtcAvailableFor(peerB64),
      nextConnectionEpoch: peer => this._nextConnectionEpoch(peer),
      allMediaTransports: () => this._allMediaTransports(),
      sendRtcAction: (message, peers) => this._sendRtcAction(message, peers),
      sendImmediatePongToAll: () => this._sendImmediatePongToAll(),
      reconcileVideoStreamState: (peer, streamAndTrackInfo) =>
        this.trackHealth.reconcileVideoStreamState(peer, streamAndTrackInfo),
      iceDisconnectedGraceMs: ICE_DISCONNECTED_GRACE_MS,
      sdpTimeoutCeilingMs: SDP_TIMEOUT_CEILING_MS,
      sdpTimeoutRttMultiplier: SDP_TIMEOUT_RTT_MULTIPLIER,
      sdpTimeoutFloorMs: SDP_TIMEOUT_FLOOR_MS,
      sdpExchangeTimeoutFallbackMs: SDP_EXCHANGE_TIMEOUT,
      sdpBackstopCeilingMs: SDP_BACKSTOP_CEILING_MS,
      sdpBackstopMultiplier: SDP_BACKSTOP_MULTIPLIER,
      sdpBackstopRetryHeadroomMs: SDP_BACKSTOP_RETRY_HEADROOM_MS,
    });

    // Built before the presence loop, whose pong roster merge calls it.
    this.profileExchange =
      deps.ownProfile && deps.peerProfiles
        ? new ProfileExchange({
            clock: this.clock,
            ownProfile: deps.ownProfile,
            ownBuild: () => (this.diagnosticsShared() ? deps.buildIdentity : undefined),
            peerProfiles: deps.peerProfiles,
            send: (peer, chunk) => this.sendModuleData(PROFILE_MODULE_ID, chunk, [peer]),
            peerRecord: k => this._peerRecord(k),
            ensurePeerRecord: k => this._ensurePeerRecord(k),
          })
        : undefined;

    // Constructed immediately after `mediaLinks`, both before the derived
    // stores below: the derived `_presentPeers` callback reads/writes
    // `_signalCarrierDownSince`/`_lastComputedPresent` through delegating
    // accessor pairs onto this owner (CAUTION: the accessors are
    // prototype members, so they resolve correctly regardless of exactly
    // when in the constructor this owner is built — but every OTHER
    // binding into it stays late-bound, so this ordering is followed for
    // consistency with `mediaLinks`, not because anything below strictly
    // requires it).
    this.presenceLoop = new PresenceLoop({
      clock: this.clock,
      logger: this.logger,
      myPubKeyB64: () => this.myPubKeyB64,
      allAgents: () => this.allAgents,
      blockedAgents: () => this.blockedAgents,
      eventCallback: e => this.eventCallback(e),
      connectionStatuses: () => this._connectionStatuses,
      presentPeers: () => this._presentPeers,
      activeAgents: () => this._activeAgents,
      signalsTargets: () => this._signalsTargets,
      globalPresenceSet: () => this.globalPresenceSet(),
      isPeerMediaLive: peerB64 => this.isPeerMediaLive(peerB64),
      ensurePeerRecord: k => this._ensurePeerRecord(k),
      setSignalsCadence: c => { this._signalsCadence = c; },
      // -- pingAgents pipeline + presence tick (Task 2) --
      sendMessage: (agents, msgType, payload) =>
        this.deps.bus.sendMessage(agents, msgType, payload),
      checkTrackHealth: () => this.trackHealth.checkTrackHealth(),
      checkAudibilityOutages: () => this._checkAudibilityOutages(),
      flushStaleSdpAggregates: () => this._flushStaleSdpAggregates(),
      evaluateSignalsCadence: () => this._evaluateSignalsCadence(),
      sweepPendingInits: now => this._sweepPendingInits(now),
      mainStream: () => this.mainStream,
      onPongProfileHash: (peer, hash) => this.profileExchange?.onPong(peer, hash),
    });

    this._activeAgents = derived(
      [this._knownAgents, this.blockedAgents, this._presenceTick] as [
        Writable<Record<AgentPubKeyB64, AgentInfo>>,
        Writable<AgentPubKeyB64[]>,
        Writable<number>,
      ],
      ([knownAgents, blocked, _tick]) =>
        computeActiveAgents({
          knownAgents,
          blocked,
          myPubKey: this.myPubKeyB64,
          now: this.clock.now(),
          stalenessMs: PRESENT_STALENESS_MS,
        }),
    );

    // The **present** predicate: ping-fresh OR media-flowing. THE
    // authority for every join/leave-shaped effect — chimes, tiles, grid
    // counts, phantom exclusion. The controllers' recv maps are not
    // stores, so the _presenceTick dependency is what re-evaluates the
    // media half once per ping cadence.
    this._presentPeers = derived(
      [this._activeAgents, this._openConnections, this._presenceTick] as [
        Readable<Record<AgentPubKeyB64, AgentInfo>>,
        Writable<Record<AgentPubKeyB64, OpenConnectionInfo>>,
        Writable<number>,
      ],
      ([active, connections, _tick]) => {
        // heldPresent is last tick's result, read before this tick
        // overwrites it below — see the field comment on
        // `_lastComputedPresent` for why that staleness is intentional.
        const result = computePresentPeers({
          activeAgents: Object.keys(active),
          openConnections: connections,
          lastVoiceMs: voiceController.peerLastRecvMs,
          lastFilmstripMs: filmstripController.peerLastRecvMs,
          lastScreenMs: screenFilmstripController.peerLastRecvMs,
          blocked: get(this.blockedAgents),
          myPubKey: this.myPubKeyB64,
          now: this.clock.now(),
          mediaLiveWindowMs: MEDIA_LIVE_WINDOW_MS,
          carrierDownSince: this._signalCarrierDownSince,
          heldPresent: this._lastComputedPresent,
        });
        this._lastComputedPresent = result;
        return result;
      },
    );

    // Signals is the complement of *WebRTC carrying media*, not of *a
    // WebRTC attempt existing*. Decision and rationale live in
    // `transport/carrier-coverage.ts`.
    //
    // Its input is the **present** set, not `_activeAgents`: the invariant
    // is "for every peer that is PRESENT, at least one carrier must be
    // actively transmitting", and since Phase 2 `present` has a real
    // definition that includes media-flowing peers whose pongs have gone
    // stale. Keying on `_activeAgents` was §3.1(b) — such a peer kept a
    // tile and kept being heard while silently dropping out of our send
    // set, i.e. one-way audio.
    //
    // Yes, this is partly self-referential for the signals-only case: we
    // send to them because we hear them. That is intended and bounded —
    // media-only presence decays within MEDIA_LIVE_WINDOW_MS (3s), which
    // is *tighter* than the 6s ping window, so a peer who genuinely stops
    // sending leaves the set faster than ping staleness would remove them.
    // The alternative (ping-fresh only) makes the carrier that is
    // demonstrably working the one we refuse to use.
    this._signalsTargets = derived(
      [this._presentPeers, this._openConnections],
      ([present, connections]) =>
        computeSignalsTargets({
          presentPeers: present,
          openConnections: connections,
        }),
    );
    this.diagnosticsHub = new DiagnosticsHub({
      sendMessage: (agents, msgType, payload) =>
        this.deps.bus.sendMessage(agents, msgType, payload),
      logger: this.logger,
      now: () => this.clock.now(),
      setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms),
      myPubKeyB64: () => this.myPubKeyB64,
      globalPresenceSet: () => this.globalPresenceSet(),
      isBlocked: k => get(this.blockedAgents).includes(k),
      peerRttEwma: k => this._peerRecord(k)?.signalsRttEwma,
      diagnosticsShared: () => this.diagnosticsShared(),
      buildIdentity: () => this.deps.buildIdentity,
    });
    this.carrierStatsLog = new CarrierStatsLog({
      now: () => this.clock.now(),
      myPubKeyB64: () => this.myPubKeyB64,
      peers: () => get(this._presentPeers),
      screenOverSignals: () =>
        this._screenFilmstripRunning || screenFilmstripController.signalsVideoStats.size > 0,
      peerRecord: peer => this._carrierStatsPeerRecord(peer),
      seatRecord: () => this._carrierStatsSeatRecord(),
      logger: this.logger,
    });
    this._networkStats = this.deps.network
      ? new NetworkStatsMonitor({ now: () => this.clock.now(), source: this.deps.network })
      : undefined;
    this.trackHealth = new TrackHealthMonitor({
      mediaTransport: () => this.mediaTransport,
      openConnections: () => get(this._openConnections),
      sendRtcAction: (message, peers) => this._sendRtcAction(message, peers),
      maybeEmitQualityChange: (pubKeyB64, carrier, rttMs, jitterMs, lossPercent) =>
        this._maybeEmitQualityChange(pubKeyB64, carrier, rttMs, jitterMs, lossPercent),
      peerRecord: k => this._peerRecord(k),
      ensurePeerRecord: k => this._ensurePeerRecord(k),
      micLifecycle: () => this.micSource.lifecycle,
      cameraLifecycle: () => this.cameraSource.lifecycle,
      mainStream: () => this.mainStream,
      webrtcStats: this.webrtcStats,
      webrtcSendStats: this.webrtcSendStats,
      setRelayed: (pubKeyB64, connectionId, relay) => {
        const conn = get(this._openConnections)[pubKeyB64];
        // The slot may have been replaced or closed during the getStats await.
        if (!conn || !conn.connected || conn.connectionId !== connectionId) return false;
        if (
          conn.relayed === relay.relayed &&
          conn.relayLocal === relay.relayLocal &&
          conn.relayForced === relay.relayForced
        ) {
          return false;
        }
        this._openConnections.update(current => {
          const c = current[pubKeyB64];
          if (c) {
            c.relayed = relay.relayed;
            c.relayLocal = relay.relayLocal;
            c.relayForced = relay.relayForced;
          }
          return current;
        });
        return true;
      },
      peerCameraOn: k => this._expectedPeerCamera(k),
      peerReceivesVideo: k => this.peerReceivesVideo(k),
      logger: this.logger,
      now: () => this.clock.now(),
    });
    this.screenShareLinks = new ScreenShareLinks({
      outTransport: () => this.screenShareOutTransport,
      inTransport: () => this.screenShareInTransport,
      applyCloseCleanup: (ctx, plan, pubKeyB64, connectionId, closeReason) =>
        this._applyCloseCleanup(ctx, plan, pubKeyB64, connectionId, closeReason),
      computeSdpTimeout: peerB64 => this._computeSdpTimeout(peerB64),
      nextConnectionEpoch: peer => this._nextConnectionEpoch(peer),
      peerCaps: peerB64 => this._peerCaps(peerB64),
      peerRecord: k => this._peerRecord(k),
      ensurePeerRecord: k => this._ensurePeerRecord(k),
      logSdpDataEvent: (agent, connectionId, sdpType) =>
        this._logSdpDataEvent(agent, connectionId, sdpType),
      eventCallback: e => this.eventCallback(e),
      logger: this.logger,
      now: () => this.clock.now(),
      screenShareStream: () => this.screenShareStream,
      webrtcGloballyDisabled: () => this.webrtcGloballyDisabled,
      webrtcDisabled: peerB64 => this.webrtcDisabled(peerB64),
    });
    // After `screenShareLinks`: `_screenShareConnectionsOutgoing` is a
    // getter onto it. `_peerModuleStates` is an input because the cap
    // read (`_peerCaps`) is a read of it.
    this._screenSignalsTargets = derived(
      [this._presentPeers, this._screenShareConnectionsOutgoing, this._peerModuleStates],
      ([present, outgoing]) =>
        computeScreenSignalsTargets({
          presentPeers: present,
          screenOutgoingConnections: outgoing,
          peerCaps: p => this._peerCaps(p),
        }),
    );

    // Construction ends here: fields and derived stores only, no
    // subscriptions, no transports, no browser APIs. Everything that
    // touches the ambient world (window, navigator, the signal bus, the
    // module singletons) happens in start(), so a test can hold an
    // inactive instance in a node environment. `static connect` is the
    // one production caller of both.
  }

  /**
   * Activate the store: subscribe to Holochain signals, construct the
   * WebRTC transports, register device listeners, create the mic/camera
   * sources and bind the module controllers. Constructing joins nothing;
   * starting joins the room's signal fabric. Idempotence is NOT provided —
   * call exactly once, then disconnect() to tear down.
   */
  start(): void {
    // The first line of each room visit's log names the build, so an
    // export (ours, or a peer's answer to a log request) says what ran.
    this.logger.logCustomMessage(`Build: ${describeBuildIdentity(this.deps.buildIdentity)}`);
    this._startSignalRouting();
    this._startPresenceTicking();
    this._startPersistedSettings();
    this._startTransports();
    this._startCaptureSources();
    this._startMediaControllers();
    this._startSignalsReconciliation();
  }

  /** Route incoming bus signals to `handleSignal`. */
  private _startSignalRouting(): void {
    this.signalUnsubscribe = this.deps.bus.onSignal(async signal =>
      this.handleSignal(signal)
    );
  }

  /** Arm the presence-tick interval. */
  private _startPresenceTicking(): void {
    // Drive the presence tick from the store clock so _activeAgents
    // re-evaluates staleness once per ping cadence even when no store
    // write happens (Phase 2 item 4). See `PresenceLoop.onPresenceTick`
    // for the full rationale (forensics-first ordering, review C1) — the
    // callback body lives there now (store-decomposition round four,
    // Task 2); this just arms the interval.
    this._presenceTickInterval = this.clock.setInterval(
      () => this.presenceLoop.onPresenceTick(),
      PING_INTERVAL
    );
    this._loopLag ??= new LoopLagMonitor(this.clock);
    this._loopLag.start();
  }

  /** Load the blocked-agents list and the signal-delay override from
   *  storage at start time. */
  private _startPersistedSettings(): void {
    const blockedAgentsJson = this.deps.storage.session.getItem('blockedAgents');
    this.blockedAgents.set(
      blockedAgentsJson ? JSON.parse(blockedAgentsJson) : []
    );
    // trickleICE / turnUrl / turnUsername / turnCredential are read live from
    // storage.local via getters, so there is nothing to snapshot here.
    // webrtcGloballyDisabled used to be re-read from 'disableAllWebrtc'
    // here; it is now a getter over `_localIntent`, which the constructor
    // already seeded from the same storage key via `initialLocalIntent`.
    const signalDelay = this.deps.storage.local.getItem('signalDelayMs');
    if (signalDelay) {
      this.signalDelayMs = parseInt(signalDelay, 10) || 0;
    }
  }

  /** Construct the media and screen-share FSM transports and subscribe
   *  their events to the application-level handlers. */
  private _startTransports(): void {
    // Construct transports. iceServers / trickleICE are getters so the
    // transport always uses the current values (TURN credentials, trickle
    // toggle, etc. can change at runtime).

    // Screen-share FSM transports (Phase 3 item 2). One outgoing (we are
    // the sharer) and one incoming (we are the viewer); mutual sharing is
    // two independent connections, one per transport pair. Signals travel
    // as 'SdpFsmScreen' tagged with the sender's role so the receiver can
    // route to the complementary transport — connectionId cannot do that
    // job here because each side's FSM allocates its own id.
    const screenShareTransport = (dir: 'sharer' | 'viewer') =>
      this.deps.transportFactory(
        dir === 'sharer' ? 'screen-share-out' : 'screen-share-in',
        {
          myAgentId: this.myPubKeyB64,
          iceServers: () => this.iceConfig,
          trickleICE: () => this.trickleICE,
          iceTransportPolicy: () => this._readIceTransportPolicy(),
          configOverrides: {
            dtlsStallTimeoutMs: this._readDtlsStallTimeoutMs(),
          },
          onOutgoingSignal: (signal) => {
            const toAgent = decodeHashFromBase64(signal.to);
            this.deps.bus.sendMessage(
              [toAgent],
              'SdpFsmScreen',
              JSON.stringify({
                connection_id: signal.connectionId,
                peer_session_id: signal.peerSessionId,
                epoch: signal.epoch,
                dir,
                data: signal.data,
              }),
            );
          },
          onTransition: (entry) => this._logFsmTransition(entry),
          offerResend: peer => this._offerResendTo(peer),
        },
      );
    this.screenShareOutTransport = screenShareTransport('sharer');
    this.screenShareInTransport = screenShareTransport('viewer');

    // Media FSM transport. Outgoing signals carry an FSM-shaped envelope
    // (type/payload) wrapped on the wire as 'SdpFsm'; incoming 'SdpFsm'
    // signals route here via handleSdpFsm.
    this.mediaTransport = this.deps.transportFactory('media', {
      myAgentId: this.myPubKeyB64,
      iceServers: () => this.iceConfig,
      trickleICE: () => this.trickleICE,
      iceTransportPolicy: () => this._readIceTransportPolicy(),
      // The DTLS watchdog's default 5s is too aggressive on lossy / high-RTT
      // last-mile uplinks (a handshake there can need several seconds of
      // retransmits); a single stall tore the connection down to the lossy
      // signals carrier and churned reconnects. Raise to a viable default,
      // user-overridable via storage.local('dtlsStallTimeoutMs'). NOTE:
      // snapshotted here at transport construction, unlike the live
      // iceServers/trickleICE closures — the wiring tests pin this
      // distinction.
      configOverrides: {
        dtlsStallTimeoutMs: this._readDtlsStallTimeoutMs(),
      },
      onOutgoingSignal: (signal) => {
        const toAgent = decodeHashFromBase64(signal.to);
        this.deps.bus.sendMessage(
          [toAgent],
          'SdpFsm',
          JSON.stringify({
            connection_id: signal.connectionId,
            peer_session_id: signal.peerSessionId,
            epoch: signal.epoch,
            data: signal.data,
          }),
        );
      },
      onTransition: (entry) => this._logFsmTransition(entry),
      offerResend: peer => this._offerResendTo(peer),
    });

    // Subscribe transport events to the application-level handlers.
    this.mediaLinks.subscribe();
    this.screenShareLinks.subscribe(this.screenShareOutTransport, true);
    this.screenShareLinks.subscribe(this.screenShareInTransport, false);
  }

  /** Wire the device-change listener and construct the mic/camera
   *  sources plus the capture reconciler that owns their lifecycle. */
  private _startCaptureSources(): void {
    this.deps.mediaDevices.ondevicechange = e => {
      console.log('Got devide change: ', e);
    };

    this.micSource = new MicSource({
      getDeviceId: () => get(this._audioInputId),
      setDeviceId: id => this._audioInputId.set(id),
      onTrackChange: (newTrack, oldTrack) => {
        this._onMicTrackChange(newTrack, oldTrack);
      },
      // The clone fanout this served was deleted as dead code (round two
      // Task 6, `mainStreamClones` had zero writers) — MicSource flips the
      // shared track's `enabled` flag itself, so this binding is a no-op.
      onMutedChange: () => {},
      // Nothing consumes mic lifecycle yet — Task 3's reconciler reads
      // `micSource.lifecycle` directly on the presence tick rather than
      // subscribing here. Wire this if a push-driven consumer arrives.
      onLifecycleChange: () => {},
      // MicSource dropped the mixin on its own (device closed under it, a
      // rebuild failed, the track ended): end the host capture and the
      // intent with it, so the row never shows "Including" over nothing.
      onMixinDropped: reason => {
        const capture = this._systemAudioCapture;
        if (capture) this._systemAudioLost(capture, reason, 'mixin-dropped');
      },
      now: () => this.clock.now(),
      // The shared context's every state, for the macOS audio-drop
      // investigation (handoff 2026-12-23): WebKit can suspend or
      // interrupt it, and before this nothing in an export said so.
      onAudioContextState: (state, sampleRate) =>
        this.logger.logCustomMessage(`AudioContextState state=${state} rate=${sampleRate}`),
    });

    this.cameraSource = new CameraSource({
      getDeviceId: () => get(this._videoInputId),
      setDeviceId: id => this._videoInputId.set(id),
      onTrackChange: (newTrack, oldTrack) => {
        this._onCameraTrackChange(newTrack, oldTrack);
      },
      // A failed open turns the camera off (`_cameraOpenFailed`); the
      // reconciler still polls the lifecycle on the tick for the rest.
      onLifecycleChange: lifecycle => {
        if (lifecycle.state === 'failed') this._cameraOpenFailed(lifecycle.error);
      },
      now: () => this.clock.now(),
      firstFrame: track => awaitFirstFrame(track, this.clock),
    });

    // Polls the sources' lifecycle on the tick (onLifecycleChange stays a
    // no-op above); acquire/reopen/release live here, not in the store.
    this.captureReconciler = new CaptureReconciler({
      clock: this.clock,
      getIntent: () => get(this._localIntent),
      mic: this.micSource,
      camera: this.cameraSource,
      onError: message => this.eventCallback({ type: 'error', error: message }),
      log: message => this.logger.logCustomMessage(message),
      onCameraAcquired: () => this._attachCameraToPeers(),
    });
  }

  /** Bind the voice/filmstrip/transcription controllers so their receive
   *  side works regardless of local mic/camera state. Unbind happens in
   *  disconnect(). */
  private _startMediaControllers(): void {
    // Bind controllers permanently so the receive side (decoders /
    // playback) works regardless of whether the local mic / camera is
    // on. Send sides are gated by the reconcilers. Unbind happens in
    // disconnect().
    voiceController.bind(voiceHostFor(this));
    filmstripController.bind(filmstripHostFor(this));
    screenFilmstripController.bind(screenFilmstripHostFor(this));
    transcriptionController.bind(this);
  }

  /** Subscribe to `_signalsTargets` to drive the per-tick signals-carrier
   *  reconcilers (encoder retry cadence, intent diffs). Load-bearing —
   *  see the inline comment for the encoder-retry wiring-test pin. */
  private _startSignalsReconciliation(): void {
    // Subscribe to _signalsTargets changes. When the set transitions
    // between empty and non-empty while the mic / camera is held, start
    // or stop the corresponding signals-carrier encoder. The subscription
    // fires on every _activeAgents or _openConnections change — which
    // includes once per presence tick, because the derived chain rebuilds
    // its objects each recompute; the reconcilers are cheap (a boolean
    // check + set size). That per-tick firing is load-bearing: it is the
    // encoder-start RETRY cadence after a failed startCapture (the
    // reconcilers reset the running flag on failure and this subscription
    // re-invokes them within PING_INTERVAL). Pinned by the encoder-retry
    // wiring tests — if store notification semantics ever get memoized,
    // those tests go red and the retry needs an explicit home.
    this._signalsTargetsUnsub = this._signalsTargets.subscribe(() => {
      // Two-site invariant (final-review re-review N1): the target set can
      // grow SYNCHRONOUSLY off this subscription — a peer's first pong adds
      // it to _activeAgents/_presentPeers/_signalsTargets before the next
      // presence tick. If `_voiceBatchCapAllTargets` were left stale-true
      // from last tick, voice would broadcast a v2 batch to a peer who
      // never declared the cap: every released build's decoder does a bare
      // JSON.parse there, so an uncapped peer throws (seq undefined) on
      // every payload until the next tick recomputed the boolean. The
      // per-tick evaluation in pingAgents() stays — it is what catches a
      // cap arriving (via ModuleState) for an ALREADY-present target, whose
      // unsafe direction (stale-false, not stale-true) never breaks a
      // decoder — but a target-set GROW must recompute here too, so the
      // boolean is never stale-true across it.
      this._voiceBatchCapAllTargets = this.signalsTargetsAllHaveCap(CAP_VOICE_BATCH);
      // Load-bearing per-tick cadence: the correctness backstop that
      // reopens a device whose ended/failed edge was missed. Pinned by the
      // capture-reconciler wiring tests (mutation-check ii).
      this.captureReconciler.tick().catch(() => {});
      this._reconcileSignalsAudio();
      this._reconcileSignalsVideo();
      this.screenShareLinks.closeRefusedLinks();
      this.screenShareLinks.pollIncomingStats();
      this._reconcileSignalsScreen();
      this._reconcileVideoSending();
      // Task 6: recompute the user-facing intent diffs at the SAME tick
      // the reconcilers act on, so a surfaced diff always tracks a
      // reconciliation attempt in flight (never a stale phantom warning).
      this._recomputeIntentDiffs();
      this._stampTileSilence();
      this._syncCameraOnPayload();
      // The conductor's connections (network-stats.ts), log only: ask
      // when due, and log each present peer's link when it changed or its
      // interval passed.
      this._logNetworkLinks();
      // The periodic stats record: at most one per interval.
      this.carrierStatsLog.tick();
    });
  }

  // ---------------------------------------------------------------------------
  // The media transport event subscription, the close-cleanup kernel, and
  // the ICE/SDP forensics moved to `mediaLinks` (store-decomposition
  // round three, Task 3; see media-links.ts). `webrtcAvailableFor` and
  // `_allMediaTransports` below stay here — used by the capture/track
  // paths, not the transport-event glue.
  // ---------------------------------------------------------------------------

  /**
   * Whether WebRTC can be attempted with `peerB64` at all: their build
   * must declare (or, for pre-caps builds, be inferred to hold) the
   * `sdp-fsm` capability — the wire-contract emission rule for `SdpFsm`.
   *
   * This is what remains of `webrtcImplFor`/`resolveWebrtcImpl` after
   * Phase 3 deleted SimplePeer: with one implementation there is no
   * preference to resolve, only capability. A peer without the cap gets
   * signals as their carrier, full stop.
   */
  webrtcAvailableFor(peerB64: AgentPubKeyB64): boolean {
    return this._peerCaps(peerB64).has(CAP_SDP_FSM);
  }

  /** The one media transport (fan-out helper retained where operations
   *  are broadcast-shaped: setLocalStream, add/remove/replaceTrack). */
  private _allMediaTransports(): Array<PeerTransport> {
    return [this.mediaTransport];
  }

  /** DTLS-stall watchdog timeout (ms) for the FSM transport. Defaults to a
   *  link-tolerant 12s; override via localStorage('dtlsStallTimeoutMs').
   *  Floored at 1s to avoid an unusably twitchy watchdog. */
  private _readDtlsStallTimeoutMs(): number {
    const DEFAULT_MS = 12_000;
    try {
      const raw = this.deps.storage.local.getItem('dtlsStallTimeoutMs');
      if (!raw) return DEFAULT_MS;
      const n = parseInt(raw, 10);
      return Number.isFinite(n) && n >= 1_000 ? n : DEFAULT_MS;
    } catch {
      return DEFAULT_MS;
    }
  }

  /**
   * Optional forced ICE transport policy, for validating the TURN/relay path
   * (§6.3): set localStorage('iceTransportPolicy') = 'relay' to force TURN-only
   * (host/srflx candidates are not gathered), proving the relay actually forms
   * without needing a special build. Returns undefined for normal ICE.
   */
  private _readIceTransportPolicy(): RTCIceTransportPolicy | undefined {
    try {
      const raw = this.deps.storage.local.getItem('iceTransportPolicy');
      if (raw === 'relay') {
        // Force-TURN is only meaningful — and only safe — when a TURN server is
        // actually configured. With 'relay' and no TURN, ICE gathers zero
        // candidates and every connection dies; honor it only when a relay
        // exists (manual or Cloudflare) so clearing the TURN fields auto-disarms
        // the knob. These are live localStorage getters, so this reflects
        // in-flight UI edits and just-provisioned Cloudflare credentials.
        return this.turnUrl.trim() || this.cfTurnUrl.trim()
          ? 'relay'
          : undefined;
      }
      return raw === 'all' ? 'all' : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The ONE send-side seam for RTCMessage action frames (§9 item 6);
   * the decode side is `decodeRtcMessage` and the wire shape is
   * `encodeRtcAction`, both in rtc-message-policy.ts. Six verbatim
   * broadcast loops, the pong-side conditional audio-off, and the
   * track-refresh request all send through here — future per-peer send
   * policy (rate limits, capability gating) goes in this method,
   * nowhere else. A per-peer send failure is logged (console.warn —
   * the alternating error/warn catches are unified, console output
   * only) and does not stop the remaining sends.
   *
   * Returns the number of sends that did not throw — the track-refresh
   * caller couples its stale-count reset to that.
   */
  private _sendRtcAction(
    message: ActionMessage,
    peers: AgentPubKeyB64[],
  ): number {
    const encoded = encodeRtcAction(message);
    let sent = 0;
    for (const peerB64 of peers) {
      try {
        this.mediaTransport.send(peerB64, encoded);
        sent += 1;
      } catch (e) {
        console.warn(`Could not send '${message}' message to peer: `, e);
      }
    }
    return sent;
  }

  /** `_sendRtcAction` to every peer with an open media connection. */
  private _broadcastRtcAction(message: ActionMessage): number {
    return this._sendRtcAction(
      message,
      Object.keys(get(this._openConnections)),
    );
  }

  /**
   * Start or stop the voice encoder based on whether the mic is held AND
   * at least one peer needs audio via signals. Called from the
   * _signalsTargets subscription and from audioOn/audioOff.
   */
  private _reconcileSignalsAudio(): void {
    // Gate on INTENT, not a held-handle observation (Task 3 replacement #3
    // — the conflation this round kills). Mutation-check (i) / test (b').
    // Either want puts audio in the mic output: the microphone itself, or
    // an included system-audio share, which peers receive on the same one
    // track. Gating on `mic.wanted` alone left a mic-less share silent for
    // every signals-carried peer.
    const intent = get(this._localIntent);
    const wantsOutgoingAudio = intent.mic.wanted || intent.mic.includeSystemAudio;
    const hasTargets = get(this._signalsTargets).size > 0;
    const shouldRun = wantsOutgoingAudio && hasTargets;

    // The voice carrier captures through an AudioWorklet on the shared
    // AudioContext, and reads that context only at a capture start and at
    // a track swap. A context that suspends in between (an output device
    // lost, an OS interruption) stops capture with nothing to restart it,
    // because the start already succeeded. This reconcile runs on every
    // presence tick, so the context is resumed within PING_INTERVAL.
    if (shouldRun) this.micSource.resumeAudioContextIfSuspended();

    if (shouldRun && !this._voiceEncoderRunning) {
      // Only start the encoder (send side). The controller is already
      // bound to the store at construction time so the receive side works
      // regardless.
      //
      // Failure (resolved false OR rejection) resets the flag so the next
      // reconcile retries. The retry cadence is the presence tick: the
      // `_signalsTargets` subscription in start() fires once per tick
      // whenever this store is live, so a failed start is re-attempted
      // within PING_INTERVAL — pinned by the encoder-retry wiring tests.
      // Without the rejection arm the flag wedged true forever and signals
      // audio stayed off until the mic/target gate cycled (§9 item 2).
      voiceController.startCapture().then(
        ok => {
          if (!ok) {
            this._voiceEncoderRunning = false;
            console.warn('Voice encoder failed to start');
          }
        },
        e => {
          this._voiceEncoderRunning = false;
          console.warn('Voice encoder failed to start', e);
        }
      );
      this._voiceEncoderRunning = true;
    } else if (!shouldRun && this._voiceEncoderRunning) {
      voiceController.stopCapture().catch(() => {});
      this._voiceEncoderRunning = false;
    }
  }

  /**
   * Start or stop the filmstrip encoder based on whether the camera is
   * held AND at least one peer needs video via signals. Mirrors
   * `_reconcileSignalsAudio`. Called from the _signalsTargets
   * subscription and from videoOn/videoOff.
   */
  private _reconcileSignalsVideo(): void {
    // Gate on INTENT (Task 3 replacement #3): set by the video-on/off
    // gesture, so the filmstrip's own camera acquire can't hold the gate
    // true — retiring the consumer-count cycle the old gate dodged.
    const cameraWanted = get(this._localIntent).camera.wanted;
    const hasTargets = this.signalsVideoTargets().size > 0;
    const shouldRun = cameraWanted && hasTargets;

    if (shouldRun && !this._filmstripEncoderRunning) {
      // Failure handling mirrors `_reconcileSignalsAudio`: both failure
      // shapes reset the flag; the presence-tick-driven `_signalsTargets`
      // subscription retries within PING_INTERVAL (pinned by the
      // encoder-retry wiring tests).
      filmstripController.startCapture().then(
        ok => {
          if (!ok) {
            this._filmstripEncoderRunning = false;
            console.warn('Filmstrip encoder failed to start');
          }
        },
        e => {
          this._filmstripEncoderRunning = false;
          console.warn('Filmstrip encoder failed to start', e);
        }
      );
      this._filmstripEncoderRunning = true;
    } else if (!shouldRun && this._filmstripEncoderRunning) {
      filmstripController.stopCapture().catch(() => {});
      this._filmstripEncoderRunning = false;
    }
  }

  /**
   * Start or stop the screen filmstrip capture: runs while our screen
   * share is wanted, the share stream exists, and at least one peer needs
   * it over signals (`_screenSignalsTargets`). Mirrors
   * `_reconcileSignalsVideo`, including its retry contract: both failure
   * shapes reset the flag, and the presence-tick-driven `_signalsTargets`
   * subscription re-invokes this within PING_INTERVAL (pinned in the
   * "screen share over signals" block of `streams-store-wiring.test.ts`).
   * A capability arriving for an already-present peer changes
   * `_screenSignalsTargets` without a `_signalsTargets` notification; the
   * same per-tick firing picks it up within PING_INTERVAL. Also called
   * from `screenShareOn`/`screenShareOff`.
   */
  private _reconcileSignalsScreen(): void {
    const shouldRun =
      get(this._localIntent).screenShare.wanted &&
      !!this.screenShareStream &&
      get(this._screenSignalsTargets).size > 0;

    if (shouldRun && !this._screenFilmstripRunning) {
      screenFilmstripController.startCapture().then(
        ok => {
          if (!ok) {
            this._screenFilmstripRunning = false;
            this._applyCameraCeiling();
            console.warn('Screen filmstrip capture failed to start');
          }
        },
        e => {
          this._screenFilmstripRunning = false;
          this._applyCameraCeiling();
          console.warn('Screen filmstrip capture failed to start', e);
        }
      );
      this._screenFilmstripRunning = true;
    } else if (!shouldRun && this._screenFilmstripRunning) {
      screenFilmstripController.stopCapture().catch(() => {});
      this._screenFilmstripRunning = false;
    }
    // After the running flag has settled for start and stop alike, so a
    // failed start (flag reset) frees the camera.
    this._applyCameraCeiling();
  }

  /** The one write of the camera filmstrip's ceiling, from the screen
   *  carrier's running flag. */
  private _applyCameraCeiling(): void {
    filmstripController.setLevelCeiling(
      decideSignalsVideoPriority({ screenCapturing: this._screenFilmstripRunning }).cameraCeiling
    );
  }

  /**
   * Handles MicSource track lifecycle events. Branches on the (new, old)
   * pair because opening, replacing, and closing all have different
   * implications for `mainStream` and peer fanout.
   *
   *   - open         (newTrack, null)   : lazily create mainStream if needed,
   *                                       add the track, addTrack on peers.
   *   - device-change (newTrack, oldTrack): removeTrack/addTrack on
   *                                       mainStream, replaceTrack on peers.
   *                                       Device-change during an active
   *                                       reconnection path is a latent bug
   *                                       that predates this refactor; don't
   *                                       introduce new regressions while
   *                                       fixing the normal path.
   *   - close         (null, oldTrack)  : removeTrack from mainStream, remove
   *                                       from peers.
   */
  private _onMicTrackChange(
    newTrack: MediaStreamTrack | null,
    oldTrack: MediaStreamTrack | null,
  ): void {
    // --- open ---
    if (newTrack && !oldTrack) {
      if (!this.mainStream) {
        this.mainStream = new MediaStream();
        for (const t of this._allMediaTransports()) t.setLocalStream(this.mainStream);
      }
      // Drop any stale audio track (shouldn't happen, but cheap to guard).
      this.mainStream.getAudioTracks().forEach(t => {
        this.mainStream!.removeTrack(t);
      });
      this.mainStream.addTrack(newTrack);
      for (const t of this._allMediaTransports()) {
        try {
          t.addTrack(newTrack, this.mainStream);
        } catch (e: any) {
          console.warn('MicSource open: transport.addTrack failed:', e.message);
        }
      }
      return;
    }

    // --- device change ---
    if (newTrack && oldTrack) {
      if (this.mainStream) {
        try { this.mainStream.removeTrack(oldTrack); } catch {}
        try { this.mainStream.addTrack(newTrack); } catch {}
      }
      for (const t of this._allMediaTransports()) {
        try {
          t.replaceTrack(oldTrack, newTrack, this.mainStream!);
        } catch (e: any) {
          console.warn('MicSource device-change: transport.replaceTrack failed:', e.message);
        }
      }
      return;
    }

    // --- close ---
    if (!newTrack && oldTrack) {
      if (this.mainStream) {
        try { this.mainStream.removeTrack(oldTrack); } catch {}
      }
      for (const t of this._allMediaTransports()) {
        try {
          t.removeTrack(oldTrack, this.mainStream!);
        } catch (e: any) {
          console.warn('MicSource close: transport.removeTrack failed:', e.message);
        }
      }
    }
  }

  /**
   * Handles CameraSource track lifecycle events.
   *
   * Differs from _onMicTrackChange: this handler does NOT do peer-side
   * fanout. videoOn / videoOff own that directly because the keepalive
   * replaceTrack pattern (1x1 black canvas captureStream stays on the
   * sender across videoOff/videoOn so RTP keeps flowing for NAT mapping)
   * does not fit cleanly into a generic open/close handler.
   *
   *   - open         (newTrack, null)   : add to mainStream. videoOn does
   *                                       the keepalive-aware peer attach
   *                                       after acquire returns.
   *   - device-change (newTrack, oldTrack): swap on mainStream and on
   *                                       transports via replaceTrack.
   *                                       changeVideoInput delegates to
   *                                       cameraSource.changeDevice; this
   *                                       branch keeps the senders pointed
   *                                       at the new device's track.
   *   - close         (null, oldTrack)  : remove from mainStream only.
   *                                       videoOff has already swapped the
   *                                       sender to keepalive before
   *                                       releasing the WebRTC handle.
   */
  private _onCameraTrackChange(
    newTrack: MediaStreamTrack | null,
    oldTrack: MediaStreamTrack | null,
  ): void {
    // --- open ---
    if (newTrack && !oldTrack) {
      if (!this.mainStream) {
        this.mainStream = new MediaStream();
        for (const t of this._allMediaTransports()) t.setLocalStream(this.mainStream);
      }
      // Drop any stale video track (shouldn't happen, but cheap guard).
      this.mainStream.getVideoTracks().forEach(t => {
        this.mainStream!.removeTrack(t);
      });
      this.mainStream.addTrack(newTrack);
      // No peer fanout here — videoOn does the keepalive-aware
      // replaceTrack-vs-addTrack decision once acquire() returns.
      return;
    }

    // --- device change ---
    if (newTrack && oldTrack) {
      if (this.mainStream) {
        try { this.mainStream.removeTrack(oldTrack); } catch {}
        try { this.mainStream.addTrack(newTrack); } catch {}
      }
      for (const t of this._allMediaTransports()) {
        try {
          t.replaceTrack(oldTrack, newTrack, this.mainStream!);
        } catch (e: any) {
          console.warn('CameraSource device-change: transport.replaceTrack failed:', e.message);
        }
      }
      return;
    }

    // --- close ---
    if (!newTrack && oldTrack) {
      if (this.mainStream) {
        try { this.mainStream.removeTrack(oldTrack); } catch {}
      }
      // No peer fanout — videoOff has already replaceTrack'd the camera
      // out for the keepalive (or removeTrack'd if keepalive failed).
    }
  }

  static async connect(
    roomStore: RoomStore,
    logger: PresenceLogger,
    // The host seams, each absent on a host without the feature. They
    // enter the store only through the deps record built below.
    host: Pick<
      PresenceHost,
      | 'kind'
      | 'acquireScreen'
      | 'captureAudioSources'
      | 'audioOutputs'
      | 'localModels'
      | 'ownProfile'
      | 'peerProfiles'
    >,
    roomKey: string
  ): Promise<StreamsStore> {
    // The production deps record — the ONE place the ambient world is
    // bound to the store. It reproduces the pre-Phase-6 ambient reads
    // exactly: storage getters stay live reads (the record holds the
    // Storage objects, not snapshots), the bus adapts RoomClient, and
    // the factory yields FsmTransport for all three purposes.
    const roomClient = roomStore.client;
    const deps: StreamsStoreDeps = {
      clock: systemClock,
      storage: {
        local: window.localStorage,
        session: window.sessionStorage,
      },
      bus: {
        myPubKey: roomClient.client.myPubKey,
        onSignal: handler => roomClient.onSignal(handler),
        sendMessage: (toAgents, msgType, payload) =>
          roomClient.sendMessage(toAgents, msgType, payload),
      },
      transportFactory: (_purpose, options) => new FsmTransport(options),
      mediaDevices: navigator.mediaDevices,
      network: roomClient.networkSource(),
      webrtcSupported: typeof globalThis.RTCPeerConnection === 'function',
      // Both capture seams are called through the host, so an
      // implementation's `this` survives; an absent seam stays undefined.
      acquireScreen: host.acquireScreen
        ? () => host.acquireScreen!()
        : undefined,
      captureAudioSources: host.captureAudioSources
        ? opts => host.captureAudioSources!(opts)
        : undefined,
      audioOutputs: host.audioOutputs,
      localModels: host.localModels,
      ownProfile: host.ownProfile ? () => host.ownProfile!() : undefined,
      peerProfiles: host.peerProfiles,
      buildIdentity: buildIdentity({
        host: host.kind,
        userAgent: navigator.userAgent,
        touchPoints: navigator.maxTouchPoints,
        version: __APP_VERSION__,
        build: __APP_BUILD__,
      }),
      transcripts: { store: getTranscriptStore(), roomKey },
      screenCrop: browserScreenCropDeps(),
    };
    const streamsStore = new StreamsStore(deps, logger);
    streamsStore.start();

    // One subscription serves both jobs: gate the first ping on the initial
    // load, then keep feeding updates. (Two parallel subscriptions lived here
    // once — the load-gate one was never released, so both wrote allAgents
    // for the life of the store and the lazy store could never deactivate.)
    let resolveInitialLoad: (() => void) | undefined;
    const initialLoad = new Promise<void>(resolve => {
      resolveInitialLoad = resolve;
    });
    streamsStore._allAgentsUnsub = roomStore.allAgents.subscribe(val => {
      if (val.status === 'complete') {
        streamsStore.allAgents = val.value;
        resolveInitialLoad?.();
      } else if (val.status === 'error') {
        console.error('Failed to get all agents: ', val.error);
        resolveInitialLoad?.(); // Don't block forever on error
      }
    });
    // Wait for allAgents to load before first ping so we actually have peers to contact
    await initialLoad;

    // ping all agents that are not already connected to you every PING_INTERVAL milliseconds
    await streamsStore.pingAgents();
    streamsStore.pingInterval = streamsStore.clock.setInterval(() => {
      streamsStore.pingAgents().catch(e => {
        console.error('pingAgents failed:', e);
      });
    }, PING_INTERVAL);

    // Page-lifecycle forensics: correlate disconnect() calls with whether
    // the tab is actually being closed/hidden vs. a DOM remount from the
    // host shell. These listeners only log; they do not call disconnect().
    const onPageHide = (e: PageTransitionEvent) =>
      streamsStore.logger.logCustomMessage(
        `PageLifecycle pagehide persisted=${e.persisted}`
      );
    const onBeforeUnload = () =>
      streamsStore.logger.logCustomMessage('PageLifecycle beforeunload');
    const onVisibility = () =>
      streamsStore.logger.logCustomMessage(
        `PageLifecycle visibilitychange state=${document.visibilityState}`
      );
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('visibilitychange', onVisibility);
    streamsStore._pageLifecycleUnsub = () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('visibilitychange', onVisibility);
    };

    streamsStore.clock.setTimeout(async () => {
      const mediaDevices = await deps.mediaDevices.enumerateDevices();
      streamsStore.mediaDevices.set(mediaDevices);
    }, 0);
    return streamsStore;
  }

  /** Tear the session down, synchronously, in the phase order below.
   *  Returns the settlement of the `LeaveUi` send: it resolves when that
   *  send has resolved or rejected, and at once when there was nobody to
   *  notify. It never rejects. Callers that do not need delivery ignore it;
   *  `RoomView.quitRoom` awaits it, bounded, so a space switch can wait for
   *  the send before the window is rebound. The return type is inferred
   *  (`Promise<void>`), because `intent-write-sites.test.ts` pins this
   *  header line as written. */
  disconnect(reason: string = 'unknown') {
    this._applyIntent({ type: 'session-end' });
    this._teardownForensics(reason);
    const leaveSent = this._teardownNotifyPeers();
    this._teardownTimers();
    this._teardownSubscriptions();
    this._teardownTransports();
    this._teardownEncoders();
    this._teardownCaptureAndSignals();
    this._teardownState();
    return leaveSent;
  }

  /** Log disconnect forensics (caller stack + page visibility) before any
   *  teardown happens. */
  private _teardownForensics(reason: string): void {
    // Forensics: capture WHO called disconnect (button vs. Lit lifecycle
    // unmount) so we can tell user-initiated leaves from DOM-remount leaves.
    // Stack is best-effort — useful when reason='unknown' to find a new caller.
    const stack = new Error().stack?.split('\n').slice(1, 4).join(' | ') ?? '';
    // `document` is guarded so disconnect() stays executable in node —
    // the wiring tests exercise start()/disconnect() symmetry there.
    const visibility =
      typeof document !== 'undefined' ? document.visibilityState : 'no-dom';
    this.logger.logCustomMessage(
      `Disconnect reason=${reason} visibility=${visibility} ${stack}`
    );
  }

  /** Best-effort LeaveUi notification to every known peer before we tear
   *  anything down. Returns the send's settlement (never rejects). */
  private _teardownNotifyPeers(): Promise<void> {
    // Notify peers immediately before tearing down
    const agentsToNotify = Object.keys(get(this._knownAgents))
      .filter(a => a !== this.myPubKeyB64)
      .map(b64 => decodeHashFromBase64(b64));
    if (agentsToNotify.length > 0) {
      return this.deps.bus.sendMessage(agentsToNotify, 'LeaveUi').then(
        () => {},
        () => {}
      );
    }
    return Promise.resolve();
  }

  /** Clear the ping and presence-tick intervals, and the per-peer-record
   *  timer/pending state (sdpTimeoutTimer + sdpBackstop, screenShareStream,
   *  pendingInits). */
  private _teardownTimers(): void {
    this._loopLag?.stop();
    this._speakerClosed = true;
    this._speakerWanters.clear();
    this._stopSpeakerSampling();
    if (this.pingInterval) this.clock.clearInterval(this.pingInterval);
    if (this._presenceTickInterval !== undefined) {
      this.clock.clearInterval(this._presenceTickInterval);
      this._presenceTickInterval = undefined;
    }
    for (const r of this._peerRecords.values()) {
      if (r.sdpTimeoutTimer !== undefined) this.clock.clearTimeout(r.sdpTimeoutTimer);
      r.sdpTimeoutTimer = undefined;
      r.sdpBackstop = undefined;
      r.screenShareStream = undefined;
      r.pendingInits = undefined;
    }
  }

  /** Unsubscribe the signal, page-lifecycle, and all-agents subscriptions. */
  private _teardownSubscriptions(): void {
    if (this.signalUnsubscribe) this.signalUnsubscribe();
    if (this._pageLifecycleUnsub) {
      this._pageLifecycleUnsub();
      this._pageLifecycleUnsub = null;
    }
    if (this._allAgentsUnsub) {
      this._allAgentsUnsub();
      this._allAgentsUnsub = null;
    }
  }

  /** Destroy the three transports and release local video/audio output
   *  state (videoOff/audioOff plus the keepalive track). */
  private _teardownTransports(): void {
    // Close all connections and stop all streams. (A duplicated
    // `mediaTransport.destroy()` line lived here until Phase 6's
    // symmetry test asserted destroy-exactly-once per transport;
    // destroy() is idempotent, so the duplicate was harmless noise.)
    this.mediaTransport.destroy();
    this.screenShareInTransport.destroy();
    this.screenShareOutTransport.destroy();
    this.videoOff();
    this.audioOff();
    // videoOff allocates a keepalive track if not already; on disconnect
    // there are no peers to swap it onto, so just release the resources.
    this._releaseVideoKeepalive();
  }

  /** Stop and unbind the voice/filmstrip signals-carrier controllers. */
  private _teardownEncoders(): void {
    // Stop the voice encoder if running, then unbind the controller
    // (tears down both send and receive state).
    if (this._voiceEncoderRunning) {
      voiceController.stopCapture().catch(() => {});
      this._voiceEncoderRunning = false;
    }
    voiceController.unbind();
    if (this._filmstripEncoderRunning) {
      filmstripController.stopCapture().catch(() => {});
      this._filmstripEncoderRunning = false;
    }
    filmstripController.unbind();
    if (this._screenFilmstripRunning) {
      screenFilmstripController.stopCapture().catch(() => {});
      this._screenFilmstripRunning = false;
    }
    screenFilmstripController.unbind();
    transcriptionController.unbind();
  }

  /** Unsubscribe the signals-targets subscription (kept here, not with
   *  the other unsubs in `_teardownSubscriptions`, to preserve origin
   *  teardown order — it sits between the encoder unbinds and the
   *  capture-source release in the source body, and a phase boundary
   *  cannot reorder statements relative to their origin neighbors),
   *  disarm presence sounds, release the mic/camera capture sources, and
   *  stop any outgoing/incoming screen share (`screenShareOff()` — itself
   *  an indirect `_applyIntent` call site, via its own gesture method). */
  private _teardownCaptureAndSignals(): void {
    if (this._signalsTargetsUnsub) {
      this._signalsTargetsUnsub();
      this._signalsTargetsUnsub = null;
    }
    this.presenceLoop.disarmPresenceSounds();
    // Stop an active system-audio capture before the sources release below
    // (session-end intent was already applied by disconnect()'s first
    // statement, so this is cleanup, not a gesture write).
    this._releaseSystemAudio();
    // Release both WebRTC acquire handles (Task 3: reconciler-owned;
    // releaseAll is disconnect-only cleanup), then force-close the sources.
    this.captureReconciler.releaseAll();
    this.micSource.dispose();
    this.cameraSource.dispose();
    this.screenShareOff();
  }

  /** Reset the remaining store-level stream/connection state. */
  private _teardownState(): void {
    this.mainStream = null;
    this.screenShareStream = null;
    this._openConnections.set({});
    this._screenShareConnectionsOutgoing.set({});
    this._screenShareConnectionsIncoming.set({});
    this._lastComputedPresent = [];
  }

  enableTrickleICE() {
    this.mediaSettings.enableTrickleICE();
  }

  disableTrickleICE() {
    this.mediaSettings.disableTrickleICE();
  }

  get iceConfig(): RTCIceServer[] {
    return this.mediaSettings.iceConfig;
  }

  // The setTurnUrl/setTurnUsername/setTurnCredential/setSignalDelay
  // setters were deleted (Round 3 item 6, delete-and-declare): they had
  // zero callers — the Settings panel writes localStorage directly —
  // and public methods are invisible to noUnusedLocals. The declared
  // semantics, stated where the panel renders them (presence-app.ts,
  // pinned by settings-path.test.ts): TURN settings are live closures
  // read when a connection is created, so edits apply to NEW
  // connections; `signalDelayMs` is a start()-time snapshot, so edits
  // take effect on the next room join. Live-apply of signalDelay
  // mid-room would need a deliberate re-read path — add it as a
  // decision, not by resurrecting a setter nothing calls.

  onEvent(cb: (ev: StoreEventPayload) => any) {
    this.eventCallback = cb;
    // Arm the presence-sound decision here rather than in start(): the
    // subscription fires immediately with the current present set, and
    // any decision made before a listener exists is a *lost* event that
    // still marks the peer sounded — so a pong landing in the window
    // between StreamsStore.connect() and room-view's firstUpdated meant
    // that peer never chimed at all (PR #4 F6). Arming at registration
    // makes the first evaluation deterministic: whoever is present at
    // that instant is seeded silently, and every change after it sounds.
    this.presenceLoop.armPresenceSounds();
  }

  /**
   * Bare delegate onto `PresenceLoop.pingAgents()` (store-decomposition
   * round four, Task 2) — kept under this name because callers are
   * unchanged: `static connect`'s interval + await, both field harnesses,
   * and the wiring-test suite.
   */
  async pingAgents() {
    return this.presenceLoop.pingAgents();
  }

  private _sweepPendingInits(now: number): void {
    for (const r of this._peerRecords.values()) {
      if (r.pendingInits) r.pendingInits = prunePendingInits(r.pendingInits, now, PENDING_HANDSHAKE_TTL_MS);
    }
  }

  /**
   * Ms since anything arrived from `peer` on the signals carrier; null
   * if nothing has since they joined. Send pacing only (the voice send
   * window's and the cadence's silence rules), NOT presence.
   */
  heardFromAgoMs(peer: AgentPubKeyB64): number | null {
    const at = this._peerRecords.get(peer)?.lastHeardMs;
    return at === undefined ? null : this.clock.now() - at;
  }

  private _evaluateSignalsCadence(): void {
    let bestRttEwmaMs: number | undefined;
    let quietestMs: number | undefined;
    for (const target of get(this._signalsTargets)) {
      const rtt = this._peerRecords.get(target)?.signalsRttEwma;
      if (rtt !== undefined && (bestRttEwmaMs === undefined || rtt < bestRttEwmaMs)) {
        bestRttEwmaMs = rtt;
      }
      // A target never heard from says nothing yet (it has just joined).
      const quiet = this.heardFromAgoMs(target);
      if (quiet !== null && (quietestMs === undefined || quiet < quietestMs)) quietestMs = quiet;
    }
    this._signalsCadence = decideSignalsMediaCadence({
      carrierDown: this._signalCarrierDownSince !== undefined,
      bestRttEwmaMs,
      quietestMs,
      prevMode: this._signalsCadence.mode,
      prevReason: this._signalsCadence.reason,
    });

    // Voice batching eligibility: same once-per-tick cadence as the
    // cadence evaluation above (final-review wave F2) — see
    // `_voiceBatchCapAllTargets` for the two-site invariant (this site
    // plus the `_signalsTargets` subscription, re-review N1) and why this
    // moved out of the per-chunk send path.
    this._voiceBatchCapAllTargets = this.signalsTargetsAllHaveCap(CAP_VOICE_BATCH);
  }

  /** The signals media cadence the voice/filmstrip senders must obey —
   *  see `_signalsCadence` for who evaluates it and when. */
  signalsCadence(): SignalsMediaCadence {
    return this._signalsCadence;
  }

  /**
   * True when EVERY current signals target's build declares `cap`
   * (`conversationPayloadCaps` — the one capability read). The voice
   * batching gate: `sendModuleData` is one broadcast for the whole target
   * set, so a payload-format upgrade applies only when every recipient
   * can parse it — a mixed room falls back to the legacy format for
   * everyone. False with no targets (nothing to send to; senders gate on
   * the target set first).
   */
  signalsTargetsAllHaveCap(cap: string): boolean {
    const targets = get(this._signalsTargets);
    if (targets.size === 0) return false;
    for (const target of targets) {
      if (!this._peerCaps(target).has(cap)) return false;
    }
    return true;
  }

  /**
   * RTT-scaled SDP-exchange timeout — moved to `mediaLinks.computeSdpTimeout`
   * (store-decomposition round three, Task 4). Bare delegate kept because
   * `ScreenShareLinks`'s `computeSdpTimeout` binding (constructed above)
   * still calls this store method by name — `screen-share-links.ts`
   * stays untouched by this round.
   */
  private _computeSdpTimeout(peerB64: AgentPubKeyB64): number | undefined {
    return this.mediaLinks.computeSdpTimeout(peerB64);
  }

  async changeVideoInput(deviceId: string) {
    return this.mediaSettings.changeVideoInput(deviceId);
  }

  /** The other camera of a phone (`MediaSettings.flipCamera`). */
  async flipCamera(): Promise<boolean> {
    return this.mediaSettings.flipCamera();
  }

  async videoOn() {
    this._applyIntent({ type: 'video-on' });
    // Reconciler acquires the camera (Task 3 replacement #2); on a fresh
    // acquire it calls back into `_attachCameraToPeers` (below), so the
    // peer attach + my-video-on happen on WHICHEVER tick actually acquires
    // — this gesture's, or a later bare tick if this one's first acquire
    // failed transiently. No inline attach here (would double-fire).
    this.captureReconciler.noteGesture('camera');
    await this.captureReconciler.tick();

    // Start the filmstrip encoder if peers need signals-carried video.
    this._reconcileSignalsVideo();

    this.logger.logAgentEvent({
      agent: this.myPubKeyB64,
      timestamp: this.clock.now(),
      event: 'MyVideoOn',
    });

    // Camera state reaches every carrier through the conversation payload
    // (peer-tile spec decision 7) — the data-channel `video-on` action
    // never reached a signals-only peer. The receive arm of that action
    // stays as a legacy read for v0.16.0 senders. The value is "wanted
    // AND live" (`_syncCameraOnPayload`), so a failed acquire writes
    // false here and a later reconciler acquire is picked up by the tick.
    this._syncCameraOnPayload(true);
  }

  /**
   * Our own camera as peers see it: wanted AND the capture live. The ONE
   * definition of `cameraOn` for our side; `_syncCameraOnPayload`
   * broadcasts it and room-view's video-off strip reads it for our own tile
   * (`selfHasVideo`), so we and the peers count "camera on" the same way.
   */
  ownCameraOn(): boolean {
    return (
      get(this._localIntent).camera.wanted &&
      this.cameraSource.lifecycle.state === 'live'
    );
  }

  /**
   * The ONE writer of `cameraOn` on my conversation payload: camera wanted
   * AND the capture live (final-review I3 — `videoOn` used to write intent,
   * so a denied camera made every peer's tile wait for video forever).
   * Called on the presence tick and at both gesture sites.
   */
  private _syncCameraOnPayload(activate = false): void {
    const want = this.ownCameraOn();
    const mine = get(this._myModuleStates)['conversation'];
    // The tick never activates the conversation module; a gesture may (as
    // the pre-reconciler gesture writes did via `_syncConversationPayload`).
    if (!mine && !activate) return;
    const current = mine ? parseConversationPayload(mine)?.cameraOn : undefined;
    if (current === want) return;
    void this._syncConversationPayload({ cameraOn: want }).catch(e =>
      this.logger.logCustomMessage(`cameraOn sync failed: ${String(e)}`),
    );
  }

  /**
   * Attach the freshly-acquired camera track to every peer and fire
   * `my-video-on`. Called by the capture reconciler's fresh-acquire arm
   * (no-handle → held) — from `videoOn`'s tick OR a later bare presence
   * tick if `videoOn`'s first acquire failed transiently. This peer fanout
   * stays in the store (not the source binding) because it is tied to the
   * WebRTC handle coming up, not to the device open: a keepalive sender
   * left by `videoOff` is swapped for the real track via `replaceTrack`
   * (no renegotiation, same RTCRtpSender / m-line); with no prior sender,
   * `addTrack` creates one.
   */
  private _attachCameraToPeers(): void {
    const keepalive = this._videoKeepaliveTrack;
    const videoTrack = this.cameraSource.track;
    if (videoTrack) {
      for (const t of this._allMediaTransports()) {
        try {
          if (keepalive) {
            t.replaceTrack(keepalive, videoTrack, this.mainStream!);
          } else {
            t.addTrack(videoTrack, this.mainStream!);
          }
        } catch (e: any) {
          console.error(`Failed to attach video track: ${e.toString()}`);
        }
      }
      if (keepalive) this._releaseVideoKeepalive();
    }
    this.eventCallback({ type: 'my-video-on' });
  }

  /**
   * Lazily build a 1x1 black canvas captureStream as a NAT-keepalive
   * video track. Idempotent — returns the existing track if already built.
   * The track is intentionally minimal (1 fps, 1x1) — its only job is to
   * keep RTP packets flowing so the candidate-pair NAT mapping stays warm.
   */
  private _ensureVideoKeepaliveTrack(): MediaStreamTrack | null {
    if (this._videoKeepaliveTrack && this._videoKeepaliveTrack.readyState === 'live') {
      return this._videoKeepaliveTrack;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      const stream = (canvas as HTMLCanvasElement & {
        captureStream: (frameRate?: number) => MediaStream;
      }).captureStream(1);
      const track = stream.getVideoTracks()[0];
      if (!track) return null;
      this._videoKeepaliveCanvas = canvas;
      this._videoKeepaliveStream = stream;
      this._videoKeepaliveTrack = track;
      return track;
    } catch (e: any) {
      console.warn('Failed to create video keepalive track:', e?.message ?? e);
      return null;
    }
  }

  private _releaseVideoKeepalive(): void {
    // Stop every track the retained stream produced (today just the one;
    // stop() is idempotent), then free the canvas bitmap by zeroing its
    // dimensions. The two retention fields exist as GC anchors while the
    // captureStream track is live — this is their one read.
    this._videoKeepaliveStream?.getTracks().forEach(t => {
      try { t.stop(); } catch {}
    });
    if (this._videoKeepaliveTrack) {
      try { this._videoKeepaliveTrack.stop(); } catch {}
    }
    if (this._videoKeepaliveCanvas) {
      this._videoKeepaliveCanvas.width = 0;
      this._videoKeepaliveCanvas.height = 0;
    }
    this._videoKeepaliveTrack = null;
    this._videoKeepaliveStream = null;
    this._videoKeepaliveCanvas = null;
  }

  videoOff() {
    this._applyIntent({ type: 'video-off' });
    // See videoOn: the payload carries camera state (wanted AND live).
    // The reconciler is fire-and-forget because this gesture is
    // synchronous for its callers.
    this._syncCameraOnPayload(true);
    if (!this.captureReconciler.cameraHandleHeld) return;

    // Swap the keepalive onto every peer's video sender while the camera
    // track is still live (Task 3 replacement #2: this peer fanout stays in
    // the store — tied to the WebRTC handle going off, not the device
    // closing, so the filmstrip keeping the device open must not stop it).
    // A black-frame keepalive keeps RTP flowing so the NAT mapping stays
    // warm (dropping the sender entirely was the NAT-cooldown ICE failure).
    if (this.mainStream) {
      const videoTracks = this.mainStream.getVideoTracks();
      const keepaliveTrack = this._ensureVideoKeepaliveTrack();
      const stream = this.mainStream;
      if (keepaliveTrack) {
        for (const cameraTrack of videoTracks) {
          for (const t of this._allMediaTransports()) {
            try {
              t.replaceTrack(cameraTrack, keepaliveTrack, stream);
            } catch (e) {
              console.warn('videoOff: replaceTrack failed:', e);
            }
          }
        }
      } else {
        // No keepalive available (canvas / captureStream unsupported) —
        // fall back to dropping the sender. This path is the source of the
        // NAT cooldown bug; supported browsers take the keepalive path.
        for (const t of this._allMediaTransports()) {
          try {
            videoTracks.forEach(track => {
              t.removeTrack(track, stream);
            });
          } catch (e) {
            console.warn('Could not remove video track from peers: ', e);
          }
        }
      }
    }

    // Intent now says camera unwanted, so the reconciler's `close` arm
    // releases the handle (Task 3 replacement #2). The device closes only
    // if no other consumer (filmstrip) still holds it.
    this.captureReconciler.noteGesture('camera');
    this.captureReconciler.tick();

    // Stop the filmstrip encoder — videoOff means no video in any carrier.
    this._reconcileSignalsVideo();

    this.logger.logAgentEvent({
      agent: this.myPubKeyB64,
      timestamp: this.clock.now(),
      event: 'MyVideoOff',
    });
    this.eventCallback({
      type: 'my-video-off',
    });
  }

  async changeAudioInput(deviceId: string) {
    return this.mediaSettings.changeAudioInput(deviceId);
  }

  /** True iff the host routes the app's sound itself (`deps.audioOutputs`):
   *  the output rows then render whatever the engine can do. */
  get hostRoutesAudioOutput(): boolean {
    return this.deps.audioOutputs !== undefined;
  }

  changeAudioOutput(deviceId: string | undefined) {
    this.mediaSettings.changeAudioOutput(deviceId);
  }

  async audioOn(enabled: boolean) {
    this._applyIntent({ type: enabled ? 'audio-on' : 'audio-mute' });
    this.logger.logAgentEvent({
      agent: this.myPubKeyB64,
      timestamp: this.clock.now(),
      event: 'MyAudioOn',
    });

    // Reconciler acquires the mic (Task 3 replacement #1); a transient
    // failure no longer aborts here — it retries and reports once.
    this.captureReconciler.noteGesture('mic');
    await this.captureReconciler.tick();

    // Apply mute for the already-live case (a toggle with no (re)open,
    // where the reconciler's own setMuted did not run). No-op if unchanged.
    this.micSource.setMuted(!enabled);

    // Activate or update the `mic` module so peers' icon strips render the
    // mute state from its broadcast payload rather than from the WebRTC
    // `conn.audio` flag. This is the new source of truth for peer mic
    // state; the RTCMessage 'audio-on'/'audio-off' path below is kept
    // running for backward compatibility with peers on older code that
    // haven't learned about the conversation module yet.
    await this._syncConversationPayload({ micMuted: !enabled });

    // Start the voice encoder if peers need signals-carried audio.
    this._reconcileSignalsAudio();

    this.eventCallback({ type: 'my-audio-on' });

    this._broadcastRtcAction('audio-on');
  }

  /**
   * Update the conversation module's broadcast payload, activating the
   * module if it isn't already. Merges into the existing payload (so
   * toggling `micMuted` preserves `disableWebrtcWith` and vice versa).
   */
  /**
   * The conversation payload a session starts from: the defaults plus
   * what `localIntent` already holds at join. The kill switch is the one
   * intent field seeded from storage (`initialLocalIntent`, intent.ts), so
   * a join with WebRTC off must announce it — the default said `false`,
   * and the peer sent an InitRequest every retry interval that
   * `handleInitRequest` dropped (field run 2026-11-30). The ONE base for
   * both first writes: `activateModule('conversation')` with no payload
   * and `_syncConversationPayload` with no envelope yet.
   */
  private _initialConversationPayload(): ConversationPayload {
    return {
      ...DEFAULT_CONVERSATION_PAYLOAD,
      webrtcDisabled: this.webrtcGloballyDisabled,
      receiveVideo: get(this._localIntent).receiveVideo,
      // A build without RTCPeerConnection must not invite a WebRTC link.
      caps: this.webrtcSupported
        ? DEFAULT_CONVERSATION_PAYLOAD.caps
        : DEFAULT_CONVERSATION_PAYLOAD.caps.filter(
            c => c !== CAP_SDP_FSM && c !== CAP_SDP_FSM_SCREEN,
          ),
    };
  }

  async _syncConversationPayload(
    patch: Partial<ConversationPayload>,
  ): Promise<void> {
    const existing = get(this._myModuleStates)['conversation'];
    const prev: ConversationPayload = existing
      ? (parseConversationPayload(existing) ?? this._initialConversationPayload())
      : this._initialConversationPayload();
    const next: ConversationPayload = { ...prev, ...patch };
    const payload = JSON.stringify(next);
    if (existing) {
      await this.updateModuleState('conversation', payload);
    } else {
      await this.activateModule('conversation', payload);
    }
  }

  async audioOff() {
    this._applyIntent({ type: 'audio-mute' });
    this.logger.logAgentEvent({
      agent: this.myPubKeyB64,
      timestamp: this.clock.now(),
      event: 'MyAudioOff',
    });

    // Mute via MicSource. This flips track.enabled on the primary track.
    // We intentionally do NOT release the WebRTC mic handle: the track
    // stays alive for fast re-enable without WebRTC renegotiation.
    this.micSource.setMuted(true);

    // Propagate mute state to the conversation module so peers' icon
    // strips update.
    await this._syncConversationPayload({ micMuted: true });

    this._broadcastRtcAction('audio-off');
    this.eventCallback({
      type: 'my-audio-off',
    });
  }

  /** May an unanswered SDP offer to this peer be sent again? Only when the
   *  peer declares `CAP_OFFER_REPEAT`; a peer whose payload has not
   *  arrived reads as no, and the library asks again at each resend
   *  time. The ONE read, for the media and both screen-share transports. */
  private _offerResendTo(peerB64: AgentPubKeyB64): boolean {
    return this._peerCaps(peerB64).has(CAP_OFFER_REPEAT);
  }

  /** The wire capabilities `peerB64`'s build declares (or, for pre-caps
   *  builds, is inferred to hold). One read, `conversationPayloadCaps`. */
  private _peerCaps(peerB64: AgentPubKeyB64): ReadonlySet<string> {
    return conversationPayloadCaps(
      get(this._peerModuleStates)[peerB64]?.['conversation'] ?? null,
    );
  }

  async screenShareOn() {
    if (this.screenShareStream) {
      this.screenShareStream.getVideoTracks().forEach(track => {
        // eslint-disable-next-line no-param-reassign
        track.enabled = true;
      });
    } else {
      const acquireScreen = this.deps.acquireScreen;
      // No host seam: nothing can be shared, so no intent is written
      // (the button does not render; `canShareScreen`).
      if (!acquireScreen) return;
      let raw: MediaStream | null = null;
      let area: ShareArea | null = null;
      try {
        ({ stream: raw, area } = await acquireScreen());
      } catch (e: any) {
        if (!e.toString().includes('Selection canceled by user')) {
          const error = `Failed to get media devices (screen share): ${e.toString()}`;
          console.error(error);
          this.eventCallback({
            type: 'error',
            error,
          });
        }
      }
      // Canceled picker or acquisition failure: nothing was shared, so
      // don't activate the module or announce anything.
      if (!raw) return;
      let sent: MediaStream = raw;
      if (area) {
        // The user chose a portion of the screen. Without a cropper the
        // whole capture would go out, so the share is refused (fail closed).
        const cropped = this._buildScreenShareCrop(raw, area);
        if (!cropped) {
          raw.getTracks().forEach(track => track.stop());
          const error = 'Screen share refused: the selected area cannot be cropped here';
          console.error(error);
          this.eventCallback({ type: 'error', error });
          return;
        }
        sent = cropped;
      }
      this._screenShareRawStream = raw;
      this.screenShareStream = sent;
      this.screenShareOutTransport.setLocalStream(this.screenShareStream);
      for (const track of this.screenShareStream.getTracks()) {
        try {
          this.screenShareOutTransport.addTrack(track, this.screenShareStream);
        } catch (_e) {
          // duplicate-track adds are silently ignored
        }
      }
      // A display-capture track ending is a user/platform action (the
      // browser's native "Stop sharing" bar, the OS revoking capture) —
      // there is no picker-less way to re-acquire it, so `ended` here
      // *is* the user ending the share. This is the ONE documented
      // gesture-equivalent (intent.ts, IntentGesture): writing intent
      // from a track event is banned everywhere else (mic/camera `ended`
      // is Task 3's reconciler's concern, not a gesture). The watch is on
      // the RAW capture tracks: with a cropper, the sent track is the
      // generator's, which the platform never ends.
      for (const track of raw.getTracks()) {
        track.onended = () => {
          this._applyIntent({ type: 'screen-share-track-ended' });
          this.stopScreenShare();
        };
      }
    }
    // Activate the module only after a source has been picked, so the share
    // pane opens on remote peers (and locally) only once sharing actually
    // starts. The activation must precede 'my-screen-share-on' so the local
    // video element is rendered when room-view sets its srcObject.
    //
    // Intent is applied here too, not as the method's first statement: a
    // canceled picker expressed no intent (brief, Task 1).
    this._applyIntent({ type: 'screen-share-on' });
    await this.activateModule('screen-share');
    this._reconcileSignalsScreen();
    this.eventCallback({
      type: 'my-screen-share-on',
    });
  }

  /**
   * Turning screen sharing off is equivalent to closing the corresponding peer connection
   */
  screenShareOff() {
    this._applyIntent({ type: 'screen-share-off' });
    if (this.screenShareStream) {
      // Clear the raw `ended` watch first: this is the app ending the
      // share, not the platform, and stopping the raw track must not
      // re-enter the teardown.
      this._screenShareRawStream?.getTracks().forEach(track => {
        // eslint-disable-next-line no-param-reassign
        track.onended = null;
      });
      this._screenShareCropper?.stop();
      this._screenShareCropper = null;
      this._screenShareRawStream = null;
      this.screenShareStream.getVideoTracks().forEach(track => {
        // eslint-disable-next-line no-param-reassign
        track.stop();
      });
      Object.keys(get(this._screenShareConnectionsOutgoing)).forEach(peerB64 => {
        this.screenShareOutTransport.closeConnection(peerB64, 'screenShareOff');
      });
      this.screenShareOutTransport.setLocalStream(null);
      this.screenShareStream = null;
      this.eventCallback({
        type: 'my-screen-share-off',
      });
      this._reconcileSignalsScreen();
    }
  }

  /**
   * Build the cropper for a fresh capture cropped to `area`. Null when it
   * cannot be built: no crop seam (`deps.screenCrop`), no video track, or a
   * cropper that threw on construction (logged). The caller refuses the
   * share on null.
   */
  private _buildScreenShareCrop(raw: MediaStream, area: ShareArea): MediaStream | null {
    const cropDeps = this.deps.screenCrop;
    const track = raw.getVideoTracks()[0];
    if (!cropDeps || !track) {
      this.logger.logCustomMessage(
        `Screen share crop unavailable: ${!cropDeps ? 'no crop seam' : 'no video track'}`,
      );
      return null;
    }
    try {
      this._screenShareCropper = new ScreenShareCropper(track, area, cropDeps, reason =>
        this.logger.logCustomMessage(`Screen share crop failed: ${reason}`),
      );
      return this._screenShareCropper.stream;
    } catch (e) {
      this._screenShareCropper = null;
      this.logger.logCustomMessage(`Screen share crop unavailable: ${String(e)}`);
      return null;
    }
  }

  /**
   * Tear down own screen sharing fully: stop the stream and disconnect peers,
   * then deactivate the module so the share pane closes for everyone. Both
   * the big "Stop Screen Share" overlay and the toolbar button call this so
   * they can't drift on which steps they perform -- `screenShareOff` alone
   * leaves the module active and the pane open.
   */
  async stopScreenShare(): Promise<void> {
    this.screenShareOff();
    await this.deactivateModule('screen-share');
  }

  /**
   * Include audio playing on this machine in the outgoing mic track (spec
   * Section 4). The host owns the picker; a null capture is a cancel and
   * writes no intent. Intent is written only after the picker succeeded,
   * as `screenShareOn` does. Every other end of the share that is not the
   * user's own `systemAudioOff` goes through `_systemAudioLost`.
   */
  async systemAudioOn(): Promise<void> {
    const seam = this.deps.captureAudioSources;
    if (!seam) return;
    // The row disables itself from this same decision, so every remaining
    // reason here is benign: no host seam, a share already running, a
    // second click while the picker is up, or a host that cannot capture.
    if (!this.systemAudioRequest.ok) return;
    // Under the click: a suspended context would mix silence (Electron
    // rarely suspends, and this is free).
    this.micSource.resumeAudioContext();
    const audioContext = this.micSource.ensureAudioContext() ?? undefined;
    this._systemAudioPending = true;
    try {
      let capture: AudioSourceCapture | null;
      try {
        capture = await seam({ audioContext });
      } catch (e: unknown) {
        // The host refused before any picker opened. That is an answer,
        // not a failure: the row states it from `systemAudioRequest`, so
        // there is no error event. Everything else is a failure.
        const refusal = audioSourceRefusalOf(e);
        if (refusal) {
          this._systemAudioRefusal = refusal;
          console.warn(`Audio source capture refused by the host: ${refusal}`);
          return;
        }
        // Not a refusal, so whatever the last one said no longer holds.
        this._systemAudioRefusal = null;
        const error = `Failed to capture audio sources: ${e instanceof Error ? e.message : String(e)}`;
        console.error(error);
        this.eventCallback({ type: 'error', error });
        return;
      }
      // The host got as far as its picker, so it is not refusing.
      this._systemAudioRefusal = null;
      if (!capture) return;
      if (!isLiveTrack(capture.track)) {
        // Resolved already ended (spec Section 3): nothing to include.
        return;
      }
      // Defensive belt: unreachable while `_systemAudioPending` closes
      // the window between the await above and here to a second
      // gesture — kept so a stop is never skipped if that changes.
      if (this._systemAudioCapture) {
        capture.stop();
        return;
      }
      // A `const` alias: `capture` is a `let` from the outer scope, so TS
      // widens it back to `AudioSourceCapture | null` inside this closure
      // (the guards above narrowed the outer binding, not the closure's
      // view of it) — this alias keeps the non-null narrowing stable.
      const endedCapture = capture;
      capture.onended = () =>
        this._systemAudioLost(endedCapture, endedCapture.endedReason ?? 'unknown', 'capture-ended');
      // The store owns the capture only once the mix exists: a refused
      // build fires MicSource's `onMixinDropped` synchronously from inside
      // `setMixin`, and that binding must find nothing to end — the share
      // never started, so it is refused here, not "lost".
      if (!this.micSource.setMixin(capture.track)) {
        capture.onended = undefined;
        // Hand the refused track back before stopping the capture, so
        // MicSource never carries it into the next open whatever order the
        // host's `stop()` tears it down in.
        this.micSource.setMixin(null);
        try { capture.stop(); } catch {}
        return;
      }
      this._systemAudioCapture = capture;
      this._applyIntent({ type: 'system-audio-on' });
      this._systemAudio.set({ label: capture.label, canExcludeSelf: capture.canExcludeSelf });
      // The share is a second reason to be sending audio, so the signals
      // encoder's gate has just changed. Drive it here as the mic
      // gestures do, rather than leaving a mic-less share silent for
      // signals peers until the next presence tick.
      this._reconcileSignalsAudio();
    } finally {
      this._systemAudioPending = false;
    }
  }

  /**
   * The share ended without the user's gesture: the host or platform ended
   * the grant (`capture.onended` — Stop on Moss's chip, iframe unload,
   * backend stream loss; `stop()` never fires it) or MicSource dropped the
   * mixin (`onMixinDropped`: device closed under it, rebuild failed, track
   * ended). This is the documented gesture-equivalent 'system-audio-ended'
   * (intent.ts header; `intent-write-sites.test.ts` lists this method):
   * stopping a share from outside the app is a user action the platform
   * delivers as an event, and a mix that cannot exist is the same to the
   * user. Idempotent per capture — a stale event for a superseded capture
   * touches nothing. The label is not logged: the event log travels to
   * peers in `DiagnosticResponse`, and a source label can be a window title.
   */
  private _systemAudioLost(
    capture: AudioSourceCapture,
    reason: string,
    via: 'capture-ended' | 'mixin-dropped',
  ): void {
    if (this._systemAudioCapture !== capture) return;
    this._applyIntent({ type: 'system-audio-ended' });
    this._systemAudioCapture = null;
    this._systemAudio.set(null);
    if (via === 'capture-ended') {
      this.micSource.setMixin(null);
    } else {
      // MicSource already dropped the track; end the host grant without
      // hearing back about it.
      capture.onended = undefined;
      try { capture.stop(); } catch (e) { console.warn('systemAudio: stop threw', e); }
    }
    this.logger.logAgentEvent({
      agent: this.myPubKeyB64,
      timestamp: this.clock.now(),
      event: 'SystemAudioEnded',
      detail: `reason=${reason}; via=${via}`,
    });
    this._reconcileSignalsAudio();
  }

  /**
   * A camera open failed (the device is held by another app or node, or
   * the ask was refused). Both reconcile paths would ask again every few
   * seconds, each ask a permission prompt; instead the camera turns off
   * and only a click asks again (the 'camera-open-failed'
   * gesture-equivalent, intent.ts header). A failure while the camera is
   * not wanted is another consumer's and changes nothing here.
   */
  private _cameraOpenFailed(error: string): void {
    if (!get(this._localIntent).camera.wanted) return;
    this._applyIntent({ type: 'camera-open-failed' });
    this._syncCameraOnPayload();
    this._reconcileSignalsVideo();
    this.logger.logCustomMessage(`CameraOpenFailed: camera turned off; error=${error}`);
    this.eventCallback({
      type: 'error',
      error:
        error === CAMERA_NO_FRAMES_ERROR
          ? CAMERA_NO_PICTURE_COPY
          : 'Camera unavailable — click the camera to try again',
    });
  }

  /** The menu row's off gesture: stop the host grant and swap back to the device track. */
  systemAudioOff(): void {
    this._applyIntent({ type: 'system-audio-off' });
    this._releaseSystemAudio();
    this._reconcileSignalsAudio();
  }

  /** Stop and forget the capture (no intent write — callers own that). */
  private _releaseSystemAudio(): void {
    const capture = this._systemAudioCapture;
    this._systemAudioCapture = null;
    this._systemAudio.set(null);
    this.micSource.setMixin(null);
    if (capture) {
      try { capture.stop(); } catch (e) { console.warn('systemAudio: stop threw', e); }
    }
  }


  /**
   * Close the media link to one peer. `reason` is REQUIRED and names the
   * caller: it reaches `FsmTransition ... trigger=` and `CarrierSwitch
   * webrtc->signals reason=` through `webrtcExitReason`, so an export
   * can tell a Reconnect click from a carrier flip (2026-09-24 incident,
   * spec Part 2). Current reasons: 'reconnect-button',
   * 'carrier-mode-signals', 'peer-carrier-change',
   * 'peer-disabled-webrtc', 'block'. Escalation closes through the
   * transport directly with 'dead-track-escalation'.
   */
  disconnectFromPeerVideo(pubKeyB64: AgentPubKeyB64, reason: string) {
    if (get(this._openConnections)[pubKeyB64]) {
      this.mediaTransport.closeConnection(pubKeyB64, reason);
    }
  }

  /** View surface (also called from `blockAgent`): delegates to
   *  `screenShareLinks`. */
  disconnectFromPeerScreen(pubKeyB64: AgentPubKeyB64) {
    this.screenShareLinks.disconnectFromPeerScreen(pubKeyB64);
  }

  /**
   * Cut off one peer in both directions: close the media link and both
   * screen-share directions here; `_presentPeers` drops them from every
   * signals send, `_sendPings` skips them, and `_processSignal` drops
   * what they send. The peer is not told: to them we stop answering.
   */
  blockAgent(pubKey64: AgentPubKeyB64) {
    const currentlyBlockedAgents = get(this.blockedAgents);
    if (!currentlyBlockedAgents.includes(pubKey64)) {
      this.blockedAgents.set([...currentlyBlockedAgents, pubKey64]);
    }
    const blockedAgentsJson = this.deps.storage.session.getItem('blockedAgents');
    const blockedAgents: AgentPubKeyB64[] = blockedAgentsJson
      ? JSON.parse(blockedAgentsJson)
      : [];
    if (!blockedAgents.includes(pubKey64))
      this.deps.storage.session.setItem(
        'blockedAgents',
        JSON.stringify([...blockedAgents, pubKey64])
      );
    this.disconnectFromPeerVideo(pubKey64, 'block');
    this.disconnectFromPeerScreen(pubKey64);
    this.screenShareLinks.closeOutgoingScreenShare(pubKey64, 'block');
    this._clearPeerModuleStates(pubKey64);
    this.clock.setTimeout(() => {
      this._connectionStatuses.update(currentValue => {
        const connectionStatuses = currentValue;
        connectionStatuses[pubKey64] = {
          type: 'Blocked',
        };
        return connectionStatuses;
      });
    }, 500);
  }

  /** Forgets every module state of one peer and tells each module its
   *  state ended. At a leave, and at a block: `_processSignal` then drops
   *  their state pushes and pongs, so a share they stop would stay in the
   *  room (review I1). After an unblock, their next pong restores them. */
  private _clearPeerModuleStates(pubkeyB64: AgentPubKeyB64) {
    const peerModules = get(this._peerModuleStates)[pubkeyB64] || {};
    this._peerModuleStates.update(all => {
      const updated = { ...all };
      delete updated[pubkeyB64];
      return updated;
    });
    for (const [moduleId, envelope] of Object.entries(peerModules)) {
      this._dispatchPeerModuleTransition(pubkeyB64, moduleId, envelope, null);
    }
  }

  unblockAgent(pubKey64: AgentPubKeyB64) {
    const currentlyBlockedAgents = get(this.blockedAgents);
    this.blockedAgents.set(
      currentlyBlockedAgents.filter(pubkey => pubkey !== pubKey64)
    );
    const blockedAgentsJson = this.deps.storage.session.getItem('blockedAgents');
    const blockedAgents: AgentPubKeyB64[] = blockedAgentsJson
      ? JSON.parse(blockedAgentsJson)
      : [];
    this.deps.storage.session.setItem(
      'blockedAgents',
      JSON.stringify(blockedAgents.filter(pubkey => pubkey !== pubKey64))
    );
  }

  isAgentBlocked(pubKey64: AgentPubKeyB64): Readable<boolean> {
    return derived(this.blockedAgents, val => val.includes(pubKey64));
  }

  // ===========================================================================================
  // MEDIA DEVICES
  // ===========================================================================================

  get mediaDevices(): Writable<MediaDeviceInfo[]> {
    return this.mediaSettings.mediaDevices;
  }

  async updateMediaDevices() {
    return this.mediaSettings.updateMediaDevices();
  }

  audioInputDevices(): Readable<MediaDeviceInfo[]> {
    return this.mediaSettings.audioInputDevices();
  }

  videoInputDevices(): Readable<MediaDeviceInfo[]> {
    return this.mediaSettings.videoInputDevices();
  }

  audioOutputDevices(): Readable<AudioOutputChoice[]> {
    return this.mediaSettings.audioOutputDevices();
  }

  get _audioInputId(): Writable<string | undefined> {
    return this.mediaSettings._audioInputId;
  }

  audioInputId(): Readable<string | undefined> {
    return this.mediaSettings.audioInputId();
  }

  get _audioOutputId(): Writable<string | undefined> {
    return this.mediaSettings._audioOutputId;
  }

  audioOutputId(): Readable<string | undefined> {
    return this.mediaSettings.audioOutputId();
  }

  get _videoInputId(): Writable<string | undefined> {
    return this.mediaSettings._videoInputId;
  }

  videoInputId(): Readable<string | undefined> {
    return this.mediaSettings.videoInputId();
  }

  // ===========================================================================================
  // WEBRTC STREAMS
  // ===========================================================================================

  /**
   * Our own video/audio stream
   */
  mainStream: MediaStream | undefined | null;

  /**
   * Black-frame video track used as a NAT-keepalive replacement for the
   * camera track when the user turns video off. Generated from a 1x1
   * canvas captured at low fps. Lives ONLY on per-peer senders (via
   * replaceTrack); deliberately NOT on mainStream so local UI does not
   * render it and getVideoTracks() consumers continue to see "no video".
   *
   * Why: with audio muted (track.enabled = false) some NAT/codec combos
   * stop emitting RTP entirely, the candidate-pair mapping ages out, and
   * ICE goes disconnected -> failed within ~10s on srflx-srflx paths
   * with no relay candidate. Keeping a low-bitrate video sender alive
   * keeps RTP egress flowing and the NAT mapping warm.
   */
  private _videoKeepaliveTrack: MediaStreamTrack | null = null;
  private _videoKeepaliveCanvas: HTMLCanvasElement | null = null;
  private _videoKeepaliveStream: MediaStream | null = null;

  /**
   * The ONE per-peer state record (peer-record.ts). INVARIANT: record
   * existence is never a liveness predicate — presence/membership come
   * from _presentPeers/_activeAgents/_knownAgents, never from this map.
   * Underscore-internal (not private): the wiring suite seeds rows.
   */
  _peerRecords: Map<AgentPubKeyB64, PeerRecord> = new Map();

  /** Read a peer's record. Never creates. */
  _peerRecord(k: AgentPubKeyB64): PeerRecord | undefined {
    return this._peerRecords.get(k);
  }

  /** Get-or-create. Write paths only — a read must never create a row. */
  _ensurePeerRecord(k: AgentPubKeyB64): PeerRecord {
    let r = this._peerRecords.get(k);
    if (!r) {
      r = initialPeerRecord();
      this._peerRecords.set(k, r);
    }
    return r;
  }

  /** Allocate the next connection epoch for `peer`: monotonic per session,
   *  and above every epoch of an earlier store (`nextConnectionEpoch`). */
  private _nextConnectionEpoch(peer: AgentPubKeyB64): number {
    const r = this._ensurePeerRecord(peer);
    r.connectionEpoch = nextConnectionEpoch(r.connectionEpoch, this.clock.now());
    return r.connectionEpoch;
  }

  /**
   * The set of **present** peers whose media is NOT currently flowing
   * over WebRTC. Audio and filmstrip video for these peers are carried
   * over Holochain remote signals. Precomputed as a derived store so the
   * voice encoder's pump loop doesn't recompute per-chunk — it just reads
   * the cached set.
   *
   * Membership is the complement of `connected` — ICE + DTLS up — not the
   * complement of "an entry exists". A peer mid-negotiation, mid-reconnect,
   * or holding a wedged entry is still carried by signals, so handover is
   * make-before-break in both directions. The rule and its rationale are in
   * `transport/carrier-coverage.ts`; the constructor's `derived` is the only
   * caller.
   *
   * Updates when: a peer enters/leaves `_presentPeers` (which includes the
   * presence tick re-evaluating the media-flowing half), or any
   * `_openConnections` write changes a peer's `connected` flag — which
   * includes connect, close, give-up, and the disableWebrtcWith teardown.
   */
  _signalsTargets!: Readable<Set<AgentPubKeyB64>>;

  /**
   * The present peers our screen share goes to over signals
   * (`computeScreenSignalsTargets`, `transport/carrier-coverage.ts`): no
   * connected outgoing screen slot, and the `screen-filmstrip-v1` cap.
   * The screen filmstrip host's `targets`.
   */
  _screenSignalsTargets!: Readable<Set<AgentPubKeyB64>>;

  /**
   * Our own screen share stream
   */
  screenShareStream: MediaStream | undefined | null;

  /** The crop pipeline of our running share; null when not cropping. */
  private _screenShareCropper: ScreenShareCropper | null = null;

  /** The raw capture of our running share (equal to `screenShareStream`
   *  when not cropping); null when not sharing. */
  private _screenShareRawStream: MediaStream | null = null;

  // ===========================================================================================
  // CONNECTION ESTABLISHMENT
  // ===========================================================================================

  // ********************************************************************************************
  //
  //   W R I T A B L E   S T O R E S
  //
  // ********************************************************************************************

  // ===========================================================================================
  // ACTIVE CONNECTIONS
  // ===========================================================================================

  /**
   * Connections where the Init/Accept handshake succeeded and we have an
   * active WebRTC connection. Delegates to `mediaLinks` (store-
   * decomposition round three, Task 3) — wiring tests and views read
   * this getter directly.
   */
  get _openConnections(): Writable<Record<AgentPubKeyB64, OpenConnectionInfo>> {
    return this.mediaLinks._openConnections;
  }

  /**
   * The shared connection-teardown kernel and ICE/SDP forensics live on
   * `mediaLinks` (Task 3); these are bare forwards kept for every caller
   * that isn't `mediaLinks` itself — the ScreenShareLinks bindings,
   * `handleLeaveUi`, the stale-connection supervisor sites, and
   * `pingAgents`. (`handleSdpFsm` moved onto `mediaLinks` itself in
   * Task 4 and calls `logSdpDataEvent` directly, no longer through the
   * `_logSdpDataEvent` bare delegate below.)
   */
  private _applyCloseCleanup(
    ctx: CloseCleanupContext,
    plan: CloseCleanupPlan,
    pubKeyB64: AgentPubKeyB64,
    connectionId: string,
    closeReason: string,
  ): void {
    this.mediaLinks.applyCloseCleanup(ctx, plan, pubKeyB64, connectionId, closeReason);
  }

  private _applyStaleTeardown(
    target: 'media' | 'screen-share-outgoing',
    pubkeyB64: AgentPubKeyB64,
    iceState: RTCIceConnectionState | undefined,
  ): void {
    this.mediaLinks.applyStaleTeardown(target, pubkeyB64, iceState);
  }

  private _logSdpDataEvent(
    agent: AgentPubKeyB64,
    connectionId: string,
    sdpType: string,
  ): void {
    this.mediaLinks.logSdpDataEvent(agent, connectionId, sdpType);
  }

  private _flushStaleSdpAggregates(): void {
    this.mediaLinks.flushStaleSdpAggregates();
  }

  /**
   * Connections where we are sharing our own screen and the Init/Accept
   * handshake succeeded. Delegates to `screenShareLinks` (store-
   * decomposition round two, Task 5) — wiring tests and views read this
   * getter directly.
   */
  get _screenShareConnectionsOutgoing(): Writable<Record<AgentPubKeyB64, OpenConnectionInfo>> {
    return this.screenShareLinks._screenShareConnectionsOutgoing;
  }

  /**
   * Connections where others are sharing their screen and the Init/Accept
   * handshake succeeded. Delegates to `screenShareLinks`.
   */
  get _screenShareConnectionsIncoming(): Writable<Record<AgentPubKeyB64, OpenConnectionInfo>> {
    return this.screenShareLinks._screenShareConnectionsIncoming;
  }

  // ===========================================================================================
  // CONNECTION META DATA
  // ===========================================================================================

  /**
   * Agents in the room that we know exist either because we saw their public key
   * linked from the ALL_AGENTS anchor ourselves or because we learnt via remote
   * signals from other peers that their public key is linked from the ALL_AGENTS
   * anchor (in case this hasn't gossiped to us yet). Delegates to
   * `presenceLoop` (store-decomposition round four, Task 1) — views
   * (`room-view.ts`), the wiring/construction tests, and both field
   * harnesses read/write this getter directly.
   */
  get _knownAgents(): Writable<Record<AgentPubKeyB64, AgentInfo>> {
    return this.presenceLoop._knownAgents;
  }

  /**
   * Agents that are actively present (recent pong within staleness threshold).
   * Derived from _knownAgents. Drives pane rendering instead of _openConnections.
   * Excludes self and blocked agents.
   */
  _activeAgents!: Readable<Record<AgentPubKeyB64, AgentInfo>>;

  /**
   * The presence clock's tick, incremented every PING_INTERVAL from
   * `start()`. `_activeAgents` derives from it so staleness is evaluated
   * on a tick rather than only when `_knownAgents` happens to be written —
   * previously eviction waited for `pingAgents`' next write, making real
   * eviction latency 6–8s instead of the declared 6s (§3.2 note).
   * Public like the other underscore stores so tests can fire a tick
   * without arming the interval (which lives in start()). Delegates to
   * `presenceLoop`.
   */
  get _presenceTick(): Writable<number> {
    return this.presenceLoop._presenceTick;
  }

  private _presenceTickInterval: number | undefined;

  /**
   * The **present** predicate: ping-fresh OR media-flowing peers, in
   * stable tile order. Defined in the constructor from
   * `computePresentPeers` (presence-policy.ts); the one authority for
   * chimes, tiles, grid counts and phantom exclusion.
   */
  _presentPeers!: Readable<AgentPubKeyB64[]>;

  /**
   * The previous tick's `computePresentPeers` output — what
   * `PRESENCE_CARRIER_HOLD_MAX_MS` holds alive while
   * `_signalCarrierDownSince` is set. Lives on `presenceLoop`
   * (store-decomposition round four, Task 1); this get/set accessor pair
   * (not a bare getter — the field is a plain value reassigned in place,
   * not a `Writable` mutated through `.set()`) is read and written by the
   * derived `_presentPeers` callback below every tick, and reset from
   * `disconnect()`.
   */
  private get _lastComputedPresent(): AgentPubKeyB64[] {
    return this.presenceLoop._lastComputedPresent;
  }

  private set _lastComputedPresent(v: AgentPubKeyB64[]) {
    this.presenceLoop._lastComputedPresent = v;
  }

  /**
   * The statuses of WebRTC main stream connections to peers
   */
  _connectionStatuses: Writable<ConnectionStatuses> = writable({});

  /**
   * Peers this user muted for themselves ("soft mute"): their audio is
   * not played on this device, on either carrier. Local playback only:
   * nothing is sent, the peer is not told, and it lasts for this room
   * visit. NOT capture intent, so it is outside LocalIntent (intent.ts),
   * which records what this user sends. The two playback sites read it:
   * signals voice through VoiceCarrier.setPeerMuted (toggleSoftMute
   * below), WebRTC audio through the peer tile's <video>.muted
   * (room-view.ts, _renderPeerTile).
   */
  _softMutedPeers: Writable<ReadonlySet<AgentPubKeyB64>> = writable(new Set());

  isSoftMuted(peer: AgentPubKeyB64): boolean {
    return get(this._softMutedPeers).has(peer);
  }

  toggleSoftMute(peer: AgentPubKeyB64): void {
    const next = new Set(get(this._softMutedPeers));
    const muted = !next.has(peer);
    if (muted) next.add(peer);
    else next.delete(peer);
    voiceController.setPeerMuted(peer, muted);
    // Deliberately NOT logged: custom logs reach peers in a
    // DiagnosticResponse, and the peer is not to be told (soft-mute.test.ts).
    this._softMutedPeers.set(next);
  }

  /**
   * The statuses of WebRTC connections with peers to our own screen share
   * stream. Delegates to `screenShareLinks`.
   */
  get _screenShareConnectionStatuses(): Writable<ConnectionStatuses> {
    return this.screenShareLinks._screenShareConnectionStatuses;
  }

  /**
   * Connection statuses of other peers from their perspective. Is sent to us
   * via remote signals (as part of pingAgents()). Delegates to
   * `presenceLoop` — `room-view.ts` reads this getter directly.
   */
  get _othersConnectionStatuses(): Writable<
    Record<AgentPubKeyB64, OthersConnectionStatusEntry>
  > {
    return this.presenceLoop._othersConnectionStatuses;
  }

  // Diagnostic log request/response pipeline is owned by `diagnosticsHub`
  // (store-decomposition round two, Task 3; see diagnostics-hub.ts). The
  // three Writables, the conversation-participants set, and the moved
  // methods now live there; these are bare view-surface/wiring delegates.

  get _receivedDiagnosticLogs(): Writable<Record<AgentPubKeyB64, DiagnosticSnapshot>> {
    return this.diagnosticsHub._receivedDiagnosticLogs;
  }

  get _pendingDiagnosticRequests(): Writable<Record<AgentPubKeyB64, { attempts: number; startedAt: number }>> {
    return this.diagnosticsHub._pendingDiagnosticRequests;
  }

  get _failedDiagnosticRequests(): Writable<Record<AgentPubKeyB64, true>> {
    return this.diagnosticsHub._failedDiagnosticRequests;
  }

  get _declinedDiagnosticRequests(): Writable<Record<AgentPubKeyB64, true>> {
    return this.diagnosticsHub._declinedDiagnosticRequests;
  }

  /** Delegates to `diagnosticsHub`. */
  clearReceivedDiagnostics(pubKeyB64?: AgentPubKeyB64): void {
    this.diagnosticsHub.clearReceivedDiagnostics(pubKeyB64);
  }

  // ===========================================================================================
  // MODULE SYSTEM
  // ===========================================================================================

  /** My own active module states, keyed by moduleId */
  _myModuleStates: Writable<Record<string, ModuleStateEnvelope>> = writable({});

  /** Peer module states, keyed by AgentPubKeyB64 then moduleId */
  _peerModuleStates: Writable<Record<AgentPubKeyB64, Record<string, ModuleStateEnvelope>>> = writable({});

  /** Receiver-controlled overrides: which replace module to view per peer (local only) */
  _receiverModuleOverrides: Writable<Record<AgentPubKeyB64, string>> = writable({});

  async activateModule(moduleId: string, payload?: string): Promise<void> {
    const mod = getModule(moduleId);
    let actualPayload =
      payload ??
      (moduleId === 'conversation'
        ? JSON.stringify(this._initialConversationPayload())
        : (mod?.defaultState?.() ?? '{}'));
    // Share annotations (spec "Clearing"): every share-type module's
    // payload carries `annotationsEpoch`, stamped HERE on the injected
    // clock — the ONE generic site — so a share restart mints a new epoch
    // and empties the board on every screen. A non-object payload is
    // left alone and reads as epoch 0 (annotation-policy.ts).
    if (mod?.type === 'share') {
      actualPayload = stampShareAnnotationsEpoch(actualPayload, this.clock.now());
    }
    const envelope: ModuleStateEnvelope = {
      moduleId,
      active: true,
      payload: actualPayload,
      updatedAt: this.clock.now(),
    };
    this._myModuleStates.update(s => ({ ...s, [moduleId]: envelope }));
    await this._broadcastModuleState(envelope);
    mod?.onActivate?.({ streamsStore: this, myPubKeyB64: this.myPubKeyB64 });
  }

  async deactivateModule(moduleId: string): Promise<void> {
    const mod = getModule(moduleId);
    const envelope: ModuleStateEnvelope = {
      moduleId,
      active: false,
      payload: '',
      updatedAt: this.clock.now(),
    };
    this._myModuleStates.update(s => {
      const next = { ...s };
      delete next[moduleId];
      return next;
    });
    await this._broadcastModuleState(envelope);
    mod?.onDeactivate?.();
  }

  async updateModuleState(moduleId: string, payload: string): Promise<void> {
    const envelope: ModuleStateEnvelope = {
      moduleId,
      active: true,
      payload,
      updatedAt: this.clock.now(),
    };
    this._myModuleStates.update(s => ({ ...s, [moduleId]: envelope }));
    await this._broadcastModuleState(envelope);
  }

  /**
   * The sharer's clear-all for share annotations (spec "Clearing"): a new
   * `annotationsEpoch` in the share payload, which every overlay reads
   * through `readShareAnnotationsEpoch` (annotation-policy.ts). One
   * ModuleState signal empties the board on every screen. No-op when the
   * share is not active.
   */
  async clearShareAnnotations(shareModuleId: string): Promise<void> {
    const existing = get(this._myModuleStates)[shareModuleId];
    if (!existing?.active) return;
    await this.updateModuleState(
      shareModuleId,
      stampShareAnnotationsEpoch(existing.payload, this.clock.now()),
    );
  }

  async sendModuleData(
    moduleId: string,
    chunk: string,
    targets?: Iterable<AgentPubKeyB64>,
  ): Promise<void> {
    const agentsToNotify = targets
      ? Array.from(targets).map(a => decodeHashFromBase64(a))
      : this._moduleBroadcastTargets();
    if (agentsToNotify.length > 0) {
      try {
        await this.deps.bus.sendMessage(
          agentsToNotify,
          'ModuleData',
          JSON.stringify({ moduleId, chunk })
        );
      } catch (e) {
        console.error('Failed to send ModuleData signal:', e);
      }
    }
  }

  /**
   * Returns true iff WebRTC is disabled for the link between us and
   * `peerB64`. Union semantics: OUR OWN per-peer disable (read from
   * `localIntent.webrtc.disabledWith` — Task 4 makes intent the one
   * authority for what WE have declared) OR the PEER'S broadcast state
   * (their global kill switch, or their own per-peer disable naming us —
   * an observation about the peer, not something intent can carry, so it
   * still reads their conversation payload). Either half being true is
   * sufficient — this is the ONE composition, read by both the
   * eligibility conjunct (`mediaLinks.drivePong`/`mediaLinks.handleInitRequest`,
   * media-links.ts — store-decomposition round three, Task 4, via the
   * `webrtcDisabled` binding) and room-view's display
   * (`_renderCarrierToggle`).
   *
   * Reads synchronously from the intent/module-state stores so it can
   * gate the retry loop in `drivePong` without making that path async.
   */
  webrtcDisabled(peerB64: AgentPubKeyB64): boolean {
    // My own per-peer override — intent, not a re-parse of my broadcast
    // payload (they are written together in `setPeerCarrier`, but intent
    // is the declared authority).
    if (get(this._localIntent).webrtc.disabledWith.has(peerB64)) {
      return true;
    }
    // Check peer's broadcast state: both per-peer and global. This is an
    // observation about the peer — not ours to declare via intent — so it
    // stays sourced from their conversation payload.
    const peerConv = get(this._peerModuleStates)[peerB64]?.['conversation'];
    if (peerConv) {
      const peerPayload = parseConversationPayload(peerConv);
      if (peerPayload) {
        // Peer has globally disabled WebRTC
        if (peerPayload.webrtcDisabled) return true;
        // Peer has disabled WebRTC specifically for us
        if (peerPayload.disableWebrtcWith.includes(this.myPubKeyB64)) return true;
      }
    }
    return false;
  }

  /**
   * Freshness bucket for the last pong we received from a peer. The
   * decision lives in presence-policy.ts and is shared with the
   * status-icon rendering, so broadcast and locally-rendered dots pick
   * the same bucket by construction.
   */
  lastSeenBucket(peerB64: AgentPubKeyB64): LastSeenBucket {
    const known = get(this._knownAgents)[peerB64];
    return lastSeenBucket(known?.lastSeen, this.clock.now());
  }

  /**
   * What this peer's tile shows — the ONE decision is `describePeerTile`
   * (`peer-tile-policy.ts`); this method only gathers the snapshot from
   * the existing authorities, the same shape as `audioLinkFor`. Called
   * at render time by room-view's `_renderPeerTile`.
   */
  /**
   * The icons of a present person's row in the people tab. The ONE
   * decision is `personBadges` (`room/people-list-policy.ts`); this method
   * gathers each person's own broadcast module states (ours for this
   * user) and this user's soft mutes, the same shape as `peerTileFor`.
   */
  personBadgesFor(agentB64: AgentPubKeyB64): PersonBadge[] {
    const self = agentB64 === this.myPubKeyB64;
    const states = self
      ? get(this._myModuleStates)
      : get(this._peerModuleStates)[agentB64];
    const conversation = parseConversationPayload(states?.['conversation'] ?? null);
    return personBadges({
      micMuted: !!conversation?.micMuted,
      cameraOn: conversation?.cameraOn,
      handRaised: !!states?.['raise-hand']?.active,
      sharingScreen: !!states?.['screen-share']?.active,
      transcribing: !!parseTranscriptionPayload(states?.['transcription'] ?? null)?.enabled,
      mutedByYou: !self && get(this._softMutedPeers).has(agentB64),
    });
  }

  peerTileFor(peerB64: AgentPubKeyB64): PeerTileState {
    const peerConv = get(this._peerModuleStates)[peerB64]?.['conversation'];
    const payload = peerConv ? parseConversationPayload(peerConv) : null;
    const rec = this._peerRecords.get(peerB64);
    const now = this.clock.now();
    const slot = get(this._openConnections)[peerB64];
    const webrtcExpected = this._webrtcExpectedFor(peerB64);
    return describePeerTile({
      webrtcExpected,
      reconnectAvailable: slot !== undefined && webrtcExpected,
      audioLink: this.audioLinkFor(peerB64),
      peerMicMuted: !!payload?.micMuted,
      peerCameraOn: payload?.cameraOn,
      receiveVideo: get(this._localIntent).receiveVideo,
      slot,
      filmstripShownAgeMs: filmstripController.shownFrameAgeMs(peerB64),
      audioSilentSince: rec?.audioSilentSince,
      videoSilentSince: rec?.videoSilentSince,
      qualityBucket: rec?.qualityBucket,
      now,
    });
  }

  /**
   * The filmstrip carrier's `FilmstripHost.videoExpected` answer: keep the
   * last frame from this peer on screen when clips stop? True while the
   * peer is present, says its camera is on, and has no connected WebRTC
   * link (video then comes over WebRTC). Paint, NOT liveness: it reads the
   * present predicate and decides nothing about it.
   */
  filmstripVideoExpected(peerB64: AgentPubKeyB64): boolean {
    if (!get(this._presentPeers).includes(peerB64)) return false;
    if (this._expectedPeerCamera(peerB64) !== true) return false;
    return !get(this._openConnections)[peerB64]?.connected;
  }

  /**
   * The screen filmstrip carrier's `FilmstripHost.videoExpected` answer:
   * keep the last screen frame from this peer up when clips stop? True
   * while the peer is present, its screen-share module is active, and no
   * incoming screen slot from it is connected (the share then comes over
   * WebRTC). Paint, NOT liveness. Reads no receive timer: a chunked frame
   * stamps arrival only when it completes.
   */
  screenFilmstripVideoExpected(peerB64: AgentPubKeyB64): boolean {
    if (!get(this._presentPeers).includes(peerB64)) return false;
    if (get(this._peerModuleStates)[peerB64]?.['screen-share']?.active !== true) return false;
    return !get(this._screenShareConnectionsIncoming)[peerB64]?.connected;
  }

  /** Filmstrip frames from this peer within `MEDIA_LIVE_WINDOW_MS`. The
   *  silence stamps read it; the tile reads the held frame instead. */
  private _filmstripLiveFor(peerB64: AgentPubKeyB64, now: number): boolean {
    const lastMs = filmstripController.peerLastRecvMs.get(peerB64);
    return lastMs !== undefined && now - lastMs < MEDIA_LIVE_WINDOW_MS;
  }

  /** Is a WebRTC link expected with this peer? The same predicate both
   *  handshake ends apply (`decideWebrtcEligibility`, role-symmetric). */
  private _webrtcExpectedFor(peerB64: AgentPubKeyB64): boolean {
    return decideWebrtcEligibility({
      role: 'initiator',
      conversationActive: !!get(this._myModuleStates)['conversation'],
      peerWebrtcDisabled: this.webrtcDisabled(peerB64),
      webrtcGloballyDisabled: this.webrtcGloballyDisabled,
      peerCapsKnown:
        get(this._peerModuleStates)[peerB64]?.['conversation'] !== undefined,
      peerHasSdpFsmCap: this.webrtcAvailableFor(peerB64),
    }).eligible;
  }

  /**
   * Presence-tick stamping of the two tile pacing timestamps (spec
   * decision 5). Runs beside `_recomputeIntentDiffs` so the copy paces
   * on the same tick the reconcilers act on. `_ensurePeerRecord` is a
   * write path by contract; a row for a present peer is not a liveness
   * claim (peer-record.ts header).
   */
  private _stampTileSilence(): void {
    const now = this.clock.now();
    for (const peerB64 of get(this._presentPeers)) {
      if (peerB64 === this.myPubKeyB64) continue;
      const peerCameraOn = this._expectedPeerCamera(peerB64);
      const slot = get(this._openConnections)[peerB64];
      const videoFlowing =
        webrtcVideoLive(slot, peerCameraOn) || this._filmstripLiveFor(peerB64, now);
      const rec = this._ensurePeerRecord(peerB64);
      const next = decideSilenceStamps({
        audioLink: this.audioLinkFor(peerB64),
        peerCameraOn,
        videoFlowing,
        prev: { audioSilentSince: rec.audioSilentSince, videoSilentSince: rec.videoSilentSince },
        now,
      });
      rec.audioSilentSince = next.audioSilentSince;
      rec.videoSilentSince = next.videoSilentSince;
    }
    // A peer that left the present set without a leave signal must not
    // carry its stamps back (final-review I2): clear the pacing fields of
    // every non-present record. Clearing a pacing field is not a
    // membership read (peer-record.ts invariant).
    const present = new Set(get(this._presentPeers));
    for (const [peerB64, rec] of this._peerRecords) {
      if (peerB64 === this.myPubKeyB64 || present.has(peerB64)) continue;
      rec.audioSilentSince = undefined;
      rec.videoSilentSince = undefined;
    }
  }

  /**
   * Roll-up audio link state from this agent's local observations of the
   * given peer. Parallel FSM to `ConnectionStatus`: that one answers "what
   * stage is the WebRTC negotiation in?" — this one answers "can I hear
   * this peer right now, and via what carrier?"
   */
  audioLinkFor(peerB64: AgentPubKeyB64): AudioLinkState {
    // The decision — including the contract that observed media flow
    // beats the signals-reachability veto — lives in
    // `peer-link-policy.ts:decideAudioLink`. This method only gathers
    // the snapshot.
    const peerConv = get(this._peerModuleStates)[peerB64]?.['conversation'];
    const payload = peerConv ? parseConversationPayload(peerConv) : null;
    return decideAudioLink({
      blocked: get(this.blockedAgents).includes(peerB64),
      reachableBucket: this.lastSeenBucket(peerB64),
      slot: get(this._openConnections)[peerB64],
      audioStaleCycles: this._peerRecords.get(peerB64)?.staleCycles?.audio ?? 0,
      lastVoiceMs: voiceController.peerLastRecvMs.get(peerB64),
      now: this.clock.now(),
      // Same media-flowing window as isMediaLive / computePresentPeers —
      // one window per predicate. (Was a bespoke 2000ms literal.)
      mediaLiveWindowMs: MEDIA_LIVE_WINDOW_MS,
      peerMicMuted: !!payload?.micMuted,
      statusType: get(this._connectionStatuses)[peerB64]?.type,
    });
  }

  /**
   * Build the pair-wise snapshot broadcast in pong metadata so every peer
   * can render "how I see each other agent."
   */
  peerLinkFor(peerB64: AgentPubKeyB64): PeerLinkSnapshot {
    // Field semantics (carrier vs the carrierFor authority, the 'stale'
    // audio arm) are documented on `buildPeerLinkSnapshot`
    // (`peer-link-policy.ts`); this method only gathers the snapshot.
    const lastFilmstripMs = filmstripController.peerLastRecvMs.get(peerB64);
    return buildPeerLinkSnapshot({
      audioLink: this.audioLinkFor(peerB64),
      slot: get(this._openConnections)[peerB64],
      filmstripLive:
        lastFilmstripMs !== undefined &&
        this.clock.now() - lastFilmstripMs < MEDIA_LIVE_WINDOW_MS,
      lastSeen: this.lastSeenBucket(peerB64),
    });
  }

  /**
   * True iff media is actively flowing to/from this peer on either
   * carrier: a connected WebRTC connection, or signals-carrier voice or
   * filmstrip-video frames received within `MEDIA_LIVE_WINDOW_MS`.
   *
   * The media-flowing half of the **present** predicate. The predicate
   * itself is `computePresentPeers` (`presence-policy.ts`), which calls
   * the same `isMediaLive`; this method is the per-peer question, used by
   * `_presenceReason` and the phantom/observer paths. A Holochain-signal
   * hiccup of more than PRESENT_STALENESS_MS must not remove the pane of
   * a peer we can still see and hear.
   *
   * Note what `connected` does and does not prove: it means the transport
   * last reported ICE + DTLS up. During the declared recovery-window
   * exception (`transport/carrier-coverage.ts`) that claim can be stale
   * for the length of the transport's recovery budget, and a wedged FSM
   * slot depends on the FSM emitting `failed` to be cleared. (This
   * docblock previously asserted the opposite — that a surviving
   * `connected` entry is "genuinely live" — one of the 17 false
   * assertions in MAINTAINABILITY_ASSESSMENT.md §3.10.)
   */
  isPeerMediaLive(peerB64: AgentPubKeyB64): boolean {
    return isMediaLive({
      webrtcConnected: !!get(this._openConnections)[peerB64]?.connected,
      lastVoiceMs: voiceController.peerLastRecvMs.get(peerB64),
      lastFilmstripMs: filmstripController.peerLastRecvMs.get(peerB64),
      lastScreenMs: screenFilmstripController.peerLastRecvMs.get(peerB64),
      now: this.clock.now(),
      windowMs: MEDIA_LIVE_WINDOW_MS,
    });
  }

  /**
   * Set of agents anyone (me or any peer with a fresh broadcast) reports
   * as currently present in the room. Drives the icon list in the
   * connection-details overlay so that:
   *
   *   - An agent first noticed by some other peer pops onto everyone's
   *     list immediately, without waiting for our own ping cycle.
   *   - An agent nobody sees is hidden entirely rather than lingering as
   *     a "not in room" entry on every tile.
   *
   * Per-tile rendering still asks "does THIS observer see them?" — that
   * gates the audio/video icons and ring color.
   */
  globalPresenceSet(): Set<AgentPubKeyB64> {
    const out = new Set<AgentPubKeyB64>();
    const blocked = new Set(get(this.blockedAgents));
    // We know we're here. Including self matters because peer tiles need
    // to render their observer's view of US — the icon strip on Gaston's
    // tile must include me. Excluding self happens at the per-tile level
    // (drop the observer from each tile's iteration), not here.
    out.add(this.myPubKeyB64);
    // Everyone present to us directly — ping-fresh OR media-flowing on
    // either carrier (the present predicate; excludes self and blocked).
    // Ping/pong staleness must not prune a peer we can still see or hear.
    for (const k of get(this._presentPeers)) {
      out.add(k);
    }
    // Anyone a *fresh* observer reports as present. We require the
    // observer's broadcast itself to be recent so that an observer who
    // dropped out doesn't keep ghost peers in the set forever.
    const now = this.clock.now();
    const observerStaleness = OBSERVER_FRESHNESS_MS;
    const others = get(this._othersConnectionStatuses);
    for (const observerKey of Object.keys(others)) {
      const obs = others[observerKey];
      if (!obs.peerLinks) continue;
      if (now - obs.lastUpdated > observerStaleness) continue;
      for (const [peerKey, snap] of Object.entries(obs.peerLinks)) {
        if (blocked.has(peerKey)) continue;
        if (snap.lastSeen === 'fresh' || snap.lastSeen === 'stale') {
          out.add(peerKey);
        }
      }
    }
    return out;
  }

  /**
   * Agents reported as present (ping-recent) by at least one fresh
   * observer, but who we ourselves cannot see directly. Drives placeholder
   * tiles. Ping-presence is sufficient — we do not require the observer
   * to have a working audio link, because in impolite-close scenarios
   * every peer's link to the departing agent breaks at roughly the same
   * time while `knownAgents` broadcasts still list them for ~30s; we want
   * the phantom tile to persist through that decay window rather than
   * vanishing in lockstep with everyone else's link failure.
   *
   * Whether anyone has a *working* link is exposed separately via
   * `observersHearing()` so the placeholder can label the observer
   * list accurately.
   */
  phantomAgents(): AgentPubKeyB64[] {
    const active = get(this._activeAgents);
    // The present predicate (ping-fresh OR media-flowing) is the one
    // authority for "we see them directly"; a phantom is an observer
    // report about a peer who is NOT present to us.
    const present = new Set(get(this._presentPeers));
    const blocked = new Set(get(this.blockedAgents));
    const out = new Set<AgentPubKeyB64>();
    const now = this.clock.now();
    const observerStaleness = OBSERVER_FRESHNESS_MS;
    const others = get(this._othersConnectionStatuses);
    for (const observerKey of Object.keys(others)) {
      const obs = others[observerKey];
      if (!obs.peerLinks) continue;
      if (now - obs.lastUpdated > observerStaleness) continue;
      // Observer must themselves be fresh from our point of view — a peer
      // whose own broadcast we're losing shouldn't keep promoting phantoms.
      if (!active[observerKey]) continue;
      for (const [peerKey, snap] of Object.entries(obs.peerLinks)) {
        if (peerKey === this.myPubKeyB64) continue;
        if (blocked.has(peerKey)) continue;
        if (present.has(peerKey)) continue; // we already see them directly
        if (snap.lastSeen === 'fresh' || snap.lastSeen === 'stale') {
          out.add(peerKey);
        }
      }
    }
    return Array.from(out);
  }

  /**
   * For a phantom agent, which fresh observers still ping-see them
   * (lastSeen bucket 'fresh' or 'stale' in their broadcast peerLinks).
   * Drives the observer list on the placeholder tile.
   */
  observersSeeing(peerB64: AgentPubKeyB64): AgentPubKeyB64[] {
    const out: AgentPubKeyB64[] = [];
    const now = this.clock.now();
    const observerStaleness = OBSERVER_FRESHNESS_MS;
    const others = get(this._othersConnectionStatuses);
    for (const observerKey of Object.keys(others)) {
      const obs = others[observerKey];
      if (!obs.peerLinks) continue;
      if (now - obs.lastUpdated > observerStaleness) continue;
      const snap = obs.peerLinks[peerB64];
      if (!snap) continue;
      if (snap.lastSeen === 'fresh' || snap.lastSeen === 'stale') {
        out.push(observerKey);
      }
    }
    return out;
  }

  /**
   * Subset of `observersSeeing` who report actually hearing the phantom
   * (audioLink 'webrtc' or 'signals'). Used to pick the observer-list
   * label: "heard by" when this is non-empty, "last seen by" otherwise.
   *
   * Was `observersConnectedTo`, which also counted 'negotiating' links
   * and labeled the result "connected via" — presenting an in-flight
   * handshake, or signals reachability, as "connected". Phase 4 item 4:
   * that word is reserved for ICE + DTLS up; what this list can honestly
   * claim about a phantom is audibility. Declared behavior change: an
   * observer whose only link to the phantom is a pending negotiation now
   * falls back to the "last seen by" framing.
   */
  observersHearing(peerB64: AgentPubKeyB64): AgentPubKeyB64[] {
    const out: AgentPubKeyB64[] = [];
    const now = this.clock.now();
    const observerStaleness = OBSERVER_FRESHNESS_MS;
    const others = get(this._othersConnectionStatuses);
    for (const observerKey of Object.keys(others)) {
      const obs = others[observerKey];
      if (!obs.peerLinks) continue;
      if (now - obs.lastUpdated > observerStaleness) continue;
      const snap = obs.peerLinks[peerB64];
      if (!snap) continue;
      if (snap.audioLink === 'webrtc' || snap.audioLink === 'signals') {
        out.push(observerKey);
      }
    }
    return out;
  }

  /**
   * Build the full peerLinks map that goes into a pong — one snapshot per
   * known agent including the recipient (so they can render "how X sees
   * me" with the same pair-wise path as any other pair). Excludes only
   * self.
   */
  private _buildPeerLinks(): Record<AgentPubKeyB64, PeerLinkSnapshot> {
    const out: Record<AgentPubKeyB64, PeerLinkSnapshot> = {};
    const known = get(this._knownAgents);
    for (const pubkey of Object.keys(known)) {
      if (pubkey === this.myPubKeyB64) continue;
      out[pubkey] = this.peerLinkFor(pubkey);
    }
    return out;
  }

  /**
   * The receive-video switch: ask every sender to stop (or resume)
   * sending us camera video. The payload is the request; the senders'
   * `_reconcileVideoSending` and `signalsVideoTargets` obey it.
   */
  async setReceiveVideo(on: boolean): Promise<void> {
    if (get(this._localIntent).receiveVideo === on) return;
    this._applyIntent({ type: 'receive-video', on });
    this.logger.logCustomMessage(`Receive video: ${on ? 'on' : 'off'}`);
    await this._syncConversationPayload({ receiveVideo: on });
  }

  /** Does this peer want our camera video? True unless its conversation
   *  payload says no. The ONE read of a peer's `receiveVideo`. */
  peerReceivesVideo(peerB64: AgentPubKeyB64): boolean {
    const peerConv = get(this._peerModuleStates)[peerB64]?.['conversation'];
    return (peerConv ? parseConversationPayload(peerConv)?.receiveVideo : undefined) ?? true;
  }

  /** `_signalsTargets` without the peers that want no video. */
  signalsVideoTargets(): ReadonlySet<AgentPubKeyB64> {
    return new Set([...get(this._signalsTargets)].filter(p => this.peerReceivesVideo(p)));
  }

  /**
   * The WebRTC half of obeying a peer's `receiveVideo`. Level-triggered:
   * each connected link is set to what its peer wants, on the presence
   * tick and on each pushed conversation payload, so a new link and a
   * camera track added later are covered within one tick.
   */
  private _reconcileVideoSending(): void {
    for (const [peerB64, slot] of Object.entries(get(this._openConnections))) {
      if (!slot.connected) continue;
      const sending = this.peerReceivesVideo(peerB64);
      this.mediaTransport.setVideoSending(peerB64, sending).then(
        changed => {
          if (!changed) return;
          this.logger.logCustomMessage(
            `Video to ${peerB64.slice(0, 8)} ${sending ? 'resumed' : 'paused'} at their request`,
          );
        },
        e => console.warn('setVideoSending failed', e),
      );
    }
    // The signals half (`signalsVideoTargets` obeys the wish): the same log
    // line when a signals target's wish changes, for parity with WebRTC.
    const targets = get(this._signalsTargets);
    for (const peerB64 of targets) {
      const declined = !this.peerReceivesVideo(peerB64);
      if (declined === this._signalsVideoDeclined.has(peerB64)) continue;
      if (declined) this._signalsVideoDeclined.add(peerB64);
      else this._signalsVideoDeclined.delete(peerB64);
      this.logger.logCustomMessage(
        `Video to ${peerB64.slice(0, 8)} ${declined ? 'paused' : 'resumed'} at their request (signals)`,
      );
    }
    for (const peerB64 of this._signalsVideoDeclined) {
      if (!targets.has(peerB64)) this._signalsVideoDeclined.delete(peerB64);
    }
  }

  /** Signals targets whose payload declines our video, as last logged by
   *  `_reconcileVideoSending`. Log state only; `signalsVideoTargets` decides. */
  private _signalsVideoDeclined = new Set<AgentPubKeyB64>();

  /** Whether this peer's camera may be on, as the tile reads it:
   *  `peerCameraMayBeOn` over `expectedPeerCamera` (unknown counts as on;
   *  our own receive-video switch off counts as off). Read by room-view's
   *  video-off strip (`partitionVideoOff`, room/layout.ts). */
  peerCameraMayBeOn(peerB64: AgentPubKeyB64): boolean {
    return peerCameraMayBeOn(this._expectedPeerCamera(peerB64));
  }

  /** `expectedPeerCamera` over the peer's payload and our own switch. */
  private _expectedPeerCamera(peerB64: AgentPubKeyB64): boolean | undefined {
    const peerConv = get(this._peerModuleStates)[peerB64]?.['conversation'];
    return expectedPeerCamera(
      peerConv ? parseConversationPayload(peerConv)?.cameraOn : undefined,
      get(this._localIntent).receiveVideo,
    );
  }

  /**
   * Unified carrier selection. Since Phase 3 deleted SimplePeer there is
   * exactly one WebRTC implementation, so the model collapses to the two
   * honest axes (the shape Phase 4 asks for):
   *   - `'webrtc'`:  WebRTC enabled (FSM transport).
   *   - `'signals'`: WebRTC globally off; audio (Opus) and low-bandwidth
   *                  video (JPEG filmstrip) over Holochain signals.
   */
  carrierMode(): 'webrtc' | 'signals' {
    return this.webrtcGloballyDisabled ? 'signals' : 'webrtc';
  }

  /**
   * Apply a unified carrier mode. Tears down existing media connections
   * so the next pong cycle re-establishes via the new selection. The
   * conversation module's payload carries `webrtcDisabled` so peers see
   * the change in one broadcast.
   */
  async setCarrierMode(mode: 'webrtc' | 'signals'): Promise<void> {
    // `previous` MUST be read before `_applyIntent`: `carrierMode()`
    // reads the `webrtcGloballyDisabled` getter, which is now sourced
    // from `_localIntent` — the same record `_applyIntent` is about to
    // update. Reading it after would make `previous === mode` always,
    // short-circuiting the teardown below on every call.
    const previous = this.carrierMode();
    this._applyIntent({ type: 'carrier-mode', mode });
    if (previous === mode) return;

    if (mode === 'signals') {
      this.deps.storage.local.setItem('disableAllWebrtc', 'true');
      this.logger.logAgentEvent({
        agent: this.myPubKeyB64,
        timestamp: this.clock.now(),
        event: 'MyWebrtcDisable',
        detail: 'global',
      });
      // Tear down all current WebRTC media connections. Camera is left
      // alone — with the video-filmstrip module on the signals carrier,
      // the camera continues to feed video to peers; turning it off
      // would defeat the point of the new fallback. The reconciler
      // notices _signalsTargets becoming non-empty and starts the
      // filmstrip encoder against the still-acquired camera.
      for (const pubKeyB64 of Object.keys(get(this._openConnections))) {
        this.disconnectFromPeerVideo(pubKeyB64, 'carrier-mode-signals');
      }
      // And the WebRTC screen links, both directions: the share goes on
      // over signals (ScreenShareLinks.closeRefusedLinks).
      this.screenShareLinks.closeRefusedLinks();
      this._clearPendingWebrtcStatus();
      await this._syncConversationPayload({ webrtcDisabled: true });
      return;
    }

    // mode === 'webrtc'
    this.deps.storage.local.removeItem('disableAllWebrtc');
    this.logger.logAgentEvent({
      agent: this.myPubKeyB64,
      timestamp: this.clock.now(),
      event: 'MyWebrtcEnable',
      detail: 'global',
    });
    await this._syncConversationPayload({ webrtcDisabled: false });
  }

  /**
   * Read our own per-peer carrier selection for `peerB64`. Reflects our
   * explicit override only — not the peer's own choice. Returns:
   *   - `'signals'`: peer is in our `disableWebrtcWith` list
   *   - `'inherit'`: no override — the link follows the global carrier
   *
   * The per-peer impl override (`peerImpl`) died with SimplePeer: with
   * one implementation, "pin this link to an impl" has no meaning left,
   * so the only per-peer choice is forcing signals.
   */
  myPeerCarrier(peerB64: AgentPubKeyB64): 'inherit' | 'signals' {
    const existing = get(this._myModuleStates)['conversation'];
    const payload = existing ? parseConversationPayload(existing) : null;
    if (!payload) return 'inherit';
    return payload.disableWebrtcWith.includes(peerB64) ? 'signals' : 'inherit';
  }

  /**
   * Set the per-peer carrier for `peerB64` in a single conversation-payload
   * broadcast, mirroring `setCarrierMode` for the global control:
   *   - `'signals'`: add to `disableWebrtcWith`
   *   - `'inherit'`: remove — the link follows the global carrier again
   * Tears down the existing media connection so the next pong cycle
   * re-establishes via the new selection. Stale `peerImpl` overrides from
   * pre-Phase-3 payloads are cleared opportunistically on write.
   */
  async setPeerCarrier(
    peerB64: AgentPubKeyB64,
    carrier: 'inherit' | 'signals',
  ): Promise<void> {
    this._applyIntent({
      type: 'peer-webrtc',
      peer: peerB64,
      disabled: carrier === 'signals',
    });
    const previous = this.myPeerCarrier(peerB64);
    if (previous === carrier) return;

    const existing = get(this._myModuleStates)['conversation'];
    const payload: ConversationPayload = existing
      ? (parseConversationPayload(existing) ?? this._initialConversationPayload())
      : this._initialConversationPayload();

    const nextPeerImpl = { ...payload.peerImpl };
    delete nextPeerImpl[peerB64];
    payload.peerImpl = nextPeerImpl;

    payload.disableWebrtcWith = payload.disableWebrtcWith.filter(p => p !== peerB64);
    if (carrier === 'signals') {
      payload.disableWebrtcWith = [...payload.disableWebrtcWith, peerB64];
    }

    this.logger.logAgentEvent({
      agent: peerB64,
      timestamp: this.clock.now(),
      event: carrier === 'signals' ? 'MyWebrtcDisable' : 'MyWebrtcEnable',
      detail: `carrier=${previous}->${carrier} (per-peer)`,
    });

    await this._syncConversationPayload(payload);

    this.disconnectFromPeerVideo(peerB64, 'peer-carrier-change');
    if (carrier === 'signals') {
      this._clearPendingWebrtcStatus(peerB64);
    }
  }

  // The Phase-3 automated impl toggle (auto-flip) lived here until
  // SimplePeer was deleted: with one WebRTC implementation there is no
  // fsm->simplepeer escape to flip to, so the whole machinery
  // (decideAutoFlip, decideCarrierSwitch, cooldown/max-attempt state)
  // went with it — the deletion the unscheduled-defects table called for.
  // A failing WebRTC link now degrades straight to signals via the FSM's
  // own `failed` route; Phase 1's make-before-break handover is what makes
  // that acceptable.

  /**
   * Force a peer's WebRTC `ConnectionStatus` to `Disconnected` if it is
   * currently in any negotiation phase. The close handler clears Connected
   * statuses on its own; pending Init/Accept/SDP states have no equivalent
   * teardown event, so they otherwise persist forever once webrtc is
   * disabled — leaving `audioLinkFor` to misreport "negotiating" when the
   * link is actually permanently down by intent.
   */
  _clearPendingWebrtcStatus(peerB64?: AgentPubKeyB64): void {
    const isPending = (s: ConnectionStatus | undefined) =>
      !!s &&
      (s.type === 'AwaitingInit' ||
        s.type === 'InitSent' ||
        s.type === 'AcceptSent' ||
        s.type === 'SdpExchange');

    this._connectionStatuses.update(curr => {
      if (peerB64) {
        if (isPending(curr[peerB64])) curr[peerB64] = { type: 'Disconnected' };
      } else {
        for (const k of Object.keys(curr)) {
          if (isPending(curr[k])) curr[k] = { type: 'Disconnected' };
        }
      }
      return curr;
    });
    if (peerB64) {
      const r = this._peerRecords.get(peerB64);
      if (r) r.pendingInits = undefined;
    } else {
      for (const r of this._peerRecords.values()) r.pendingInits = undefined;
    }
  }

  /** Turn the speaker sampler on or off for one wanter; it runs while any
   *  wanter is on. Off for all: timer cleared, state reset. A no-op after
   *  `disconnect()`, so a late view call cannot re-arm a timer nothing clears. */
  setSpeakerTracking(who: 'speaker-view' | 'minimized', on: boolean): void {
    if (this._speakerClosed) return;
    if (on) this._speakerWanters.add(who);
    else this._speakerWanters.delete(who);
    if (this._speakerWanters.size > 0) {
      if (this._speakerInterval === undefined) {
        this._speakerInterval = this.clock.setInterval(
          () => this._sampleSpeaker(),
          SPEAKER_SAMPLE_INTERVAL_MS
        );
      }
    } else {
      this._stopSpeakerSampling();
    }
  }

  private _stopSpeakerSampling(): void {
    if (this._speakerInterval !== undefined) {
      this.clock.clearInterval(this._speakerInterval);
      this._speakerInterval = undefined;
    }
    this._speakerState = initialSpeakerState;
    this._speaker.set({ speaker: undefined, confidence: {} });
  }

  private _sampleSpeaker(): void {
    const states = get(this._peerModuleStates);
    const softMuted = get(this._softMutedPeers);
    const peers: SpeakerSample['peers'] = {};
    for (const peer of get(this._presentPeers)) {
      peers[peer] = {
        level: this.audioLevelFor(peer),
        // A peer this user soft-muted (toggleSoftMute) still sounds in the
        // level reads, which soft mute does not touch, but must not take
        // the speaker view: it counts as muted here.
        muted:
          softMuted.has(peer) ||
          parseConversationPayload(states[peer]?.['conversation'])?.micMuted === true,
      };
    }
    const prev = this._speakerState;
    const now = this.clock.now();
    const d = decideSpeaker(prev, { now, peers });
    const heldMs = prev.heldSince === undefined ? 0 : now - prev.heldSince;
    const lastSound =
      prev.holder === undefined ? undefined : prev.runs[prev.holder]?.lastSound;
    const quietMs = lastSound === undefined ? 0 : now - lastSound;
    this._speakerState = d.state;
    if (d.switched) {
      // No pubkeys: custom logs reach peers in a DiagnosticResponse.
      this.logger.logCustomMessage(
        `SpeakerSwitch reason=${d.reason} heldMs=${heldMs} quietMs=${quietMs}`
      );
    }
    this._speaker.set({ speaker: d.speaker, confidence: d.confidence });
  }

  /**
   * The tile meter's one level read, range 0.0–1.0: the ACTIVE carrier's
   * level for this peer (`decideMeterLevel`, carrier-stats-policy.ts) —
   * the WebRTC analyser's when the slot is connected, else the last
   * signals voice-frame peak while that frame is within
   * `SIGNALS_LEVEL_HOLD_MS`. Polled at 10 fps by the audio-level-meter
   * element; this method only gathers the snapshot. Replaces the
   * element's own `getWebrtcAudioLevel(...) || signalsAudioLevels.get(...)`
   * composition (both store members are deleted with it), which froze the
   * meter at a stale signals peak when a peer muted.
   */
  audioLevelFor(peerB64: AgentPubKeyB64): number {
    return decideMeterLevel({
      slot: get(this._openConnections)[peerB64],
      webrtcLevel: this.peerAudioLevels.getWebrtcAudioLevel(peerB64),
      signalsLevel: voiceController.peerAudioLevels.get(peerB64),
      lastVoiceMs: voiceController.peerLastRecvMs.get(peerB64),
      now: this.clock.now(),
    }).level;
  }

  /** True iff the signals-carrier voice encoder is currently capturing. */
  get voiceEncoderRunning(): boolean {
    return this._voiceEncoderRunning;
  }

  /** Wall-clock ms of the last voice frame sent to each peer. */
  get signalsLastSent(): Map<string, number> {
    return voiceController.peerLastSentMs;
  }

  /** Wall-clock ms of the last voice frame received from each peer. */
  get signalsLastRecv(): Map<string, number> {
    return voiceController.peerLastRecvMs;
  }

  /**
   * The one per-peer stats answer: which carrier owns the link right now
   * (the `carrierFor` authority — ICE + DTLS up, never "an attempt
   * exists") and that carrier's rtt/jitter/loss. Decision in
   * `transport/carrier-stats-policy.ts`; the stats panel renders this
   * instead of branching over the raw maps by hand (Phase 4 item 2).
   */
  statsFor(pubKeyB64: AgentPubKeyB64): PeerStats {
    return statsForPeer({
      slot: get(this._openConnections)[pubKeyB64],
      webrtcStats: this.webrtcStats.get(pubKeyB64),
      signalsStats: this._signalsStatsFor(pubKeyB64),
    });
  }

  /**
   * The signals round trip to show and log for a peer: the average, or
   * the age of a ping they have not answered when that is larger
   * (`displayRtt`, carrier-stats-policy.ts). Display and logging only:
   * the cadence policy and the SDP timeouts keep reading the average.
   */
  signalsRttFor(pubKeyB64: AgentPubKeyB64): { rttMs: number | null; atLeast: boolean } {
    const record = this._peerRecords.get(pubKeyB64);
    return displayRtt({
      ewmaMs: record?.signalsRttEwma ?? null,
      pendingAgeMs: pendingPingAgeMs(
        this.presenceLoop.pingsSent(),
        record?.lastPongEchoT0,
        this.clock.now(),
      ),
    });
  }

  /**
   * One peer's record for the stats log. Gathering only: every number
   * comes from the authority that owns it. Called once per record by
   * `CarrierStatsLog`, its one caller, because it takes the window peaks.
   */
  private _carrierStatsPeerRecord(peer: AgentPubKeyB64): PeerStatsRecord {
    const stats = this.statsFor(peer);
    const signals = stats.carrier === 'signals';
    const sigRtt = signals ? this.signalsRttFor(peer) : null;
    const rxCounters = signals ? voiceController.getReceiveCounters(peer) : null;
    const rxPeaks = signals ? voiceController.takeReceivePeaks(peer) : null;
    const txCounters = signals ? voiceController.getSendCounters(peer) : null;
    const vrx = signals ? filmstripController.signalsVideoStats.get(peer) : undefined;
    // Not gated on the media carrier, like `screenTx` below: a viewer
    // whose media is on WebRTC can still get the peer's screen over
    // signals (no connected incoming screen slot).
    const srx = screenFilmstripController.signalsVideoStats.get(peer);
    const rtc = this.webrtcSendFor(peer);
    // Takes the window: the next record starts from this poll
    // (`takeWebrtcAudioRecord`, transport/webrtc-audio-stats.ts). Only
    // while WebRTC carries the link, like `rtc` (webrtcSendFor), and only
    // for the connection the slot holds now: counters of a replaced
    // connection are not this link's.
    const audioState = this._peerRecords.get(peer)?.webrtcAudio;
    let rtcAudio: WebrtcAudioRecord | null = null;
    if (
      audioState &&
      stats.carrier === 'webrtc' &&
      audioState.connectionId === get(this._openConnections)[peer]?.connectionId
    ) {
      const taken = takeWebrtcAudioRecord(audioState);
      rtcAudio = taken.record;
      this._ensurePeerRecord(peer).webrtcAudio = taken.next;
    }
    return {
      carrier: stats.carrier,
      rttMs: sigRtt && sigRtt.rttMs !== null ? sigRtt.rttMs : stats.rttMs,
      rttAtLeast: !!sigRtt?.atLeast,
      jitterMs: stats.jitterMs,
      lossPercent: stats.lossPercent,
      audioRx:
        rxCounters && rxPeaks
          ? { ...rxCounters, ...rxPeaks, gaps: voiceController.getReceiveQuality(peer)?.gaps ?? 0 }
          : null,
      audioTx: txCounters
        ? { ...txCounters, queueMaxMs: voiceController.takeSendPeakQueueMs(peer) ?? 0 }
        : null,
      videoRx:
        vrx && vrx.fpsActual !== null
          ? {
              fps: vrx.fpsActual,
              kbps: vrx.kbps ?? 0,
              transitMs: vrx.transitMs ?? 0,
              lateClips: filmstripController.getLateClips(peer) ?? 0,
              bufferDepth: vrx.bufferDepth,
            }
          : null,
      videoTx: signals ? filmstripController.getAckState(peer) : null,
      screenRx:
        srx && srx.fpsActual !== null
          ? {
              fps: srx.fpsActual,
              kbps: srx.kbps ?? 0,
              transitMs: srx.transitMs ?? 0,
              lateClips: screenFilmstripController.getLateClips(peer) ?? 0,
              bufferDepth: srx.bufferDepth,
            }
          : null,
      // Not gated on the media carrier: a peer whose media link is on
      // WebRTC can still get our screen over signals (its screen slot).
      screenTx: this._screenFilmstripRunning ? screenFilmstripController.getAckState(peer) : null,
      rtc: rtc
        ? {
            kbps: rtc.kbps,
            video: rtc.video,
            limitation: rtc.limitation,
            remoteLossPercent: rtc.remoteLossPercent,
            remoteJitterMs: rtc.remoteJitterMs,
            received: this._peerRecords.get(peer)?.lastLossCounters ?? null,
          }
        : null,
      rtcAudio,
      playback: stats.carrier === 'webrtc' ? this._readPlayback(peer) : null,
      bytes: this.signalsTraffic.peerTotals(peer),
    };
  }

  /** room-view's read of a peer's tile <video> (`setPlaybackProbe`). */
  private _playbackProbe: ((peer: AgentPubKeyB64) => PeerPlaybackState | null) | null = null;

  /**
   * The view registers how to read a peer's tile <video> for the stats
   * record, and clears it with null when it goes. Logging only.
   */
  setPlaybackProbe(probe: ((peer: AgentPubKeyB64) => PeerPlaybackState | null) | null): void {
    this._playbackProbe = probe;
  }

  /** `'none'` when a view is mounted and has no element for the peer;
   *  null with no view, or when the probe threw. */
  private _readPlayback(peer: AgentPubKeyB64): PeerPlaybackState | 'none' | null {
    const probe = this._playbackProbe;
    if (!probe) return null;
    try {
      return probe(peer) ?? 'none';
    } catch {
      return null;
    }
  }

  /** This seat's record for the stats log. */
  private _carrierStatsSeatRecord(): SeatStatsRecord {
    return {
      traffic: this.signalsTraffic.totals(),
      cadence: this._signalsCadence.mode,
      framesPaused: voiceController.getFramesPaused(),
      video: filmstripController.getSendLogState(),
      loopLag: this._loopLag?.take() ?? null,
      voiceSend: voiceController.takeSendSpread(),
      rtc: this.ownWebrtcSend(),
      net: this._networkStats?.seat() ?? null,
    };
  }

  /** Runs on the presence tick, so it stops with it at disconnect. */
  private _logNetworkLinks(): void {
    const monitor = this._networkStats;
    if (!monitor) return;
    monitor.tick();
    const peers = [...get(this._presentPeers)];
    for (const peer of peers) {
      const line = monitor.takeLinkLine(peer, peers.length);
      if (!line) continue;
      this.logger.logAgentEvent({
        agent: peer,
        timestamp: this.clock.now(),
        event: 'NetworkLink',
        detail: line,
      });
    }
  }

  /** Current OpenConnectionInfo for a peer, or undefined. */
  openConnectionInfo(pubKeyB64: string): OpenConnectionInfo | undefined {
    return get(this._openConnections)[pubKeyB64];
  }

  /**
   * Per-peer RTT for the signals carrier, updated on each pong receive.
   * Its `jitterMs`/`lossPercent` stay null here: the voice carrier keeps
   * those (`_signalsStatsFor` below joins the two).
   * Plain Map — read by the peer-stats-panel element at its own poll rate.
   */
  signalsStats = new Map<string, import('./types').CarrierStats>();

  /**
   * The signals carrier's stats for one peer: RTT from `signalsStats`,
   * jitter and loss from the voice carrier's own record
   * (`voiceController.voiceRxStats`). Undefined when neither has an entry.
   */
  private _signalsStatsFor(peer: AgentPubKeyB64): import('./types').CarrierStats | undefined {
    const rtt = this.signalsStats.get(peer);
    const rx = voiceController.voiceRxStats.get(peer);
    if (!rtt && !rx) return undefined;
    return {
      rttMs: rtt?.rttMs ?? null,
      jitterMs: rx?.jitterMs ?? null,
      lossPercent: rx?.lossPercent ?? null,
    };
  }

  /**
   * Per-peer latency/quality stats for the WebRTC carrier. Updated by
   * the periodic getStats() poll. Plain Map — not reactive.
   */
  webrtcStats = new Map<string, import('./types').CarrierStats>();

  /**
   * What we send each person over WebRTC (2026-11-21), from the same
   * getStats() poll; cleared with webrtcStats. Plain Map — display only.
   */
  webrtcSendStats = new Map<string, WebrtcSendStats>();

  /** What this peer's WebRTC screen link delivers to us, for the share
   *  frame's stats panel (`ScreenShareLinks.pollIncomingStats`). */
  screenRecvStatsFor(pubKeyB64: AgentPubKeyB64): import('./transport/webrtc-recv-video-stats').RecvVideoStats | undefined {
    return this.screenShareLinks.incomingStats.get(pubKeyB64);
  }

  /** What we send this person over WebRTC, while WebRTC carries the link
   *  (statsFor's carrier); undefined otherwise. */
  webrtcSendFor(pubKeyB64: AgentPubKeyB64): WebrtcSendStats | undefined {
    if (this.statsFor(pubKeyB64).carrier !== 'webrtc') return undefined;
    return this.webrtcSendStats.get(pubKeyB64);
  }

  /** Our own WebRTC upload over every person WebRTC carries, for our
   *  tile (`combineOwnWebrtcSend`); null when there is none. */
  ownWebrtcSend(): OwnWebrtcSend | null {
    const list: WebrtcSendStats[] = [];
    for (const peer of this.webrtcSendStats.keys()) {
      const s = this.webrtcSendFor(peer);
      if (s) list.push(s);
    }
    return combineOwnWebrtcSend(list);
  }

  /**
   * The **signal-carrier-down** authority's state: `this.clock` timestamp
   * since `decideSignalCarrier` (`presence-policy.ts`) found no known
   * peer ponged within `SIGNAL_CARRIER_DOWN_MS`, or undefined while it is
   * up. Set from `_emitPresenceForensics`, which also emits the
   * SignalCarrierDown/Up log lines on the transition. No longer
   * forensic-only: this is the one field Tasks 7-8 (signals media
   * cadence) read to decide `carrierDown` for
   * `decideSignalsMediaCadence` (`signals-cadence-policy.ts` in `@lightningrodlabs/signals-media`).
   * Lives on `presenceLoop` (store-decomposition round four, Task 1);
   * this get/set accessor pair (not a bare getter — reassigned in place,
   * not a `Writable`) is read by `_recomputeIntentDiffs` and
   * `_evaluateSignalsCadence`, and read/written by the derived
   * `_presentPeers` callback above.
   */
  private get _signalCarrierDownSince(): number | undefined {
    return this.presenceLoop._signalCarrierDownSince;
  }

  private set _signalCarrierDownSince(v: number | undefined) {
    this.presenceLoop._signalCarrierDownSince = v;
  }

  /**
   * The signals-carried media cadence — how much media the voice/filmstrip
   * senders may put on the signals carrier right now. ONE authority:
   * `decideSignalsMediaCadence` (`signals-cadence-policy.ts` in `@lightningrodlabs/signals-media`),
   * re-evaluated once per presence tick in `pingAgents()` AFTER
   * `_emitPresenceForensics` (so it reads this tick's carrier verdict),
   * and forced to `paused` in the same breath as a carrier-down flip.
   * Senders read it via `signalsCadence()`: voice sends in `full` and
   * `voice-only` and drops frames while `paused`; filmstrip sends only in
   * `full`. The gate is on the SEND — capture ownership stays with the
   * reconcilers/`_signalsTargets`, so recovery needs no re-arm.
   */
  _signalsCadence: SignalsMediaCadence = { mode: 'full', reason: 'no-sample' };

  /**
   * Whether EVERY current signals target advertises `CAP_VOICE_BATCH`
   * (`voice-batch-v1`) (final-review wave F2). `signalsTargetsAllHaveCap`
   * remains the one evaluation authority — this field is its cache, kept
   * fresh from TWO sites (re-review N1 — a single site left an unsafe
   * window):
   *
   *  1. Once per presence tick in `pingAgents()`, right beside
   *     `_signalsCadence`. Catches a cap arriving (via ModuleState) for an
   *     ALREADY-present target — that direction (stale-false correcting to
   *     true) is safe to lag a tick: it only costs a few frames of legacy
   *     format on a peer who can already parse v2.
   *  2. Synchronously inside the `_signalsTargets` subscription
   *     (constructor, above) — required because the target SET can grow
   *     synchronously off a peer's first pong (pong handler →
   *     `_knownAgents` → `_activeAgents` → `_presentPeers` →
   *     `_signalsTargets`), ahead of the next tick. Left stale-true across
   *     a grow, a v2 batch would broadcast to a peer who never declared
   *     the cap — every released build's decoder does a bare `JSON.parse`
   *     there and throws per payload until the next tick recomputed this.
   *
   * Invariant: this boolean must never be stale-true across a target-set
   * grow. Previously the voice sender called `signalsTargetsAllHaveCap` directly
   * inside the voice carrier's `handleEncodedPacket` — once per encoded packet, 50/s, each call
   * doing a per-target `conversationPayloadCaps` JSON.parse — which
   * contradicted the cached-derived-value convention documented at
   * the `_signalsTargets` read; hoisting to this cache, read via
   * `voiceBatchEligible()`, moves that off the per-chunk send path while
   * the two sites above keep it correct on both directions of change.
   */
  private _voiceBatchCapAllTargets = false;

  /** The per-tick voice-batching eligibility — see
   *  `_voiceBatchCapAllTargets` for the evaluation cadence and rationale. */
  voiceBatchEligible(): boolean {
    return this._voiceBatchCapAllTargets;
  }

  setReceiverOverride(agentPubKeyB64: AgentPubKeyB64, moduleId: string | null): void {
    this._receiverModuleOverrides.update(o => {
      const next = { ...o };
      if (moduleId) {
        next[agentPubKeyB64] = moduleId;
      } else {
        delete next[agentPubKeyB64];
      }
      return next;
    });
  }

  /**
   * Fire a module's onPeerStateChange callback when a peer's *effective*
   * active state actually transitions. "Effective active" means
   * `envelope.active === true && phase !== 'acquiring'`; an envelope in
   * `acquiring` is treated as not-yet-active for peer dispatch purposes,
   * so transitions acquiring → active will fire the callback, and
   * inactive → acquiring will not. Payload-only changes do not trigger.
   */
  private _dispatchPeerModuleTransition(
    pubkeyB64: AgentPubKeyB64,
    moduleId: string,
    prev: ModuleStateEnvelope | null,
    next: ModuleStateEnvelope | null,
  ) {
    const wasActive = !!prev?.active && prev?.phase !== 'acquiring';
    const isActive = !!next?.active && next?.phase !== 'acquiring';
    if (wasActive === isActive) return;
    try {
      getModule(moduleId)?.onPeerStateChange?.(pubkeyB64, prev, next, this);
    } catch (e) {
      console.warn(`onPeerStateChange threw for ${moduleId}:`, e);
    }
  }

  /**
   * Fire a module's onModulePayloadChange callback when the module is
   * active on both sides of the transition AND the payload differs. Not
   * fired when either side has `phase === 'acquiring'`.
   */
  private _dispatchPeerModulePayloadChange(
    pubkeyB64: AgentPubKeyB64,
    moduleId: string,
    prev: ModuleStateEnvelope | null,
    next: ModuleStateEnvelope | null,
  ) {
    if (!prev || !next) return;
    if (!prev.active || !next.active) return;
    if (prev.phase === 'acquiring' || next.phase === 'acquiring') return;
    if (prev.payload === next.payload) return;
    try {
      getModule(moduleId)?.onModulePayloadChange?.(pubkeyB64, prev, next, this);
    } catch (e) {
      console.warn(`onModulePayloadChange threw for ${moduleId}:`, e);
    }
  }

  handleModuleState(signal: Extract<RoomSignal, { type: 'Message' }>): void {
    const pubkeyB64 = encodeHashToBase64(signal.from_agent);
    try {
      // The surrounding try/catch stays: it protects the store updates and the
      // two dispatch calls below, not just the parse.
      const parsed = parseSignalPayload<ModuleStateEnvelope>(signal.payload);
      if (!parsed.ok) {
        console.warn(`Dropped ModuleState from ${pubkeyB64.slice(0, 8)}: ${parsed.error}`);
        return;
      }
      const envelope = parsed.value;
      const prev = get(this._peerModuleStates)[pubkeyB64]?.[envelope.moduleId] || null;
      // The merge rule is `decideModuleStateMerge` (module-state-policy.ts,
      // Round 3 item 3) — shared with the pong sweep in handlePongUi.
      // Declared change: a push whose stamp is older than the held entry
      // is now ignored instead of applied unconditionally.
      const decision = decideModuleStateMerge({
        current: prev,
        incoming: envelope,
        source: 'push',
      });
      if (decision.action === 'keep') return;
      this._peerModuleStates.update(all => {
        const updated = { ...all };
        const agentModules = { ...(updated[pubkeyB64] ?? {}) };
        if (decision.action === 'set') {
          agentModules[envelope.moduleId] = decision.envelope;
        } else {
          delete agentModules[envelope.moduleId];
        }
        updated[pubkeyB64] = agentModules;
        return updated;
      });
      const next = decision.action === 'set' ? decision.envelope : null;
      this._dispatchPeerModuleTransition(pubkeyB64, envelope.moduleId, prev, next);
      this._dispatchPeerModulePayloadChange(pubkeyB64, envelope.moduleId, prev, next);
      // At once on a push; the presence tick covers a pong-carried change.
      if (envelope.moduleId === 'conversation') this._reconcileVideoSending();
    } catch (e) {
      console.warn('Failed to parse ModuleState payload:', e);
    }
  }

  handleModuleData(signal: Extract<RoomSignal, { type: 'Message' }>): void {
    const pubkeyB64 = encodeHashToBase64(signal.from_agent);
    try {
      // The surrounding try/catch stays: `mod.onData` is arbitrary module code
      // (voice decode, filmstrip decode) and can throw for reasons unrelated to
      // the payload being well-formed.
      // `chunk` stays `any`: it is module-defined payload handed straight to
      // `onData`, whose signature differs per module. Narrowing it here would
      // only move the cast.
      const parsed = parseSignalPayload<{ moduleId: string; chunk: any }>(
        signal.payload
      );
      if (!parsed.ok) {
        console.warn(`Dropped ModuleData from ${pubkeyB64.slice(0, 8)}: ${parsed.error}`);
        return;
      }
      const { moduleId, chunk } = parsed.value;
      const mod = getModule(moduleId);
      mod?.onData?.(pubkeyB64, chunk, this);
    } catch (e) {
      console.warn('ModuleData handler failed:', e);
    }
  }

  /**
   * The targets of a module broadcast (a ModuleState push, and ModuleData
   * sent with no target list): the present peers, not every known agent.
   *
   * Why: the conductor's send_direct_signal returns only when its slowest
   * target is done (holochain_p2p 0.7.1, `send_remote_signal_direct`,
   * `join_all`), so one unreachable agent among the known agents held
   * every awaited broadcast for DIRECT_SIGNAL_SEND_TIMEOUT_MS (the
   * 2026-12-11 call: 9 known agents, 4 present, every broadcast timed
   * out). A peer that becomes present later gets our module state from
   * our pongs. Limits: present is not reachable (a peer stays present
   * for PRESENT_STALENESS_MS after its last pong, through the carrier
   * hold, and while its media slot says connected), so a present peer
   * that went dark still holds an awaited broadcast for the timeout.
   * And `_presentPeers` has no blocked agent, so a blocked agent gets no
   * module push; it gets no pong from us either. Pings (`PresenceLoop._sendPings`) and the leave notice
   * (`_teardownNotifyPeers`) keep the full list: pings are how a peer
   * becomes present, and neither waits for its send.
   */
  private _moduleBroadcastTargets(): AgentPubKey[] {
    return get(this._presentPeers).map(a => decodeHashFromBase64(a));
  }

  private async _broadcastModuleState(envelope: ModuleStateEnvelope): Promise<void> {
    const agentsToNotify = this._moduleBroadcastTargets();
    if (agentsToNotify.length > 0) {
      try {
        await this.deps.bus.sendMessage(
          agentsToNotify,
          'ModuleState',
          JSON.stringify(envelope)
        );
      } catch (e) {
        console.error('Failed to send ModuleState signal:', e);
      }
    }
  }

  // ********************************************************************************************
  //
  //   H E L P E R   M E T H O D S
  //
  // ********************************************************************************************

  /** The pong's `profileHash` field, or no key at all without an own
   *  profile (`ProfileExchange.ownHash`). Spread into both pong-meta
   *  build sites. */
  /** Whether this device shares diagnostics with its peers: the one read
   *  of the switch (`readDiagnosticSharing`, `diagnostic-sharing.ts`),
   *  live, so a change in the lobby settings applies to the next pong,
   *  profile answer and log request. */
  diagnosticsShared(): boolean {
    return readDiagnosticSharing(this.deps.storage.local, this.deps.buildIdentity.host);
  }

  /** This device's build (`build-identity.ts`), shown in our own
   *  connection details. */
  get ownBuild(): BuildIdentity {
    return this.deps.buildIdentity;
  }

  /** A peer's build, from the profile it last answered with
   *  (`PeerProfileV1.build`); undefined when it does not share
   *  diagnostics, runs 0.17.6 or earlier, or has not answered yet. */
  peerBuildFor(peer: AgentPubKeyB64): BuildIdentity | undefined {
    return this.deps.peerProfiles?.get(peer)?.profile.build;
  }

  /** The pong's `appVersion`, left out while diagnostics are not shared.
   *  Kept in the pong for builds of 0.17.6 and earlier, which read the
   *  version from there only; newer builds read the profile's `build`. */
  private _pongAppVersion(): { appVersion?: string } {
    return this.diagnosticsShared() ? { appVersion: __APP_VERSION__ } : {};
  }

  private _pongProfileHash(): { profileHash?: number } {
    const h = this.profileExchange?.ownHash();
    return h === undefined ? {} : { profileHash: h };
  }

  /**
   * Send an immediate PongUi to every present peer. Used when connection
   * status changes to Connected so other peers see green rings right away.
   * Reached by `mediaLinks.updateConnectionStatus` through the
   * `sendImmediatePongToAll` binding.
   *
   * One send per peer, none awaited: a send the conductor holds must not
   * delay the pong to the next peer (2026-12-11 field log; before, the
   * loop awaited each send and went to every known agent, so one
   * unreachable agent delayed the pongs after it by
   * DIRECT_SIGNAL_SEND_TIMEOUT_MS). Present peers only: an agent that is
   * not in the call has no screen to update. Does not read
   * `_pongInFlight`: this pong carries a state change the open reply was
   * built before. Not bounded: each Connected transition hands the
   * conductor one pong per present peer, each open for at most the send
   * timeout.
   */
  private _sendImmediatePongToAll(): void {
    // `_presentPeers` holds neither ourselves nor a blocked agent.
    for (const agentB64 of get(this._presentPeers)) {
      this._sendImmediatePong(agentB64).catch(e => {
        this.logger.logCustomMessage(
          `Pong send failed (${agentB64.slice(0, 8)}): ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    }
  }

  /** One immediate pong. `async`, so a throw while the payload is built
   *  is a rejection the caller logs, not an exception in the transport's
   *  connected handler. */
  private async _sendImmediatePong(agentB64: AgentPubKeyB64): Promise<void> {
    const streamInfo = getStreamInfo(this._peerRecords.get(agentB64)?.videoStream);
    const metaData: PongMetaData<PongMetaDataV1> = {
      formatVersion: 1,
      data: {
        connectionStatuses: get(this._connectionStatuses),
        screenShareConnectionStatuses: this.screenShareStream
          ? get(this._screenShareConnectionStatuses)
          : undefined,
        knownAgents: get(this._knownAgents),
        peerLinks: this._buildPeerLinks(),
        ...this._pongAppVersion(),
        streamInfo,
        audio: get(this._openConnections)[agentB64]?.audio,
        moduleStates: Object.keys(get(this._myModuleStates)).length > 0
          ? get(this._myModuleStates)
          : undefined,
        moduleStatesAt: this.clock.now(),
        ...this._pongProfileHash(),
      },
    };
    await this.deps.bus.sendMessage(
      [decodeHashFromBase64(agentB64)],
      'PongUi',
      JSON.stringify(metaData),
    );
  }

  /**
   * Request diagnostic logs from a specific peer (or, with no argument,
   * every peer in this conversation). Delegates to `diagnosticsHub`
   * (store-decomposition round two, Task 3).
   */
  async requestDiagnosticLogs(pubKeyB64?: AgentPubKeyB64) {
    return this.diagnosticsHub.requestDiagnosticLogs(pubKeyB64);
  }

  /** Ask everyone for this room's logs over the last `spanMs`
   *  (`DiagnosticsHub.requestRoomLogs`). */
  async requestRoomLogs(spanMs: number): Promise<void> {
    return this.diagnosticsHub.requestRoomLogs(spanMs);
  }

  /**
   * Build a merged diagnostic log combining local and received remote
   * events for a peer. Delegates to `diagnosticsHub`.
   */
  exportMergedLogs(pubKeyB64: AgentPubKeyB64): object {
    return this.diagnosticsHub.exportMergedLogs(pubKeyB64);
  }

  /**
   * Build a merged diagnostic log combining local events with every
   * received remote snapshot. Delegates to `diagnosticsHub`.
   */
  exportMergedLogsAll(): object {
    return this.diagnosticsHub.exportMergedLogsAll();
  }

  /**
   * Bucket RTT, loss, and jitter into coarse human-scale bands. The goal
   * is log compression: every poll cycle the raw numbers wiggle, but the
   * bucket changes only when quality actually shifts category. RTT bands
   * are tuned for voice — >200ms is where duplex conversation starts to
   * feel laggy; >400ms is walkie-talkie territory. Loss bands match the
   * points where Opus concealment starts to be audible (1%) and where
   * most listeners will complain (3%). Jitter bands are tuned around the
   * voice jitter buffer (80 ms target) — anything past `rough` means the
   * buffer is being overrun and audio starts to glitch. The signals
   * carrier can hit `choppy`/`broken` under Holochain signal overload;
   * surfacing that as a bucket transition (rather than hiding it in the
   * `detail` text) makes it usable as a failover input.
   */
  private _qualityBucket(
    carrier: 'webrtc' | 'signals',
    rttMs: number | null,
    jitterMs: number | null,
    lossPercent: number | null,
  ): string {
    const rttBand =
      rttMs === null ? 'unknown'
      : rttMs <= 80 ? 'good'
      : rttMs <= 200 ? 'ok'
      : rttMs <= 400 ? 'poor'
      : 'bad';
    const lossBand =
      lossPercent === null ? 'unknown'
      : lossPercent < 1 ? 'clean'
      : lossPercent <= 3 ? 'mild'
      : 'lossy';
    const jitBand =
      jitterMs === null ? 'unknown'
      : jitterMs < 30 ? 'smooth'
      : jitterMs <= 100 ? 'rough'
      : jitterMs <= 500 ? 'choppy'
      : 'broken';
    return `${carrier}:${rttBand}:${lossBand}:${jitBand}`;
  }

  /**
   * Emit a QualityBucketChange event iff the (carrier, rtt-band, loss-band)
   * tuple for this peer has changed since the last emission. Called from
   * both the WebRTC stats poll and the pong handler — whichever carrier is
   * currently active drives the emission. Skip the initial transition from
   * `unknown`-only buckets to avoid a spurious event on first sample.
   */
  private _maybeEmitQualityChange(
    pubKeyB64: AgentPubKeyB64,
    carrier: 'webrtc' | 'signals',
    rttMs: number | null,
    jitterMs: number | null,
    lossPercent: number | null,
  ) {
    // WebRTC: the first stats poll after `connected` often returns RTT
    // before any inbound-rtp packets, leaving loss null for ~1 cycle.
    // That used to fire a spurious "webrtc:good:unknown" bucket one tick
    // before the real "webrtc:good:clean". Require a fully-defined sample
    // on the webrtc carrier — bucketing is cheap, we can wait a poll.
    // Signals: RTT comes from pong-echo every cycle, loss/jitter only
    // exist while voice is flowing. Don't gate signals on loss or we'd
    // never bucket idle/muted links. Just require any signal at all.
    if (carrier === 'webrtc' && (rttMs === null || lossPercent === null)) return;
    if (rttMs === null && lossPercent === null) return;
    const bucket = this._qualityBucket(carrier, rttMs, jitterMs, lossPercent);
    const last = this._peerRecords.get(pubKeyB64)?.qualityBucket;
    if (bucket === last) return;
    this._ensurePeerRecord(pubKeyB64).qualityBucket = bucket;
    const detail =
      `${bucket}` +
      (rttMs !== null ? ` rtt=${rttMs}ms` : '') +
      (jitterMs !== null ? ` jit=${jitterMs}ms` : '') +
      (lossPercent !== null ? ` loss=${lossPercent}%` : '');
    this.logger.logAgentEvent({
      agent: pubKeyB64,
      timestamp: this.clock.now(),
      event: 'QualityBucketChange',
      detail,
    });
  }

  /**
   * Log a single FSM transition as a structured event. Driven by the
   * FsmTransport's onTransition callback (which forwards every
   * PeerConnectionFSM._onTransition call). The detail string carries
   * `<from>-><to> trigger="..."` so log analysis can attribute
   * signaling re-entries to specific causes — notably the
   * "fresh peer for new remote connection" path that fires on glare-
   * induced renegotiation cycles. peerSessionId, when present, makes
   * it possible to count distinct peer-session generations within a
   * single connectionId.
   *
   * Self-transitions (fromState === toState) are still logged: the
   * FSM uses these to signal sub-state changes within a phase (e.g.
   * reconnecting → reconnecting on a full reconnect) and they're the
   * very events we need to see when diagnosing storm-like behaviour.
   */
  private _logFsmTransition(entry: import('@lightningrodlabs/webrtc-peer').FSMTransitionEntry): void {
    // Capture the reason a peer leaves a live webrtc call so the downgrade to
    // signals can name it (§6.6). The FSM logs the transition (onTransition)
    // before the corresponding state-change event reaches `_handleMediaClosed`,
    // so this is populated in time. Use the connected->X trigger (root cause:
    // disconnectFromPeerVideo / peer-left / transport-failure) rather than the
    // eventual close trigger, which is often a downstream "stale ICE" note.
    if (entry.fromState === 'connected' && entry.toState !== 'connected') {
      this._ensurePeerRecord(entry.remoteAgent).webrtcExitReason = entry.trigger;
    }
    // Include the underlying transport states so a transition's cause can be
    // read straight from the log (e.g. confirm ICE vs DTLS on a 'failed'
    // attribution) without correlating against separate ICE-state events. Only
    // real transitions carry a snapshot; same-state log entries omit it.
    const snap = entry.transportSnapshot;
    const transport = snap
      ? ` ice=${snap.ice} dtls=${snap.dtls} sig=${snap.signaling} gather=${snap.gathering} dc=${snap.dataChannel ?? 'none'}`
      : '';
    const detail =
      `${entry.fromState}->${entry.toState} trigger="${entry.trigger}"` +
      (entry.peerSessionId !== undefined ? ` peerSession=${entry.peerSessionId}` : '') +
      transport;
    this.logger.logAgentEvent({
      agent: entry.remoteAgent,
      timestamp: entry.timestamp,
      event: 'FsmTransition',
      connectionId: entry.connectionId,
      detail,
    });
  }

  /**
   * Scan every peer in the presence set for sustained audibility outages.
   * The condition is: our audioLinkFor(peer) has been in 'down' or
   * 'negotiating' for ≥30s AND at least one other peer's broadcast
   * peerLinks reports *they* are audible to that same peer (webrtc or
   * signals). That's the "a relay could fix this" signal — we skip
   * flagging outages where no relay opportunity exists (the peer is
   * actually unreachable from everyone, or we're the only observer).
   *
   * Called from pingAgents() every PING_INTERVAL (2s). The 30s threshold
   * means a Start event fires no sooner than ~3 poll cycles after the
   * link first goes bad. End fires on any transition back to an audible
   * state ('webrtc', 'signals', 'muted', 'blocked', 'absent').
   */
  private _checkAudibilityOutages(): void {
    const OUTAGE_THRESHOLD_MS = 30_000;
    const now = this.clock.now();
    const presence = this.globalPresenceSet();
    const others = get(this._othersConnectionStatuses);

    for (const peerB64 of presence) {
      if (peerB64 === this.myPubKeyB64) continue;

      const link = this.audioLinkFor(peerB64);
      const isOutage = link === 'down' || link === 'negotiating';
      const state = this._peerRecords.get(peerB64)?.outageState;

      if (isOutage) {
        if (!state) {
          this._ensurePeerRecord(peerB64).outageState = { startedAt: now, emitted: false };
          continue;
        }
        if (state.emitted) continue;
        if (now - state.startedAt < OUTAGE_THRESHOLD_MS) continue;

        // Relay opportunity: does any third peer report they can hear
        // this target right now?
        let relayVia: AgentPubKeyB64 | undefined;
        for (const [otherB64, entry] of Object.entries(others)) {
          if (otherB64 === this.myPubKeyB64 || otherB64 === peerB64) continue;
          const theirView = entry.peerLinks?.[peerB64];
          if (
            theirView &&
            (theirView.audioLink === 'webrtc' || theirView.audioLink === 'signals')
          ) {
            relayVia = otherB64;
            break;
          }
        }
        if (!relayVia) continue;

        state.emitted = true;
        const durationSec = Math.floor((now - state.startedAt) / 1000);
        this.logger.logAgentEvent({
          agent: peerB64,
          timestamp: now,
          event: 'AudibilityOutageStart',
          detail: `${link} ${durationSec}s; relay-via=${relayVia.slice(0, 8)}`,
        });
        // The auto-flip that used to fire here was deleted with
        // SimplePeer (Phase 3): there is no second WebRTC impl to flip
        // to. The outage event stands as the forensic record; recovery
        // belongs to the FSM (reconnect/ICE-restart) and, if it gives
        // up, the failed route's fall-back to signals.
      } else if (state) {
        if (state.emitted) {
          const durationSec = Math.floor((now - state.startedAt) / 1000);
          this.logger.logAgentEvent({
            agent: peerB64,
            timestamp: now,
            event: 'AudibilityOutageEnd',
            detail: `${durationSec}s; recovered via ${link}`,
          });
        }
        { const r = this._peerRecords.get(peerB64); if (r) r.outageState = undefined; }
      }
    }
  }

  // ********************************************************************************************
  //
  //   S I G N A L   H A N D L E R S
  //
  // ********************************************************************************************

  async handleSignal(signal: RoomSignal) {
    // Stamped on arrival, before the queue: when we last heard anything
    // from this peer (`heardFromAgoMs`).
    // Guarded: nothing ahead of the queue push may throw, or the signal
    // is lost (see the latch note below).
    try {
      if (signal.type === 'Message') {
        this._ensurePeerRecord(encodeHashToBase64(signal.from_agent)).lastHeardMs = this.clock.now();
      }
    } catch (_e) {
      // A stamp for send pacing only; the signal itself is what matters.
    }
    this._signalQueue.push(signal);
    if (this._processingSignal) return;

    // `_processingSignal` is a latch, not a flag: the early return at the top of
    // this method turns every incoming signal into push-and-return while it is
    // true. If it is ever left true the room goes permanently silent — pings,
    // pongs, presence, SDP and module data all arrive on this path — with no
    // error surfaced and no recovery short of a reload. Two guards prevent that:
    //
    //   `finally` — the latch is released even if the loop throws.
    //   per-signal `catch` — one bad signal drops itself, not the rest of the
    //     queue. Without it a throw would abandon every signal already queued
    //     behind the offender.
    //
    // Handlers are expected to reject malformed input themselves (see
    // `parseSignalPayload` in signal-payload.ts); this is the backstop for
    // whatever they miss.
    this._processingSignal = true;
    try {
      while (this._signalQueue.length > 0) {
        const nextSignal = this._signalQueue.shift()!;
        if (this.signalDelayMs > 0) {
          const delay = Math.floor(Math.random() * this.signalDelayMs);
          await new Promise<void>(resolve => this.clock.setTimeout(resolve, delay));
        }
        try {
          await this._processSignal(nextSignal);
        } catch (e) {
          const label =
            nextSignal.type === 'Message'
              ? `Message/${nextSignal.msg_type}`
              : nextSignal.type;
          this.logger.logCustomMessage(
            `Dropped signal (${label}): ${
              e instanceof Error ? e.message : String(e)
            }`
          );
          // The log line above is what ships in a merged forensic log, and it
          // is deliberately one line. But this catch also absorbs genuine
          // handler bugs, and a message without a stack makes those very hard
          // to locate. Keep the full error in devtools.
          console.error(`Dropped signal (${label}):`, e);
        }
      }
    } finally {
      this._processingSignal = false;
    }
  }

  private async _processSignal(signal: RoomSignal) {
    switch (signal.type) {
      case 'Message': {
        // Narrow the wire string to the declared union
        // (`wire-contract.ts:SIGNAL_MSG_TYPES`), then switch exhaustively:
        // a union member without a handler arm is a compile error, so a new
        // signal type cannot be added to the wire and silently dropped
        // here. An *unknown* string (a peer on a newer build) drops one
        // signal with a warn, never the session.
        const msgType = signal.msg_type;
        if (!isSignalMsgType(msgType)) {
          console.warn('Unknown msg_type:', msgType);
          break;
        }
        // The ONE inbound gate for a blocked peer: nothing they send is
        // handled, so no voice plays, no handshake is answered and a late
        // pong restarts no link. Their leave notice still counts, so the
        // roster stays true.
        if (
          msgType !== 'LeaveUi' &&
          get(this.blockedAgents).includes(encodeHashToBase64(signal.from_agent))
        ) {
          break;
        }
        switch (msgType) {
          case 'PingUi':
            await this.handlePingUi(signal);
            break;
          case 'PongUi':
            await this.handlePongUi(signal);
            break;
          case 'InitRequest':
            await this.mediaLinks.handleInitRequest(signal);
            break;
          case 'InitAccept':
            await this.mediaLinks.handleInitAccept(signal);
            break;
          case 'SdpData':
            // Retired wire flow (Phase 3): SdpData carried the SimplePeer
            // SDP exchange, and SimplePeer is deleted. Only ≤ v0.14.8
            // peers still emit it; drop explicitly, never silently.
            this.logger.logCustomMessage(
              `Dropped SdpData from ${
                encodeHashToBase64(signal.from_agent).slice(0, 8)
              }: retired wire flow (SimplePeer removed in Phase 3)`
            );
            break;
          case 'SdpFsm':
            this.mediaLinks.handleSdpFsm(signal);
            break;
          case 'SdpFsmScreen':
            this.screenShareLinks.handleSdpFsmScreen(signal);
            break;
          case 'LeaveUi':
            await this.handleLeaveUi(signal);
            break;
          case 'DiagnosticRequest':
            await this.diagnosticsHub.handleDiagnosticRequest(signal);
            break;
          case 'DiagnosticResponse':
            this.diagnosticsHub.handleDiagnosticResponse(signal);
            break;
          case 'ModuleState':
            this.handleModuleState(signal);
            break;
          case 'ModuleData':
            this.handleModuleData(signal);
            break;
          default: {
            const _exhaustive: never = msgType;
            void _exhaustive;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Peers we have a pong reply open to. `handlePingUi` does not wait for
   * its pong: the reply has no ordering dependency on what follows it,
   * and a send the conductor holds otherwise holds every signal behind it
   * in the serial queue (2026-12-09 field log: SDP, ICE candidates and
   * leaves waited up to 60 s behind one pong). One reply per peer at a
   * time, so a stalled conductor is not handed one pong per incoming
   * ping. `_sendImmediatePongToAll` is a second pong sender and does not
   * read this set. In-flight send state, not per-peer session state, so
   * it is not a `PeerRecord` field; each entry removes itself when its
   * send settles.
   */
  private _pongInFlight = new Set<AgentPubKeyB64>();

  /**
   * If we get a PingUI we respond with a PongUI containing metadata
   *
   * @param signal
   */
  async handlePingUi(signal: Extract<RoomSignal, { type: 'Message' }>) {
    const pubkeyB64 = encodeHashToBase64(signal.from_agent);
    // console.log(`Got PingUi from ${pubkeyB64}: `, signal);

    const streamInfo = getStreamInfo(this._peerRecords.get(pubkeyB64)?.videoStream);

    // Extract the sender's ping timestamp so we can echo it back for RTT.
    // Old peers send an empty payload — pingT0 stays undefined in that case.
    let pingT0: number | undefined;
    if (signal.payload && signal.payload.length > 0) {
      try {
        const parsed = JSON.parse(signal.payload);
        if (typeof parsed?.t0 === 'number') pingT0 = parsed.t0;
      } catch {}
    }

    // One pong in flight per peer, and the queue does not wait for it: see
    // `_pongInFlight`. A ping that finds the peer's pong still open is not
    // answered; the peer pings again one PING_INTERVAL later.
    if (pubkeyB64 !== this.myPubKeyB64 && !this._pongInFlight.has(pubkeyB64)) {
      const metaData: PongMetaData<PongMetaDataV1> = {
        formatVersion: 1,
        data: {
          connectionStatuses: get(this._connectionStatuses),
          screenShareConnectionStatuses: this.screenShareStream
            ? get(this._screenShareConnectionStatuses)
            : undefined,
          knownAgents: get(this._knownAgents),
          peerLinks: this._buildPeerLinks(),
          ...this._pongAppVersion(),
          streamInfo,
          audio: get(this._openConnections)[pubkeyB64]?.audio,
          pingT0,
          moduleStates: Object.keys(get(this._myModuleStates)).length > 0
            ? get(this._myModuleStates)
            : undefined,
          moduleStatesAt: this.clock.now(),
          ...this._pongProfileHash(),
        },
      };
      // Build the payload first: nothing that can throw runs between the
      // add and the promise whose `finally` removes the entry.
      const pongPayload = JSON.stringify(metaData);
      this._pongInFlight.add(pubkeyB64);
      let pongSend: Promise<void>;
      try {
        pongSend = this.deps.bus.sendMessage([signal.from_agent], 'PongUi', pongPayload);
      } catch (e) {
        pongSend = Promise.reject(e);
      }
      pongSend
        .catch(e => {
          this.logger.logCustomMessage(
            `Pong send failed (${pubkeyB64.slice(0, 8)}): ${e instanceof Error ? e.message : String(e)}`,
          );
        })
        .finally(() => {
          this._pongInFlight.delete(pubkeyB64);
        });
    }

    if (pubkeyB64 !== this.myPubKeyB64) {
      // If we have an active screen share, check whether we need to
      // initiate a screen share connection to this peer. This handles
      // the case where a peer re-joins and pings us — we can start the
      // screen share connection immediately rather than waiting for
      // the next Pong cycle.
      if (this.screenShareStream) {
        // Clean up stale outgoing connection if WebRTC state is dead. Same
        // predicate as the video path — see `stale-connection-policy.ts`.
        // Screen share is FSM-carried since Phase 3, so
        // `ownsTransportRecovery` (read from the transport, never
        // hardcoded — the deliberate design that let this port stand the
        // supervisor down without touching it) makes the decision
        // `transport-owns-recovery` in practice; the FSM's own `failed`
        // route is what clears a wedged slot.
        const outgoing = get(this._screenShareConnectionsOutgoing)[pubkeyB64];
        if (outgoing) {
          const iceState =
            this.screenShareOutTransport.getIceConnectionState(pubkeyB64);
          const decision = decideStaleConnectionCleanup({
            hasExistingConn: true,
            slotClaimsConnected: !!outgoing.connected,
            carrierOwnsRecovery:
              this.screenShareOutTransport.ownsTransportRecovery,
            iceState,
            disconnectedAt: this._peerRecords.get(pubkeyB64)?.screenShareIceDisconnectedAt,
            now: this.clock.now(),
            graceMs: ICE_DISCONNECTED_GRACE_MS,
          });
          if (decision.action === 'teardown') {
            this._applyStaleTeardown('screen-share-outgoing', pubkeyB64, iceState);
          }
        }
        // Re-joining peer pinged us while we're sharing: start the screen
        // connection immediately rather than waiting for the pong cycle.
        this.screenShareLinks.ensureOutgoingScreenShare(pubkeyB64);
      }
    }
  }

  /**
   * Handle a LeaveUi signal — the remote peer is leaving the room.
   * Immediately tear down all connections and pending state for this agent.
   */
  async handleLeaveUi(signal: Extract<RoomSignal, { type: 'Message' }>) {
    const pubkeyB64 = encodeHashToBase64(signal.from_agent);
    this.logger.logAgentEvent({
      agent: pubkeyB64,
      timestamp: this.clock.now(),
      event: 'PeerLeave',
    });
    // If we were mid-outage for this peer, close it out — the peer is
    // gone, not silently unreachable. Wouldn't fire via _checkAudibilityOutages
    // because peer drops from the presence set on next tick.
    const outage = this._peerRecords.get(pubkeyB64)?.outageState;
    if (outage?.emitted) {
      const durationSec = Math.floor((this.clock.now() - outage.startedAt) / 1000);
      this.logger.logAgentEvent({
        agent: pubkeyB64,
        timestamp: this.clock.now(),
        event: 'AudibilityOutageEnd',
        detail: `${durationSec}s; peer left`,
      });
    }
    { const r = this._peerRecords.get(pubkeyB64); if (r) r.outageState = undefined; }

    // Clear lastSeen so agent immediately drops from _activeAgents (pane
    // removal). Same observable as "never joined" — both surface as
    // `absent` from this observer's view.
    this._knownAgents.update(agents => {
      if (agents[pubkeyB64]) {
        agents[pubkeyB64] = { ...agents[pubkeyB64], lastSeen: undefined };
      }
      return agents;
    });

    // Destroy the peer's connections (media, then both screen-share
    // directions) and clear the per-peer maps — the `peer-leave` rows of
    // `closeCleanupPlan`. The map clears run whether or not a slot
    // exists (they always did on this path); the transport close runs
    // first when a slot exists, so a live connection gets the full
    // close-event cleanup via the synchronously emitted nested `closed`.
    for (const target of [
      'media',
      'screen-share-incoming',
      'screen-share-outgoing',
    ] as const) {
      const slot =
        target === 'media'
          ? get(this._openConnections)[pubkeyB64]
          : target === 'screen-share-incoming'
            ? get(this._screenShareConnectionsIncoming)[pubkeyB64]
            : get(this._screenShareConnectionsOutgoing)[pubkeyB64];
      const ctx: CloseCleanupContext = {
        target,
        via: 'peer-leave',
        outcome: slot ? 'live' : 'no-slot',
      };
      this._applyCloseCleanup(
        ctx,
        closeCleanupPlan(ctx),
        pubkeyB64,
        slot?.connectionId ?? '',
        'peer left',
      );
    }

    this._clearPeerModuleStates(pubkeyB64);

    // Fire event so UI updates (peer-leave = agent left the room, distinct from WebRTC disconnect)
    this.eventCallback({ type: 'peer-leave', pubKeyB64: pubkeyB64 });
  }

  /**
   * If we get a PongUI we do the following:
   *
   * - Update our stored metadata for this agent
   * - Send a video InitRequest if necessary
   * - Send a screen share InitRequest if necessary
   * - Check whether the stream that they see of us matches what we
   *   expect and if not, try to reconcile
   *
   * @param signal
   */
  async handlePongUi(signal: Extract<RoomSignal, { type: 'Message' }>) {
    const pubkeyB64 = encodeHashToBase64(signal.from_agent);
    const now = this.clock.now();
    // Pong timing is captured via agentPongMetadataLogs (with deduplication).
    // No need for a per-pong SimpleEvent entry — it just adds noise.
    // Update their connection statuses and the list of known agents
    let metaDataExt: PongMetaData<PongMetaDataV1> | undefined;
    const parsedMeta = parseSignalPayload<PongMetaData<PongMetaDataV1>>(
      signal.payload
    );
    if (!parsedMeta.ok) {
      console.warn(
        `Dropped PongUi meta from ${pubkeyB64.slice(0, 8)}: ${parsedMeta.error}`
      );
      return;
    }
    const metaData = parsedMeta.value;

    try {
      this.logger.logAgentPongMetaData(pubkeyB64, metaData.data);
      metaDataExt = metaData;
      this._applyPongStats(pubkeyB64, metaData);
      this.presenceLoop._applyPongRoster(pubkeyB64, metaData, now);
      this._applyPongModuleSweep(pubkeyB64, metaData);
    } catch (e) {
      // Not a parse failure — the payload is validated and returned on above.
      // This block spans the pong-meta logging/capture, RTT stats, presence
      // merge and module-state reconciliation, so the throw came from one
      // of those.
      console.warn(
        `Pong handling failed for ${pubkeyB64.slice(0, 8)} (post-parse):`,
        e
      );
    }

    await this.mediaLinks.drivePong(pubkeyB64, signal.from_agent, metaDataExt, now);
    this._drivePongScreenShare(pubkeyB64, now);
  }

  /**
   * The pong-echo RTT fold — plausibility bound, EWMA smoothing, and
   * the emit gate — is one pure decision (`foldSignalsRtt`,
   * carrier-stats-policy.ts, §9 item 4). This method only executes it.
   */
  private _applyPongStats(
    pubkeyB64: AgentPubKeyB64,
    metaData: PongMetaData<PongMetaDataV1>
  ): void {
    // The newest ping this peer echoed, whatever the fold decides below:
    // `signalsRttFor` reads it to show an unanswered ping's age.
    if (typeof metaData.data.pingT0 === 'number') {
      const record = this._ensurePeerRecord(pubkeyB64);
      record.lastPongEchoT0 = Math.max(record.lastPongEchoT0 ?? 0, metaData.data.pingT0);
    }
    const rttFold = foldSignalsRtt({
      pingT0:
        typeof metaData.data.pingT0 === 'number'
          ? metaData.data.pingT0
          : undefined,
      now: this.clock.now(),
      prevEwmaMs: this._peerRecords.get(pubkeyB64)?.signalsRttEwma,
      slot: get(this._openConnections)[pubkeyB64],
    });
    switch (rttFold.action) {
      case 'no-sample':
        // Peer on old code — their pong doesn't echo pingT0 yet.
        console.debug(
          `[stats] No pingT0 in pong from ${pubkeyB64.slice(0, 8)} — remote may be on older code`
        );
        break;
      case 'drop':
        break;
      case 'fold': {
        this._ensurePeerRecord(pubkeyB64).signalsRttEwma = rttFold.ewmaMs;
        const existing = this.signalsStats.get(pubkeyB64) ?? {
          rttMs: null, jitterMs: null, lossPercent: null,
        };
        existing.rttMs = rttFold.ewmaMs;
        this.signalsStats.set(pubkeyB64, existing);
        if (rttFold.emitQualityCheck) {
          this._maybeEmitQualityChange(
            pubkeyB64,
            'signals',
            existing.rttMs,
            existing.jitterMs,
            existing.lossPercent,
          );
        }
        break;
      }
      default: {
        const exhaustive: never = rttFold;
        void exhaustive;
      }
    }
  }

  /**
   * Reconcile module states from the pong (late-joiner catch-up and
   * lost-push healing). The per-module merge rule is
   * `decideModuleStateMerge` (module-state-policy.ts, Round 3
   * item 3) — the SAME rule the push path applies. The sweep stamp
   * is the sender's `moduleStatesAt` (or, for legacy pongs, the max
   * updatedAt across the pong's own entries), so an in-flight pong
   * serialized before a fresh push cannot delete the pushed module —
   * the ~2s module flicker this replaces.
   */
  private _applyPongModuleSweep(
    pubkeyB64: AgentPubKeyB64,
    metaData: PongMetaData<PongMetaDataV1>
  ): void {
    {
      const currentModules = get(this._peerModuleStates)[pubkeyB64] || {};
      const prevSnapshot = { ...currentModules };
      const incoming = metaData.data.moduleStates ?? {};
      const incomingStamps = Object.values(incoming).map(e => e.updatedAt);
      const sweepStamp =
        metaData.data.moduleStatesAt ??
        (incomingStamps.length ? Math.max(...incomingStamps) : undefined);
      const merged = { ...currentModules };
      let changed = false;
      const allIds = new Set([
        ...Object.keys(currentModules),
        ...Object.keys(incoming),
      ]);
      for (const moduleId of allIds) {
        const decision = decideModuleStateMerge({
          current: currentModules[moduleId] ?? null,
          incoming: incoming[moduleId] ?? null,
          source: 'pong-sweep',
          sweepStamp,
        });
        if (decision.action === 'set') {
          merged[moduleId] = decision.envelope;
          changed = true;
        } else if (decision.action === 'delete') {
          delete merged[moduleId];
          changed = true;
        }
      }
      if (changed) {
        this._peerModuleStates.update(all => ({ ...all, [pubkeyB64]: merged }));
        // Fire transition + payload-change callbacks for affected modules
        for (const moduleId of allIds) {
          const prevEnv = prevSnapshot[moduleId] || null;
          const nextEnv = merged[moduleId] || null;
          this._dispatchPeerModuleTransition(pubkeyB64, moduleId, prevEnv, nextEnv);
          this._dispatchPeerModulePayloadChange(pubkeyB64, moduleId, prevEnv, nextEnv);
        }
      }
    }
  }

  /**
   * Outgoing screen share stream
   *
   * If our screen share stream is active and there is no open outgoing
   * screen share connection yet with this agent and there is no pending
   * InitRequest from less than 5 seconds ago (and we therefore have to
   * assume that a remote signal got lost), send an InitRequest.
   *
   * Also clean up stale outgoing screen share connections where the
   * underlying WebRTC connection is no longer alive (e.g. peer left
   * without a clean close event reaching us).
   */
  private _drivePongScreenShare(pubkeyB64: AgentPubKeyB64, now: number): void {
    const outgoingScreenShare = get(this._screenShareConnectionsOutgoing)[pubkeyB64];
    if (outgoingScreenShare) {
      const iceState =
        this.screenShareOutTransport.getIceConnectionState(pubkeyB64);
      // Same predicate as the video path — see `stale-connection-policy.ts`.
      const decision = decideStaleConnectionCleanup({
        hasExistingConn: true,
        slotClaimsConnected: !!outgoingScreenShare.connected,
        carrierOwnsRecovery: this.screenShareOutTransport.ownsTransportRecovery,
        iceState,
        disconnectedAt: this._peerRecords.get(pubkeyB64)?.screenShareIceDisconnectedAt,
        now,
        graceMs: ICE_DISCONNECTED_GRACE_MS,
      });
      if (decision.action === 'teardown') {
        this._applyStaleTeardown('screen-share-outgoing', pubkeyB64, iceState);
      }
    }
    // The FSM screen path has no InitRequest cadence: ensureConnection is
    // idempotent per pong, the FSM owns retry/timeout, and a failed link
    // cleared its slot so this re-enters. Guards (are we sharing, slot
    // exists, peer capability) live inside.
    this.screenShareLinks.ensureOutgoingScreenShare(pubkeyB64);
  }
}
