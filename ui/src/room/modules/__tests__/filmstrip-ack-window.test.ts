import { describe, expect, test } from 'vitest';
import {
  decideClipAdmission,
  FILMSTRIP_ACK_GRACE_MS,
  FILMSTRIP_INITIAL_WINDOW_BYTES,
  FILMSTRIP_MAX_QUEUE_MS,
  FILMSTRIP_MAX_WINDOW_BYTES,
  initialAckLedger,
  outstandingBytes,
  recordReport,
  recordSent,
  type AckLedger,
} from '../filmstrip-ack-window';
import type { RxReport } from '../filmstrip-feedback-policy';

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

  test('a target that acked once stays waited for, however late its next ack', () => {
    const l = recordSent(recordReport(sent([1, 10]), clean(1)), 2, 20_000, 0);
    expect(at(60_000, [l], 1000)).toEqual({ admit: false, reason: 'window-full' });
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
