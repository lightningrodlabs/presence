/**
 * Phase 2b — pure decision logic for the WebRTC track-health poll.
 *
 * Every 2s, `TrackHealthMonitor.checkTrackHealth` (`ui/src/track-health.ts`)
 * polls `pc.getStats()` for each connected peer and answers two questions:
 *
 *   1. What are the display stats for this link (RTT, jitter, loss)?
 *   2. Are the tracks we expect to be flowing actually flowing — and if
 *      they have been frozen long enough, should we ask the peer to
 *      re-send them?
 *
 * Both answers were computed inline; roughly 100 of the method's 144 lines
 * touched no `this` and are moved here verbatim so they can be table tested
 * without a `StreamsStore` or `TrackHealthMonitor` instance. `TrackHealthMonitor`
 * (store-decomposition round two, Task 4) keeps the I/O: getStats, the peer-
 * record writes, and the request-track-refresh send.
 *
 * Constrains `ui/src/track-health.ts:TrackHealthMonitor.checkTrackHealth`.
 */
import type { ConnectionPhase } from './types';
import { peerCameraMayBeOn } from '../peer-tile-policy';

/**
 * The subset of an RTCStats report this policy reads. Reports are produced
 * by the browser and vary by type; every field is optional and unknown
 * report types are skipped.
 */
export type RtcStatsReportLike = {
  type?: string;
  /** Some browsers report `kind`, older ones `mediaType`. */
  kind?: string;
  mediaType?: string;
  bytesReceived?: number;
  /** outbound-rtp: our sender's counter. Forensics only (spec Part 2). */
  bytesSent?: number;
  /** Seconds, per spec. */
  jitter?: number;
  packetsReceived?: number;
  packetsLost?: number;
  /** remote-inbound-rtp: seconds. */
  roundTripTime?: number;
  /** candidate-pair fields. */
  state?: string;
  currentRoundTripTime?: number;
};

export type RtcStatsSummary = {
  /** inbound-rtp bytesReceived per kind; 0 when the kind is absent. */
  audioBytes: number;
  videoBytes: number;
  /** outbound-rtp bytesSent per kind; 0 when the kind is absent. Read by
   *  the request-track-refresh receipt log only, never by a decision. */
  audioBytesSent: number;
  videoBytesSent: number;
  /**
   * RTT in whole ms. remote-inbound-rtp (our outgoing direction) is
   * preferred; candidate-pair (ICE-level) is the fallback. Null when
   * neither reported.
   */
  rttMs: number | null;
  /**
   * Jitter in ms, 0.1 precision. Audio preferred when both kinds have
   * packet counts (more time-sensitive); video otherwise; null when
   * neither kind has seen a packet.
   */
  jitterMs: number | null;
  /** Loss percent since the connection began, 0.1 precision, same
   *  kind-preference as jitter. For display use `windowLossPercent`
   *  over `lossCounters`: this figure dilutes a recent burst. */
  lossPercent: number | null;
  /** The cumulative counters behind `lossPercent`; null when neither
   *  kind has seen a packet. */
  lossCounters: LossCounters | null;
};

/** inbound-rtp packetsReceived / packetsLost, cumulative. */
export type LossCounters = { received: number; lost: number };

/**
 * Loss percent (0.1 precision) between two polls, so the tile shows what
 * the link does now, as the signals figure does (a 1 s window), and not
 * the average since the call began. The first poll, and a poll whose
 * counters went back (a new connection), use that poll's totals. Null
 * when the window carried no packets.
 */
export function windowLossPercent(
  prev: LossCounters | undefined,
  cur: LossCounters,
): number | null {
  const fresh = prev === undefined || cur.received < prev.received;
  const received = fresh ? cur.received : cur.received - prev.received;
  const lost = Math.max(0, fresh ? cur.lost : cur.lost - prev.lost);
  const total = received + lost;
  return total > 0 ? Math.round((lost / total) * 1000) / 10 : null;
}

export function summarizeRtcStats(reports: RtcStatsReportLike[]): RtcStatsSummary {
  let audioBytes = 0;
  let videoBytes = 0;
  let audioBytesSent = 0;
  let videoBytesSent = 0;
  let audioJitter: number | null = null;
  let audioPacketsReceived = 0;
  let audioPacketsLost = 0;
  let videoJitter: number | null = null;
  let videoPacketsReceived = 0;
  let videoPacketsLost = 0;
  let rttMs: number | null = null;
  let candPairRttMs: number | null = null;

  for (const report of reports) {
    if (report.type === 'inbound-rtp') {
      const kind = report.kind || report.mediaType;
      if (kind === 'audio') {
        audioBytes = report.bytesReceived || 0;
        if (typeof report.jitter === 'number') audioJitter = report.jitter;
        audioPacketsReceived = report.packetsReceived || 0;
        audioPacketsLost = report.packetsLost || 0;
      } else if (kind === 'video') {
        videoBytes = report.bytesReceived || 0;
        if (typeof report.jitter === 'number') videoJitter = report.jitter;
        videoPacketsReceived = report.packetsReceived || 0;
        videoPacketsLost = report.packetsLost || 0;
      }
    }
    if (report.type === 'outbound-rtp') {
      const kind = report.kind || report.mediaType;
      if (kind === 'audio') {
        audioBytesSent = report.bytesSent || 0;
      } else if (kind === 'video') {
        videoBytesSent = report.bytesSent || 0;
      }
    }
    if (
      report.type === 'remote-inbound-rtp' &&
      typeof report.roundTripTime === 'number'
    ) {
      rttMs = Math.round(report.roundTripTime * 1000);
    }
    if (
      report.type === 'candidate-pair' &&
      report.state === 'succeeded' &&
      typeof report.currentRoundTripTime === 'number'
    ) {
      candPairRttMs = Math.round(report.currentRoundTripTime * 1000);
    }
  }

  if (rttMs === null) rttMs = candPairRttMs;

  const hasAudio = audioPacketsReceived + audioPacketsLost > 0;
  const hasVideo = videoPacketsReceived + videoPacketsLost > 0;
  const jitter = hasAudio ? audioJitter : hasVideo ? videoJitter : null;
  const pktsRecv = hasAudio
    ? audioPacketsReceived
    : hasVideo
      ? videoPacketsReceived
      : 0;
  const pktsLost = hasAudio ? audioPacketsLost : hasVideo ? videoPacketsLost : 0;
  const totalPackets = pktsRecv + pktsLost;

  const jitterMs = jitter !== null ? Math.round(jitter * 1000 * 10) / 10 : null;
  const lossPercent =
    totalPackets > 0 ? Math.round((pktsLost / totalPackets) * 1000) / 10 : null;

  const lossCounters: LossCounters | null =
    hasAudio || hasVideo ? { received: pktsRecv, lost: pktsLost } : null;

  return { audioBytes, videoBytes, audioBytesSent, videoBytesSent, rttMs, jitterMs, lossPercent, lossCounters };
}

export type StaleCycleCounts = { audio: number; video: number };

/**
 * Consecutive poll cycles a track's byte counter may sit frozen before we
 * ask the peer to re-send. At the 2s poll interval this is 4+ seconds.
 * Serves the media-flowing predicate; the counters it thresholds are
 * advanced once per `TrackHealthMonitor.checkTrackHealth` poll.
 */
export const STALE_CYCLES_REFRESH_THRESHOLD = 2;

/**
 * Refresh requests a connection may spend on a frozen track before the
 * receiver escalates to a close + re-establish. Serves the media-flowing
 * predicate on the track-health poll's clock (`PING_INTERVAL`): with
 * STALE_CYCLES_REFRESH_THRESHOLD = 2 and a 2s poll, requests go out at
 * t≈4/8/12s and escalation fires at t≈16s. NOT a liveness constant.
 * 2026-09-24 incident: 18 dead-track cycles over 70s with no exit.
 */
export const DEAD_TRACK_REFRESH_BUDGET = 3;

/**
 * Cap on the doubling of the budget across successive escalations to
 * the same peer (3, 6, 12, 24, 24, …). Bounds a pathological loop where
 * the fresh connection is also dead, without ever giving up.
 * Serves the media-flowing predicate on the track-health poll's clock
 * (`PING_INTERVAL`); NOT a liveness constant.
 */
export const DEAD_TRACK_ESCALATION_BACKOFF_CAP = 3;

/** The refresh budget for a connection, given how many times this peer
 *  has already been escalated since it last left. */
export function deadTrackRefreshBudget(priorEscalations: number): number {
  const exp = Math.max(0, Math.min(priorEscalations, DEAD_TRACK_ESCALATION_BACKOFF_CAP));
  return DEAD_TRACK_REFRESH_BUDGET << exp;
}

export type TrackRefreshInputs = {
  /** Whether the slot expects this kind to be flowing (`conn.video` / `conn.audio`). */
  videoExpected: boolean;
  audioExpected: boolean;
  /** This cycle's inbound byte counters, from `summarizeRtcStats`. */
  audioBytes: number;
  videoBytes: number;
  /** Last cycle's byte counters. */
  lastBytes: StaleCycleCounts;
  /** Consecutive-frozen counts carried over from last cycle. */
  staleCycles: StaleCycleCounts;
  staleThresholdCycles: number;
  /** Refresh requests already sent on this connection without bytes
   *  resuming (the peer record's `refreshRequestsSent`). */
  refreshRequestsSent: number;
  /** Requests allowed before escalation: `deadTrackRefreshBudget(...)`. */
  refreshBudget: number;
  /**
   * The media transport's phase for this peer (`PeerTransport.getPhase`).
   * A slot stays `connected: true` through `reconnecting`/`disconnected`
   * (the transport-owns-recovery route in media-event-policy.ts) and the
   * FSM owns that recovery, so this decision HOLDS — no request, no
   * escalation, counters and budget frozen — until the phase is
   * `connected` again. Escalation then resumes on the held counters.
   */
  transportPhase: ConnectionPhase;
  /**
   * Whether the peer's media ICE state is currently `disconnected`
   * (`PeerRecord.iceDisconnectedAt !== undefined`, maintained by
   * `MediaLinks._handleMediaIceDiagnostic`). The FSM's ICE-disconnected
   * grace runs INSIDE phase `connected` (it logs `connected->connected
   * trigger="ICE: disconnected"` before any move to `reconnecting`), so
   * the phase alone does not see it. Held like a non-`connected` phase:
   * that window is the FSM's recovery, not ours.
   */
  iceDisconnected: boolean;
  /**
   * The peer's broadcast `cameraOn` (`ConversationPayload.cameraOn`);
   * undefined = unknown. When the peer said its camera is off, video is
   * not expected whatever `videoExpected` says, and the video counter is
   * cleared. `videoExpected` is the slot's `video` flag, which only the
   * legacy `video-off` data-channel action cleared, and no build since
   * v0.16.3 sends it; the camera-off keepalive canvas sends no frames.
   * 2026-11-30 field export: a camera-off escalated a healthy link.
   */
  peerCameraOn: boolean | undefined;
};

export type TrackRefreshDecision =
  | {
      action: 'request-refresh';
      nextStale: StaleCycleCounts;
      reason: 'stale-cycles-exceeded';
    }
  | {
      /** The budget is spent: close the connection and let the pong
       *  drive re-establish it. */
      action: 'escalate';
      nextStale: StaleCycleCounts;
      reason: 'refresh-budget-exhausted';
    }
  | {
      action: 'none';
      nextStale: StaleCycleCounts;
      reason: 'flowing' | 'transport-recovering';
      /** True when both counters are zero (bytes resumed on every
       *  expected kind): the caller zeroes `refreshRequestsSent`. */
      resetRefreshBudget: boolean;
    };

/**
 * Advance the per-kind frozen-counters and decide whether to request a
 * track refresh.
 *
 * A kind's counter only moves while the slot expects it *and* bytes have
 * ever arrived (`bytes > 0`) — a track that never started is the
 * establishment path's problem, not a dead track. The threshold check
 * reads the advanced counters unconditionally, so a counter that crossed
 * the threshold in an earlier cycle still fires even if its kind stopped
 * being expected this cycle — exactly what the inline code did. The one
 * exception is a peer camera declared off, below: that clears the video
 * counter before the check.
 *
 * The caller resets the counters to zero only after the refresh request
 * was actually sent; a send failure keeps them, so the next cycle retries.
 * The caller increments `refreshRequestsSent` on every attempt, sent or
 * not (the budget counts attempts, by declaration).
 * `escalate` replaces `request-refresh` once that count reaches
 * `refreshBudget`; a `none` with `resetRefreshBudget` zeroes it.
 *
 * A peer that said its camera is off (`peerCameraOn === false`) expects
 * no video: its video counter is cleared, so it cannot fire, and a later
 * camera-on starts from zero.
 *
 * While `transportPhase` is not `connected`, or `iceDisconnected` is set
 * (the FSM's ICE-disconnected grace runs inside phase `connected`), the
 * decision holds (`none`/`transport-recovering`, counters frozen, budget
 * not reset): the FSM owns that recovery window.
 */
export function decideTrackRefresh(input: TrackRefreshInputs): TrackRefreshDecision {
  if (input.transportPhase !== 'connected' || input.iceDisconnected) {
    return {
      action: 'none',
      nextStale: { ...input.staleCycles },
      reason: 'transport-recovering',
      resetRefreshBudget: false,
    };
  }
  const nextStale: StaleCycleCounts = { ...input.staleCycles };

  const cameraMayBeOn = peerCameraMayBeOn(input.peerCameraOn);
  if (!cameraMayBeOn) nextStale.video = 0;

  if (input.videoExpected && cameraMayBeOn && input.videoBytes > 0) {
    if (input.videoBytes === input.lastBytes.video) {
      nextStale.video++;
    } else {
      nextStale.video = 0;
    }
  }

  if (input.audioExpected && input.audioBytes > 0) {
    if (input.audioBytes === input.lastBytes.audio) {
      nextStale.audio++;
    } else {
      nextStale.audio = 0;
    }
  }

  const crossed =
    nextStale.video >= input.staleThresholdCycles ||
    nextStale.audio >= input.staleThresholdCycles;
  if (crossed) {
    if (input.refreshRequestsSent >= input.refreshBudget) {
      return { action: 'escalate', nextStale, reason: 'refresh-budget-exhausted' };
    }
    return { action: 'request-refresh', nextStale, reason: 'stale-cycles-exceeded' };
  }
  return {
    action: 'none',
    nextStale,
    reason: 'flowing',
    resetRefreshBudget: nextStale.audio === 0 && nextStale.video === 0,
  };
}

/** Report fields `decideRelayed` reads: candidate-pair, candidate and transport reports. */
export type RelayStatsReportLike = {
  id?: string;
  type?: string;
  state?: string;
  nominated?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
  selectedCandidatePairId?: string;
};

export type RelayDecision =
  | {
      relayed: boolean;
      local: string | undefined;
      remote: string | undefined;
      /**
       * Every local candidate the stats report is a relay: this connection
       * was built with ICE transport policy `relay` (force TURN), which
       * gathers relay candidates only. Read from the link itself, so it
       * describes how THIS connection was built, not the current setting.
       */
      forced: boolean;
      basis: 'transport-selected' | 'nominated';
    }
  | { relayed: null; basis: 'no-selected-pair' };

/**
 * The link's selected ICE pair: the one the `transport` report names,
 * whatever its state, or else the nominated succeeded pair. Null when
 * neither exists. Read by `decideRelayed` and the connect-time forensic
 * log in `media-links.ts`.
 */
export function selectedCandidatePair<R extends RelayStatsReportLike>(
  reports: ReadonlyArray<R>,
): { pair: R; basis: 'transport-selected' | 'nominated'; byId: Map<string, R> } | null {
  const byId = new Map<string, R>();
  for (const r of reports) if (r.id) byId.set(r.id, r);
  for (const r of reports) {
    if (r.type === 'transport' && r.selectedCandidatePairId) {
      const pair = byId.get(r.selectedCandidatePairId);
      if (pair) return { pair, basis: 'transport-selected', byId };
    }
  }
  const pair = reports.find(
    r => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded',
  );
  return pair ? { pair, basis: 'nominated', byId } : null;
}

/**
 * Whether the link's SELECTED ICE pair goes through a TURN relay. The one
 * relay authority: `TrackHealthMonitor.checkTrackHealth` runs it on every
 * poll and writes `OpenConnectionInfo.relayed`/`relayLocal`/`relayForced`
 * from it.
 *
 * The selected pair comes from `selectedCandidatePair`. Its state is
 * deliberately not read: Chromium shows the selected pair as `in-progress`
 * while a consent check runs, which is why the earlier one-shot sample
 * (filtering on `state === 'succeeded'`, 2 s after connect) found no pair on
 * every link of the 2026-12-03 field log and left `relayed` false.
 *
 * A relay candidate on either side counts. The remote side's type is only
 * as good as what was trickled: a relay address learned from a
 * connectivity check first shows as `prflx`. That is why each side also
 * broadcasts its own end (`PeerLinkSnapshot.relayOwnEnd`) and the overlay
 * joins both sides' reports (`decidePairRelay`, `peer-link-policy.ts`).
 *
 * `relayed: null` means unknown; the caller keeps its previous answer.
 */
export function decideRelayed(
  reports: ReadonlyArray<RelayStatsReportLike>,
): RelayDecision {
  const sel = selectedCandidatePair(reports);
  if (!sel) return { relayed: null, basis: 'no-selected-pair' };
  const { pair, basis, byId } = sel;
  const local = pair.localCandidateId
    ? byId.get(pair.localCandidateId)?.candidateType
    : undefined;
  const remote = pair.remoteCandidateId
    ? byId.get(pair.remoteCandidateId)?.candidateType
    : undefined;
  const localTypes = reports
    .filter(r => r.type === 'local-candidate')
    .map(r => r.candidateType);
  return {
    relayed: local === 'relay' || remote === 'relay',
    local,
    remote,
    forced: localTypes.length > 0 && localTypes.every(t => t === 'relay'),
    basis,
  };
}
