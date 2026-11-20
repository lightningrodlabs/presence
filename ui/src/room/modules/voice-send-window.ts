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
 * `VOICE_QUEUE_BUDGET_MS`, new packets are dropped at the sender instead
 * of joining the queue. One probe goes out every `VOICE_PROBE_INTERVAL_MS`
 * so a recovered link is acknowledged again.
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
}

export type VoiceSendReason =
  | 'nothing-outstanding'
  | 'awaiting-first-ack'
  | 'no-acking-target'
  | 'within-budget'
  | 'probe'
  | 'queue-over-budget';

export interface VoiceSendDecision {
  send: boolean;
  reason: VoiceSendReason;
  oldestAgeMs: number | null;
  limitMs: number | null;
}

export function initialVoiceSendLedger(): VoiceSendLedger {
  return { sent: [], firstSentAtMs: null, lastSentAtMs: null, acking: false, ackedSeq: 0, rttSamples: [] };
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

export function recordVoiceAck(l: VoiceSendLedger, seq: number, nowMs: number): VoiceSendLedger {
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

export function decideVoiceSend(l: VoiceSendLedger, nowMs: number): VoiceSendDecision {
  const open = (reason: VoiceSendReason): VoiceSendDecision =>
    ({ send: true, reason, oldestAgeMs: null, limitMs: null });
  if (pastGrace(l, nowMs)) return open('no-acking-target');
  if (l.sent.length === 0) return open('nothing-outstanding');
  const base = voiceBaseRttMs(l);
  if (!l.acking || base === null) return open('awaiting-first-ack');
  const oldestAgeMs = nowMs - l.sent[0].atMs;
  const limitMs = base + VOICE_ACK_INTERVAL_MS + VOICE_QUEUE_BUDGET_MS;
  if (oldestAgeMs <= limitMs) return { send: true, reason: 'within-budget', oldestAgeMs, limitMs };
  if (l.lastSentAtMs === null || nowMs - l.lastSentAtMs >= VOICE_PROBE_INTERVAL_MS) {
    return { send: true, reason: 'probe', oldestAgeMs, limitMs };
  }
  return { send: false, reason: 'queue-over-budget', oldestAgeMs, limitMs };
}

// ----- receive side ------------------------------------------------------

/** The reference transit is the smallest of this many recent arrivals.
 *  A count, for the same reason as `VOICE_BASE_RTT_SAMPLES`. */
export const VOICE_TRANSIT_SAMPLES = 250;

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
