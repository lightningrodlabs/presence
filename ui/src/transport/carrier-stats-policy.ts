/**
 * Phase 4 item 2 — the one answer to "what are this peer's link stats,
 * and which carrier do they describe?"
 *
 * The stats panel used to pick the carrier by hand from
 * `hasWebrtcConnection` — *any* `_openConnections` entry, including a
 * half-open negotiation — while the store's own quality-bucket emission
 * keyed on `connected`. A half-open connection made the panel claim
 * `webrtc` with stale/empty `webrtcStats` while signals was actually
 * carrying the audio; the panel's own comment admitted the inference
 * "can lie". The carrier question already has an authority —
 * `decideCarrier` (`carrier-coverage.ts`, keyed on ICE + DTLS up) — so this
 * decision delegates to it and only chooses which stats map to read.
 *
 * The two maps deliberately stay separate upstream (`webrtcStats` from
 * the getStats poll, `signalsStats` from pong-echo RTT + voice-frame
 * EWMAs): their numbers mean different things (Phase 4 item 4), and this
 * function is the single place that picks per the active carrier — it
 * never mixes fields across carriers.
 *
 * Constrains `StreamsStore.statsFor` and the peer-stats-panel.
 */

import type { CarrierStats } from '../types';
import {
  decideCarrier,
  type CarrierDecision,
  type LiveLink,
  type WebrtcSlot,
} from './carrier-coverage';
import type { MediaPreference } from '../live-endpoint';

export type PeerStatsSnapshot = {
  /** The peer's `_openConnections` entry (or absence). Only `connected` is read. */
  slot: WebrtcSlot | undefined;
  /** WebRTC-side stats: getStats poll via `summarizeRtcStats`. */
  webrtcStats: CarrierStats | undefined;
  /** Signals-side stats: pong-echo RTT EWMA + voice jitter/loss EWMAs. */
  signalsStats: CarrierStats | undefined;
  /** The peer's iroh-live link, if any. */
  liveLink: LiveLink | undefined;
  /** The live link's round trip (`LiveSubscriptionStats.rttMs`), read only
   *  when live is the carrier. */
  liveRttMs?: number | null;
  preference: MediaPreference;
};

export type PeerStats = {
  carrier: CarrierDecision['carrier'];
  /** Why that carrier: the `decideCarrier` reason, carried for forensics. */
  reason: CarrierDecision['reason'];
  rttMs: number | null;
  jitterMs: number | null;
  lossPercent: number | null;
};

export function statsForPeer(snap: PeerStatsSnapshot): PeerStats {
  const coverage = decideCarrier({
    webrtcSlot: snap.slot,
    liveLink: snap.liveLink,
    preference: snap.preference,
  });
  // The live carrier has its round trip only: jitter and loss read as null
  // rather than borrowing another carrier's (no jitter is computed for it).
  const stats: CarrierStats | undefined =
    coverage.carrier === 'webrtc'
      ? snap.webrtcStats
      : coverage.carrier === 'signals'
        ? snap.signalsStats
        : coverage.carrier === 'live'
          ? { rttMs: roundedMs(snap.liveRttMs), jitterMs: null, lossPercent: null }
          : undefined;
  return {
    carrier: coverage.carrier,
    reason: coverage.reason,
    rttMs: stats?.rttMs ?? null,
    jitterMs: stats?.jitterMs ?? null,
    lossPercent: stats?.lossPercent ?? null,
  };
}

/**
 * Received video frames per second between two stats records of a live
 * subscription, over the time between them. Null when there is no earlier
 * record of this handle, when no time has passed, and when the count went
 * down (a new subscription starts again at zero). Rounded to one decimal.
 * Reporting only: NOT a liveness predicate.
 */
export function liveFpsOver(
  prev: { frames: number; at: number } | undefined,
  frames: number,
  now: number,
): number | null {
  if (!prev || frames < prev.frames || now <= prev.at) return null;
  return Math.round(((frames - prev.frames) * 10_000) / (now - prev.at)) / 10;
}

// ---------------------------------------------------------------------------
// Signals-RTT fold (§9 item 4)
// ---------------------------------------------------------------------------

/**
 * Plausibility bound on a single pong-echo RTT sample — a sample at or
 * above this is a clock artifact (peer wall-clock step, machine resumed
 * from sleep), not a measurement, and is dropped rather than folded.
 * NOT-liveness (working agreement 2): this bounds a control/display
 * input, never a presence or reachability predicate — those live in
 * `presence-policy.ts`. Since the connection-thrash round the folded
 * value (the peer record's `signalsRttEwma`) feeds more than display: it is
 * `decideSignalsMediaCadence`'s `bestRttEwmaMs` input
 * (`signals-cadence-policy.ts` in `@lightningrodlabs/signals-media`) and both `_computeSdpTimeout`
 * (streams-store.ts, delegating to `media-links.ts`) and
 * `_computeSdpBackstopTimeout`'s (media-links.ts) RTT-scaled ceilings
 * — cadence/timeout control and display, not display alone.
 */
export const SIGNALS_RTT_PLAUSIBLE_MAX_MS = 60_000;

/**
 * EWMA smoothing factor for the signals-carrier RTT. 0.3 gives a
 * ~3-sample effective window: enough to stop single-cycle jitter from
 * making the stats panel jump, small enough to track a real change
 * within a few ping cadences. NOT-liveness (working agreement 2) — same
 * predicate note as `SIGNALS_RTT_PLAUSIBLE_MAX_MS`: cadence/timeout
 * control and display, not display smoothing alone.
 */
export const SIGNALS_RTT_EWMA_ALPHA = 0.3;

export type SignalsRttFoldInputs = {
  /** Echoed ping t0 from the pong meta; undefined = peer on older code. */
  pingT0: number | undefined;
  /** Receive stamp, on the store clock (same clock that stamped t0). */
  now: number;
  /** Previous EWMA value for this peer, if any (the peer record's `signalsRttEwma`). */
  prevEwmaMs: number | undefined;
  /** The peer's `_openConnections` entry — carrier via `decideCarrier`. */
  slot: WebrtcSlot | undefined;
  liveLink: LiveLink | undefined;
  preference: MediaPreference;
};

export type SignalsRttFold =
  | { action: 'no-sample'; reason: 'no-ping-echo' }
  | { action: 'drop'; reason: 'implausible'; rawRttMs: number }
  | {
      action: 'fold';
      reason: 'signals-active' | 'webrtc-active' | 'live-active';
      /** The new EWMA value: write it to the map and the stats entry. */
      ewmaMs: number;
      /**
       * The emit-gate half of the old interleave: evaluate the quality
       * bucket on the signals path ONLY when signals is the active
       * carrier — otherwise the webrtc getStats poll is the source of
       * truth and will emit if the bucket changes. Carrier by
       * `decideCarrier`, the one carrier authority, never a hand-rolled
       * slot read.
       */
      emitQualityCheck: boolean;
    };

/**
 * The pong-echo RTT fold, extracted from `handlePongUi`'s inline block
 * (§9 item 4): sample plausibility, EWMA smoothing, and the
 * map-write/emit-gate interleave as one pure decision. The caller owns
 * the writes (the peer record's `signalsRttEwma`, `signalsStats`) and the
 * `_maybeEmitQualityChange` call; this function owns every number.
 *
 * Constrains `StreamsStore.handlePongUi`.
 */
export function foldSignalsRtt(input: SignalsRttFoldInputs): SignalsRttFold {
  if (input.pingT0 === undefined) {
    return { action: 'no-sample', reason: 'no-ping-echo' };
  }
  const raw = input.now - input.pingT0;
  if (raw < 0 || raw >= SIGNALS_RTT_PLAUSIBLE_MAX_MS) {
    return { action: 'drop', reason: 'implausible', rawRttMs: raw };
  }
  const prev = input.prevEwmaMs ?? raw;
  const ewmaMs = Math.round(
    SIGNALS_RTT_EWMA_ALPHA * raw + (1 - SIGNALS_RTT_EWMA_ALPHA) * prev
  );
  const carrier = decideCarrier({
    webrtcSlot: input.slot,
    liveLink: input.liveLink,
    preference: input.preference,
  }).carrier;
  return {
    action: 'fold',
    reason:
      carrier === 'signals'
        ? 'signals-active'
        : carrier === 'webrtc'
          ? 'webrtc-active'
          : 'live-active',
    ewmaMs,
    // A live carrier folds the sample and checks no quality bucket: the live
    // seam reports no RTT, so it has no bucket to check.
    emitQualityCheck: carrier === 'signals',
  };
}

// ---------------------------------------------------------------------------
// Pending pings (2026-11-23)
// ---------------------------------------------------------------------------

/**
 * The RTT average moves only when a pong arrives, so during a stall it
 * keeps the last good value: the number is most wrong when the carrier is
 * at its worst (the 2026-11-20 mobile run's cadence pause took 11 s).
 * The age of the oldest ping a peer has not echoed is a lower bound on
 * the current round trip that needs no pong.
 *
 * Display and logging only. The average itself, which feeds
 * `decideSignalsMediaCadence` and the SDP timeouts, is unchanged.
 */

/** Pings remembered for `pendingPingAgeMs`: about two minutes at
 *  `PING_INTERVAL`. A count that bounds memory, not a clock. */
export const PINGS_REMEMBERED = 64;

/** The send times (`t0`) of our recent ping broadcasts, newest last. */
export function recordPingSent(sent: readonly number[], t0: number): number[] {
  return [...sent, t0].slice(-PINGS_REMEMBERED);
}

/**
 * How long the oldest ping this peer has not echoed has been
 * outstanding; 0 when the newest was echoed. Null for a peer that never
 * echoed one: it may have just arrived, and earlier pings were not its
 * to answer.
 */
export function pendingPingAgeMs(
  sent: readonly number[],
  lastEchoT0: number | undefined,
  now: number,
): number | null {
  if (lastEchoT0 === undefined) return null;
  const oldest = sent.find(t0 => t0 > lastEchoT0);
  return oldest === undefined ? 0 : Math.max(0, now - oldest);
}

/** What to show for a signals round trip: the average, or the pending
 *  ping's age when that is larger, marked as a lower bound. */
export function displayRtt(i: {
  ewmaMs: number | null;
  pendingAgeMs: number | null;
}): { rttMs: number | null; atLeast: boolean } {
  if (i.ewmaMs === null) return { rttMs: null, atLeast: false };
  if (i.pendingAgeMs !== null && i.pendingAgeMs > i.ewmaMs) {
    return { rttMs: i.pendingAgeMs, atLeast: true };
  }
  return { rttMs: i.ewmaMs, atLeast: false };
}

// ---------------------------------------------------------------------------
// Flow glyph (Round 3 item 5)
// ---------------------------------------------------------------------------

export type FlowGlyph = 'both' | 'tx' | 'rx' | 'idle' | 'muted';

export type FlowGlyphInputs = {
  /** The active carrier, from `statsForPeer` — never re-derived. */
  carrier: 'live' | 'webrtc' | 'signals';
  now: number;
  /**
   * The media-flowing predicate's window (`MEDIA_LIVE_WINDOW_MS`) — the
   * same window `isMediaLive` applies to signals frames. One window per
   * predicate (working agreement 2).
   */
  windowMs: number;
  /** Signals arm: is the local voice encoder running (tx gate)? */
  encoderRunning: boolean;
  /** Signals arm: last frame sent/received stamps, on the store clock. */
  lastSentMs: number | undefined;
  lastRecvMs: number | undefined;
  /**
   * WebRTC arm: the slot's `connected` claim (ICE + DTLS up) — the
   * WebRTC half of the media-flowing predicate (`isMediaLive` treats
   * `webrtcConnected` as flow; there are no per-frame stamps on this
   * carrier).
   */
  webrtcConnected: boolean;
  /** WebRTC arm: a remote audio track has arrived on the connection. */
  webrtcAudioIn: boolean;
  /** The audio-link roll-up says the peer is muted (`decideAudioLink`). */
  linkMuted: boolean;
};

export type FlowGlyphDecision = {
  flow: FlowGlyph;
  reason:
    | 'signals-frames'
    | 'signals-window-empty'
    | 'webrtc-flowing'
    | 'webrtc-not-flowing'
    | 'live-no-flow-source'
    | 'muted-overrides-idle';
};

/**
 * The tx/rx flow glyph for the stats panel — extracted from
 * `peer-stats-panel._tick`, where the two carrier arms answered
 * different questions under a comment claiming they were the same
 * predicate: the signals arm windowed frame stamps on
 * `MEDIA_LIVE_WINDOW_MS` while the WebRTC arm read raw slot fields with
 * no window and no `connected` requirement on rx.
 *
 * Both arms now answer via the media-flowing predicate's rules
 * (`isMediaLive`): signals flow is frame stamps inside `windowMs`;
 * WebRTC flow is keyed on `connected` — declared change: with
 * `connected` false, a leftover `audio` flag on the slot can no longer
 * paint an rx glyph.
 *
 * The muted glyph wins over idle but never over actual flow.
 *
 * Constrains `peer-stats-panel.ts:_tick`.
 */
export function decideFlowGlyph(input: FlowGlyphInputs): FlowGlyphDecision {
  let tx: boolean;
  let rx: boolean;
  if (input.carrier === 'live') {
    // No live flow source exists yet: the glyph reads idle.
    tx = false;
    rx = false;
  } else if (input.carrier === 'signals') {
    tx =
      input.encoderRunning &&
      input.lastSentMs !== undefined &&
      input.now - input.lastSentMs < input.windowMs;
    rx =
      input.lastRecvMs !== undefined &&
      input.now - input.lastRecvMs < input.windowMs;
  } else {
    tx = input.webrtcConnected;
    rx = input.webrtcConnected && input.webrtcAudioIn;
  }
  const flow: FlowGlyph = tx && rx ? 'both' : tx ? 'tx' : rx ? 'rx' : 'idle';
  if (flow === 'idle' && input.linkMuted) {
    return { flow: 'muted', reason: 'muted-overrides-idle' };
  }
  if (input.carrier === 'live') {
    return { flow, reason: 'live-no-flow-source' };
  }
  if (input.carrier === 'signals') {
    return {
      flow,
      reason: flow === 'idle' ? 'signals-window-empty' : 'signals-frames',
    };
  }
  return {
    flow,
    reason: flow === 'idle' ? 'webrtc-not-flowing' : 'webrtc-flowing',
  };
}

// ---------------------------------------------------------------------------
// Tile audio-level meter (2026-10-01 stuck-meter report)
// ---------------------------------------------------------------------------

/**
 * How long the last signals voice-frame peak may be painted after the
 * frame arrived. A PAINT hold, NOT a liveness predicate (working
 * agreement 2): frames arrive every 20–60 ms while a peer is sending, so
 * half a second without one means the peak no longer describes anything.
 * `voiceController.peerAudioLevels` is written per decoded frame and never
 * decayed; without this bound the meter froze at the last peak whenever
 * frames stopped (mute, a paused cadence, a silent drop).
 */
export const SIGNALS_LEVEL_HOLD_MS = 500;

export type MeterLevelInputs = {
  /** The `_openConnections` slot — the carrier is `decideCarrier(...)`,
   *  never re-derived here. */
  slot: WebrtcSlot | undefined;
  liveLink: LiveLink | undefined;
  preference: MediaPreference;
  /** `PeerAudioLevels.getWebrtcAudioLevel(peer)` — 0 with no analyser,
   *  and exactly 0 for a muted peer's digital silence. */
  webrtcLevel: number;
  /** `voiceController.peerAudioLevels.get(peer)` — the last decoded
   *  frame's peak, however old. */
  signalsLevel: number | undefined;
  /** `voiceController.peerLastRecvMs.get(peer)`, on the store clock. */
  lastVoiceMs: number | undefined;
  /** `LiveAudioOut.level(peer)`: the last live block's peak. */
  liveLevel: number | undefined;
  /** `PeerRecord.liveLastAudioMs`, on the store clock. */
  lastLiveAudioMs: number | undefined;
  now: number;
};

export type MeterLevel = {
  level: number;
  reason:
    | 'webrtc'
    | 'live-fresh'
    | 'live-stale'
    | 'signals-fresh'
    | 'signals-stale'
    | 'no-signals-sample';
};

/**
 * The ONE read behind the tile's audio-level meter. The meter shows the
 * ACTIVE carrier's level and nothing else: on WebRTC the analyser's, with
 * no fall-through to signals (the element used to compose the two with
 * `||`, so a muted peer's analyser 0 fell through to a signals peak left
 * over from before WebRTC took over — the field report); on signals the
 * last frame's peak, only while that frame is within the paint hold.
 */
export function decideMeterLevel(s: MeterLevelInputs): MeterLevel {
  const carrier = decideCarrier({
    webrtcSlot: s.slot,
    liveLink: s.liveLink,
    preference: s.preference,
  }).carrier;
  if (carrier === 'webrtc') {
    return { level: s.webrtcLevel, reason: 'webrtc' };
  }
  if (carrier === 'live') {
    // The same paint hold as signals: a block older than it no longer
    // describes anything. No fall-through to the signals peak.
    if (
      s.liveLevel !== undefined &&
      s.lastLiveAudioMs !== undefined &&
      s.now - s.lastLiveAudioMs < SIGNALS_LEVEL_HOLD_MS
    ) {
      return { level: s.liveLevel, reason: 'live-fresh' };
    }
    return { level: 0, reason: 'live-stale' };
  }
  if (s.signalsLevel === undefined || s.lastVoiceMs === undefined) {
    return { level: 0, reason: 'no-signals-sample' };
  }
  if (s.now - s.lastVoiceMs < SIGNALS_LEVEL_HOLD_MS) {
    return { level: s.signalsLevel, reason: 'signals-fresh' };
  }
  return { level: 0, reason: 'signals-stale' };
}

/** A live round trip in whole milliseconds: the engine reports fractions,
 *  which the tile and the `CarrierStats` record do not show. */
function roundedMs(ms: number | null | undefined): number | null {
  return ms === null || ms === undefined ? null : Math.round(ms);
}
