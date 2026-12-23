/**
 * DiagnosticsHub — owner of the diagnostic-log request/response pipeline
 * (store-decomposition round two, Task 3; see
 * docs/superpowers/specs/2026-09-03-owner-extraction-design.md). Owns the
 * three diagnostic `Writable`s, the conversation-participants set, the
 * retry-driven request loop, the merged-log builders, and the two
 * DiagnosticRequest/DiagnosticResponse signal handlers.
 */
import {
  AgentPubKey,
  AgentPubKeyB64,
  decodeHashFromBase64,
  encodeHashToBase64,
} from '@holochain/client';
import { get, writable, type Writable } from '@holochain-open-dev/stores';
import type { DiagnosticSnapshot, RoomSignal } from './types';
import type { SignalMsgType } from './transport/wire-contract';
import {
  buildDiagnosticSnapshot,
  declinedDiagnosticSnapshot,
  readDiagnosticSnapshot,
  encodeDiagnosticRange,
  padDiagnosticRange,
  clampDiagnosticRange,
  DIAGNOSTIC_RANGE_CACHE_MS,
  parseDiagnosticRange,
  type DiagnosticRange,
} from './diagnostic-snapshot-policy';
import { parseSignalPayload } from './signal-payload';
import { parseBuildIdentity, type BuildIdentity } from './build-identity';
import type { CustomLog, PresenceLogger, SimpleEvent } from './logging';

export type DiagnosticsHubBindings = {
  /** deps.bus.sendMessage, late-bound. */
  sendMessage: (
    toAgents: AgentPubKey[],
    msgType: SignalMsgType,
    payload?: string
  ) => Promise<void>;
  logger: PresenceLogger;
  now: () => number;
  /** clock.setTimeout, late-bound. The moved body never disarms this
   *  timer (it self-guards via `stillPending`/attempt-number checks on
   *  fire), so there is no `clearTimeout` binding — matches the origin
   *  file, which has no clearTimeout call site for these timers. */
  setTimeout: (fn: () => void, ms: number) => number;
  myPubKeyB64: () => AgentPubKeyB64;
  /** StreamsStore.globalPresenceSet(), late-bound (recipient list). */
  globalPresenceSet: () => Set<AgentPubKeyB64>;
  /** Whether we blocked this peer: a blocked peer gets no log request,
   *  because its answer would be dropped (`_processSignal`). */
  isBlocked: (pubKeyB64: AgentPubKeyB64) => boolean;
  /** peer record's signalsRttEwma, read-only (RTT-scaled timeout). */
  peerRttEwma: (k: AgentPubKeyB64) => number | undefined;
  /** `StreamsStore.diagnosticsShared`, live: with it false a log request
   *  is answered with a refusal (`declinedDiagnosticSnapshot`). */
  diagnosticsShared: () => boolean;
  /** This device's build, sent in an answer and written into the export. */
  buildIdentity: () => BuildIdentity;
};

export class DiagnosticsHub {
  /**
   * Diagnostic logs received from remote peers via Holochain signals
   */
  _receivedDiagnosticLogs: Writable<Record<AgentPubKeyB64, DiagnosticSnapshot>> = writable({});

  /**
   * Peers that answered a log request with a refusal (`declined`): they
   * do not share diagnostics. Kept apart from `_failedDiagnosticRequests`,
   * which are peers that did not answer at all.
   */
  _declinedDiagnosticRequests: Writable<Record<AgentPubKeyB64, true>> = writable({});

  /**
   * Peers a diagnostic request is in-flight for. Value carries the
   * current retry attempt (1-based). Removed on response receipt or
   * when retries are exhausted (and moved to `_failedDiagnosticRequests`).
   */
  _pendingDiagnosticRequests: Writable<Record<AgentPubKeyB64, { attempts: number; startedAt: number }>> = writable({});

  /**
   * Peers that exhausted retries with no response. UI surfaces these
   * so the user can see partial coverage and (optionally) re-try.
   */
  _failedDiagnosticRequests: Writable<Record<AgentPubKeyB64, true>> = writable({});

  /**
   * Peers we have actually had a WebRTC media connection with this
   * session — added the first time a connection to them reaches the
   * `connected` state. Session-scoped; entries are kept even after the
   * peer disconnects, because a peer who dropped mid-call is exactly who
   * we want diagnostic logs from. Drives `requestDiagnosticLogs()`'s
   * recipient list so a room-level request targets genuine call
   * participants rather than every known (incl. merely heard-about) agent.
   */
  private _conversationParticipants = new Set<AgentPubKeyB64>();

  /**
   * The time range the request in progress named, or null for the
   * default window. Every attempt and retry sends it, and the merged
   * export reads our own logs from the same range, so every seat's
   * entries cover the same time. Reset when the results are consumed.
   */
  private _requestRange: DiagnosticRange | null = null;
  /** The last answer to a ranged request, reused for repeats. */
  private _rangeAnswer: { key: string; payload: string; atMs: number } | null = null;

  constructor(private readonly bindings: DiagnosticsHubBindings) {}

  /**
   * Record a peer as a genuine call participant for diagnostic-log
   * targeting. Called from `_handleMediaConnected` the first time a
   * connection to them reaches `connected`.
   */
  noteConversationParticipant(pubKeyB64: AgentPubKeyB64): void {
    this._conversationParticipants.add(pubKeyB64);
  }

  /**
   * Clear cached diagnostic results so the request button returns to its
   * default requestable colour. Called after the merged log is downloaded
   * (results consumed). With no argument, clears every peer.
   */
  clearReceivedDiagnostics(pubKeyB64?: AgentPubKeyB64): void {
    if (!pubKeyB64) this._requestRange = null;
    this._receivedDiagnosticLogs.update(curr => {
      if (!pubKeyB64) return {};
      const next = { ...curr };
      delete next[pubKeyB64];
      return next;
    });
    this._failedDiagnosticRequests.update(curr => {
      if (!pubKeyB64) return {};
      const next = { ...curr };
      delete next[pubKeyB64];
      return next;
    });
    this._declinedDiagnosticRequests.update(curr => {
      if (!pubKeyB64) return {};
      const next = { ...curr };
      delete next[pubKeyB64];
      return next;
    });
  }

  /** Maximum number of attempts before marking a diagnostic request failed. */
  private static readonly DIAGNOSTIC_MAX_ATTEMPTS = 3;
  /** Per-attempt timeout (ms) before retrying or giving up — the no-RTT-
   *  sample default, and the floor for the RTT-scaled timeout below.
   *  Diagnostic attempt cadence, NOT a liveness predicate. */
  private static readonly DIAGNOSTIC_ATTEMPT_TIMEOUT_MS = 8_000;
  /** Ceiling for the RTT-scaled diagnostic attempt timeout
   *  (`_computeDiagnosticAttemptTimeout`). Diagnostic attempt cadence,
   *  NOT a liveness predicate. Field observation (2026-08-11): diagnostic
   *  requests failed 3x8s against the same 20-58s signals RTTs that were
   *  blowing the SDP-exchange ceiling — the retries were noise, not
   *  recovery attempts. */
  private static readonly DIAGNOSTIC_ATTEMPT_TIMEOUT_MAX_MS = 30_000;
  /** RTT multiplier for the diagnostic attempt timeout
   *  (`_computeDiagnosticAttemptTimeout`). */
  private static readonly DIAGNOSTIC_TIMEOUT_RTT_MULTIPLIER = 4;

  /**
   * Request diagnostic logs from a specific peer (or, with no argument,
   * every peer in this conversation) via Holochain signal. Retries up to
   * DIAGNOSTIC_MAX_ATTEMPTS times if no response arrives within the
   * per-attempt timeout (`_computeDiagnosticAttemptTimeout` — RTT-scaled,
   * DIAGNOSTIC_ATTEMPT_TIMEOUT_MS with no RTT sample). Peers that exhaust
   * retries land in `_failedDiagnosticRequests`.
   *
   * The room-level recipient set is the union of `_conversationParticipants`
   * (peers we have had a media connection with this session, incl. ones who
   * have since dropped) and the current `globalPresenceSet()`. This
   * deliberately excludes merely heard-about (`'told'`) agents who were
   * never in the call — requesting from them only produced timeouts and
   * polluted the merged log.
   *
   * Calling again for a peer already in pending/failed re-starts the
   * retry loop from attempt 1 — lets the user manually retry from the UI.
   */
  async requestDiagnosticLogs(pubKeyB64?: AgentPubKeyB64, range: DiagnosticRange | null = null) {
    // A request to everyone sets the range the whole export is built
    // from. A request to one peer (a manual retry from the panel) joins
    // the request in progress and keeps its range, so the export stays
    // one range throughout (review I4).
    if (!pubKeyB64) this._requestRange = range;
    // "In progress" means a request is out, its logs wait to be
    // downloaded, or a peer of it failed (that is what the retry is
    // for). With none of those, an old range is not this request's.
    else if (
      Object.keys(get(this._pendingDiagnosticRequests)).length === 0 &&
      Object.keys(get(this._receivedDiagnosticLogs)).length === 0 &&
      Object.keys(get(this._failedDiagnosticRequests)).length === 0
    ) {
      this._requestRange = range;
    }
    const targetKeys = pubKeyB64
      ? [pubKeyB64]
      : [
          ...new Set<AgentPubKeyB64>([
            ...this._conversationParticipants,
            ...this.bindings.globalPresenceSet(),
          ]),
        ].filter(a => a !== this.bindings.myPubKeyB64() && !this.bindings.isBlocked(a));
    if (targetKeys.length === 0) return;

    // Clear any prior failed or declined state for these peers — manual
    // re-trigger (a peer may have turned sharing on since).
    this._failedDiagnosticRequests.update(curr => {
      const next = { ...curr };
      targetKeys.forEach(k => delete next[k]);
      return next;
    });
    this._declinedDiagnosticRequests.update(curr => {
      const next = { ...curr };
      targetKeys.forEach(k => delete next[k]);
      return next;
    });

    targetKeys.forEach(k => this._startDiagnosticAttempt(k, 1));

    this.bindings.logger.logCustomMessage(
      `Requested diagnostic logs from ${targetKeys.map(k => k.slice(0, 8)).join(', ')}` +
      (range ? ` range=${range.fromMs}..${range.untilMs}` : '')
    );
  }

  /**
   * Ask everyone for this room's logs over the last `spanMs`, padded
   * for clock differences between seats. Each peer answers from its own
   * stored logs for this room in that time, whatever its own joins and
   * leaves were, so this works after an app restart and reaches further
   * back than the default window.
   */
  async requestRoomLogs(spanMs: number): Promise<void> {
    const now = this.bindings.now();
    await this.requestDiagnosticLogs(undefined, padDiagnosticRange({ fromMs: now - spanMs, untilMs: now }));
  }

  /** Our own logs for the request in progress: its range, or the
   *  default window. */
  private _localLogs(): { agentEvents: Record<AgentPubKeyB64, SimpleEvent[]>; customLogs: CustomLog[] } {
    const range = this._requestRange;
    if (!range) {
      return {
        agentEvents: this.bindings.logger.getRecentAgentEvents(),
        customLogs: this.bindings.logger.getRecentCustomLogs(),
      };
    }
    const logs = this.bindings.logger.getLogsInRange(range.fromMs, range.untilMs);
    const agentEvents: Record<AgentPubKeyB64, SimpleEvent[]> = {};
    for (const e of logs.agentEvents) (agentEvents[e.agent] = agentEvents[e.agent] || []).push(e);
    return { agentEvents, customLogs: logs.customLogs };
  }

  /**
   * RTT-scaled diagnostic-attempt timeout (ms) for `peerB64`. Reuses the
   * same signals RTT EWMA that scales the SDP-exchange timeout
   * (`_computeSdpTimeout`) — a slow signals path gets a diagnostic
   * round-trip window it can actually clear instead of retrying blind.
   * No RTT sample yet -> the fixed DIAGNOSTIC_ATTEMPT_TIMEOUT_MS default
   * (unchanged behaviour). Diagnostic attempt cadence, NOT a liveness
   * predicate.
   */
  private _computeDiagnosticAttemptTimeout(peerB64: AgentPubKeyB64): number {
    const rtt = this.bindings.peerRttEwma(peerB64);
    if (rtt === undefined || rtt <= 0) {
      return DiagnosticsHub.DIAGNOSTIC_ATTEMPT_TIMEOUT_MS;
    }
    return Math.min(
      DiagnosticsHub.DIAGNOSTIC_ATTEMPT_TIMEOUT_MAX_MS,
      Math.max(
        DiagnosticsHub.DIAGNOSTIC_ATTEMPT_TIMEOUT_MS,
        Math.round(rtt * DiagnosticsHub.DIAGNOSTIC_TIMEOUT_RTT_MULTIPLIER)
      )
    );
  }

  /**
   * Single attempt of a diagnostic request to one peer. Sends the signal,
   * schedules a timeout that either retries (attempt + 1) or marks failed.
   * Handler is no-op if a response has already arrived by the time the
   * timeout fires (the peer is no longer pending).
   */
  private _startDiagnosticAttempt(peerB64: AgentPubKeyB64, attempt: number): void {
    this._pendingDiagnosticRequests.update(curr => ({
      ...curr,
      [peerB64]: { attempts: attempt, startedAt: this.bindings.now() },
    }));

    const peerHash = decodeHashFromBase64(peerB64);
    this.bindings.sendMessage([peerHash], 'DiagnosticRequest', encodeDiagnosticRange(this._requestRange)).catch(e => {
      this.bindings.logger.logCustomMessage(
        `DiagnosticRequest send failed [${peerB64.slice(0, 8)}] attempt ${attempt}: ${e?.message ?? e}`
      );
    });

    this.bindings.setTimeout(() => {
      const stillPending = get(this._pendingDiagnosticRequests)[peerB64];
      // Response arrived (handler cleared pending) or user re-triggered
      // a fresh attempt that supersedes this one.
      if (!stillPending || stillPending.attempts !== attempt) return;

      if (attempt < DiagnosticsHub.DIAGNOSTIC_MAX_ATTEMPTS) {
        this.bindings.logger.logCustomMessage(
          `DiagnosticRequest timeout [${peerB64.slice(0, 8)}] attempt ${attempt}, retrying`
        );
        this._startDiagnosticAttempt(peerB64, attempt + 1);
      } else {
        this.bindings.logger.logCustomMessage(
          `DiagnosticRequest failed [${peerB64.slice(0, 8)}] after ${attempt} attempts`
        );
        this._pendingDiagnosticRequests.update(curr => {
          const next = { ...curr };
          delete next[peerB64];
          return next;
        });
        this._failedDiagnosticRequests.update(curr => ({ ...curr, [peerB64]: true }));
      }
    }, this._computeDiagnosticAttemptTimeout(peerB64));
  }

  /**
   * Build a merged diagnostic log combining local and received remote events for a peer.
   */
  exportMergedLogs(pubKeyB64: AgentPubKeyB64): object {
    const { agentEvents: localAgentEvents, customLogs: localCustomLogs } = this._localLogs();
    const remoteSnapshot = get(this._receivedDiagnosticLogs)[pubKeyB64];

    type MergedEntry = { timestamp: number; source: 'local' | 'remote'; type: string; detail: string; connectionId?: string };
    const merged: MergedEntry[] = [];

    // Add local agent events (all agents, to see the full picture)
    Object.entries(localAgentEvents).forEach(([agent, events]) => {
      events.forEach(e => {
        merged.push({
          timestamp: e.timestamp,
          source: 'local',
          type: 'event',
          detail: `[${agent.slice(0, 8)}] ${e.event}`,
          connectionId: e.connectionId,
        });
      });
    });

    // Add local custom logs
    localCustomLogs.forEach(log => {
      merged.push({
        timestamp: log.timestamp,
        source: 'local',
        type: 'custom',
        detail: log.log,
      });
    });

    // Add remote events if available
    if (remoteSnapshot) {
      Object.entries(
        remoteSnapshot.agentEvents.reduce((acc, e) => {
          (acc[e.agent] = acc[e.agent] || []).push(e);
          return acc;
        }, {} as Record<string, typeof remoteSnapshot.agentEvents>)
      ).forEach(([agent, events]) => {
        events.forEach(e => {
          merged.push({
            timestamp: e.timestamp,
            source: 'remote',
            type: 'event',
            detail: `[${agent.slice(0, 8)}] ${e.event}`,
            connectionId: e.connectionId,
          });
        });
      });

      remoteSnapshot.customLogs.forEach(log => {
        merged.push({
          timestamp: log.timestamp,
          source: 'remote',
          type: 'custom',
          detail: log.log,
        });
      });
    }

    merged.sort((a, b) => a.timestamp - b.timestamp);

    return {
      generatedAt: this.bindings.now(),
      localAgent: this.bindings.myPubKeyB64(),
      remoteAgent: pubKeyB64,
      hasRemoteLogs: !!remoteSnapshot,
      remoteSessionId: remoteSnapshot?.sessionId,
      entries: merged,
    };
  }

  /**
   * Build a merged diagnostic log combining local events with every
   * received remote snapshot. The result is a single timeline ordered
   * by timestamp, tagged with which agent emitted each entry. Used by
   * the room-level bulk download path.
   */
  exportMergedLogsAll(): object {
    const { agentEvents: localAgentEvents, customLogs: localCustomLogs } = this._localLogs();
    const allRemote = get(this._receivedDiagnosticLogs);

    type MergedEntry = {
      timestamp: number;
      source: AgentPubKeyB64; // emitter of the entry
      sourceLabel: 'local' | 'remote';
      type: string;
      detail: string;
      connectionId?: string;
    };
    const merged: MergedEntry[] = [];

    Object.entries(localAgentEvents).forEach(([agent, events]) => {
      events.forEach(e => {
        merged.push({
          timestamp: e.timestamp,
          source: this.bindings.myPubKeyB64(),
          sourceLabel: 'local',
          type: 'event',
          detail: `[${agent.slice(0, 8)}] ${e.event}${e.detail ? ` ${e.detail}` : ''}`,
          connectionId: e.connectionId,
        });
      });
    });
    localCustomLogs.forEach(log => {
      merged.push({
        timestamp: log.timestamp,
        source: this.bindings.myPubKeyB64(),
        sourceLabel: 'local',
        type: 'custom',
        detail: log.log,
      });
    });

    const respondingPeers: AgentPubKeyB64[] = [];
    Object.entries(allRemote).forEach(([peerB64, snapshot]) => {
      respondingPeers.push(peerB64);
      snapshot.agentEvents.forEach(e => {
        merged.push({
          timestamp: e.timestamp,
          source: peerB64,
          sourceLabel: 'remote',
          type: 'event',
          detail: `[${e.agent.slice(0, 8)}] ${e.event}${e.detail ? ` ${e.detail}` : ''}`,
          connectionId: e.connectionId,
        });
      });
      snapshot.customLogs.forEach(log => {
        merged.push({
          timestamp: log.timestamp,
          source: peerB64,
          sourceLabel: 'remote',
          type: 'custom',
          detail: log.log,
        });
      });
    });

    merged.sort((a, b) => a.timestamp - b.timestamp);

    const peerBuilds: Record<AgentPubKeyB64, BuildIdentity> = {};
    for (const [peerB64, snapshot] of Object.entries(allRemote)) {
      const build = parseBuildIdentity(snapshot.build);
      if (build) peerBuilds[peerB64] = build;
    }
    const declinedPeers = Object.keys(get(this._declinedDiagnosticRequests));

    return {
      generatedAt: this.bindings.now(),
      localAgent: this.bindings.myPubKeyB64(),
      localBuild: this.bindings.buildIdentity(),
      respondingPeers,
      peerBuilds,
      ...(declinedPeers.length > 0 ? { declinedPeers } : {}),
      // Present iff the request named a time range. A responder older
      // than 2026-11-23 ignores it and answers with its default window.
      ...(this._requestRange ? { range: this._requestRange } : {}),
      entries: merged,
    };
  }

  /**
   * Handle a DiagnosticRequest signal — gather recent logs and send back.
   */
  async handleDiagnosticRequest(signal: Extract<RoomSignal, { type: 'Message' }>) {
    if (!this.bindings.diagnosticsShared()) {
      const { payload } = declinedDiagnosticSnapshot({
        fromAgent: this.bindings.myPubKeyB64(),
        sessionId: this.bindings.logger.sessionId,
        generatedAt: this.bindings.now(),
      });
      await this.bindings.sendMessage([signal.from_agent], 'DiagnosticResponse', payload);
      return;
    }
    // A request that names a time range is answered from every stored
    // session in that range (an earlier call); a plain one from the
    // current session's default window.
    const named = parseDiagnosticRange(signal.payload);
    // A peer names the range: cut it to what one call can span, and
    // answer a repeat (the requester's retries) from the last answer,
    // because a read parses every stored session (review C1/I1). What a
    // range can reach is this room's calls only (`PresenceLogger`).
    const range = named ? clampDiagnosticRange(named, this.bindings.now()) : null;
    if (range) {
      const key = `${named!.fromMs}-${named!.untilMs}`;
      const cached = this._rangeAnswer;
      if (cached && cached.key === key && this.bindings.now() - cached.atMs < DIAGNOSTIC_RANGE_CACHE_MS) {
        await this.bindings.sendMessage([signal.from_agent], 'DiagnosticResponse', cached.payload);
        return;
      }
    }
    const ranged = range ? this.bindings.logger.getLogsInRange(range.fromMs, range.untilMs) : null;
    const flatEvents = ranged
      ? ranged.agentEvents
      : Object.values(this.bindings.logger.getRecentAgentEvents()).flat();
    const recentCustomLogs = ranged ? ranged.customLogs : this.bindings.logger.getRecentCustomLogs();

    // The size guard and its self-declaring truncation live in
    // diagnostic-snapshot-policy.ts (Phase 5 item 2).
    const { payload } = buildDiagnosticSnapshot({
      fromAgent: this.bindings.myPubKeyB64(),
      sessionId: this.bindings.logger.sessionId,
      agentEvents: flatEvents,
      customLogs: recentCustomLogs,
      generatedAt: this.bindings.now(),
      ...(range ? { range } : {}),
      build: this.bindings.buildIdentity(),
    });
    if (range) {
      this._rangeAnswer = { key: `${named!.fromMs}-${named!.untilMs}`, payload, atMs: this.bindings.now() };
    }
    await this.bindings.sendMessage(
      [signal.from_agent],
      'DiagnosticResponse',
      payload,
    );
  }

  /**
   * Handle a DiagnosticResponse signal — store the received logs.
   */
  handleDiagnosticResponse(signal: Extract<RoomSignal, { type: 'Message' }>) {
    const pubkeyB64 = encodeHashToBase64(signal.from_agent);

    try {
      const parsed = parseSignalPayload<unknown>(signal.payload);
      if (!parsed.ok) {
        console.warn(`Dropped DiagnosticResponse from ${pubkeyB64.slice(0, 8)}: ${parsed.error}`);
        return;
      }
      // Only an answer we asked for: one still pending, or one that came
      // after the request gave up. An unasked answer would let any peer
      // grow our stored log and our lists as often as it likes. The first
      // answer to a request ends it, so a second answer is dropped too.
      if (
        !(pubkeyB64 in get(this._pendingDiagnosticRequests)) &&
        !(pubkeyB64 in get(this._failedDiagnosticRequests))
      ) {
        console.warn(`Dropped DiagnosticResponse from ${pubkeyB64.slice(0, 8)}: not requested`);
        return;
      }
      // Every field is the peer's: `readDiagnosticSnapshot` checks them all
      // before anything is stored or logged. A malformed answer changes
      // nothing, so the request stays open and its retry asks again.
      const answer = readDiagnosticSnapshot(parsed.value);
      if (answer.kind === 'malformed') {
        console.warn(`Dropped DiagnosticResponse from ${pubkeyB64.slice(0, 8)}: ${answer.reason}`);
        return;
      }
      // The answer to the latest request decides, so a peer is never both
      // received and declined.
      const without = <T>(curr: Record<string, T>): Record<string, T> => {
        if (!(pubkeyB64 in curr)) return curr;
        const next = { ...curr };
        delete next[pubkeyB64];
        return next;
      };
      if (answer.kind === 'declined') {
        this._declinedDiagnosticRequests.update(current => ({ ...current, [pubkeyB64]: true }));
        this._receivedDiagnosticLogs.update(without);
      } else {
        this._receivedDiagnosticLogs.update(current => ({ ...current, [pubkeyB64]: answer.snapshot }));
        this._declinedDiagnosticRequests.update(without);
      }
      this._pendingDiagnosticRequests.update(without);
      this._failedDiagnosticRequests.update(without);
      if (answer.kind === 'declined') {
        // A fixed text: the peer's value never reaches our stored log,
        // which we send to other peers.
        this.bindings.logger.logCustomMessage(
          `Diagnostic logs not shared by [${pubkeyB64.slice(0, 8)}]: ${
            answer.reason === 'sharing-off' ? 'sharing-off' : 'unknown reason'
          }`
        );
        return;
      }
      const { snapshot } = answer;
      const truncationNote = snapshot.truncated
        ? ` (TRUNCATED: ${snapshot.truncated.events} events, ${snapshot.truncated.customLogs} custom logs dropped at sender)`
        : '';
      this.bindings.logger.logCustomMessage(
        `Received diagnostic logs from [${pubkeyB64.slice(0, 8)}]: ${snapshot.agentEvents.length} events, ${snapshot.customLogs.length} custom logs${truncationNote}`
      );
    } catch (e) {
      console.warn('Failed to parse DiagnosticResponse:', e);
    }
  }
}
