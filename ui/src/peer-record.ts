/**
 * PeerRecord — the ONE per-peer state record (store-decomposition round
 * one; docs/superpowers/specs/2026-09-02-peer-record-consolidation-design.md).
 * Fields are grouped by lifecycle class; `resetPeerRecord` (Task 4) is
 * the one authority for what survives which teardown.
 *
 * INVARIANT: record existence is never a liveness predicate. Presence
 * and membership have their own authorities (`_presentPeers`,
 * `_activeAgents`, `_knownAgents`); nothing may iterate `_peerRecords`
 * or test row existence to answer "who is here". A row may outlive the
 * peer (the leave reset keeps `connectionEpoch` — monotonic for the
 * session, see docs/WEBRTC_RECONNECT_IDENTITY.md).
 */
import type { PendingInit } from './types';
import type { ConnectionPhase } from './transport/types';
import type { LiveSubscription, LiveSubscriptionStats } from './host/live-media';
import type { LiveRxState } from './live-endpoint';

export type PeerRecord = {
  // — media-session bookkeeping: reset on media close
  /**
   * Timestamp at which a video peer's iceConnectionState most recently
   * entered 'disconnected', for the grace-period recovery window in
   * stale cleanup. Maintained by `_handleMediaIceDiagnostic` from the
   * transport's `ice-diagnostic` events; the invariant is that this is
   * set iff the connection's iceConnectionState is currently
   * 'disconnected'. Cleared on entry to any other ICE state, on
   * close-cleanup, and on the supersede paths.
   */
  iceDisconnectedAt?: number;
  /** Last bytesReceived value per track kind, for dead-track detection via getStats(). */
  lastBytesReceived?: { audio: number; video: number };
  /** Consecutive health-check cycles where bytesReceived did not increase. */
  staleCycles?: { audio: number; video: number };
  /** Consecutive reconciliation attempts, for exponential backoff of the cooldown. */
  reconcileAttemptCount?: number;
  /**
   * Refresh requests sent on the current connection without inbound
   * bytes resuming. Input to `decideTrackRefresh`'s escalation arm.
   * Zeroed when bytes resume; wiped on media close.
   */
  refreshRequestsSent?: number;
  /**
   * The previous poll's inbound packet counters, so the tile's loss is
   * measured between two polls (`windowLossPercent`,
   * track-health-policy.ts). Display only; wiped on media close, since
   * a new connection's counters start again.
   */
  lastLossCounters?: { received: number; lost: number };
  /**
   * Last-emitted quality bucket, e.g. `"webrtc:ok:clean"`. Dedupes so
   * QualityBucketChange events only fire when the bucket actually
   * changes rather than every poll cycle.
   */
  qualityBucket?: string;
  /**
   * Most recent reason this peer left the `connected` webrtc phase,
   * captured from the FSM transition that took it out of `connected`
   * (e.g. "reconnect-button", "carrier-mode-signals", "peer left",
   * "transport failure: dtls-failed"). Read by `_handleMediaClosed` to annotate the
   * `CarrierSwitch fsm->signals` downgrade with *why* webrtc was
   * abandoned (§6.6).
   */
  webrtcExitReason?: string;
  videoStream?: MediaStream;
  pendingInits?: PendingInit[];
  /** clock.setTimeout handle for the SDP backstop. Disarmed when its
   *  attempt finishes (`decideBackstopOnPhase` → disarm), re-armed on the
   *  attempt's phase changes, and by `disconnect()`. */
  sdpTimeoutTimer?: number;
  /**
   * The attempt the SDP backstop is armed for, and its forensics: when
   * the attempt was accepted, its last phase change, and how often a
   * phase change re-armed the timer. Written by `MediaLinks`'s backstop
   * methods only; logged once per attempt as `SdpBackstop` (fired or
   * disarm) and then cleared. Not owned by any reset arm, like the timer.
   */
  sdpBackstop?: {
    connectionId: string;
    armedAt: number;
    lastPhaseAt: number;
    lastPhase: ConnectionPhase | 'init-accept';
    rearms: number;
    /** The window, computed ONCE at InitAccept from the same RTT the
     *  FSM's own per-attempt timeout was computed from, and reused on
     *  every re-arm: recomputing it could shrink it below the timeout the
     *  FSM still runs on (review I1). */
    windowMs: number;
  };
  /**
   * WebRTC AnalyserNode for reading this peer's incoming audio level.
   * Created when a peer stream arrives, removed on disconnect. The
   * audio-level-meter element polls it at 10fps.
   */
  analyser?: { node: AnalyserNode; buffer: Uint8Array };
  /**
   * Audibility-outage tracking. When our audioLink to this peer has been
   * 'down' or 'negotiating' for ≥ OUTAGE_THRESHOLD_MS, *and* some third
   * peer reports being audible to that target, we emit an
   * AudibilityOutageStart event. The `emitted` flag guards against
   * multiple Starts per outage and tells the End side whether to fire on
   * recovery. Populated / drained by `_checkAudibilityOutages` on the 2s
   * ping tick. Managed solely by the outage sweep — no reset arm
   * touches it.
   */
  outageState?: { startedAt: number; emitted: boolean };
  // — live session (the iroh-live carrier): reset on the live close rows
  /** The subscription handle. Live session. */
  liveSub?: LiveSubscription;
  /** The endpoint the handle reads. */
  liveSubEndpointId?: string;
  /** Our receive half, and what we report to the peer. `connected` only
   *  once the handle is connected AND an audio block arrived on it
   *  (`decideLiveRx`, live-link-policy.ts). */
  liveRx?: LiveRxState;
  /** The handle's own last state was `connected`. Live session. */
  liveHandleConnected?: boolean;
  /** Store clock, when the handle was opened. The frozen rule measures a
   *  `connecting` half from here (`decideLiveFrozen`). Live session. NOT
   *  liveness. */
  liveSubscribedAtMs?: number;
  /** The peer's last report about us. A close survivor, wiped on leave. */
  livePeerRx?: LiveRxState;
  /** Store clock, last audio block. */
  liveLastAudioMs?: number;
  /** Store clock, last video frame. */
  liveLastVideoMs?: number;
  /** Store clock, when `liveRx` last became `connected`. The frozen-link
   *  rule measures a link that never delivered from here, so it is written
   *  with `liveRx`. Live session: wiped by every live arm, kept by
   *  `media-leave-residue`. NOT liveness. */
  liveConnectedSinceMs?: number;
  /** Frozen-link polls in a row. Live session. */
  liveStaleCycles: number;
  liveStats?: LiveSubscriptionStats;
  /** Which media carrier we last tried. A close survivor, wiped on leave. */
  mediaAttempt?: 'webrtc' | 'live' | 'none';
  /** Which media carriers ended for this peer. A close survivor, wiped on leave. */
  mediaEnded: { webrtc: boolean; live: boolean };
  // — screen-share session: reset on the screen-share close rows
  screenShareStream?: MediaStream; // incoming
  /**
   * As `iceDisconnectedAt`, but for outgoing screen-share peers. Kept
   * separate because a single agent can have both a video connection and
   * an outgoing screen-share connection in flight with independent ICE
   * states; one going 'disconnected' must not affect the other's grace.
   */
  screenShareIceDisconnectedAt?: number; // outgoing
  // — close survivors: reset only on peer-leave
  /**
   * Tile-copy pacing stamps (spec 2026-09-30 peer-tile state, decision
   * 5): when this peer's audio last stopped flowing (`audioLinkFor` in
   * negotiating/down), and when their camera was on with no frames
   * arriving. Stamped/cleared every presence tick by
   * `decideSilenceStamps` (`peer-tile-policy.ts`) through
   * `StreamsStore._stampTileSilence`. Close survivors: a reconnect
   * attempt must not reset the "how long has nothing flowed" clock —
   * that is what escalates the copy to "try Reconnect". NEVER a liveness
   * predicate; they pace user-facing copy only.
   */
  audioSilentSince?: number;
  videoSilentSince?: number;
  /**
   * Timestamp of the last connection close/error for this peer, used to
   * log the retry gap when a new InitRequest is created.
   */
  lastDisconnectTime?: number;
  /**
   * Last time reconcileVideoStreamState was triggered for this peer, to
   * avoid firing more than once per 30s interval.
   */
  lastReconcileTime?: number;
  /**
   * Rolling EWMA of signals-carrier RTT for this peer. Smooths out noise
   * from jitter on individual ping/pong round trips.
   */
  signalsRttEwma?: number;
  /**
   * The `t0` of the newest ping this peer echoed in a pong. Input to
   * `pendingPingAgeMs` (carrier-stats-policy.ts): display and logging
   * only. Reset on peer-leave, with the average it qualifies.
   */
  lastPongEchoT0?: number;
  /**
   * Store-clock time anything last arrived from this peer on the signals
   * carrier (any `Message`). Input to the voice send window's silence
   * rule and to the cadence's silence rule: send pacing, NOT presence
   * (`computePresentPeers` has its own stamps). Reset on peer-leave.
   */
  lastHeardMs?: number;
  /**
   * How many times the dead-track escalation closed this peer's media
   * link since the peer last left. Doubles the next connection's refresh
   * budget (`deadTrackRefreshBudget`). A close survivor by necessity:
   * it must outlive the close it triggers. Reset on peer-leave only.
   */
  deadTrackEscalations?: number;
  // — session survivors: never reset
  /**
   * Store-clock time we last answered this peer's profile ask
   * (`ProfileExchange`, `profile-exchange.ts`). Input to
   * `decideProfileAnswer`: one answer per peer per `PING_INTERVAL`,
   * bounding what one peer can make us send. NOT liveness. A session
   * survivor: no arm wipes it, because a leave is the peer's own message
   * and must not reset a limit on that peer (final review I1, 2026-12-08).
   */
  profileSentAt?: number;
  /**
   * Store-clock time we last asked this peer for its profile
   * (`ProfileExchange.onPong`). Input to `decideProfileAsk`: one ask per
   * peer per `PING_INTERVAL`, bounding what one peer can make us send.
   * NOT liveness. A session survivor: no arm wipes it (see
   * `profileSentAt`).
   */
  profileAskedAt?: number;
  /**
   * Store-clock time we last stored a profile this peer sent
   * (`ProfileExchange.onData`). Input to `decideProfileStore`: one
   * accepted write per peer per `PING_INTERVAL`, bounding what one peer
   * can make us write. NOT liveness. A session survivor: no arm wipes it
   * (see `profileSentAt`).
   */
  profileStoredAt?: number;
  /**
   * Monotonic per-peer connection generation ("epoch"). Allocated by the
   * initiator on each new connection attempt and passed into the FSM
   * transport, which stamps it on outgoing signals and uses it for
   * cross-attempt "newest-wins" ordering. Because it lives on the store
   * (which outlives any FSM), it does NOT reset when an FSM is torn down
   * and recreated — unlike the FSM's own `peerSessionId`, which resets to
   * 0 per instance and so cannot order signals across a reconnect. Never
   * reset for the session (a rejoining peer gets a strictly higher epoch,
   * so in-flight stale signals stay older). See
   * docs/WEBRTC_RECONNECT_IDENTITY.md.
   */
  connectionEpoch: number;
};

export function initialPeerRecord(): PeerRecord {
  return { connectionEpoch: 0, liveStaleCycles: 0, mediaEnded: { webrtc: false, live: false } };
}

export type PeerRecordResetArm =
  | 'media-close-full'
  | 'media-stale-residue'
  | 'media-leave-residue'
  | 'screen-out-close'
  | 'screen-in-close'
  | 'live-close'
  | 'live-fail'
  | 'live-leave';

/** The live session fields every live arm clears (not `liveRx`). */
function clearLiveSession(r: PeerRecord): PeerRecord {
  return {
    ...r,
    liveSub: undefined, liveSubEndpointId: undefined,
    liveHandleConnected: undefined, liveSubscribedAtMs: undefined,
    liveLastAudioMs: undefined, liveLastVideoMs: undefined,
    liveConnectedSinceMs: undefined,
    liveStaleCycles: 0, liveStats: undefined,
  };
}

/**
 * The ONE authority for which PeerRecord fields survive which teardown.
 * Arms mirror closeCleanupPlan's distinct per-peer clear signatures
 * (strict fidelity to the pre-fold table — see
 * docs/superpowers/specs/2026-09-02-peer-record-consolidation-design.md,
 * "Lifecycle: resetPeerRecord and the closeCleanupPlan collapse"). Field
 * groups and arm × field expectations are pinned in
 * `__tests__/peer-record.test.ts`. `sdpTimeoutTimer` and `outageState`
 * are never arm-owned: the timer is executor-disarmed, the outage state
 * sweep-owned.
 */
export function resetPeerRecord(r: PeerRecord, arm: PeerRecordResetArm): PeerRecord {
  switch (arm) {
    case 'media-close-full':
      return {
        ...r,
        iceDisconnectedAt: undefined, lastBytesReceived: undefined,
        staleCycles: undefined, reconcileAttemptCount: undefined,
        refreshRequestsSent: undefined, lastLossCounters: undefined,
        qualityBucket: undefined, webrtcExitReason: undefined,
        videoStream: undefined, pendingInits: undefined, analyser: undefined,
      };
    case 'media-stale-residue':
      return { ...r, videoStream: undefined, pendingInits: undefined };
    case 'media-leave-residue':
      return {
        ...r, videoStream: undefined, pendingInits: undefined,
        qualityBucket: undefined, lastDisconnectTime: undefined,
        lastReconcileTime: undefined, signalsRttEwma: undefined,
        lastPongEchoT0: undefined,
        lastHeardMs: undefined,
        audioSilentSince: undefined, videoSilentSince: undefined,
        deadTrackEscalations: undefined,
        liveRx: undefined, livePeerRx: undefined, mediaAttempt: undefined,
        mediaEnded: { webrtc: false, live: false },
      };
    case 'screen-out-close':
      return { ...r, screenShareIceDisconnectedAt: undefined };
    case 'screen-in-close':
      return { ...r, screenShareStream: undefined };
    case 'live-close':
      return { ...clearLiveSession(r), liveRx: undefined };
    case 'live-fail':
      return { ...clearLiveSession(r), liveRx: 'failed' };
    case 'live-leave':
      // Everything live-close and media-leave-residue clear, so a leave
      // that runs both targets ends in the same record either way.
      return resetPeerRecord(
        { ...clearLiveSession(r), liveRx: undefined },
        'media-leave-residue',
      );
    default: {
      const exhaustive: never = arm;
      return exhaustive;
    }
  }
}

/**
 * Prune expired pending-init entries (PENDING_HANDSHAKE_TTL_MS sweep).
 * Returns undefined when none survive — the field-level equivalent of
 * the pre-fold pruneExpiredPending dropping empty rows.
 */
export function prunePendingInits(
  entries: PendingInit[],
  now: number,
  ttlMs: number,
): PendingInit[] | undefined {
  const remaining = entries.filter(e => now - e.t0 <= ttlMs);
  return remaining.length > 0 ? remaining : undefined;
}
