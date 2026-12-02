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
  type AckLedger,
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
    l = recordReport(l, clean(2));
    expect(outstandingBytes(l)).toBe(400);
    expect(l.acking).toBe(true);
  });

  test('an older ack never un-acknowledges clips', () => {
    const l = recordReport(recordReport(sent([1, 100], [2, 200]), clean(2)), clean(1));
    expect(outstandingBytes(l)).toBe(0);
  });

  test('a report without seq moves the window but acknowledges nothing', () => {
    const l = recordReport(sent([1, 100]), clean());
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
    l = recordReport(l, clean(0));
    expect(l.windowBytes).toBe(2 * FILMSTRIP_INITIAL_WINDOW_BYTES);
    for (let i = 0; i < 30; i++) l = recordReport(l, clean(0));
    expect(l.windowBytes).toBe(FILMSTRIP_MAX_WINDOW_BYTES);
  });

  test('a delay rise past the clean bound sets it to FILMSTRIP_MAX_QUEUE_MS of what arrived', () => {
    let l = initialAckLedger();
    for (let i = 0; i < 10; i++) l = recordReport(l, clean(0));
    l = recordReport(l, rising(200_000));
    expect(l.windowBytes).toBe((200_000 / 8) * (FILMSTRIP_MAX_QUEUE_MS / 1000));
  });

  test('never below the initial window', () => {
    expect(recordReport(initialAckLedger(), rising(100)).windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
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
    const quick = recordReport(sent([1, 3000]), clean(1));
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
    const l = recordSent(recordReport(sent([1, 10]), clean(1)), 2, 20_000, 1000);
    expect(at(1000 + FILMSTRIP_ACK_STALL_MS - 1, [l], 1000).admit).toBe(false);
  });

  test('past that, the clip is given up as lost and the next one goes out', () => {
    const l = recordSent(recordReport(sent([1, 10]), clean(1)), 2, 20_000, 1000);
    expect(at(1000 + FILMSTRIP_ACK_STALL_MS, [l], 1000).admit).toBe(true);
    const expired = expireUnacked(l, 1000 + FILMSTRIP_ACK_STALL_MS);
    expect(expired.sent).toEqual([]);
    expect(expireUnacked(l, 1000 + FILMSTRIP_ACK_STALL_MS - 1).sent).toHaveLength(1);
  });

  test('a stalled target then gets one clip per FILMSTRIP_ACK_STALL_MS, not a stream', () => {
    let l = recordSent(recordReport(sent([1, 10]), clean(1)), 2, 20_000, 1000);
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
    l = recordReport(l, clean(1));
    expect(l.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES);
  });
  test('one that leaves half or less does', () => {
    let l = initialAckLedger();
    l = recordSent(l, 1, 1000, 0);
    l = recordSent(l, 2, FILMSTRIP_INITIAL_WINDOW_BYTES / 2, 0);
    l = recordReport(l, clean(1));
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
    const l = recordReport(sent([0, 1000], [1, 1000], [2, 1000]), clean(2));
    expect(l.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES * 2);
    const after = recordReport(l, rising(1000, 1));
    expect(after).toBe(l);
    expect(isOlderReport(l, rising(1000, 1))).toBe(true);
  });

  test('changes nothing: no window growth either', () => {
    const l = recordReport(sent([0, 1000], [1, 3000], [2, 1000]), rising(8_000, 2));
    expect(recordReport(l, clean(1))).toBe(l);
  });

  test('a report at the same seq, or with no seq, is not older', () => {
    const l = recordReport(sent([0, 1000]), clean(0));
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
    const l = recordReport(sent([0, 1000], [1, 1000], [2, 1000]), clean(500));
    expect(l.ackedSeq).toBe(2);
    expect(l.highestSentSeq).toBe(2);
  });

  test('sent 0..2, report 500, then a report of 3 (after sending 3) acknowledges it', () => {
    let l = recordReport(sent([0, 1000], [1, 1000], [2, 1000]), clean(500));
    l = recordSent(l, 3, 1000, 0);
    expect(outstandingBytes(l)).toBe(1000);
    const after = recordReport(l, clean(3));
    expect(after).not.toBe(l);
    expect(after.ackedSeq).toBe(3);
    expect(outstandingBytes(after)).toBe(0);
  });

  test('a true report below the clamped acknowledgement still applies its feedback', () => {
    let l = sent(...Array.from({ length: 46 }, (_, i) => [i, 100] as [number, number]));
    l = recordReport(l, clean(500)); // clamped to 45
    l = recordSent(l, 46, 100, 0);
    expect(isOlderReport(l, rising(1000, 40))).toBe(false);
    const after = recordReport(l, rising(1000, 40));
    expect(after.ackedSeq).toBe(45); // never lowered
    expect(after.windowBytes).toBe(FILMSTRIP_INITIAL_WINDOW_BYTES); // the rise applied
    expect(outstandingBytes(after)).toBe(100);
  });

  test('a report with nothing sent acknowledges nothing', () => {
    const l = recordReport(initialAckLedger(), clean(7));
    expect(l.ackedSeq).toBeNull();
    expect(l.acking).toBe(true);
    const next = recordSent(l, 8, 500, 0);
    expect(recordReport(next, clean(8)).ackedSeq).toBe(8);
  });
});
