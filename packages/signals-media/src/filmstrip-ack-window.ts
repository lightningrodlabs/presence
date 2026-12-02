// Copied from presence ui/src/room/modules/filmstrip-ack-window.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
// Two rules here differ from Presence dfb7458. Presence took both when it adopted this file (2026-12-02):
// 1. `isOlderReport` names a report whose seq is below the highest in-range seq already reported, and `recordReport` leaves the ledger unchanged for it (a reordered report must not move the window back to an older picture of the link). `FilmstripCarrier.receiveFeedback` drops such a report before it reaches the policy's feedback too. Two reports at the SAME seq delivered out of order cannot be ordered (the report carries nothing else to order by), so the later-delivered one applies.
// 2. A report never acknowledges more than we sent: `recordSent` tracks `highestSentSeq`, and `recordReport` clamps `report.seq` to it. A report above it (a receiver still holding a previous session's high-water after our numbering restarted) sets no ordering baseline, so the receiver's true reports that follow are not dropped as older. Presence takes `Math.max` of the raw seq.
//    Cost of the clamp: a receiver that still holds a previous session's high-water sends out-of-range reports until its receive window resets (a stop, or 5 s of inactivity). During that time the window bounds only the bytes sent between two reports, and the reorder guard in 1 is off for that target.
/**
 * Sender-side acknowledgement window for filmstrip clips (spec
 * `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`, D7).
 *
 * The 2026-11-19 mobile run: the laptop's upload carried about 25 kbps.
 * The existing cadence pause (`decideSignalsMediaCadence`) stopped its
 * video 11 s after it started, but by then about 250 KB were queued, and
 * the queue took two minutes to drain, holding voice and pings behind it.
 * Queued data cannot be withdrawn, so the bound has to apply before the
 * send: a clip goes out only while the bytes no receiver has acknowledged
 * (`RxReport.seq`) fit the window.
 *
 * Every constant bounds the queue we build on the shared ordered stream,
 * on the filmstrip clock, declared NOT liveness (working agreement 2).
 * This file reads no time.
 */

import { FILMSTRIP_DELAY_RISE_CLEAN_MS } from './filmstrip-rate-policy.js';
import type { RxReport } from './filmstrip-feedback-policy.js';

/** The window before the first report, and its floor. About 1.3 s of
 *  queue at 25 kbps. */
export const FILMSTRIP_INITIAL_WINDOW_BYTES = 4000;
/** A report whose delay rise is past the clean bound sets the window to
 *  this much of what arrived. */
export const FILMSTRIP_MAX_QUEUE_MS = 2000;
/** The window's ceiling: under the 1.25 MB QUIC stream window kitsune2
 *  keeps, which is where the queue stops being ours to bound. */
export const FILMSTRIP_MAX_WINDOW_BYTES = 1_000_000;
/**
 * A target that has not acknowledged anything this long after our first
 * clip to it predates D7 and is not waited for. A receiver of this build
 * reports within about a second of the first clip arriving.
 */
export const FILMSTRIP_ACK_GRACE_MS = 10_000;
/**
 * A clip unacknowledged this long is given up as lost, so the window
 * reopens (review wave 2026-11-26). A send that failed, or a report that
 * failed, is swallowed, and without this one such clip kept video from
 * every target until the capture restarted. On a link that is really
 * stalled this admits one clip per interval, and the cadence sheds video
 * on silence long before. Serves filmstrip send pacing; NOT liveness.
 */
export const FILMSTRIP_ACK_STALL_MS = 10_000;

export type AckLedger = {
  /** Clips sent and not yet acknowledged, in seq order. */
  sent: Array<{ seq: number; bytes: number; atMs: number }>;
  firstSentAtMs: number | null;
  /** The target has acknowledged at least once. */
  acking: boolean;
  ackedSeq: number | null;
  /** Highest seq sent to this target (divergence 2 in the header). */
  highestSentSeq: number | null;
  /** Highest report seq that did not exceed `highestSentSeq` when it
   *  arrived: the baseline `isOlderReport` orders against. */
  reportedSeq: number | null;
  /** Bytes this target may have unacknowledged. */
  windowBytes: number;
};

export function initialAckLedger(): AckLedger {
  return {
    sent: [],
    firstSentAtMs: null,
    acking: false,
    ackedSeq: null,
    highestSentSeq: null,
    reportedSeq: null,
    windowBytes: FILMSTRIP_INITIAL_WINDOW_BYTES,
  };
}

export function recordSent(l: AckLedger, seq: number, bytes: number, nowMs: number): AckLedger {
  return {
    ...l,
    sent: [...l.sent, { seq, bytes, atMs: nowMs }],
    firstSentAtMs: l.firstSentAtMs ?? nowMs,
    highestSentSeq: l.highestSentSeq === null ? seq : Math.max(l.highestSentSeq, seq),
  };
}

/**
 * A report that acknowledges less than one already applied: it was sent
 * before that one and overtaken on the way (direct signals do not keep
 * their order). Its rate and delay describe an older window, so it
 * changes nothing (port divergence 1 from Presence dfb7458, see the file
 * header). Ordered only against `reportedSeq`, a seq we had sent when it
 * was reported, never against a report of a seq we never sent
 * (divergence 2). A report at the same seq is new (an idle window
 * closing while the sender holds clips back reports the same seq again),
 * and one without a seq (a pre-D7 receiver) cannot be ordered.
 */
export function isOlderReport(l: AckLedger, report: RxReport): boolean {
  return report.seq !== undefined && l.reportedSeq !== null && report.seq < l.reportedSeq;
}

/**
 * One report from this target. Its `seq` acknowledges clips; its delay
 * rise moves the window. A clean report doubles it: the rate the report
 * shows is only what we sent, a lower bound, so sizing the window from
 * it would hold an idle link at one clip per report (closed-loop
 * simulation, 2026-11-19). A rise past the clean bound means the queue
 * is growing, so what arrived is the link: the window becomes
 * `FILMSTRIP_MAX_QUEUE_MS` of it.
 */
export function recordReport(l: AckLedger, report: RxReport): AckLedger {
  if (isOlderReport(l, report)) return l;
  // Never acknowledge what was never sent (divergence 2): clamp to the
  // highest seq sent, and with nothing sent acknowledge nothing.
  const inRange = report.seq !== undefined && l.highestSentSeq !== null && report.seq <= l.highestSentSeq;
  const acked =
    report.seq === undefined || l.highestSentSeq === null ? undefined : Math.min(report.seq, l.highestSentSeq);
  const ackedSeq =
    acked === undefined ? l.ackedSeq : l.ackedSeq === null ? acked : Math.max(l.ackedSeq, acked);
  const reportedSeq =
    inRange ? (l.reportedSeq === null ? report.seq! : Math.max(l.reportedSeq, report.seq!)) : l.reportedSeq;
  const sent = ackedSeq === null ? l.sent : l.sent.filter(c => c.seq > ackedSeq);
  const left = sent.reduce((sum, c) => sum + c.bytes, 0);
  const windowBytes =
    report.delayRiseMs >= FILMSTRIP_DELAY_RISE_CLEAN_MS
      ? Math.max(FILMSTRIP_INITIAL_WINDOW_BYTES, (report.rxBps / 8) * (FILMSTRIP_MAX_QUEUE_MS / 1000))
      : left <= l.windowBytes / 2
        ? Math.min(FILMSTRIP_MAX_WINDOW_BYTES, l.windowBytes * 2)
        : l.windowBytes;
  return { ...l, windowBytes, acking: l.acking || report.seq !== undefined, ackedSeq, reportedSeq, sent };
}

/** The ledger without the clips given up as lost (`FILMSTRIP_ACK_STALL_MS`). */
export function expireUnacked(l: AckLedger, nowMs: number): AckLedger {
  const sent = l.sent.filter(c => nowMs - c.atMs < FILMSTRIP_ACK_STALL_MS);
  return sent.length === l.sent.length ? l : { ...l, sent };
}

export function outstandingBytes(l: AckLedger): number {
  return l.sent.reduce((sum, c) => sum + c.bytes, 0);
}

export type ClipAdmission = {
  admit: boolean;
  reason: 'no-acking-target' | 'within-window' | 'window-full';
};

/**
 * A clip goes out if every target we wait for has it inside its window.
 * A target with nothing outstanding always admits one, so a clip larger
 * than the window still goes, one at a time.
 */
export function decideClipAdmission(input: {
  /** One ledger per current signals target. */
  ledgers: AckLedger[];
  clipBytes: number;
  nowMs: number;
}): ClipAdmission {
  const waitedFor = input.ledgers.map(l => expireUnacked(l, input.nowMs)).filter(
    l => l.acking || l.firstSentAtMs === null || input.nowMs - l.firstSentAtMs < FILMSTRIP_ACK_GRACE_MS,
  );
  if (waitedFor.length === 0) return { admit: true, reason: 'no-acking-target' };
  const full = waitedFor.some(l => {
    const out = outstandingBytes(l);
    return out > 0 && out + input.clipBytes > l.windowBytes;
  });
  return full ? { admit: false, reason: 'window-full' } : { admit: true, reason: 'within-window' };
}
