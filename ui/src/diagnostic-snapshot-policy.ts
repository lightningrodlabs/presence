import type { CustomLog, SimpleEvent } from './logging';
import type { DiagnosticSnapshot } from './types';
import { parseBuildIdentity, type BuildIdentity } from './build-identity';

/**
 * Phase 5 item 2: the truncation decision for outgoing
 * `DiagnosticResponse` payloads, extracted pure so the size guard is
 * table-testable (working agreement 4; template:
 * `transport/media-event-policy.ts`).
 *
 * A gathered snapshot travels as a remote signal, so it must fit the
 * signal-size budget. When it doesn't, the tail is kept and the drop is
 * DECLARED in `truncated` — an LLM reasoning over gathered evidence must
 * be able to tell "nothing happened" from "the record has a hole"
 * (MAINTAINABILITY_ASSESSMENT.md Phase 5). `truncated` absent means
 * complete; the field is additive, so old parsers ignore it.
 */

/**
 * Character budget for the JSON payload of one DiagnosticResponse
 * signal. Serves the wire snapshot only (`buildDiagnosticSnapshot`).
 * Not a liveness threshold — it names a size, not a clock (working
 * agreement 2 does not apply).
 *
 * Raised 60_000 → 300_000 after the 2026-08-25 field session: the old
 * caps (200/100) left every remote seat's coverage starting ~3.5 min
 * back, so the session's deliberate all-signals test window was
 * observable from only the requesting seat, and senders declared
 * 300–2,200 dropped entries. 300 KB is the same order as signal
 * traffic the app already sends routinely (a 1 s filmstrip clip is
 * ~50–90 KB base64) and keeps a multi-x margin under conductor signal
 * limits. If field snapshots still truncate at this size, the next
 * step is a windowed request (sender returns a caller-named time
 * range), not a bigger blob.
 */
export const DIAGNOSTIC_PAYLOAD_BUDGET_CHARS = 300_000;

/**
 * No response is larger than this. The budget above decides WHETHER a
 * snapshot is cut; the first cut is by count and, with large entries,
 * can still be far over it (675,000 characters measured in review, with
 * the stats records). This cap is the bound by size. It sits above the
 * budget so the field floor (1000 events, 500 custom logs at about 150
 * characters of detail, some 310,000 characters) is still sent whole,
 * and well under the 1 MiB direct-signal ceiling. A reporting bound, NOT
 * a liveness threshold.
 */
export const DIAGNOSTIC_PAYLOAD_MAX_CHARS = 400_000;

/** Newest agent events kept when the payload exceeds the budget.
 *  Sized with the budget: ~1000 × ~200-char entries ≈ 200 KB. */
export const DIAGNOSTIC_TRUNCATED_EVENTS_KEPT = 1_000;

/** Newest custom logs kept when the payload exceeds the budget.
 *  Sized with the budget: ~500 × ~200-char entries ≈ 100 KB. */
export const DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT = 500;

export type DiagnosticSnapshotInput = {
  fromAgent: string;
  sessionId: string;
  /**
   * Flattened recent events, in ANY order — the policy sorts by
   * timestamp itself before applying the size guard, so "truncation
   * drops the oldest" is enforced here rather than trusted to the
   * caller. The real caller flattens a per-agent grouping
   * (agent-insertion order, not chronological); slicing that raw would
   * drop whole agents while declaring an oldest-first drop (review F1).
   */
  agentEvents: SimpleEvent[];
  /** Also accepted in any order; `logCustomMessage` allows backdated timestamps. */
  customLogs: CustomLog[];
  /** This node's wall clock at gather time (`DiagnosticSnapshot.generatedAt`). */
  generatedAt: number;
  /** The range the request named, when it named one. */
  range?: DiagnosticRange;
  /** The responder's build. */
  build?: BuildIdentity;
};

/**
 * A time range a `DiagnosticRequest` can name (2026-11-23), in wall-clock
 * ms, half-open. With no range the responder answers with its current
 * session's last `DIAGNOSTIC_WINDOW_MS`, as every earlier build does.
 * With one it answers from every stored session, which is how a call
 * fetches the logs of the call before it (`PresenceLogger.getLogsInRange`).
 * The size budget applies inside the range.
 */
export type DiagnosticRange = { fromMs: number; untilMs: number };

/**
 * The requester widens the range by this much at both ends: the range
 * is in its own wall clock, and the responder filters by its own. A
 * reporting-window pad, NOT a liveness threshold.
 */
export const DIAGNOSTIC_RANGE_PAD_MS = 60_000;

/**
 * The widest range a responder reads, and how far back. A peer names the
 * range, and reading it parses every stored session on the main thread
 * during a call, so the responder bounds it (review C1/I1). A reporting
 * bound, NOT a liveness threshold.
 */
export const DIAGNOSTIC_RANGE_MAX_MS = 6 * 3_600_000;

/** How long a responder reuses its answer to the same range: a
 *  requester retries, and each read parses every stored session. A
 *  reporting bound, NOT a liveness threshold. */
export const DIAGNOSTIC_RANGE_CACHE_MS = 60_000;

/** The range a responder actually reads: ending no later than now (plus
 *  the pad), no wider than `DIAGNOSTIC_RANGE_MAX_MS`, keeping its newest
 *  part. This bounds the answer, not the cost: a read parses every
 *  stored session of the room whatever the range, and only an exact
 *  repeat is answered from the cache. Declared, not bounded: a peer in
 *  the room can make us read by varying the range. A rate limit was
 *  tried and removed (third review 2026-11-26): it answered an honest
 *  second requester with the wrong span and no notice. Null when nothing of it is left. */
export function clampDiagnosticRange(range: DiagnosticRange, nowMs: number): DiagnosticRange | null {
  const untilMs = Math.min(range.untilMs, nowMs + DIAGNOSTIC_RANGE_PAD_MS);
  const fromMs = Math.max(range.fromMs, untilMs - DIAGNOSTIC_RANGE_MAX_MS);
  return fromMs < untilMs ? { fromMs, untilMs } : null;
}

export function padDiagnosticRange(range: DiagnosticRange): DiagnosticRange {
  return { fromMs: range.fromMs - DIAGNOSTIC_RANGE_PAD_MS, untilMs: range.untilMs + DIAGNOSTIC_RANGE_PAD_MS };
}

/** The `DiagnosticRequest` payload: empty for the default window (what
 *  every earlier build sends and expects), `{ v: 1, fromMs, untilMs }`
 *  for a range. An earlier build ignores the payload and answers with
 *  its default window; its snapshot then carries no `range`. */
export function encodeDiagnosticRange(range: DiagnosticRange | null): string {
  return range ? JSON.stringify({ v: 1, fromMs: range.fromMs, untilMs: range.untilMs }) : '';
}

/** Inverse of `encodeDiagnosticRange`. Anything that is not a valid
 *  range reads as none: a bad request gets the default window. */
export function parseDiagnosticRange(payload: string): DiagnosticRange | null {
  if (!payload) return null;
  let parsed: { v?: unknown; fromMs?: unknown; untilMs?: unknown };
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (parsed?.v !== 1) return null;
  const { fromMs, untilMs } = parsed;
  if (typeof fromMs !== 'number' || typeof untilMs !== 'number') return null;
  if (!Number.isFinite(fromMs) || !Number.isFinite(untilMs) || fromMs >= untilMs) return null;
  return { fromMs, untilMs };
}

/**
 * Build the snapshot that goes on the wire. If the serialized payload
 * exceeds `DIAGNOSTIC_PAYLOAD_BUDGET_CHARS`, keep the newest
 * `DIAGNOSTIC_TRUNCATED_EVENTS_KEPT` events and
 * `DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT` custom logs and declare the
 * per-collection drop counts in `truncated`. Returns the snapshot and
 * its serialized form — the caller sends `payload` as-is and must not
 * re-serialize.
 */
export function buildDiagnosticSnapshot(input: DiagnosticSnapshotInput): {
  snapshot: DiagnosticSnapshot;
  payload: string;
} {
  // Chronological order is this policy's own precondition — establish
  // it, don't assume it (sort is stable, so same-timestamp entries keep
  // their relative order). The complete snapshot is sorted too: the
  // reader gets one timeline either way.
  const agentEvents = [...input.agentEvents].sort(
    (a, b) => a.timestamp - b.timestamp,
  );
  const customLogs = [...input.customLogs].sort(
    (a, b) => a.timestamp - b.timestamp,
  );

  const complete: DiagnosticSnapshot = {
    fromAgent: input.fromAgent,
    sessionId: input.sessionId,
    agentEvents,
    customLogs,
    generatedAt: input.generatedAt,
    ...(input.range ? { range: input.range } : {}),
    ...(input.build ? { build: input.build } : {}),
  };
  const completePayload = JSON.stringify(complete);
  if (completePayload.length <= DIAGNOSTIC_PAYLOAD_BUDGET_CHARS) {
    return { snapshot: complete, payload: completePayload };
  }

  // Start from the newest-N of each (the field floor: with entries of
  // the size that floor was measured on, this lands a little over the
  // budget and is sent as is). While the payload is over the hard cap,
  // shrink both. Entries vary from 100 to several hundred characters
  // (the 2026-11-23 stats records), and the response rides the same
  // ordered stream as the media (review I2).
  let keepEvents = Math.min(agentEvents.length, DIAGNOSTIC_TRUNCATED_EVENTS_KEPT);
  let keepCustom = Math.min(customLogs.length, DIAGNOSTIC_TRUNCATED_CUSTOM_LOGS_KEPT);
  for (;;) {
    const keptEvents = keepEvents > 0 ? agentEvents.slice(-keepEvents) : [];
    const keptCustomLogs = keepCustom > 0 ? customLogs.slice(-keepCustom) : [];
    const truncated: DiagnosticSnapshot = {
      ...complete,
      agentEvents: keptEvents,
      customLogs: keptCustomLogs,
      truncated: {
        events: agentEvents.length - keptEvents.length,
        customLogs: customLogs.length - keptCustomLogs.length,
      },
    };
    const payload = JSON.stringify(truncated);
    if (payload.length <= DIAGNOSTIC_PAYLOAD_MAX_CHARS || (keepEvents === 0 && keepCustom === 0)) {
      return { snapshot: truncated, payload };
    }
    // Shrink both in proportion to the overshoot, and always by at
    // least one entry so the loop ends.
    const scale = (DIAGNOSTIC_PAYLOAD_MAX_CHARS / payload.length) * 0.95;
    keepEvents = Math.min(keepEvents - (keepEvents > 0 ? 1 : 0), Math.floor(keepEvents * scale));
    keepCustom = Math.min(keepCustom - (keepCustom > 0 ? 1 : 0), Math.floor(keepCustom * scale));
    keepEvents = Math.max(0, keepEvents);
    keepCustom = Math.max(0, keepCustom);
  }
}

/**
 * The answer to a log request while we do not share diagnostics
 * (`diagnostic-sharing.ts`): no entries, no build, and `declined`. Both
 * lists are present and empty, because a requester of 0.17.6 or earlier
 * reads their lengths.
 */
export function declinedDiagnosticSnapshot(s: {
  fromAgent: string;
  sessionId: string;
  generatedAt: number;
}): { snapshot: DiagnosticSnapshot; payload: string } {
  const snapshot: DiagnosticSnapshot = {
    fromAgent: s.fromAgent,
    sessionId: s.sessionId,
    agentEvents: [],
    customLogs: [],
    generatedAt: s.generatedAt,
    declined: 'sharing-off',
  };
  return { snapshot, payload: JSON.stringify(snapshot) };
}

/** What a received `DiagnosticResponse` payload is, once checked. */
export type ReadDiagnosticSnapshot =
  | { kind: 'logs'; snapshot: DiagnosticSnapshot }
  | { kind: 'declined'; reason: 'sharing-off' | 'unknown' }
  | { kind: 'malformed'; reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function own(v: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined;
}

/**
 * The one read of a peer's `DiagnosticResponse` payload. Everything in it
 * is the peer's: a requester logs from it and builds the merged export
 * from it, so this checks every field and rebuilds the snapshot from
 * fresh objects. Any `declined` value is a refusal, and only
 * `sharing-off` is named. Lists that are not arrays make the answer
 * malformed; entries of the wrong shape are dropped one by one; optional
 * fields of the wrong shape are dropped.
 */
export function readDiagnosticSnapshot(raw: unknown): ReadDiagnosticSnapshot {
  if (!isRecord(raw)) return { kind: 'malformed', reason: 'not an object' };
  const declined = own(raw, 'declined');
  if (declined !== undefined) {
    return { kind: 'declined', reason: declined === 'sharing-off' ? 'sharing-off' : 'unknown' };
  }
  const rawEvents = own(raw, 'agentEvents');
  const rawLogs = own(raw, 'customLogs');
  if (!Array.isArray(rawEvents)) return { kind: 'malformed', reason: 'agentEvents is not a list' };
  if (!Array.isArray(rawLogs)) return { kind: 'malformed', reason: 'customLogs is not a list' };

  const agentEvents: SimpleEvent[] = [];
  for (const e of rawEvents) {
    if (!isRecord(e)) continue;
    const agent = own(e, 'agent');
    const timestamp = own(e, 'timestamp');
    const event = own(e, 'event');
    if (typeof agent !== 'string' || !Number.isFinite(timestamp) || typeof event !== 'string') continue;
    const out: SimpleEvent = { agent, timestamp: timestamp as number, event: event as SimpleEvent['event'] };
    const connectionId = own(e, 'connectionId');
    if (typeof connectionId === 'string') out.connectionId = connectionId;
    const detail = own(e, 'detail');
    if (typeof detail === 'string') out.detail = detail;
    agentEvents.push(out);
  }
  const customLogs: CustomLog[] = [];
  for (const l of rawLogs) {
    if (!isRecord(l)) continue;
    const timestamp = own(l, 'timestamp');
    const log = own(l, 'log');
    if (!Number.isFinite(timestamp) || typeof log !== 'string') continue;
    customLogs.push({ timestamp: timestamp as number, log });
  }

  const fromAgent = own(raw, 'fromAgent');
  const sessionId = own(raw, 'sessionId');
  const generatedAt = own(raw, 'generatedAt');
  const snapshot: DiagnosticSnapshot = {
    fromAgent: typeof fromAgent === 'string' ? fromAgent : '',
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    agentEvents,
    customLogs,
    generatedAt: Number.isFinite(generatedAt) ? (generatedAt as number) : 0,
  };
  const truncated = own(raw, 'truncated');
  if (isRecord(truncated)) {
    const events = own(truncated, 'events');
    const logs = own(truncated, 'customLogs');
    if (Number.isSafeInteger(events) && Number.isSafeInteger(logs) && (events as number) >= 0 && (logs as number) >= 0) {
      snapshot.truncated = { events: events as number, customLogs: logs as number };
    }
  }
  const range = own(raw, 'range');
  if (isRecord(range)) {
    const fromMs = own(range, 'fromMs');
    const untilMs = own(range, 'untilMs');
    if (Number.isFinite(fromMs) && Number.isFinite(untilMs)) {
      snapshot.range = { fromMs: fromMs as number, untilMs: untilMs as number };
    }
  }
  const build = parseBuildIdentity(own(raw, 'build'));
  if (build) snapshot.build = build;
  return { kind: 'logs', snapshot };
}
