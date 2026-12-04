/**
 * The filmstrip's per-target state for a set of targets: one link policy
 * state (`filmstrip-target-link.ts`), one acknowledgement ledger and one
 * pacer (`filmstrip-ack-window.ts`) per target.
 *
 * Design: `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`
 * (D1 to D5). Replaced the carrier's two per-peer maps (ledgers and
 * latest reports) and the rule that one clip waits for every target
 * (deleted 2026-12-03). `FilmstripCarrier` and the link simulations
 * (`__tests__/link-sim.ts`) both run these functions, so the simulations
 * test the code that ships.
 *
 * Every function is pure: state in, new state out. This file reads no
 * clock. It holds no threshold of its own.
 */

import {
  chargePacer,
  decideTargetAdmission,
  expireUnacked,
  initialAckLedger,
  initialPacer,
  isOlderReport,
  queueExists,
  recordReport,
  recordSent,
  refillPacer,
  type AckLedger,
  type TargetPacer,
} from './filmstrip-ack-window.js';
import { FILMSTRIP_FEEDBACK_WINDOW_MAX_MS, type RxReport } from './filmstrip-feedback-policy.js';
import type { TargetDemand } from './filmstrip-rate-policy.js';
import {
  decideTargetLink,
  initialTargetLink,
  type TargetLinkEvent,
  type TargetLinkParams,
  type TargetLinkPhase,
  type TargetLinkReason,
  type TargetLinkState,
} from './filmstrip-target-link.js';

export type TargetState = {
  link: TargetLinkState;
  ledger: AckLedger;
  pacer: TargetPacer;
  /**
   * Send time of the newest clip a report acknowledged. The next report's
   * sent rate is measured from here: the bytes it newly acknowledges over
   * the time in which we sent them.
   */
  ackedThroughAtMs: number | null;
  lastReportAtMs: number | null;
  lastSilenceAtMs: number | null;
};

export type TargetsState = ReadonlyMap<string, TargetState>;

/** One change of a target's allowed rate or phase, for the log and the encode level. */
export type TargetChange = {
  peer: string;
  fromBps: number;
  toBps: number;
  phase: TargetLinkPhase;
  fromPhase: TargetLinkPhase;
  reason: TargetLinkReason;
  ceilingBps: number | null;
};

const EMPTY: TargetsState = new Map();

export function emptyTargets(): TargetsState {
  return EMPTY;
}

function newTarget(params: TargetLinkParams | undefined): TargetState {
  return {
    link: initialTargetLink(params),
    ledger: initialAckLedger(),
    pacer: initialPacer(),
    ackedThroughAtMs: null,
    lastReportAtMs: null,
    lastSilenceAtMs: null,
  };
}

/**
 * Drops peers not in `peers`, adds new ones in search at the start rate.
 * A target that leaves loses its ceiling with its ledger (D2). An
 * unchanged set returns the same state.
 */
export function syncTargets(
  s: TargetsState,
  peers: Iterable<string>,
  params?: TargetLinkParams,
): TargetsState {
  const wanted = new Set(peers);
  let same = wanted.size === s.size;
  if (same) for (const p of wanted) if (!s.has(p)) same = false;
  if (same) return s;
  const next = new Map<string, TargetState>();
  for (const p of wanted) next.set(p, s.get(p) ?? newTarget(params));
  return next;
}

/** Refills each pacer and decides per target. Changes no ledger. */
export function admitClip(
  s: TargetsState,
  clipBytes: number,
  nowMs: number,
): { state: TargetsState; admitted: string[] } {
  const next = new Map<string, TargetState>();
  const admitted: string[] = [];
  for (const [peer, t] of s) {
    const pacer = refillPacer(t.pacer, t.link.allowedBps, clipBytes, nowMs);
    next.set(peer, { ...t, pacer });
    const d = decideTargetAdmission({
      ledger: t.ledger,
      pacer,
      allowedBps: t.link.allowedBps,
      clipBytes,
      nowMs,
    });
    if (d.admit) admitted.push(peer);
  }
  return { state: next, admitted };
}

/** Charges the pacer and records the clip for each admitted peer. */
export function recordClipSent(
  s: TargetsState,
  admitted: string[],
  seq: number,
  bytes: number,
  nowMs: number,
): TargetsState {
  const next = new Map(s);
  for (const peer of admitted) {
    const t = s.get(peer);
    if (!t) continue;
    next.set(peer, {
      ...t,
      pacer: chargePacer(t.pacer, bytes),
      ledger: recordSent(expireUnacked(t.ledger, nowMs), seq, bytes, nowMs),
    });
  }
  return next;
}

/**
 * What we sent in the time the report covers: the bytes the report newly
 * acknowledges, over the time in which we sent them. The receiver's rate
 * is the same clips over the time in which they ARRIVED, so the two
 * differ only when a queue grows or shrinks, whatever the pacer skipped.
 * Null when the report gives no measure (it acknowledges nothing new, or
 * one clip with nothing before it).
 */
function sentRate(
  t: TargetState,
  report: RxReport,
): { sentBps: number } | null {
  const { ledger } = t;
  if (report.seq === undefined || ledger.highestSentSeq === null) return null;
  if (report.seq > ledger.highestSentSeq) return null;
  const acked = ledger.sent.filter(c => c.seq <= report.seq!);
  if (acked.length === 0) return null;
  const first = acked[0];
  const last = acked[acked.length - 1];
  // A gap in our sending longer than the receiver's own window limit (a
  // pause, a hold): the receiver started a new window at the first clip
  // after it, so the measure starts there too.
  const gapMs = t.ackedThroughAtMs === null ? 0 : first.atMs - t.ackedThroughAtMs;
  const fresh = t.ackedThroughAtMs === null || gapMs > FILMSTRIP_FEEDBACK_WINDOW_MAX_MS;
  const fromMs = fresh ? first.atMs : t.ackedThroughAtMs!;
  const bytes = acked.reduce((sum, c) => sum + c.bytes, 0) - (fresh ? first.bytes : 0);
  const spanMs = last.atMs - fromMs;
  if (spanMs <= 0 || bytes <= 0) return null;
  return { sentBps: (bytes * 8 * 1000) / spanMs };
}

/**
 * A gap in our sending that the report spans: the time from the newest
 * clip acknowledged before to the first clip this report newly
 * acknowledges, when it is longer than the receiver's own window limit (a
 * cadence pause, a hold). 0 otherwise. The wait before a try counts clean
 * time only, so `applyReport` moves its start by this, also for a report
 * that gives no rate measure (one clip per second after a pause).
 */
function sendingGapMs(t: TargetState, report: RxReport): number {
  const { ledger } = t;
  if (t.ackedThroughAtMs === null) return 0;
  if (report.seq === undefined || ledger.highestSentSeq === null) return 0;
  if (report.seq > ledger.highestSentSeq) return 0;
  const first = ledger.sent.find(c => c.seq <= report.seq!);
  if (!first) return 0;
  const gapMs = first.atMs - t.ackedThroughAtMs;
  return gapMs > FILMSTRIP_FEEDBACK_WINDOW_MAX_MS ? gapMs : 0;
}

/** The newest clip of ours the report acknowledges, if it acknowledges any. */
function newestAcked(ledger: AckLedger, report: RxReport): { bytes: number; atMs: number } | null {
  if (report.seq === undefined || ledger.highestSentSeq === null) return null;
  if (report.seq > ledger.highestSentSeq) return null;
  const acked = ledger.sent.filter(c => c.seq <= report.seq!);
  return acked.length === 0 ? null : acked[acked.length - 1];
}

function changeOf(
  peer: string,
  before: TargetLinkState,
  after: TargetLinkState,
  reason: TargetLinkReason,
): TargetChange | null {
  if (before.allowedBps === after.allowedBps && before.phase === after.phase) return null;
  return {
    peer,
    fromBps: before.allowedBps,
    toBps: after.allowedBps,
    phase: after.phase,
    fromPhase: before.phase,
    reason,
    ceilingBps: after.ceilingBps,
  };
}

/**
 * One report from one target. An unknown peer and an older report change
 * nothing. The report always reaches the ledger. It reaches the link
 * policy only if it acknowledges clips we can measure a sent rate from:
 * a report with nothing new to acknowledge (we sent nothing, as in a
 * cadence pause) says nothing about the rate, and time with nothing sent
 * is not clean time.
 */
export function applyReport(
  s: TargetsState,
  peer: string,
  report: RxReport,
  nowMs: number,
  maxBps: number,
  params?: TargetLinkParams,
): { state: TargetsState; change: TargetChange | null } {
  const t = s.get(peer);
  if (!t || isOlderReport(t.ledger, report)) return { state: s, change: null };
  const measured = sentRate(t, report);
  const ledger = recordReport(t.ledger, report, nowMs);
  // The wait before a try counts clean time only: a gap in our sending moves its start.
  const gapMs = sendingGapMs(t, report);
  let link: TargetLinkState =
    gapMs > 0 && t.link.cleanSinceMs !== null
      ? { ...t.link, cleanSinceMs: t.link.cleanSinceMs + gapMs }
      : t.link;
  let change: TargetChange | null = null;
  const newest = newestAcked(t.ledger, report);
  const firstAck = t.lastReportAtMs === null && newest !== null && measured === null;
  if (firstAck) {
    // The first report, for the one clip sent before any acknowledgement
    // (`decideTargetAdmission`): its crossing time bounds the start rate.
    const d = decideTargetLink({
      state: link,
      event: {
        type: 'first-ack',
        nowMs,
        clipBytes: newest!.bytes,
        transitMs: nowMs - newest!.atMs - report.windowMs,
      },
      maxBps,
      params,
    });
    change = changeOf(peer, t.link, d.state, d.reason);
    link = d.state;
  }
  if (measured !== null) {
    const event: TargetLinkEvent = {
      type: 'report',
      nowMs,
      rxBps: report.rxBps,
      delayRiseMs: report.delayRiseMs,
      sentBps: measured.sentBps,
      queued: queueExists(ledger, nowMs),
    };
    const d = decideTargetLink({ state: link, event, maxBps, params });
    change = changeOf(peer, t.link, d.state, d.reason);
    link = d.state;
  }
  const next = new Map(s).set(peer, {
    ...t,
    link,
    ledger,
    // Also when no rate was measured: the next report measures from here.
    // After the first report it measures from now: we sent nothing while
    // we waited for it, and that wait is no part of the sent rate.
    ackedThroughAtMs: firstAck ? nowMs : newest !== null ? newest.atMs : t.ackedThroughAtMs,
    lastReportAtMs: nowMs,
  });
  return { state: next, change };
}

/**
 * Silence events (D3). A target gets one only if it reported before and
 * holds a clip that is unacknowledged past `staleMs`, counted from the
 * newest of its last report, its last silence event and that clip's
 * send. A target we sent nothing to gets none.
 */
export function tickTargets(
  s: TargetsState,
  nowMs: number,
  staleMs: number,
  maxBps: number,
  params?: TargetLinkParams,
): { state: TargetsState; changes: TargetChange[] } {
  let next: Map<string, TargetState> | null = null;
  const changes: TargetChange[] = [];
  for (const [peer, t] of s) {
    if (t.lastReportAtMs === null) continue;
    const ledger = expireUnacked(t.ledger, nowMs);
    if (ledger.sent.length === 0) continue;
    const since = Math.max(t.lastReportAtMs, t.lastSilenceAtMs ?? 0, ledger.sent[0].atMs);
    if (nowMs - since <= staleMs) continue;
    const d = decideTargetLink({ state: t.link, event: { type: 'silence', nowMs }, maxBps, params });
    const change = changeOf(peer, t.link, d.state, d.reason);
    if (change) changes.push(change);
    next = next ?? new Map(s);
    next.set(peer, { ...t, link: d.state, lastSilenceAtMs: nowMs });
  }
  return { state: next ?? s, changes };
}

/** What the targets ask of the one encode. Null with no targets. */
export function targetDemand(s: TargetsState): TargetDemand | null {
  let top: TargetState | null = null;
  const ceilingsBps: number[] = [];
  for (const t of s.values()) {
    if (top === null || t.link.allowedBps > top.link.allowedBps) top = t;
    if (t.link.ceilingBps !== null) ceilingsBps.push(t.link.ceilingBps);
    // A target in an episode with no ceiling yet stands in with its cut
    // rate. Beside faster targets its every clip is large, the episode
    // then never ends (one clip outlasts the queue budget), and without
    // this the clip-block rule had no rate to protect it with.
    else if (t.link.phase === 'episode') ceilingsBps.push(t.link.allowedBps);
  }
  if (top === null) return null;
  return { bps: top.link.allowedBps, searching: top.link.phase === 'search', ceilingsBps };
}

/** The share of the last logged rate by which a rate must move to be logged again. Forensics only; NOT liveness. */
const TARGET_LOG_STEP = 0.15;

/**
 * The log rule for `FilmstripTarget` lines: every phase change, and every
 * change of 15% or more from the rate last logged for that target.
 */
export function shouldLogTargetChange(lastLoggedBps: number | null, c: TargetChange): boolean {
  if (c.phase !== c.fromPhase) return true;
  const base = lastLoggedBps ?? c.fromBps;
  return base > 0 && Math.abs(c.toBps - base) / base >= TARGET_LOG_STEP - 1e-9;
}
