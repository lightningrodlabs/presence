// Copied from presence ui/src/room/modules/__tests__/filmstrip-ack-window.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
import { describe, expect, test } from 'vitest';
import {
  expireUnacked,
  FILMSTRIP_ACK_STALL_MS,
  decideClipAdmission,
  FILMSTRIP_ACK_GRACE_MS,
  FILMSTRIP_INITIAL_WINDOW_BYTES,
  FILMSTRIP_MAX_QUEUE_MS,
  FILMSTRIP_MAX_WINDOW_BYTES,
  initialAckLedger,
  isOlderReport,
  outstandingBytes,
  recordReport,
  recordSent,
  ackLagMs,
  chargePacer,
  decideTargetAdmission,
  FILMSTRIP_ACK_LAG_MAX_MS,
  FILMSTRIP_ACK_LAG_SAMPLES,
  FILMSTRIP_MIN_CLIP_INTERVAL_MS,
  FILMSTRIP_QUEUE_BUDGET_MS,
  initialPacer,
  queueExists,
  refillPacer,
  targetWindowBytes,
  type AckLedger,
  type TargetAdmission,
  type TargetPacer,
} from '../filmstrip-ack-window.js';
import type { RxReport } from '../filmstrip-feedback-policy.js';

function sent(...clips: Array<[seq: number, bytes: number]>): AckLedger {
  let l = initialAckLedger();
  for (const [seq, bytes] of clips) l = recordSent(l, seq, bytes, 0);
  return l;
}

const clean = (seq?: number, rxBps = 50_000): RxReport =>
  ({ v: 1, rxBps, delayRiseMs: 0, windowMs: 1000, ...(seq === undefined ? {} : { seq }) });
const rising = (rxBps: number, seq?: number): RxReport =>
  ({ v: 1, rxBps, delayRiseMs: 1200, windowMs: 1000, ...(seq === undefined ? {} : { seq }) });

describe('the ack ledger', () => {
  test('outstanding is the bytes of clips above the last ack', () => {
    let l = sent([1, 100], [2, 200], [3, 400]);
    expect(outstandingBytes(l)).toBe(700);
    l = recordReport(l, clean(2), 0);
    expect(outstandingBytes(l)).toBe(400);
    expect(l.acking).toBe(true);
  });

  test('an older ack never un-acknowledges clips', () => {
    const l = recordReport(recordReport(sent([1, 100], [2, 200]), clean(2), 0), clean(1), 0);
    expect(outstandingBytes(l)).toBe(0);
  });

  test('a report without seq moves the window but acknowledges nothing', () => {
    const l = recordReport(sent([1, 100]), clean(), 0);
    expect(outstandingBytes(l)).toBe(100);
    expect(l.acking).toBe(false);
  });
});

describe('the window', () => {
  test('starts at FILMSTRIP_INITIAL_WINDOW_BYTES', () => {
    expect(initialAckLedger().windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
  });

  test('doubles on each clean report, up to FILMSTRIP_MAX_WINDOW_BYTES', () => {
    let l = initialAckLedger();
    l = recordReport(l, clean(0), 0);
    expect(l.windowBytes).toBe(2 * FILMSTRIP_INITIAL_WINDOW_BYTES);
    for (let i = 0; i < 30; i++) l = recordReport(l, clean(0), 0);
    expect(l.windowBytes).toBe(FILMSTRIP_MAX_WINDOW_BYTES);
  });

  test('a delay rise past the clean bound sets it to FILMSTRIP_MAX_QUEUE_MS of what arrived', () => {
    let l = initialAckLedger();
    for (let i = 0; i < 10; i++) l = recordReport(l, clean(0), 0);
    l = recordReport(l, rising(200_000), 0);
    expect(l.windowBytes).toBe((200_000 / 8) * (FILMSTRIP_MAX_QUEUE_MS / 1000));
  });

  test('never below the initial window', () => {
    expect(recordReport(initialAckLedger(), rising(100), 0).windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
  });
});

describe('decideClipAdmission', () => {
  const at = (nowMs: number, ledgers: AckLedger[], clipBytes: number) =>
    decideClipAdmission({ ledgers, clipBytes, nowMs });

  test('nothing outstanding admits even a clip larger than the window', () => {
    expect(at(0, [initialAckLedger()], 50_000)).toEqual({ admit: true, reason: 'within-window' });
  });

  test('a clip that would overflow the window is held back', () => {
    const l = sent([1, FILMSTRIP_INITIAL_WINDOW_BYTES - 1000]);
    expect(at(100, [l], 1000).admit).toBe(true);
    expect(at(100, [l], 1001)).toEqual({ admit: false, reason: 'window-full' });
  });

  test('any target with the clip outside its window holds it back', () => {
    const quick = recordReport(sent([1, 3000]), clean(1), 0);
    const behind = sent([1, 3000]);
    expect(at(100, [quick, behind], 1001).admit).toBe(false);
  });

  test('a target that never acked within FILMSTRIP_ACK_GRACE_MS of our first send is not waited for (an older build)', () => {
    const old = recordSent(initialAckLedger(), 1, 20_000, 0);
    expect(at(FILMSTRIP_ACK_GRACE_MS - 1, [old], 1000).admit).toBe(false);
    expect(at(FILMSTRIP_ACK_GRACE_MS, [old], 1000)).toEqual({ admit: true, reason: 'no-acking-target' });
  });

  // Review wave 2026-11-26: "however late" wedged video to every target
  // when one clip or its report was lost (a send or a report that failed
  // is swallowed, so the ledger never learns).
  test('a target that acked once is waited for while its oldest unacknowledged clip is younger than FILMSTRIP_ACK_STALL_MS', () => {
    const l = recordSent(recordReport(sent([1, 10]), clean(1), 0), 2, 20_000, 1000);
    expect(at(1000 + FILMSTRIP_ACK_STALL_MS - 1, [l], 1000).admit).toBe(false);
  });

  test('past that, the clip is given up as lost and the next one goes out', () => {
    const l = recordSent(recordReport(sent([1, 10]), clean(1), 0), 2, 20_000, 1000);
    expect(at(1000 + FILMSTRIP_ACK_STALL_MS, [l], 1000).admit).toBe(true);
    const expired = expireUnacked(l, 1000 + FILMSTRIP_ACK_STALL_MS);
    expect(expired.sent).toEqual([]);
    expect(expireUnacked(l, 1000 + FILMSTRIP_ACK_STALL_MS - 1).sent).toHaveLength(1);
  });

  test('a stalled target then gets one clip per FILMSTRIP_ACK_STALL_MS, not a stream', () => {
    let l = recordSent(recordReport(sent([1, 10]), clean(1), 0), 2, 20_000, 1000);
    const t = 1000 + FILMSTRIP_ACK_STALL_MS;
    l = recordSent(expireUnacked(l, t), 3, 20_000, t);
    expect(at(t + 1, [l], 1000).admit).toBe(false);
  });

  test('no targets admits', () => {
    expect(at(0, [], 1000)).toEqual({ admit: true, reason: 'no-acking-target' });
  });
});

describe('window growth needs the pipe to keep up (closed-loop simulation, 2026-11-19)', () => {
  test('a clean report that leaves more than half the window unacknowledged does not grow it', () => {
    let l = initialAckLedger();
    l = recordSent(l, 1, 1000, 0);
    l = recordSent(l, 2, FILMSTRIP_INITIAL_WINDOW_BYTES / 2 + 1, 0);
    l = recordReport(l, clean(1), 0);
    expect(l.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
  });
  test('one that leaves half or less does', () => {
    let l = initialAckLedger();
    l = recordSent(l, 1, 1000, 0);
    l = recordSent(l, 2, FILMSTRIP_INITIAL_WINDOW_BYTES / 2, 0);
    l = recordReport(l, clean(1), 0);
    expect(l.windowBytes).toBe(2 * FILMSTRIP_INITIAL_WINDOW_BYTES);
  });
});

/**
 * The port's own (Review Focus 1): reports ride direct signals, which do
 * not keep their order. Declared divergence from Presence dfb7458, see
 * the header of `filmstrip-ack-window.ts`.
 */
describe('a report older than the newest one', () => {
  test('changes nothing: no window collapse, no acknowledgement lowered', () => {
    const l = recordReport(sent([0, 1000], [1, 1000], [2, 1000]), clean(2), 0);
    expect(l.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES * 2);
    const after = recordReport(l, rising(1000, 1), 0);
    expect(after).toBe(l);
    expect(isOlderReport(l, rising(1000, 1))).toBe(true);
  });

  test('changes nothing: no window growth either', () => {
    const l = recordReport(sent([0, 1000], [1, 3000], [2, 1000]), rising(8_000, 2), 0);
    expect(recordReport(l, clean(1), 0)).toBe(l);
  });

  test('a report at the same seq, or with no seq, is not older', () => {
    const l = recordReport(sent([0, 1000]), clean(0), 0);
    expect(isOlderReport(l, clean(0))).toBe(false);
    expect(isOlderReport(l, clean())).toBe(false);
    expect(isOlderReport(initialAckLedger(), clean(0))).toBe(false);
  });
});

/**
 * The port's own (Task 5 review, Important 1): a receiver can report a
 * seq we never sent (it still holds a previous session's high-water after
 * our numbering restarted). Such a report acknowledges at most what we
 * sent, and sets no baseline that would make later true reports "older".
 */
describe('a report of a seq we never sent', () => {
  test('acknowledges no more than the highest seq sent', () => {
    const l = recordReport(sent([0, 1000], [1, 1000], [2, 1000]), clean(500), 0);
    expect(l.ackedSeq).toBe(2);
    expect(l.highestSentSeq).toBe(2);
  });

  test('sent 0..2, report 500, then a report of 3 (after sending 3) acknowledges it', () => {
    let l = recordReport(sent([0, 1000], [1, 1000], [2, 1000]), clean(500), 0);
    l = recordSent(l, 3, 1000, 0);
    expect(outstandingBytes(l)).toBe(1000);
    const after = recordReport(l, clean(3), 0);
    expect(after).not.toBe(l);
    expect(after.ackedSeq).toBe(3);
    expect(outstandingBytes(after)).toBe(0);
  });

  test('a true report below the clamped acknowledgement still applies its feedback', () => {
    let l = sent(...Array.from({ length: 46 }, (_, i) => [i, 100] as [number, number]));
    l = recordReport(l, clean(500), 0); // clamped to 45
    l = recordSent(l, 46, 100, 0);
    expect(isOlderReport(l, rising(1000, 40))).toBe(false);
    const after = recordReport(l, rising(1000, 40), 0);
    expect(after.ackedSeq).toBe(45); // never lowered
    expect(after.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES); // the rise applied
    expect(outstandingBytes(after)).toBe(100);
  });

  test('a report with nothing sent acknowledges nothing', () => {
    const l = recordReport(initialAckLedger(), clean(7), 0);
    expect(l.ackedSeq).toBeNull();
    expect(l.acking).toBe(true);
    const next = recordSent(l, 8, 500, 0);
    expect(recordReport(next, clean(8), 0).ackedSeq).toBe(8);
  });
});

// Spec `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`, D4 and D5.
const report = (seq: number | undefined, more: Partial<RxReport> = {}): RxReport =>
  ({ v: 1, rxBps: 0, delayRiseMs: 0, windowMs: 1000, ...(seq === undefined ? {} : { seq }), ...more });

describe('ack lag', () => {
  test('a report gives a lag sample from the newest acknowledged clip', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 1000);
    l = recordSent(l, 1, 5000, 1100);
    l = recordReport(l, report(1), 1350);
    expect(ackLagMs(l)).toBe(250);
  });

  test('ackLagMs is 0 with no sample', () => {
    expect(ackLagMs(initialAckLedger())).toBe(0);
  });

  test('ackLagMs is the smallest recent sample, clamped to 1000', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 0);
    l = recordReport(l, report(0), 1500);
    expect(ackLagMs(l)).toBe(FILMSTRIP_ACK_LAG_MAX_MS);
    l = recordSent(l, 1, 5000, 2000);
    l = recordReport(l, report(1), 2400);
    l = recordSent(l, 2, 5000, 3000);
    l = recordReport(l, report(2), 3250);
    l = recordSent(l, 3, 5000, 4000);
    l = recordReport(l, report(3), 4600);
    expect(ackLagMs(l)).toBe(250);
  });

  test('only the last FILMSTRIP_ACK_LAG_SAMPLES samples count', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 0);
    l = recordReport(l, report(0), 100);
    for (let i = 1; i <= FILMSTRIP_ACK_LAG_SAMPLES; i++) {
      l = recordSent(l, i, 5000, i * 1000);
      l = recordReport(l, report(i), i * 1000 + 400);
    }
    expect(l.ackLags).toHaveLength(FILMSTRIP_ACK_LAG_SAMPLES);
    expect(ackLagMs(l)).toBe(400);
  });

  // Review Focus 2.
  test('a report above the highest seq sent gives no sample', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 1000);
    l = recordReport(l, report(500), 1350);
    expect(l.ackLags).toEqual([]);
    expect(ackLagMs(l)).toBe(0);
  });

  test('an older report gives no sample and no negative lag', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 1000);
    l = recordSent(l, 1, 5000, 1100);
    l = recordReport(l, report(1), 1350);
    const after = recordReport(l, report(0), 1400);
    expect(after).toBe(l);
    expect(after.ackLags).toEqual([250]);
  });

  test('a report that acknowledges nothing new gives no sample', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 1000);
    l = recordReport(l, report(0), 1200);
    l = recordReport(l, report(0), 2200);
    expect(l.ackLags).toEqual([200]);
  });

  test('a report without seq gives no sample', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 1000);
    l = recordReport(l, report(undefined), 1200);
    expect(l.ackLags).toEqual([]);
  });
});

describe('queueExists', () => {
  test('oldest unacknowledged clip older than lag + 300 ms', () => {
    let l = recordSent(initialAckLedger(), 0, 5000, 1000);
    l = recordSent(l, 1, 5000, 1100);
    l = recordReport(l, report(0), 1250); // lag 250, clip 1 (sent at 1100) is left
    expect(ackLagMs(l)).toBe(250);
    expect(queueExists(l, 1100 + 549)).toBe(false);
    expect(queueExists(l, 1100 + 551)).toBe(true);
  });

  test('false with nothing unacknowledged', () => {
    expect(queueExists(initialAckLedger(), 99_999)).toBe(false);
    expect(FILMSTRIP_QUEUE_BUDGET_MS).toBe(300);
  });
});

describe('targetWindowBytes', () => {
  test('800 kbps and 250 ms lag is 155000 bytes', () => {
    expect(targetWindowBytes(800_000, 250)).toBeCloseTo(155_000, 6);
  });

  test('clamps to the floor and the ceiling', () => {
    expect(targetWindowBytes(8000, 0)).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
    expect(targetWindowBytes(10_000_000, 1000)).toBe(FILMSTRIP_MAX_WINDOW_BYTES);
  });
});

describe('the pacer', () => {
  test('holds at most 300 ms of rate plus one clip', () => {
    // 800 kbps = 100000 bytes/s: 30000 bytes of budget + one 5000-byte clip.
    let p = refillPacer(initialPacer(), 800_000, 5000, 1000);
    expect(p).toEqual({ tokens: 35_000, atMs: 1000 });
    p = chargePacer(p, 5000);
    expect(p.tokens).toBe(30_000);
    p = refillPacer(p, 800_000, 5000, 1010);
    expect(p).toEqual({ tokens: 31_000, atMs: 1010 });
    p = refillPacer(p, 800_000, 5000, 5000);
    expect(p.tokens).toBe(35_000);
  });

  test('a lowered rate lowers what the pacer holds', () => {
    let p = refillPacer(initialPacer(), 800_000, 5000, 1000);
    p = refillPacer(p, 80_000, 5000, 1000);
    expect(p.tokens).toBe(8000);
  });

  test('a charge never goes below 0', () => {
    const p = chargePacer({ tokens: 100, atMs: 0 }, 5000);
    expect(p.tokens).toBe(0);
  });
});

describe('decideTargetAdmission', () => {
  const NOW = 10_000;
  const acking = (...clips: Array<[seq: number, bytes: number, atMs: number]>): AckLedger => {
    let l = recordSent(initialAckLedger(), 0, 100, 0);
    l = recordReport(l, report(0), 0);
    for (const [seq, bytes, atMs] of clips) l = recordSent(l, seq, bytes, atMs);
    return l;
  };
  const silent = (...clips: Array<[seq: number, bytes: number, atMs: number]>): AckLedger => {
    let l = initialAckLedger();
    for (const [seq, bytes, atMs] of clips) l = recordSent(l, seq, bytes, atMs);
    return l;
  };
  const full = { tokens: 1_000_000, atMs: NOW };
  const empty = { tokens: 100, atMs: NOW };

  test.each<[string, AckLedger, TargetPacer, number, number, TargetAdmission]>([
    ['admitted', acking([1, 5000, 9900]), full, 800_000, 5000, { admit: true, reason: 'admitted' }],
    // 30 kbps, lag 0: the window is 3750 * 1.3 = 4875 bytes.
    ['window-full', acking([1, 4000, 9900]), full, 30_000, 5000, { admit: false, reason: 'window-full' }],
    ['allowance', acking([1, 5000, 9500]), empty, 800_000, 5000, { admit: false, reason: 'allowance' }],
    ['min-rate', acking([1, 5000, 9000]), empty, 800_000, 5000, { admit: true, reason: 'min-rate' }],
    ['min-rate with nothing sent yet', initialAckLedger(), empty, 800_000, 5000, { admit: true, reason: 'min-rate' }],
    ['the window comes before min-rate', acking([1, 4000, 9000]), empty, 30_000, 5000, { admit: false, reason: 'window-full' }],
    // Before its first acknowledgement a target has one clip in flight (FILMSTRIP_INITIAL_WINDOW_BYTES).
    ['before the first ack, a second clip waits', silent([1, 4000, 9900]), full, 800_000, 5000, { admit: false, reason: 'window-full' }],
    ['before the first ack, the first clip goes', silent(), full, 800_000, 5000, { admit: true, reason: 'admitted' }],
    ['before the first ack, the wait comes before min-rate', silent([1, 4000, 8000]), empty, 800_000, 5000, { admit: false, reason: 'window-full' }],
    // FILMSTRIP_ACK_GRACE_MS after its first clip, a target with no ack sends no reports: allowance only.
    ['not acking past the grace skips the window', silent([1, 100, 0], [2, 4000, 9900]), full, 30_000, 5000, { admit: true, reason: 'admitted' }],
    ['nothing outstanding always passes the window', acking(), full, 30_000, 50_000, { admit: true, reason: 'admitted' }],
    ['a clip given up as lost no longer fills the window', acking([1, 4000, NOW - FILMSTRIP_ACK_STALL_MS]), full, 30_000, 5000, { admit: true, reason: 'admitted' }],
  ])('%s', (_name, ledger, pacer, allowedBps, clipBytes, expected) => {
    expect(decideTargetAdmission({ ledger, pacer, allowedBps, clipBytes, nowMs: NOW })).toEqual(expected);
  });

  test('one clip per second is FILMSTRIP_MIN_CLIP_INTERVAL_MS', () => {
    expect(FILMSTRIP_MIN_CLIP_INTERVAL_MS).toBe(1000);
  });
});
