import { describe, it, expect } from 'vitest';
import {
  readDiagnosticSnapshot,
  DIAGNOSTIC_PAYLOAD_MAX_CHARS,
  clampDiagnosticRange,
  DIAGNOSTIC_RANGE_MAX_MS,
  buildDiagnosticSnapshot,
  DIAGNOSTIC_PAYLOAD_BUDGET_CHARS,
  DIAGNOSTIC_TRUNCATED_EVENTS_KEPT,
  DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT,
  DIAGNOSTIC_RANGE_PAD_MS,
  encodeDiagnosticRange,
  padDiagnosticRange,
  parseDiagnosticRange,
} from '../diagnostic-snapshot-policy';
import type { SimpleEvent, CustomLog } from '../logging';

/**
 * Phase 5 item 2: a gathered snapshot must be distinguishable from a
 * complete one by its reader. These tables pin the size guard and the
 * self-declaring `truncated` field.
 */

const AGENT = 'uhCAk-test-agent';

function events(n: number, detailLen = 0): SimpleEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    agent: AGENT,
    timestamp: 1_000 + i,
    event: 'Connected' as const,
    ...(detailLen > 0 ? { detail: 'x'.repeat(detailLen) } : {}),
  }));
}

function customLogs(n: number): CustomLog[] {
  return Array.from({ length: n }, (_, i) => ({
    timestamp: 2_000 + i,
    log: `log ${i}`,
  }));
}

function input(overrides: Partial<Parameters<typeof buildDiagnosticSnapshot>[0]> = {}) {
  return {
    fromAgent: AGENT,
    sessionId: 'sess01',
    agentEvents: [] as SimpleEvent[],
    customLogs: [] as CustomLog[],
    generatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('buildDiagnosticSnapshot', () => {
  it('small snapshot passes through complete, with no truncated field', () => {
    const { snapshot, payload } = buildDiagnosticSnapshot(
      input({ agentEvents: events(5), customLogs: customLogs(3) }),
    );
    expect(snapshot.agentEvents).toHaveLength(5);
    expect(snapshot.customLogs).toHaveLength(3);
    expect(snapshot.truncated).toBeUndefined();
    // Absent means absent on the wire too — a reader keys on the field.
    expect(payload.includes('"truncated"')).toBe(false);
    expect(JSON.parse(payload)).toEqual(snapshot);
  });

  it('a payload at exactly the budget is NOT truncated (boundary)', () => {
    // Grow a filler detail until the serialized form lands exactly on
    // the budget, then assert pass-through.
    const base = input({ agentEvents: events(1, 0) });
    const overhead = JSON.stringify({
      ...base,
      agentEvents: [{ ...base.agentEvents[0], detail: '' }],
    }).length;
    const filler = DIAGNOSTIC_PAYLOAD_BUDGET_CHARS - overhead;
    const { snapshot, payload } = buildDiagnosticSnapshot(
      input({ agentEvents: events(1, filler) }),
    );
    expect(payload.length).toBe(DIAGNOSTIC_PAYLOAD_BUDGET_CHARS);
    expect(snapshot.truncated).toBeUndefined();
  });

  it('an oversized payload keeps the newest tail and declares the drops', () => {
    const nEvents = 4_000; // ~220 chars each -> far over budget
    const nLogs = 800;
    const { snapshot, payload } = buildDiagnosticSnapshot(
      input({ agentEvents: events(nEvents, 150), customLogs: customLogs(nLogs) }),
    );
    expect(snapshot.agentEvents).toHaveLength(DIAGNOSTIC_TRUNCATED_EVENTS_KEPT);
    expect(snapshot.customLogs).toHaveLength(DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT);
    expect(snapshot.truncated).toEqual({
      events: nEvents - DIAGNOSTIC_TRUNCATED_EVENTS_KEPT,
      customLogs: nLogs - DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT,
    });
    // Tail, not head: newest timestamps survive.
    expect(snapshot.agentEvents[0].timestamp).toBe(
      1_000 + (nEvents - DIAGNOSTIC_TRUNCATED_EVENTS_KEPT),
    );
    expect(snapshot.customLogs[0].timestamp).toBe(
      2_000 + (nLogs - DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT),
    );
    // The returned payload is the truncated serialization, ready to send.
    expect(JSON.parse(payload)).toEqual(snapshot);
  });

  it('oversized with few custom logs declares zero drops for that collection', () => {
    const { snapshot } = buildDiagnosticSnapshot(
      input({ agentEvents: events(2_000, 150), customLogs: customLogs(2) }),
    );
    expect(snapshot.truncated).toEqual({
      events: 2_000 - DIAGNOSTIC_TRUNCATED_EVENTS_KEPT,
      customLogs: 0,
    });
    expect(snapshot.customLogs).toHaveLength(2);
  });

  it('truncation drops by timestamp, not input position (review F1: cross-agent interleave)', () => {
    // The real caller flattens per-agent groupings in agent-insertion
    // order. Model the failure scenario: agent B's 100 NEWEST events
    // arrive first in the array, agent A's older events after.
    // A position-based tail slice would drop every one of B's fresh
    // events while the truncated field declares an oldest-first drop —
    // a fabricated hole in the evidence.
    const agentB = Array.from({ length: 100 }, (_, i) => ({
      agent: 'agent-B',
      timestamp: 50_000 + i, // newest
      event: 'Connected' as const,
    }));
    const nOlder = 7_900; // ~60 chars each -> total far over budget
    const agentA = Array.from({ length: nOlder }, (_, i) => ({
      agent: 'agent-A',
      timestamp: 10_000 + i, // older
      event: 'Connected' as const,
    }));
    const { snapshot } = buildDiagnosticSnapshot(
      input({ agentEvents: [...agentB, ...agentA] }),
    );
    expect(snapshot.truncated).toEqual({
      events: 100 + nOlder - DIAGNOSTIC_TRUNCATED_EVENTS_KEPT,
      customLogs: 0,
    });
    expect(snapshot.agentEvents).toHaveLength(DIAGNOSTIC_TRUNCATED_EVENTS_KEPT);
    // All 100 of B's newest events survive; the kept set is exactly the
    // DIAGNOSTIC_TRUNCATED_EVENTS_KEPT newest by timestamp, in
    // chronological order.
    expect(
      snapshot.agentEvents.filter(e => e.agent === 'agent-B'),
    ).toHaveLength(100);
    // The newest (KEPT - 100) of A start here.
    expect(snapshot.agentEvents[0].timestamp).toBe(
      10_000 + nOlder - (DIAGNOSTIC_TRUNCATED_EVENTS_KEPT - 100),
    );
    expect(
      snapshot.agentEvents[snapshot.agentEvents.length - 1].timestamp,
    ).toBe(50_099);
    const ts = snapshot.agentEvents.map(e => e.timestamp);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
  });

  it('the complete (untruncated) snapshot is also sorted chronologically', () => {
    const { snapshot } = buildDiagnosticSnapshot(
      input({
        agentEvents: [
          { agent: 'b', timestamp: 3_000, event: 'Connected' as const },
          { agent: 'a', timestamp: 1_000, event: 'Connected' as const },
        ],
        customLogs: [
          { timestamp: 5_000, log: 'later' },
          { timestamp: 4_000, log: 'backdated' },
        ],
      }),
    );
    expect(snapshot.truncated).toBeUndefined();
    expect(snapshot.agentEvents.map(e => e.timestamp)).toEqual([1_000, 3_000]);
    expect(snapshot.customLogs.map(l => l.timestamp)).toEqual([4_000, 5_000]);
  });

  it('the truncated payload is under the budget whatever the entry size (review I2)', () => {
    // The 2026-11-23 stats records are about 550 characters each: the
    // newest 1000 of them alone are past the budget.
    const big = buildDiagnosticSnapshot(
      input({ agentEvents: events(3_000, 430), customLogs: customLogs(2_000) }),
    );
    expect(big.payload.length).toBeLessThanOrEqual(DIAGNOSTIC_PAYLOAD_MAX_CHARS);
    const kept = big.snapshot.agentEvents;
    // Still the newest tail, still declared.
    expect(kept[kept.length - 1].timestamp).toBe(1_000 + 2_999);
    expect(big.snapshot.truncated!.events).toBe(3_000 - kept.length);
    expect(big.snapshot.truncated!.customLogs).toBe(2_000 - big.snapshot.customLogs.length);
    expect(kept.length).toBeGreaterThan(200);
  });

  it('one entry bigger than the whole budget is dropped, not sent', () => {
    const { snapshot, payload } = buildDiagnosticSnapshot(
      input({ agentEvents: events(1, DIAGNOSTIC_PAYLOAD_MAX_CHARS + 1_000) }),
    );
    expect(snapshot.truncated).toEqual({ events: 1, customLogs: 0 });
    expect(payload.length).toBeLessThanOrEqual(DIAGNOSTIC_PAYLOAD_MAX_CHARS);
  });
});

describe('field-derived floor (2026-08-25 forensics)', () => {
  // In the 2026-08-25 8-peer session, the 200/100 caps left remote
  // coverage starting ~3.5 min back — the deliberate all-signals test
  // window (10:56–11:01) was observable from only ONE seat, and senders
  // declared 300–2,200 dropped entries. A session of that shape
  // (~1,650 events + ~2,150 custom logs, ~150-char details) must keep a
  // tail of at least 1000 events and 500 custom logs. The app already
  // routinely sends larger signals than this budget implies (a 1 s
  // filmstrip clip is ~50–90 KB base64), so the raised budget stays in
  // the same order as existing signal traffic.
  it('keeps at least 1000 events and 500 custom logs from a field-shaped session', () => {
    const fieldEvents: SimpleEvent[] = Array.from({ length: 1_650 }, (_, i) => ({
      agent: AGENT,
      timestamp: 1_000 + i,
      event: 'Connected' as const,
      detail: 'x'.repeat(150),
    }));
    const fieldLogs: CustomLog[] = Array.from({ length: 2_150 }, (_, i) => ({
      timestamp: 2_000 + i,
      log: 'y'.repeat(150),
    }));
    const { snapshot } = buildDiagnosticSnapshot(
      input({ agentEvents: fieldEvents, customLogs: fieldLogs }),
    );
    expect(snapshot.agentEvents.length).toBeGreaterThanOrEqual(1_000);
    expect(snapshot.customLogs.length).toBeGreaterThanOrEqual(500);
  });
});

describe('a request that names a time range (2026-11-23)', () => {
  it('round-trips through its wire encoding', () => {
    const range = { fromMs: 1_000_000, untilMs: 1_600_000 };
    expect(parseDiagnosticRange(encodeDiagnosticRange(range))).toEqual(range);
  });

  it('the empty payload every earlier build sends means the default window', () => {
    expect(parseDiagnosticRange('')).toBeNull();
    expect(encodeDiagnosticRange(null)).toBe('');
  });

  it.each([
    ['not json', 'nope'],
    ['another version', JSON.stringify({ v: 2, fromMs: 1, untilMs: 2 })],
    ['a missing end', JSON.stringify({ v: 1, fromMs: 1 })],
    ['an empty range', JSON.stringify({ v: 1, fromMs: 5, untilMs: 5 })],
    ['a backwards range', JSON.stringify({ v: 1, fromMs: 9, untilMs: 5 })],
    ['a non-finite bound', '{"v":1,"fromMs":1,"untilMs":null}'],
  ])('%s is treated as no range', (_name, payload) => {
    expect(parseDiagnosticRange(payload)).toBeNull();
  });

  it('the requester pads the range for clock differences between seats', () => {
    expect(padDiagnosticRange({ fromMs: 1_000_000, untilMs: 1_600_000 })).toEqual({
      fromMs: 1_000_000 - DIAGNOSTIC_RANGE_PAD_MS,
      untilMs: 1_600_000 + DIAGNOSTIC_RANGE_PAD_MS,
    });
  });

  it('a snapshot built for a range says which range it answers', () => {
    const range = { fromMs: 1, untilMs: 9 };
    const { snapshot, payload } = buildDiagnosticSnapshot({
      fromAgent: 'me', sessionId: 's', agentEvents: [], customLogs: [], generatedAt: 10, range,
    });
    expect(snapshot.range).toEqual(range);
    expect(JSON.parse(payload).range).toEqual(range);
  });

  it('a snapshot for the default window carries no range field', () => {
    const { payload } = buildDiagnosticSnapshot({
      fromAgent: 'me', sessionId: 's', agentEvents: [], customLogs: [], generatedAt: 10,
    });
    expect(payload).not.toContain('range');
  });
});

describe('clampDiagnosticRange (review C1/I1: a peer names the range)', () => {
  const now = 100 * 3_600_000;
  it('leaves an ordinary previous-call range alone', () => {
    const r = { fromMs: now - 3_600_000, untilMs: now - 60_000 };
    expect(clampDiagnosticRange(r, now)).toEqual(r);
  });
  it('a range wider than the cap keeps its newest part', () => {
    const r = clampDiagnosticRange({ fromMs: 0, untilMs: now }, now)!;
    expect(r.untilMs).toBe(now);
    expect(r.untilMs - r.fromMs).toBe(DIAGNOSTIC_RANGE_MAX_MS);
  });
  it('an end in the future is cut to now plus the pad', () => {
    const r = clampDiagnosticRange({ fromMs: now - 1000, untilMs: 1e15 }, now)!;
    expect(r.untilMs).toBe(now + DIAGNOSTIC_RANGE_PAD_MS);
  });
  it('a range wholly in the future is no range', () => {
    expect(clampDiagnosticRange({ fromMs: now + 10 * 3_600_000, untilMs: 1e15 }, now)).toBeNull();
  });
});

describe('readDiagnosticSnapshot (third review of PR #72)', () => {
  const base = { fromAgent: 'uhCAk', sessionId: 's', agentEvents: [], customLogs: [], generatedAt: 5 };
  const ev = { agent: 'uhCAkB', timestamp: 3, event: 'Connected', detail: 'd', connectionId: 'c' };

  it.each([
    ['not an object', 'x'],
    ['null', null],
    ['an array', []],
    ['agentEvents not an array', { ...base, agentEvents: { length: 'Y'.repeat(50) } }],
    ['agentEvents null', { ...base, agentEvents: null }],
    ['customLogs not an array', { ...base, customLogs: 'abc' }],
  ])('%s is malformed', (_name, raw) => {
    expect(readDiagnosticSnapshot(raw).kind).toBe('malformed');
  });

  it('a refusal names sharing-off, or unknown for any other value, whatever the lists hold', () => {
    expect(readDiagnosticSnapshot({ declined: 'sharing-off' })).toEqual({ kind: 'declined', reason: 'sharing-off' });
    expect(readDiagnosticSnapshot({ ...base, declined: 'x'.repeat(1000) })).toEqual({ kind: 'declined', reason: 'unknown' });
    expect(readDiagnosticSnapshot({ declined: { a: 1 } })).toEqual({ kind: 'declined', reason: 'unknown' });
  });

  it('keeps the well-formed entries, rebuilt, and drops the rest', () => {
    const out = readDiagnosticSnapshot({
      ...base,
      agentEvents: [
        ev, null, { ...ev, agent: 7 }, { ...ev, timestamp: 'late' }, { ...ev, detail: 9 }, { ...ev, extra: 'x' },
        // An event that is not a string made the export's template throw.
        { ...ev, event: { toString: 1 } },
        { ...ev, connectionId: 5 },
      ],
      customLogs: [{ timestamp: 1, log: 'a' }, { timestamp: 1 }, 'b', { timestamp: 2, log: 'c', more: 1 }, { timestamp: 'x', log: 'd' }],
    });
    expect(out.kind).toBe('logs');
    if (out.kind !== 'logs') return;
    expect(out.snapshot.agentEvents).toEqual([
      ev,
      { agent: 'uhCAkB', timestamp: 3, event: 'Connected', connectionId: 'c' },
      ev,
      { agent: 'uhCAkB', timestamp: 3, event: 'Connected', detail: 'd' },
    ]);
    expect(out.snapshot.customLogs).toEqual([{ timestamp: 1, log: 'a' }, { timestamp: 2, log: 'c' }]);
  });

  it('drops truncation counts that are negative', () => {
    const out = readDiagnosticSnapshot({ ...base, truncated: { events: -5, customLogs: 0 } });
    expect(out).toEqual({ kind: 'logs', snapshot: base });
  });

  it('keeps truncated, range and build only when well formed', () => {
    const ok = readDiagnosticSnapshot({
      ...base,
      truncated: { events: 4, customLogs: 0 },
      range: { fromMs: 1, untilMs: 2 },
      build: { host: 'moss', platform: 'linux', version: '0.17.7' },
    });
    expect(ok).toEqual({
      kind: 'logs',
      snapshot: {
        ...base,
        truncated: { events: 4, customLogs: 0 },
        range: { fromMs: 1, untilMs: 2 },
        build: { host: 'moss', platform: 'linux', version: '0.17.7' },
      },
    });
    const bad = readDiagnosticSnapshot({
      ...base,
      truncated: { events: 'x', customLogs: 1 },
      range: { fromMs: 'a', untilMs: 2 },
      build: { host: 'other' },
      fromAgent: 3,
      sessionId: {},
      generatedAt: 'now',
    });
    expect(bad).toEqual({
      kind: 'logs',
      snapshot: { fromAgent: '', sessionId: '', agentEvents: [], customLogs: [], generatedAt: 0 },
    });
  });
});
