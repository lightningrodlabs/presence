// Copied from presence ui/src/room/modules/voice-send-window.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
// Declared divergence from Presence dfb7458: `recordVoiceAck` ignores the report of an ack whose seq is below the acknowledged one (a reordered ack must not end a hold or restart the path-shift watch). Presence took this rule when it adopted this file (2026-12-02).
/**
 * Voice send window (2026-11-20, from the 2026-11-20 mobile run): do not
 * send audio that would arrive old.
 *
 * Every signal to a peer rides one ordered QUIC stream (kitsune2), and a
 * send resolves as soon as the bytes are buffered, so the sender cannot
 * see a queue from its own awaits. On a stalling uplink, voice kept
 * sending and the receiver played it 10 to 24 s late. The receiver now
 * acknowledges the highest seq it played (module `voice-rx`, every
 * `VOICE_ACK_INTERVAL_MS` while frames arrive). The sender measures how
 * long its oldest unacknowledged packet has waited; once that exceeds the
 * path's base round trip plus the ack interval plus
 * `VOICE_QUEUE_BUDGET_MS`, it looks for evidence about its own path
 * before it holds anything back (review wave 2026-11-26: acks travel on
 * the LISTENER's upload, so unacknowledged packets alone cannot tell
 * "my audio is queued" from "their acks are queued", and the first build
 * silenced a speaker whose path was fine):
 *   - told late: the listener's ack reports our audio arriving late, or
 *     not at all. Hold, and probe every `VOICE_PROBE_INTERVAL_MS`.
 *   - silent: nothing at all heard from the listener for
 *     `VOICE_SILENCE_MS`. The cause is unknown and they may recover, so
 *     send in full for `VOICE_SILENT_GRACE_MS`, then only probes.
 *   - neither: the listener is heard and does not say we are late, so
 *     the acks are what is delayed. Keep sending.
 *
 * Pure: every function takes `nowMs`. Every constant here serves voice
 * send pacing and is declared NOT a liveness predicate.
 */

/** How often a receiver acknowledges while frames arrive. */
export const VOICE_ACK_INTERVAL_MS = 250;
/** "Old audio", the one threshold both halves use: a frame that arrives
 *  this much slower than the fastest recent one waited in a queue, and
 *  the receiver acknowledges it but does not play it. */
export const VOICE_STALE_PLAY_MS = 1000;
/** Queue delay the sender accepts on top of the path's round trip and
 *  the ack interval. The two sum to `VOICE_STALE_PLAY_MS`, so the sender
 *  holds back only audio the receiver would skip anyway: the first build
 *  used 400 ms, and on the 2026-11-20 second mobile run it dropped 0.3 s
 *  and 0.9 s of audio that would have played about 0.65 s late. A larger
 *  budget lets the queue pass the receiver's threshold, and the receiver
 *  then skips what the sender sent (link simulation). */
export const VOICE_QUEUE_BUDGET_MS = VOICE_STALE_PLAY_MS - VOICE_ACK_INTERVAL_MS;
/** While holding, one packet goes out this often to draw an ack. */
export const VOICE_PROBE_INTERVAL_MS = 500;
/** Nothing heard from a listener for this long is silence. While we send
 *  them voice they ack every `VOICE_ACK_INTERVAL_MS`, and keep
 *  reporting for `VOICE_ACK_HEARTBEAT_FOR_MS` after our packets stop. */
export const VOICE_SILENCE_MS = 1000;
/** How long a silent listener still gets full audio. The stalls in the
 *  2026-11-24 field logs lasted 1.2 s and 5 s; 5 s of voice is about
 *  80 KB, and the receiver skips whatever arrives over a second late. */
export const VOICE_SILENT_GRACE_MS = 5000;
/** After our packets stop arriving, a receiver keeps reporting this
 *  often, for this long, so a speaker whose path is blocked is TOLD so
 *  while the reverse path still works. */
export const VOICE_ACK_HEARTBEAT_INTERVAL_MS = 500;
export const VOICE_ACK_HEARTBEAT_FOR_MS = 10_000;
/** Told "late" for this long while our packets kept arriving means the
 *  path itself got slower (a held sender's queue would have drained):
 *  the sender takes the new level as normal and resumes. */
export const VOICE_PATH_SHIFT_AFTER_MS = 5000;
/** The level counts as the path's own only if it stayed put over that
 *  time: the smallest report of the first half and of the second half
 *  differ by no more than this. A queue that a held sender left behind
 *  drains, so its level falls; with other traffic on the stream it can
 *  fall slowly, and the first build of the rule took it as a slower path
 *  and sent into it (fourth review, 2026-11-30: 36 to 56 s of queue).
 *  The smallest report, because spikes sit on top of the level. */
export const VOICE_PATH_SHIFT_STEADY_MS = 50;
/** The most lateness ever accepted as the path's own: more than a
 *  satellite hop adds (about 600 ms), and past it the audio is of little
 *  use in a conversation. It bounds what a queue costs that drains too
 *  slowly for the steady test to see: the sender resumes into it until
 *  the reports, which lag by the queue itself, say so, which is about
 *  twice this plus the budget (link simulation: 4.9 s at the worst rate
 *  tried, against 82 s unbounded). */
export const VOICE_PATH_SHIFT_MAX_MS = 1500;
/** Consecutive late reports before the sender holds. */
export const VOICE_LATE_REPORTS_TO_HOLD = 2;
/** How fast the receiver's lateness floor may rise: 0.5 ms per second is
 *  500 ppm, several times what two machines' clocks drift apart, and a
 *  queue must grow slower than that to go unseen (30 ms a minute). */
export const VOICE_FLOOR_RISE_MS_PER_S = 0.5;
/** A target that has not acked within this long of our first send is an
 *  older build and is not waited for. */
export const VOICE_ACK_GRACE_MS = 10_000;
/** The base round trip is the smallest of this many recent ack samples
 *  (about 10 s of acks). A count, not a time: a stall brings no acks, so
 *  a time window would age the path's own samples out and adopt the
 *  queue the stall left as the base (link simulation, 2026-11-20). */
export const VOICE_BASE_RTT_SAMPLES = 40;

export interface VoiceSendLedger {
  /** Packets sent and not yet acknowledged, oldest first; `seq` is the
   *  highest frame seq the packet carries. */
  sent: Array<{ seq: number; atMs: number }>;
  firstSentAtMs: number | null;
  lastSentAtMs: number | null;
  acking: boolean;
  ackedSeq: number;
  rttSamples: number[];
  /** What the listener's newest ack said about our audio: how late the
   *  newest packet arrived, or how long since any arrived, whichever is
   *  larger. Null before the first report (or from a build that sends
   *  none). */
  reportedLateMs: number | null;
  /** The same report's other part: how long since the listener received
   *  anything from us. */
  reportedIdleMs: number | null;
  /** When that report reached us. */
  reportedAtMs: number | null;
  /** Since when every report said "late" while packets kept arriving;
   *  null when the newest one did not. Input to the path-shift rule. */
  lateSinceMs: number | null;
  /** The smallest late report in the first and in the second half of the
   *  `VOICE_PATH_SHIFT_AFTER_MS` that began at `lateSinceMs`. */
  lateEarlyMinMs: number | null;
  lateRecentMinMs: number | null;
  /** Lateness accepted as the path's own (`VOICE_PATH_SHIFT_AFTER_MS`):
   *  subtracted from every later report. */
  lateOffsetMs: number;
  /** Consecutive reports that said our audio arrives late. */
  lateStreak: number;
}

export type VoiceSendReason =
  | 'nothing-outstanding'
  | 'awaiting-first-ack'
  | 'no-acking-target'
  | 'within-budget'
  | 'acks-delayed'
  | 'silent-grace'
  | 'probe'
  | 'told-late'
  | 'silent';

export interface VoiceSendDecision {
  send: boolean;
  reason: VoiceSendReason;
  oldestAgeMs: number | null;
  limitMs: number | null;
}

export function initialVoiceSendLedger(): VoiceSendLedger {
  return { sent: [], firstSentAtMs: null, lastSentAtMs: null, acking: false, ackedSeq: 0, rttSamples: [],
    reportedLateMs: null, reportedIdleMs: null, reportedAtMs: null, lateSinceMs: null,
    lateEarlyMinMs: null, lateRecentMinMs: null, lateOffsetMs: 0, lateStreak: 0 };
}

function pastGrace(l: VoiceSendLedger, nowMs: number): boolean {
  return !l.acking && l.firstSentAtMs !== null && nowMs - l.firstSentAtMs >= VOICE_ACK_GRACE_MS;
}

export function recordVoiceSent(l: VoiceSendLedger, seq: number, nowMs: number): VoiceSendLedger {
  // An older build never acks: stop tracking so the list cannot grow.
  if (pastGrace(l, nowMs)) return { ...l, lastSentAtMs: nowMs };
  return {
    ...l,
    sent: [...l.sent, { seq, atMs: nowMs }],
    firstSentAtMs: l.firstSentAtMs ?? nowMs,
    lastSentAtMs: nowMs,
  };
}

/** What a listener's ack says about our audio (`voice-rx`): how late
 *  our newest packet arrived, against the lateness floor, and how long
 *  since anything arrived. Two parts, because only the first can mean
 *  "the path got slower"; the second means "nothing is getting through". */
export type VoiceRxReport = { lateMs: number; idleMs: number };

export function recordVoiceAck(
  l: VoiceSendLedger,
  seq: number,
  nowMs: number,
  report?: VoiceRxReport,
): VoiceSendLedger {
  // The report is kept from every ack, also a repeat of the same seq (a
  // heartbeat while nothing new arrives is exactly that). An ack for a seq
  // BELOW the acknowledged one was overtaken on the way: its report is
  // older than one already applied and is ignored (port divergence from
  // Presence dfb7458, see the file header).
  if (report && seq >= l.ackedSeq) {
    // The accepted level follows the path back down.
    let lateOffsetMs = Math.min(l.lateOffsetMs, report.lateMs);
    const arriving = report.idleMs <= VOICE_QUEUE_BUDGET_MS;
    const late = arriving && report.lateMs - lateOffsetMs > VOICE_QUEUE_BUDGET_MS;
    // Two reports in a row, so one late packet (a spike on the path) holds
    // nothing: reports come every `VOICE_ACK_INTERVAL_MS`.
    let streak = late ? l.lateStreak + 1 : 0;
    // The sender holds from the second late report on, sending only
    // probes, so a queue drains. Still late after
    // `VOICE_PATH_SHIFT_AFTER_MS` of that, at a level that stayed put:
    // the path itself got slower. Take the new level as normal. A level
    // that moved is a queue (ours draining, or someone else's growing):
    // keep holding and watch for another `VOICE_PATH_SHIFT_AFTER_MS`.
    const holding = streak >= VOICE_LATE_REPORTS_TO_HOLD;
    let lateSinceMs = holding ? l.lateSinceMs ?? nowMs : null;
    let earlyMin = holding ? l.lateEarlyMinMs : null;
    let recentMin = holding ? l.lateRecentMinMs : null;
    if (lateSinceMs !== null) {
      const smaller = (a: number | null) => (a === null ? report.lateMs : Math.min(a, report.lateMs));
      if (nowMs - lateSinceMs < VOICE_PATH_SHIFT_AFTER_MS / 2) earlyMin = smaller(earlyMin);
      else recentMin = smaller(recentMin);
      if (nowMs - lateSinceMs >= VOICE_PATH_SHIFT_AFTER_MS) {
        const steady = earlyMin !== null && recentMin !== null
          && Math.abs(recentMin - earlyMin) <= VOICE_PATH_SHIFT_STEADY_MS;
        if (steady) {
          lateOffsetMs = Math.min(recentMin!, VOICE_PATH_SHIFT_MAX_MS);
          // Over the cap the reports stay late: the hold goes on.
          if (report.lateMs - lateOffsetMs <= VOICE_QUEUE_BUDGET_MS) streak = 0;
        }
        lateSinceMs = steady && streak === 0 ? null : nowMs;
        earlyMin = null;
        recentMin = null;
      }
    }
    l = {
      ...l,
      reportedLateMs: report.lateMs,
      reportedIdleMs: report.idleMs,
      reportedAtMs: nowMs,
      lateSinceMs,
      lateEarlyMinMs: earlyMin,
      lateRecentMinMs: recentMin,
      lateOffsetMs,
      lateStreak: streak,
    };
  }
  if (seq <= l.ackedSeq) return { ...l, acking: true };
  const acked = l.sent.filter(s => s.seq <= seq);
  const newest = acked[acked.length - 1];
  const samples = newest ? [...l.rttSamples, nowMs - newest.atMs].slice(-VOICE_BASE_RTT_SAMPLES) : l.rttSamples;
  return {
    ...l,
    sent: l.sent.filter(s => s.seq > seq),
    acking: true,
    ackedSeq: seq,
    rttSamples: samples,
  };
}

/** Smallest of the recent round-trip samples; null before the first ack. */
export function voiceBaseRttMs(l: VoiceSendLedger): number | null {
  return l.rttSamples.length === 0 ? null : Math.min(...l.rttSamples);
}

/**
 * @param heardAgoMs how long since ANYTHING arrived from this listener
 *   (any signal, not only acks); null if nothing ever did.
 */
export function decideVoiceSend(l: VoiceSendLedger, nowMs: number, heardAgoMs: number | null): VoiceSendDecision {
  const open = (reason: VoiceSendReason): VoiceSendDecision =>
    ({ send: true, reason, oldestAgeMs: null, limitMs: null });
  if (pastGrace(l, nowMs)) return open('no-acking-target');
  if (l.sent.length === 0) return open('nothing-outstanding');
  const base = voiceBaseRttMs(l);
  if (!l.acking || base === null) return open('awaiting-first-ack');
  const oldestAgeMs = nowMs - l.sent[0].atMs;
  const limitMs = base + VOICE_ACK_INTERVAL_MS + VOICE_QUEUE_BUDGET_MS;
  const probeOrHold = (reason: 'told-late' | 'silent'): VoiceSendDecision =>
    l.lastSentAtMs === null || nowMs - l.lastSentAtMs >= VOICE_PROBE_INTERVAL_MS
      ? { send: true, reason: 'probe', oldestAgeMs, limitMs }
      : { send: false, reason, oldestAgeMs, limitMs };

  // A report counts only if it reached us after the oldest unacknowledged
  // packet was sent: an older one (a muted stretch, "nothing from you for
  // 5 s") says nothing about that packet.
  const fresh = l.reportedAtMs !== null && l.reportedAtMs >= l.sent[0].atMs;
  // "Your audio arrives late" is evidence by itself, whatever our own
  // unacknowledged age says: our base round trip is the smallest of our
  // RECENT acks, and a slowly growing queue raises it along with the age,
  // so the limit below is never reached (third review: 3 s of queue, age
  // 4.3 s, limit 4.7 s).
  if (fresh && l.lateStreak >= VOICE_LATE_REPORTS_TO_HOLD) return probeOrHold('told-late');
  if (oldestAgeMs <= limitMs) return { send: true, reason: 'within-budget', oldestAgeMs, limitMs };

  // Past the limit. "Nothing arrives" needs the limit too: after a mute
  // the listener's last report says the same, and only our own packet
  // going unacknowledged tells the two apart.
  const toldLate = fresh && l.reportedIdleMs !== null && l.reportedIdleMs > VOICE_QUEUE_BUDGET_MS;
  // Never heard from: silent for as long as this packet has waited.
  const silentMs = heardAgoMs ?? oldestAgeMs;
  const silent = !toldLate && silentMs >= VOICE_SILENCE_MS;
  if (!toldLate && !silent) return { send: true, reason: 'acks-delayed', oldestAgeMs, limitMs };
  if (silent && silentMs < VOICE_SILENT_GRACE_MS) return { send: true, reason: 'silent-grace', oldestAgeMs, limitMs };
  return probeOrHold(toldLate ? 'told-late' : 'silent');
}

// ----- receive side ------------------------------------------------------

/** The reference transit is the smallest of this many recent arrivals.
 *  A count, for the same reason as `VOICE_BASE_RTT_SAMPLES`; an arrival
 *  is one PACKET (a batch of three frames is one), so this is about 15 s
 *  of batched audio. The sender's `told-late` rule depends on that span:
 *  a queue growing slower than the budget per span is not seen. */
export const VOICE_TRANSIT_SAMPLES = 250;
/** At most one arrival per this long goes into that memory, so it spans
 *  at least 15 s whatever the packet size (a batch is 60 ms of audio, an
 *  unbatched packet 20 ms: counted per packet, the unbatched memory was
 *  5 s, and 5 s of stale audio after a stall filled it). */
export const VOICE_TRANSIT_SAMPLE_MIN_MS = 60;

/** Recent one-way transits (receive time minus the sender's `wts`; the
 *  two clocks' offset cancels in the comparison). */
export type VoiceTransits = number[];

export function initialVoiceTransits(): VoiceTransits {
  return [];
}

export function recordVoiceTransit(t: VoiceTransits, transitMs: number): VoiceTransits {
  return [...t, transitMs].slice(-VOICE_TRANSIT_SAMPLES);
}

/** How much slower than the fastest recent transit this one is. */
export function voiceFrameLateMs(t: VoiceTransits, transitMs: number): number {
  return t.length === 0 ? 0 : Math.max(0, transitMs - Math.min(...t));
}

/**
 * The receiver's lateness floor for its REPORT to the sender: the
 * fastest transit of the capture session, rising by
 * `VOICE_FLOOR_RISE_MS_PER_S`. Unlike the play decision's reference (the
 * fastest of the last `VOICE_TRANSIT_SAMPLES` arrivals, which adapts to
 * a new path within seconds), it does not follow a queue: a queue grows
 * the transit of every arrival, so the fastest RECENT one grows with it,
 * and a slow enough queue was never reported (third review 2026-11-26).
 */
export type VoiceFloor = { transitMs: number; atMs: number };

function floorAt(f: VoiceFloor, nowMs: number): number {
  return f.transitMs + ((nowMs - f.atMs) / 1000) * VOICE_FLOOR_RISE_MS_PER_S;
}

export function foldVoiceFloor(f: VoiceFloor | null, transitMs: number, nowMs: number): VoiceFloor {
  return f === null || transitMs < floorAt(f, nowMs) ? { transitMs, atMs: nowMs } : f;
}

/** How far above the floor this transit is. */
export function voiceLateVsFloor(f: VoiceFloor | null, transitMs: number, nowMs: number): number {
  return f === null ? 0 : Math.max(0, transitMs - floorAt(f, nowMs));
}
