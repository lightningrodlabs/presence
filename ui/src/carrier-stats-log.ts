/**
 * The periodic stats record in the exported log (2026-11-23): one
 * `CarrierStats` event per peer and one `SignalsTraffic` event for this
 * seat, every `carrierStatsLogIntervalMs`.
 *
 * Why: the signals carrier is tuned from exported logs after a field
 * run, and the per-second series every fix came from (`[voice tx]`,
 * `[filmstrip tx]`, `[filmstrip rx]`) existed only in the console. They
 * are replaced by these records, which an export from any seat carries.
 *
 * Two rules keep the records usable and small:
 *   - Counters are cumulative (per capture session for voice, per store
 *     for traffic), so a truncated or missed record loses nothing: a
 *     reader subtracts two records.
 *   - Everything else is the worst value in the window (`…Max`), taken
 *     once per record, so a stall shorter than the interval still shows.
 *
 * Every field maps to a constant or a design choice it can change; see
 * `PeerStatsRecord` and `SeatStatsRecord`. Reporting only: nothing here
 * is a liveness predicate or feeds a decision.
 */
import type { PresenceLogger } from './logging';
import type { LoopLag } from './loop-lag';
import { formatTrafficTotals, type TrafficTotals } from './signals-traffic';
import type { TargetLinkPhase, VoiceRxCounters } from '@lightningrodlabs/signals-media';
import type { OwnWebrtcSend, SendLimitation } from './transport/webrtc-send-stats';
import type { SeatNetwork } from './network-stats';
import type { LiveRxState } from './live-endpoint';

/**
 * The record interval for a room of up to four peers. A reporting
 * cadence sized against the diagnostic export
 * (`DIAGNOSTIC_PAYLOAD_BUDGET_CHARS` over `DIAGNOSTIC_WINDOW_MS`), NOT a
 * liveness threshold.
 */
export const CARRIER_STATS_LOG_INTERVAL_MS = 10_000;

/** The interval for a room with `peers` other people: one base interval
 *  per four peers, so the export stays inside its budget at any size
 *  (pinned in carrier-stats-log.test.ts). */
export function carrierStatsLogIntervalMs(peers: number): number {
  return CARRIER_STATS_LOG_INTERVAL_MS * Math.max(1, Math.ceil(peers / 4));
}

/**
 * One peer's link for one record.
 *
 * Signals sections (carrier `signals` only):
 *   - `audioRx`, their voice reaching us: frames by how they arrived and
 *     the audio lost by cause (`VoiceRxCounters`), the worst lateness
 *     (the send queue) and playout buffer depth in the window, and the
 *     audible gaps in the last minute.
 *   - `audioTx`, our voice to them: frames sent and withheld, and the
 *     worst queue in the window. Their `prim` against our `sent` is what
 *     was lost in transit, which decides whether the redundant frames
 *     earned their bytes (they did not, and senders attach none since
 *     2026-11-24).
 *   - `videoRx` / `videoTx`: the filmstrip they send us, and what we have
 *     queued to them against their ack window.
 * WebRTC section (carrier `webrtc` only): `rtc`, what we send them.
 * `bytes`: signals characters to and from them, cumulative; pings and
 * module state ride signals on either carrier.
 */
export type PeerStatsRecord = {
  carrier: 'live' | 'webrtc' | 'signals' | 'none';
  /** The active carrier's round trip. Live: iroh's estimate for the
   *  selected path of the connection the broadcast is read over
   *  (`LiveSubscriptionStats.rttMs`), `-` when the bridge reports none. */
  rttMs: number | null;
  /** The round trip is an unanswered ping's age (`displayRtt`). */
  rttAtLeast: boolean;
  /** Live: none is computed, so it prints `jit=-`. */
  jitterMs: number | null;
  /** Signals: frames missing in the last second. WebRTC: packets lost
   *  since the previous poll. */
  lossPercent: number | null;
  audioRx:
    | (VoiceRxCounters & { ep: number | null; lateMaxMs: number; bufMaxMs: number; holdMaxMs: number; late: { p50: number; p90: number; p99: number } | null; gaps: number })
    | null;
  audioTx: { ep: number; framesSent: number; framesHeld: number; queueMaxMs: number } | null;
  videoRx: {
    fps: number;
    kbps: number;
    transitMs: number;
    /** Clips that arrived after a newer one and were not shown; cumulative. */
    lateClips: number;
    bufferDepth: number | null;
  } | null;
  videoTx: {
    unackedBytes: number;
    windowBytes: number;
    acking: boolean;
    /** The rate the link policy allows this target, and the rate it is known to take. */
    allowedBps: number;
    ceilingBps: number | null;
    phase: TargetLinkPhase;
  } | null;
  /** Live section (carrier `live` only): the iroh-live subscription as the
   *  seam reports it. Counts are cumulative for the subscription, and null
   *  before the first stats read of the handle. `fps` is the video frame
   *  difference between two records over the time between them (null on
   *  the first record of a handle). `path` and `delayMs` are the last
   *  sample the stats read gave, not a figure over the window. Null when
   *  the carrier is not live. */
  live: {
    path: 'direct' | 'relay' | 'unknown';
    rendition: string | null;
    decoder: string | null;
    fps: number | null;
    delayMs: number | null;
    videoFrames: number | null;
    videoDropped: number | null;
    videoFailed: number | null;
    audioBlocks: number | null;
    audioDropped: number | null;
    peerRx: LiveRxState | null;
  } | null;
  rtc: {
    kbps: number | null;
    video: { width: number; height: number; fps: number | null } | null;
    limitation: SendLimitation | null;
    remoteLossPercent: number | null;
    remoteJitterMs: number | null;
    /** Packets received from the peer and lost, cumulative for the
     *  connection. The link's `loss=` is the last 2 s poll only, so a
     *  reader takes the window's loss from two records of this (review
     *  wave 2026-11-26). Null before the first poll. */
    received: { received: number; lost: number } | null;
  } | null;
  bytes: { txBytes: number; rxBytes: number };
};

/**
 * This seat for one record: the signals traffic by kind (cumulative),
 * the signals cadence and the frames its pause discarded, the filmstrip
 * rate policy's state and counters while the camera sends (cumulative
 * since the capture started), and our WebRTC upload.
 */
export type SeatStatsRecord = {
  traffic: { tx: TrafficTotals; rx: TrafficTotals };
  cadence: string;
  framesPaused: number;
  video: {
    mode: 'auto' | 'fixed';
    fps: number;
    side: number;
    capacityBps: number | null;
    perSendMs: number | null;
    /** What the worker encoded in its last window; sent is less when
     *  clips were dropped, held or paced. */
    encodedClipsPerSec: number | null;
    /** The longest gap between sampled frames reaching the encoder
     *  worker, last window: at least one sample period. Until the
     *  adoption round (2026-12-02) this was the gap between camera
     *  frames read in the worker. */
    maxGapMs: number | null;
    clipsSent: number;
    dropped: number;
    heldBack: number;
    paced: number;
  } | null;
  /** This page's timer lag in the window (`loop-lag.ts`): p50/p90/p99/max. */
  loopLag: LoopLag | null;
  /** The spread of the gaps between our voice sends and of the local
   *  conductor's time to accept each (`VoiceController.takeSendSpread`). */
  voiceSend: { gap: Spread | null; await: Spread | null } | null;
  rtc: OwnWebrtcSend | null;
  /** Our live session's publish side, cumulative for the session; null
   *  with no session. `enc` and `srcFps` are the last sample the session
   *  stats read gave, not a figure over the window. */
  live: {
    enc: string | null;
    srcFps: number | null;
    videoPushed: number;
    audioPushed: number;
    pushErrors: number;
    skipped: number;
  } | null;
  /** Our conductor's connections and our own relay host (`network-stats.ts`).
   *  Null before its first answer, or on a host without the call. */
  net: SeatNetwork | null;
};

type Spread = { p50: number; p90: number; p99: number };
const spread = (s: Spread | null) => (s ? `${s.p50}/${s.p90}/${s.p99}` : '-');

const v = (x: number | string | null | undefined): string => (x === null || x === undefined ? '-' : String(x));

export function formatPeerStats(r: PeerStatsRecord): string {
  // A live record has no loss figure: the seam reports none.
  const lossPart =
    r.carrier === 'live' ? '' : ` ${r.carrier === 'webrtc' ? 'loss' : 'miss'}=${v(r.lossPercent)}`;
  const parts: string[] = [
    `carrier=${r.carrier} rtt=${v(r.rttMs)}${r.rttAtLeast ? '+' : ''} jit=${v(r.jitterMs)}${lossPart}`,
  ];
  if (r.carrier === 'live' && r.live) {
    const l = r.live;
    parts.push(
      `live path=${l.path} rend=${v(l.rendition)} dec=${v(l.decoder)} fps=${v(l.fps)} delay=${v(l.delayMs)}` +
      ` vf=${l.videoFrames === null ? '-' : `${l.videoFrames}/${v(l.videoDropped)}/${v(l.videoFailed)}`}` +
      ` ab=${l.audioBlocks === null ? '-' : `${l.audioBlocks}/${v(l.audioDropped)}`} prx=${v(l.peerRx)}`,
    );
  }
  if (r.audioRx) {
    const a = r.audioRx;
    parts.push(
      `arx ep=${v(a.ep)} prim=${a.framesPrimary} red=${a.framesRecovered} missing=${a.framesMissing} reord=${a.framesReordered} stale=${a.framesStale} ` +
      `lostMs=missing:${a.lostMissingMs},late:${a.lostLateMs},burst:${a.lostBurstMs} ` +
      `silenceMs=${a.silenceMs} lateMax=${a.lateMaxMs} late=${a.late ? `${a.late.p50}/${a.late.p90}/${a.late.p99}` : '-'} bufMax=${a.bufMaxMs} holdMax=${a.holdMaxMs} gaps=${a.gaps}`,
    );
  }
  if (r.audioTx) {
    const a = r.audioTx;
    parts.push(`atx ep=${a.ep} sent=${a.framesSent} held=${a.framesHeld} queueMax=${a.queueMaxMs}`);
  }
  if (r.videoRx) {
    const x = r.videoRx;
    parts.push(
      `vrx fps=${x.fps} kbps=${x.kbps} transit=${x.transitMs} late=${x.lateClips} buf=${v(x.bufferDepth)}`,
    );
  }
  if (r.videoTx) {
    const x = r.videoTx;
    parts.push(
      `vtx unacked=${Math.round(x.unackedBytes)}/${Math.round(x.windowBytes)} allow=${Math.round(x.allowedBps)}` +
      ` ceil=${x.ceilingBps === null ? '-' : Math.round(x.ceilingBps)} ph=${x.phase}${x.acking ? '' : ' noack'}`,
    );
  }
  if (r.rtc) {
    const x = r.rtc;
    parts.push(
      `rtc kbps=${v(x.kbps)}` +
      (x.video ? ` vid=${x.video.width}x${x.video.height}@${v(x.video.fps)}` : '') +
      ` rloss=${v(x.remoteLossPercent)} rjit=${v(x.remoteJitterMs)}` +
      (x.limitation ? ` lim=${x.limitation}` : '') +
      (x.received ? ` rxpk=${x.received.received}/${x.received.lost}` : ''),
    );
  }
  parts.push(`bytes tx=${r.bytes.txBytes} rx=${r.bytes.rxBytes}`);
  return parts.join(' | ');
}

export function formatSeatStats(r: SeatStatsRecord): string {
  const parts: string[] = [
    `tx ${formatTrafficTotals(r.traffic.tx)}`,
    `rx ${formatTrafficTotals(r.traffic.rx)}`,
    `cadence=${r.cadence} paused=${r.framesPaused}`,
  ];
  if (r.loopLag) {
    const l = r.loopLag;
    parts.push(`lag=${l.p50}/${l.p90}/${l.p99}/${l.max}`);
  }
  if (r.voiceSend) parts.push(`vsend gap=${spread(r.voiceSend.gap)} await=${spread(r.voiceSend.await)}`);
  if (r.video) {
    const x = r.video;
    parts.push(
      `vid mode=${x.mode} fps=${x.fps} side=${x.side} capBps=${v(x.capacityBps)} perSendMs=${v(x.perSendMs)} ` +
      `enc=${v(x.encodedClipsPerSec)} maxGap=${v(x.maxGapMs)} ` +
      `sent=${x.clipsSent} dropped=${x.dropped} held=${x.heldBack} paced=${x.paced}`,
    );
  }
  if (r.rtc) {
    parts.push(
      `rtc kbps=${r.rtc.kbps} peers=${r.rtc.peers}` + (r.rtc.limitation ? ` lim=${r.rtc.limitation}` : ''),
    );
  }
  if (r.live) {
    const l = r.live;
    parts.push(
      `live enc=${v(l.enc)} src=${v(l.srcFps)} vp=${l.videoPushed} ap=${l.audioPushed} err=${l.pushErrors} skip=${l.skipped}`,
    );
  }
  if (r.net) {
    parts.push(`net conns=${r.net.connections} direct=${r.net.direct} home=${r.net.homeRelay ?? '-'} age=${r.net.ageMs}`);
  }
  return parts.join(' | ');
}

export type CarrierStatsLogBindings = {
  /** The store's clock. */
  now: () => number;
  myPubKeyB64: () => string;
  /** The people present now (`_presentPeers`). */
  peers: () => Iterable<string>;
  /** Gathers one peer's record. Takes the window peaks, so it is called
   *  once per record and only by this log. */
  peerRecord: (peer: string) => PeerStatsRecord;
  seatRecord: () => SeatStatsRecord;
  /** Called once after the seat record, when a pass is over. */
  passEnded?: () => void;
  logger: Pick<PresenceLogger, 'logAgentEvent'>;
};

export class CarrierStatsLog {
  private _windowStartedAt: number | null = null;

  constructor(private readonly bindings: CarrierStatsLogBindings) {}

  /** Called on every presence tick; logs when an interval has passed.
   *  The first tick only starts the first window. */
  tick(): void {
    const now = this.bindings.now();
    if (this._windowStartedAt === null) {
      this._windowStartedAt = now;
      return;
    }
    const peers = [...this.bindings.peers()];
    if (now - this._windowStartedAt < carrierStatsLogIntervalMs(peers.length)) return;
    this._windowStartedAt = now;
    for (const peer of peers) {
      this.bindings.logger.logAgentEvent({
        agent: peer,
        timestamp: now,
        event: 'CarrierStats',
        detail: formatPeerStats(this.bindings.peerRecord(peer)),
      });
    }
    this.bindings.logger.logAgentEvent({
      agent: this.bindings.myPubKeyB64(),
      timestamp: now,
      event: 'SignalsTraffic',
      detail: formatSeatStats(this.bindings.seatRecord()),
    });
    this.bindings.passEnded?.();
  }
}
