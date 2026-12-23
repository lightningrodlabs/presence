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
import { formatLevelDb, type WebrtcAudioRecord } from './transport/webrtc-audio-stats';
import type { SeatNetwork } from './network-stats';

/**
 * The record interval for a room of up to four peers. A reporting
 * cadence sized against the diagnostic export
 * (`DIAGNOSTIC_PAYLOAD_BUDGET_CHARS` over `DIAGNOSTIC_WINDOW_MS`), NOT a
 * liveness threshold.
 */
export const CARRIER_STATS_LOG_INTERVAL_MS = 10_000;

/** The interval for a room with `peers` other people: one base interval
 *  per four peers, so the export stays inside its budget at any size
 *  (pinned in carrier-stats-log.test.ts). While a screen goes over
 *  signals in the room (`screenOverSignals`, we share over signals or
 *  receive a screen over signals), a peer's record can carry the `srx` and
 *  `stx` parts, so each peer counts as two. A reporting cadence, NOT a
 *  liveness threshold. */
export function carrierStatsLogIntervalMs(peers: number, screenOverSignals = false): number {
  const units = screenOverSignals ? 2 * peers : peers;
  return CARRIER_STATS_LOG_INTERVAL_MS * Math.max(1, Math.ceil(units / 4));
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
 *   - `screenRx` / `screenTx` (`srx` / `stx`): the same two, for the
 *     screen filmstrip; present only while a screen goes over signals.
 * WebRTC section (carrier `webrtc` only): `rtc`, what we send them, and
 * `rtcAudio` (`rtca`), whether the audio was audible: the receiver's
 * concealment, jitter-buffer delay and received level, and the level of
 * the microphone we send them (`webrtc-audio-stats.ts`).
 * `bytes`: signals characters to and from them, cumulative; pings and
 * module state ride signals on either carrier.
 */
/**
 * A peer's tile <video> as the view sees it at the record: the element
 * plays that peer's WebRTC audio, so `paused` or a low `readyState` while
 * `rtca` shows audio arriving says the fault is in playback (macOS
 * audio-drop handoff, 2026-12-23). Read by room-view's probe
 * (`StreamsStore.setPlaybackProbe`).
 */
export type PeerPlaybackState = {
  paused: boolean;
  readyState: number;
  /** Whether the element holds a srcObject. */
  hasSource: boolean;
};

export type PeerStatsRecord = {
  carrier: 'webrtc' | 'signals' | 'none';
  rttMs: number | null;
  /** The round trip is an unanswered ping's age (`displayRtt`). */
  rttAtLeast: boolean;
  jitterMs: number | null;
  /** Signals: frames missing in the last second. WebRTC: packets lost
   *  since the previous poll. */
  lossPercent: number | null;
  audioRx:
    | (VoiceRxCounters & { ep: number | null; lateMaxMs: number; bufMaxMs: number; holdMaxMs: number; late: { p50: number; p90: number; p99: number } | null; gaps: number; pktMs?: string | null; decoded?: string | null })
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
  /** The screen filmstrip they send us; same shape as `videoRx`. Absent
   *  unless a screen goes over signals. */
  screenRx?: PeerStatsRecord['videoRx'];
  /** Our screen filmstrip toward them; same shape as `videoTx`. Absent
   *  unless we are sharing over signals. */
  screenTx?: PeerStatsRecord['videoTx'];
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
  /** Window figures and peaks since the previous record, from the 2 s
   *  WebRTC stats poll. Null when no poll has read an audio report on
   *  the current connection. */
  rtcAudio: WebrtcAudioRecord | null;
  /** The peer's tile <video>, `el`. Absent when no view registered a
   *  probe or no element is mounted. */
  playback?: PeerPlaybackState | null;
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
  voiceSend: { gap: Spread | null; await: Spread | null; pktMs?: string | null } | null;
  rtc: OwnWebrtcSend | null;
  /** Our conductor's connections and our own relay host (`network-stats.ts`).
   *  Null before its first answer, or on a host without the call. */
  net: SeatNetwork | null;
};

type Spread = { p50: number; p90: number; p99: number };
const spread = (s: Spread | null) => (s ? `${s.p50}/${s.p90}/${s.p99}` : '-');

const v = (x: number | null | undefined): string => (x === null || x === undefined ? '-' : String(x));

export function formatPeerStats(r: PeerStatsRecord): string {
  const lossLabel = r.carrier === 'webrtc' ? 'loss' : 'miss';
  const parts: string[] = [
    `carrier=${r.carrier} rtt=${v(r.rttMs)}${r.rttAtLeast ? '+' : ''} jit=${v(r.jitterMs)} ${lossLabel}=${v(r.lossPercent)}`,
  ];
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
  if (r.screenRx) {
    const x = r.screenRx;
    parts.push(
      `srx fps=${x.fps} kbps=${x.kbps} transit=${x.transitMs} late=${x.lateClips} buf=${v(x.bufferDepth)}`,
    );
  }
  if (r.screenTx) {
    const x = r.screenTx;
    parts.push(
      `stx unacked=${Math.round(x.unackedBytes)}/${Math.round(x.windowBytes)} allow=${Math.round(x.allowedBps)}` +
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
  if (r.rtcAudio) {
    const a = r.rtcAudio;
    parts.push(
      `rtca conc=${v(a.concealPct)}/${v(a.concealMaxPct)} sil=${v(a.silentPct)} jb=${v(a.jbMs)}` +
      ` rlvl=${formatLevelDb(a.rxLevelDb)} tlvl=${formatLevelDb(a.txLevelDb)}/${formatLevelDb(a.txLevelMinDb)}` +
      ` smp=${v(a.samples)}/${v(a.concealed)}`,
    );
  }
  if (r.playback) {
    const p = r.playback;
    parts.push(`el paused=${p.paused ? 1 : 0} ready=${p.readyState} src=${p.hasSource ? 1 : 0}`);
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
  /** A screen goes over signals in the room: the records can carry the
   *  screen parts, and the interval counts each peer as two. */
  screenOverSignals: () => boolean;
  /** Gathers one peer's record. Takes the window peaks, so it is called
   *  once per record and only by this log. */
  peerRecord: (peer: string) => PeerStatsRecord;
  seatRecord: () => SeatStatsRecord;
  logger: Pick<PresenceLogger, 'logAgentEvent' | 'logCustomMessage'>;
};

/**
 * The voice shape line (2026-12-19): the Opus packet lengths and decoded
 * blocks a record's window saw, as `pkt=` and `dec=`, or null when the
 * window saw none. Kept out of the records themselves, which fill the
 * export budget at four peers (pinned below in carrier-stats-log.test.ts),
 * and logged only when it changes: normally once per capture session.
 */
export function voiceShapeOf(r: Pick<PeerStatsRecord, 'audioRx'>): string | null {
  const a = r.audioRx;
  if (!a || (!a.pktMs && !a.decoded)) return null;
  return `pkt=${a.pktMs ?? '-'} dec=${a.decoded ?? '-'}`;
}

export class CarrierStatsLog {
  private _windowStartedAt: number | null = null;
  /** The last voice shape logged, per peer and for our encoder (`''`). */
  private _lastShape = new Map<string, string>();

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
    if (now - this._windowStartedAt < carrierStatsLogIntervalMs(peers.length, this.bindings.screenOverSignals())) return;
    this._windowStartedAt = now;
    for (const peer of peers) {
      const record = this.bindings.peerRecord(peer);
      this.bindings.logger.logAgentEvent({
        agent: peer,
        timestamp: now,
        event: 'CarrierStats',
        detail: formatPeerStats(record),
      });
      const shape = voiceShapeOf(record);
      if (shape) this._logShapeChange(peer, `[${peer.slice(0, 8)}] ${shape}`, now);
    }
    const seat = this.bindings.seatRecord();
    this.bindings.logger.logAgentEvent({
      agent: this.bindings.myPubKeyB64(),
      timestamp: now,
      event: 'SignalsTraffic',
      detail: formatSeatStats(seat),
    });
    const encoded = seat.voiceSend?.pktMs;
    if (encoded) this._logShapeChange('', `encoded pkt=${encoded}`, now);
  }

  private _logShapeChange(key: string, shape: string, now: number): void {
    if (this._lastShape.get(key) === shape) return;
    this._lastShape.set(key, shape);
    this.bindings.logger.logCustomMessage(`VoiceShape ${shape}`, now);
  }
}
