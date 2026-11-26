import { isEqual } from 'lodash-es';
import { AgentPubKeyB64 } from '@holochain/client';
import { nanoid } from 'nanoid';
import { Unsubscriber } from '@holochain-open-dev/stores';
import {
  readLocalStorage,
  readSessionStorage,
  writeLocalStorage,
  writeSessionStorage,
} from './utils';
import { PongMetaDataV1, StreamAndTrackInfo } from './types';

declare global {
  interface Window {
    __PRESENCE_LOGGER_ACTIVE__: boolean;
  }
}

/**
 * A time block during which the stream state was the same
 * as specified in the info field.
 */
export type StreamInfoLog = {
  /**
   * The time in unix epoch when this stream info was logged first
   */
  t_first: number;
  /**
   * The time in unix epoch when this stream info was logged last
   */
  t_last: number;
  info: StreamAndTrackInfo;
};

type SessionInfo = {
  start?: number;
  end?: number;
};

/**
 * A time block during which the pong metadata received from an agent
 * was the same `n_pong` times.
 */
type PongMetadataInfo = {
  /**
   * The time in unix epoch when this same pong metadata value was received first
   * in a row
   */
  t_first: number;
  /**
   * The time in unix epoch when this same pong metadata value was received last
   * in a row
   */
  t_last: number;
  /**
   * The number of pongs during which this same pong metadata was received in a row
   */
  n_pongs: number;
  /**
   * The actual pong metadata
   */
  metaData: PongMetaDataV1;
};

export type CustomLog = {
  timestamp: number;
  log: string;
};

/**
 * How far back a gathered diagnostic snapshot reaches (15 minutes).
 *
 * Serves two consumer families, both via the
 * `getRecentAgentEvents`/`getRecentCustomLogs` defaults (review F2):
 * the DiagnosticRequest/DiagnosticResponse wire snapshot
 * (`DiagnosticsHub.handleDiagnosticRequest`, bounded above by the
 * signal-size guard in `diagnostic-snapshot-policy.ts`) and the
 * merged-export paths (`DiagnosticsHub.exportMergedLogs`/
 * `exportMergedLogsAll`), which combine the same local window with
 * received remote snapshots for download. 15 minutes is long enough to
 * capture a session of trial-and-error configuration changes when
 * diagnosing marginal STUN/ICE conditions.
 *
 * This is a reporting window, not a liveness threshold — it serves none
 * of the four liveness predicates and must not be reused as one
 * (working agreement 2 runs the other way: liveness code must not
 * borrow this constant).
 */
export const DIAGNOSTIC_WINDOW_MS = 900_000;

export type SimpleEventType =
  | 'Pong' // Retained for backward compat with old logs; no longer emitted (pong timing is in agentPongMetadataLogs)
  // Log-timeline aggregation of FSM SDP traffic (offer/answer/candidate
  // bursts). The name predates Phase 3: the `SdpData` WIRE type is
  // retired (emits:false/parses:false in the wire contract) — this
  // logging event is alive and unrelated to the wire surface, kept
  // under its old name for capture continuity.
  | 'SdpData'
  | 'InitAccept'
  | 'InitRequest'
  | 'Connected'
  | 'ReconcileStream'
  | 'ReconcileAudio'
  | 'ReconcileVideo'
  | 'RemoteTrack'
  | 'FsmError'
  | 'FsmClose'
  | 'PeerAudioOnSignal'
  | 'PeerAudioOffSignal'
  | 'PeerVideoOnSignal'
  | 'PeerVideoOffSignal'
  | 'PeerChangeAudioInput'
  | 'PeerChangeVideoInput'
  | 'MyAudioOn'
  | 'MyAudioOff'
  | 'MyVideoOn'
  | 'MyVideoOff'
  | 'ChangeMyAudioInput'
  | 'ChangeMyAudioOutput'   // the user picked an audio output device (local-only; no wire action)
  | 'ChangeMyVideoInput'
  | 'SystemAudioEnded'      // the host or platform ended an included system-audio grant
  | 'TrackArrivedMuted'
  | 'TrackUnmuted'
  // Forensics (2026-09-24 incident): a remote track's onmute. Paired
  // with TrackUnmuted so a mute/unmute cycle on a link that stays
  // `connected` is visible in the export. Log-only.
  | 'TrackMuted'
  | 'TrackUnmuteTimeout'
  | 'StreamReceived'
  | 'StaleCleanup'
  // Receiver-side dead-track escalation: inbound bytes stayed frozen
  // through the refresh budget, so the media link was closed for the
  // pong drive to re-establish (track-health-policy.ts,
  // DEAD_TRACK_REFRESH_BUDGET). detail: refreshes=N budget=B prior=P
  // audioStale=A videoStale=V.
  | 'DeadTrackEscalation'
  // The store's SDP backstop for an initiator attempt: every armed
  // attempt leaves exactly one (MediaLinks._startSdpBackstop), except an
  // attempt still armed at disconnect() (wiped with no record) and a
  // re-accept onto the same attempt (merged into its one record). detail:
  //   disarm phase=P ageMs=A rearms=N windowMs=W — it finished
  //     (connected / failed / idle / closed);
  //   fired lastPhase=P ageMs=A silentMs=S rearms=N windowMs=W — it went
  //     silent for the window and was torn down;
  //   superseded by=ID ageMs=A rearms=N windowMs=W — the window passed
  //     but a successor attempt owned the slot (no teardown);
  //   skipped status=T ageMs=A rearms=N windowMs=W — the window passed
  //     with the status already past SdpExchange (no teardown);
  //   replaced by=ID ageMs=A rearms=N windowMs=W — a new InitAccept armed
  //     before this attempt finished.
  // ageMs is time since InitAccept; rearms counts phase changes that
  // extended the window; windowMs is the per-attempt window, frozen at
  // InitAccept. Field question it answers: how long slow establishments
  // take, and whether an attempt ever cycles for minutes.
  | 'SdpBackstop'
  | 'PeerLeave'
  // Carrier (WebRTC ↔ signals) transition for a given peer's audio.
  | 'CarrierSwitch'
  // Bucketed change in (carrier, rtt-bucket, loss-bucket). Emitted only
  // when the bucket actually changes, so the log volume scales with
  // real quality changes rather than poll rate.
  | 'QualityBucketChange'
  // Local intent: this agent explicitly disabled / re-enabled WebRTC.
  // Scope is carried in `detail` ("global" or "per-peer"). For per-peer
  // events, `agent` is the affected peer; for global events it's self.
  | 'MyWebrtcDisable'
  | 'MyWebrtcEnable'
  // Audibility outage: our audioLink to this peer has been 'down' or
  // stuck 'negotiating' for ≥ a threshold, AND some third peer reports
  // being audible to the same target. Signals "relay opportunity" —
  // a signals-layer forwarder could rescue this link.
  | 'AudibilityOutageStart'
  | 'AudibilityOutageEnd'
  // Superseded-connection forensics. When a new RTCPeerConnection takes
  // the `_openConnections[peer]` slot, the prior PC is orphaned. Its
  // close/error/connect events still fire later; they must no-op rather
  // than clobber the new (healthy) connection's state. These events
  // record what was skipped so log analysis retains full visibility.
  | 'Superseded'          // write-side: prior conn destroyed at supersede
  | 'SupersededClose'     // read-side: 'close' fired on a superseded peer
  | 'SupersededError'     // read-side: 'error' fired on a superseded peer
  | 'SupersededConnect'   // read-side: 'connect' fired on a superseded peer
  // Establishment-latency forensics, emitted once per (peer, connectionId)
  // when the transport reaches phase='connected'. The detail field carries
  // milestone latencies measured from the first signaling event:
  //   impl=fsm ice=<ms> gather=<ms> connect=<ms> relay=<bool>
  // 'ice' is time-to-first-iceConnectionState-connected (DTLS not yet up).
  // 'gather' is time-to-iceGatheringState-complete.
  // 'connect' is time-to-carrier-reported transport-connected.
  // 'relay' is whether the local SDP advertised any typ=relay candidate.
  // Used to A/B carriers on real links — FSM should show a higher
  // non-relay rate and lower median 'ice' on marginal NATs.
  | 'IceEstablishment'
  // Counterpart when the connection closes before reaching connected
  // AND ICE itself failed to land (finalIceState != 'connected'/'completed').
  // Detail format mirrors IceEstablishment but with partial timings and
  // adds finalIceState=<state> so log-analysis can attribute the failure
  // (e.g. stuck in 'checking' vs flipped to 'failed').
  | 'IceNeverConnected'
  // Connection closed before the FSM reached its `connected` state, but
  // ICE itself was fine (finalIceState='connected'|'completed'). This is
  // the user-aborted / carrier-flipped-mid-handshake case — not an ICE
  // diagnostic, just bookkeeping. Distinguished from IceNeverConnected so
  // forensic analysis doesn't mis-attribute network failures.
  | 'ConnectionAborted'
  // FSM-authoritative establishment timeline (library §6.6 one-shot event),
  // emitted once when the FSM first reaches `connected`. Unlike IceEstablishment
  // — which reaches into the pc and only sees ICE/gather — this carries the
  // FSM's own per-stage milestones measured from establishment start:
  //   ice=<ms> dtls=<ms> connected=<ms> dc=<ms> reconnect=<bool> session=<n>
  // 'connected' is media-ready (ICE+DTLS); 'dc' is data-channel-open (or -1 if
  // the channel hadn't opened yet at emit). 'reconnect' distinguishes a
  // reconnect attempt from the initial connect. FSM transport only — surfaces
  // which stage stalls when a call flashes connected-then-not. See the flash
  // investigation. Complements, not replaces, IceEstablishment.
  | 'FsmEstablishmentTimeline'
  // FSM-internal state transition — only emitted by the FSM transport.
  // The detail string carries `<fromState>-><toState> trigger="<reason>"`.
  // Used to forensically explain why an FSM attempt enters signaling
  // multiple times (e.g. the "fresh peer for new remote connection"
  // path that fires on glare-induced renegotiation cycles).
  | 'FsmTransition'
  // Presence-set membership forensics, emitted once per ping cycle when a
  // peer enters or leaves `globalPresenceSet()` (which drives pane
  // rendering). `detail` carries the reason — for adds,
  // `reason=media-live|ping-fresh|observer-reported`; for removes,
  // `reason=ping-stale+no-media`. Lets log analysis see exactly when and
  // why a peer's pane appeared or disappeared.
  | 'PresenceAdd'
  | 'PresenceRemove'
  // Read-back of the per-sender priority / networkPriority / maxBitrate after
  // `setParameters`, with a NOT-APPLIED marker when the browser didn't honor
  // the requested value — used to tell audio-starvation from bufferbloat when
  // voice chops on an otherwise-healthy webrtc path.
  | 'SenderParams'
  // The periodic stats record (carrier-stats-log.ts, 2026-11-23): one per
  // present peer every `carrierStatsLogIntervalMs`. `detail` is
  // `formatPeerStats`: the link (`carrier rtt jit miss|loss`), then for a
  // signals peer `arx` (their voice reaching us), `atx` (ours reaching
  // them), `vrx`/`vtx` (filmstrip), for a WebRTC peer `rtc`, then `bytes`.
  // Counters are cumulative (voice: per capture session `ep`); `…Max`
  // fields are the worst in the window. A receiver's `arx prim` against
  // the sender's `atx sent` for the same `ep` is what was lost in transit.
  // `reord` are frames that arrived out of order and were played in order
  // by the reorder window (`voice-reorder.ts`); `stale` arrived after the
  // playhead passed them; `holdMax` is the longest a frame waited there.
  // `rxpk=received/lost` (WebRTC) is cumulative for the connection: the
  // link's `loss=` is the last 2 s poll, so take a window's loss from two
  // records of `rxpk`.
  // `late=p50/p90/p99` is the spread of packet lateness in the window
  // (`lateMax` is its worst), for sizing the playout buffer.
  | 'CarrierStats'
  // The seat's half of the same record, logged under our own key:
  // `formatSeatStats`. Signals traffic by kind as msgs/characters, sent
  // (every copy) and received, cumulative since the room was joined; the
  // signals cadence and frames its pause discarded; the filmstrip rate
  // policy's state and cumulative counters while the camera sends; our
  // WebRTC upload. `lag=p50/p90/p99/max` is how late this page's own
  // timers fired (`loop-lag.ts`); `vsend gap=` and `await=` are the
  // spread of the gaps between our voice sends and of the local
  // conductor's time to accept each.
  | 'SignalsTraffic';

/**
 * Whether a declared event type is produced by the current build.
 *
 * - `emitted` — a source construction site exists: some line in
 *   `ui/src` constructs a `SimpleEvent` with this type. Reachability is
 *   NOT proven — the grep in `__tests__/event-taxonomy.test.ts` finds
 *   the site, it cannot show the path to it is live.
 * - `historical` — no longer emitted, retained in the union because old
 *   captures (localStorage sessions, exported JSON, gathered
 *   `DiagnosticSnapshot`s) still contain it and log-reading tooling must
 *   keep parsing it. Capture continuity outranks renaming — the same
 *   decision that kept `FsmTransition` et al. under their old names in
 *   Phase 3. The taxonomy test asserts the *absence* of emission sites
 *   for these, so a type cannot silently come back to life unreviewed.
 *
 * Every member of `SimpleEventType` must appear here — `satisfies`
 * makes a new union member without a taxonomy row (or a row without a
 * member) a compile error. The full table is snapshot-pinned by the
 * taxonomy test, so any change to it is a reviewed diff.
 *
 * The primary consumer of these events is an LLM reading gathered JSON
 * (`exportLogs()` / the DiagnosticRequest wire flow) — see
 * MAINTAINABILITY_ASSESSMENT.md Phase 5. What matters is that the
 * stream is trustworthy as evidence: declared here, honest about
 * completeness (`DiagnosticSnapshot.truncated`), correlatable
 * timestamps (`DiagnosticSnapshot.generatedAt`).
 */
export type SimpleEventStatus = 'emitted' | 'historical';

export const SIMPLE_EVENT_TAXONOMY = {
  Pong: 'historical',
  SdpData: 'emitted',
  InitAccept: 'emitted',
  InitRequest: 'emitted',
  Connected: 'emitted',
  ReconcileStream: 'emitted',
  ReconcileAudio: 'emitted',
  ReconcileVideo: 'emitted',
  RemoteTrack: 'emitted',
  FsmError: 'emitted',
  FsmClose: 'emitted',
  PeerAudioOnSignal: 'emitted',
  PeerAudioOffSignal: 'emitted',
  PeerVideoOnSignal: 'emitted',
  PeerVideoOffSignal: 'emitted',
  PeerChangeAudioInput: 'emitted',
  PeerChangeVideoInput: 'emitted',
  MyAudioOn: 'emitted',
  MyAudioOff: 'emitted',
  MyVideoOn: 'emitted',
  MyVideoOff: 'emitted',
  ChangeMyAudioInput: 'emitted',
  ChangeMyAudioOutput: 'emitted',
  ChangeMyVideoInput: 'emitted',
  SystemAudioEnded: 'emitted',
  TrackArrivedMuted: 'emitted',
  TrackUnmuted: 'emitted',
  TrackMuted: 'emitted',
  TrackUnmuteTimeout: 'emitted',
  StreamReceived: 'emitted',
  StaleCleanup: 'emitted',
  DeadTrackEscalation: 'emitted',
  SdpBackstop: 'emitted',
  PeerLeave: 'emitted',
  CarrierSwitch: 'emitted',
  QualityBucketChange: 'emitted',
  MyWebrtcDisable: 'emitted',
  MyWebrtcEnable: 'emitted',
  AudibilityOutageStart: 'emitted',
  AudibilityOutageEnd: 'emitted',
  Superseded: 'emitted',
  SupersededClose: 'emitted',
  SupersededError: 'emitted',
  SupersededConnect: 'emitted',
  IceEstablishment: 'emitted',
  IceNeverConnected: 'emitted',
  ConnectionAborted: 'emitted',
  FsmEstablishmentTimeline: 'emitted',
  FsmTransition: 'emitted',
  PresenceAdd: 'emitted',
  PresenceRemove: 'emitted',
  SenderParams: 'emitted',
  CarrierStats: 'emitted',
  SignalsTraffic: 'emitted',
} as const satisfies Record<SimpleEventType, SimpleEventStatus>;

export type SimpleEvent = {
  agent: AgentPubKeyB64;
  timestamp: number;
  event: SimpleEventType;
  connectionId?: string;
  /** Short human-readable summary. Ignored by older log readers. */
  detail?: string;
};

export type PresenceLogEvent =
  | 'my-stream-info'
  | 'agent-pong-metadata'
  | 'simple-event'
  | 'custom-log';

export type PresenceLogEventMap = {
  'my-stream-info': StreamInfoLog;
  'agent-pong-metadata': {
    agent: AgentPubKeyB64;
    info: PongMetadataInfo;
  };
  'simple-event': SimpleEvent;
  'custom-log': CustomLog;
};

export type CallbackWithId = {
  id: number;
  callback: (payload: PresenceLogEventMap[PresenceLogEvent]) => any;
};

export type FullLogExport = Array<{
  sessionId: string;
  start?: number;
  end?: number;
  logs: {
    myStream: StreamInfoLog[];
    agentPongMetadataLogs: Record<AgentPubKeyB64, PongMetadataInfo[]>;
    agentEvents: Record<AgentPubKeyB64, SimpleEvent[]>;
    customLogs: CustomLog[];
  };
}>;

/**
 * Clear all log data from localStorage across all sessions.
 */
export function clearAllLogs(): void {
  const sessionInfos = readLocalStorage<Record<string, SessionInfo>>(
    'session_infos',
    {}
  );
  Object.keys(sessionInfos).forEach(id => {
    window.localStorage.removeItem(`log_my_stream_${id}`);
    window.localStorage.removeItem(`log_pong_metadata_${id}`);
    window.localStorage.removeItem(`agent_events_${id}`);
    window.localStorage.removeItem(`custom_logs_${id}`);
  });
  window.localStorage.removeItem('session_infos');
}

export function exportLogs(): FullLogExport | void {
  const fullExport: FullLogExport = [];
  const sessionInfos = readLocalStorage<Record<string, SessionInfo>>(
    'session_infos',
    {}
  );
  Object.entries(sessionInfos).forEach(([sessionId, info]) => {
    const myStream = readLocalStorage<StreamInfoLog[]>(
      `log_my_stream_${sessionId}`,
      []
    );
    const agentPongMetadataLogs = readLocalStorage<
      Record<AgentPubKeyB64, PongMetadataInfo[]>
    >(`log_pong_metadata_${sessionId}`, {});
    const agentEvents = readLocalStorage<Record<AgentPubKeyB64, SimpleEvent[]>>(
      `agent_events_${sessionId}`,
      {}
    );
    const customLogs = readLocalStorage<CustomLog[]>(
      `custom_logs_${sessionId}`,
      []
    );
    fullExport.push({
      sessionId,
      start: info.start,
      end: info.end,
      logs: {
        myStream,
        agentPongMetadataLogs,
        agentEvents,
        customLogs,
      },
    });
  });
  return fullExport;
}

/** The custom-log line every room join writes (`PresenceLogger`'s
 *  constructor), as `CallStart room=<key>`. It decides which room the
 *  entries after it belong to (`entriesOfRoom`). A bare `CallStart` is a call whose room
 *  is unknown (a 2026-11-23 build, or a logger built with no room). */
export const CALL_START_MARKER = 'CallStart';

const CALL_START_ROOM_PREFIX = `${CALL_START_MARKER} room=`;

export function callStartMarker(roomKey: string | undefined): string {
  return roomKey === undefined ? CALL_START_MARKER : `${CALL_START_ROOM_PREFIX}${roomKey}`;
}

/** The room a custom-log line starts a call in; `null` for a call start
 *  with no room; `undefined` when the line is not a call start. */
export function callStartRoom(log: string): string | null | undefined {
  if (log === CALL_START_MARKER) return null;
  if (log.startsWith(CALL_START_ROOM_PREFIX)) return log.slice(CALL_START_ROOM_PREFIX.length);
  return undefined;
}

/**
 * One stored session's entries that belong to `roomKey` (review wave
 * 2026-11-26, C1). A session is one window, and a window visits many
 * rooms, so an entry belongs to the room of the newest call start at or
 * before it. Entries before the session's first call start, and entries
 * of a call whose room is unknown, belong to no room and are served to
 * nobody. Every room of the Tool shares one localStorage, so this filter
 * is what keeps a diagnostic answer inside the room that asked.
 */
export function entriesOfRoom(
  session: { agentEvents: SimpleEvent[]; customLogs: CustomLog[] },
  roomKey: string,
): { agentEvents: SimpleEvent[]; customLogs: CustomLog[] } {
  const starts = session.customLogs
    .map(l => ({ at: l.timestamp, room: callStartRoom(l.log) }))
    .filter(s => s.room !== undefined)
    .sort((a, b) => a.at - b.at);
  const inRoom = (t: number) => {
    let room: string | null | undefined;
    for (const s of starts) {
      if (s.at > t) break;
      room = s.room;
    }
    return room === roomKey;
  };
  return {
    agentEvents: session.agentEvents.filter(e => inRoom(e.timestamp)),
    customLogs: session.customLogs.filter(l => inRoom(l.timestamp)),
  };
}

export class PresenceLogger {
  /**
   * The id of the current call session.
   */
  sessionId: string;

  /**
   * The log of stream info for my own stream, keyed by
   * timestamp
   */
  myStreamStatusLog: StreamInfoLog[] = [];

  agentPongMetadataLogs: Record<AgentPubKeyB64, PongMetadataInfo[]> = {};

  customLogs: CustomLog[] = [];

  agentEvents: Record<AgentPubKeyB64, SimpleEvent[]> = {};

  _eventCallbacks: Partial<Record<PresenceLogEvent, CallbackWithId[]>> = {};

  private _writeInterval: number | undefined;
  /** When this logger's call-start marker was written. */
  private _callStartMs: number | undefined;

  /**
   * @param roomKey the room this call is in (one logger is built per
   *   room join). It scopes everything the logger serves to diagnostics:
   *   with no room it serves nothing.
   */
  constructor(private readonly roomKey?: string) {
    if (window.__PRESENCE_LOGGER_ACTIVE__)
      throw new Error(
        'Only a single instance of PresenceLogger can be instantiated at a time. There is already another instance active.'
      );
    window.__PRESENCE_LOGGER_ACTIVE__ = true;

    // Get or create session id
    const existingSessionId = readSessionStorage<string>('session_id');
    if (existingSessionId) {
      this.sessionId = existingSessionId;
    } else {
      const sessionId = nanoid(6);
      this.sessionId = sessionId;
      try {
        writeSessionStorage('session_id', sessionId);
      } catch (e) {
        console.warn('PresenceLogger: could not store the session id', e);
      }
    }

    // Add session info for this session if there is none yet
    const sessionInfos = readLocalStorage<Record<string, SessionInfo>>(
      'session_infos',
      {}
    );
    const existingSessionInfo = sessionInfos[this.sessionId];
    if (!existingSessionInfo) {
      sessionInfos[this.sessionId] = {
        start: Date.now(),
      };
      try {
        window.localStorage.setItem('session_infos', JSON.stringify(sessionInfos));
      } catch (e) {
        console.warn('PresenceLogger: could not store the session info', e);
      }
    }

    // Remove logs from sessions older than a day, BEFORE the first write:
    // a full store is relieved on join, not left full (review C2).
    this._garbageCollect();

    // Add an interval to write full state to localStorage every 15 seconds
    this._writeInterval = window.setInterval(() => {
      this.write();
    }, 15_000);

    // Populate the logs with pre-existing values for the same session by reading
    // from localStorage
    this._read();

    // One logger is built per room join: mark where this call starts, so
    // every entry after it is this room's (`entriesOfRoom`).
    this._callStartMs = Date.now();
    this.logCustomMessage(callStartMarker(this.roomKey), this._callStartMs);
    // Stored at once, so the marker survives a window that closes
    // before the first periodic write. `write` never throws: a full
    // store must not block a room join (review C2).
    this.write();
  }

  destroy(): void {
    if (this._writeInterval !== undefined) {
      window.clearInterval(this._writeInterval);
      this._writeInterval = undefined;
    }
    try {
      this.write();
    } catch (e) {
      console.warn('PresenceLogger final write failed', e);
    }
    window.__PRESENCE_LOGGER_ACTIVE__ = false;
  }

  emit(
    event: PresenceLogEvent,
    detail: PresenceLogEventMap[PresenceLogEvent]
  ): void {
    const callbacksWithId = this._eventCallbacks[event];
    if (callbacksWithId) {
      callbacksWithId.forEach(cb => cb.callback(detail));
    }
  }

  on<PresenceLogEvent extends keyof PresenceLogEventMap>(
    event: PresenceLogEvent,
    callback: (payload: PresenceLogEventMap[PresenceLogEvent]) => any
  ): Unsubscriber {
    const existingCallbacks: CallbackWithId[] =
      this._eventCallbacks[event] || [];
    let newCallbackId = 0;
    const existingCallbackIds = existingCallbacks.map(
      callbackWithId => callbackWithId.id
    );
    if (existingCallbackIds && existingCallbackIds.length > 0) {
      // every new callback gets a new id in increasing manner
      const highestId = existingCallbackIds.sort((a, b) => b - a)[0];
      newCallbackId = highestId + 1;
    }

    // @ts-ignore
    existingCallbacks.push({ id: newCallbackId, callback });

    this._eventCallbacks[event] = existingCallbacks;

    const unlisten = () => {
      const allCallbacks = this._eventCallbacks[event] || [];
      this._eventCallbacks[event] = allCallbacks.filter(
        callbackWithId => callbackWithId.id !== newCallbackId
      );
    };

    // We return an unlistener function which removes the callback from the list of callbacks
    return unlisten;
  }

  deleteAllLogs() {
    clearAllLogs();

    // Re-register the current session
    const freshSessionInfos: Record<string, SessionInfo> = {
      [this.sessionId]: { start: Date.now() },
    };
    writeLocalStorage('session_infos', freshSessionInfos);

    // Reset in-memory state
    this.myStreamStatusLog = [];
    this.agentPongMetadataLogs = {};
    this.agentEvents = {};
    this.customLogs = [];
  }

  /**
   * Deletes any logs older than 1 week
   */
  _garbageCollect() {
    const day_ms = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const olderThanOneDay = (timestamp: number) => now - timestamp > day_ms;

    const sessionInfos = readLocalStorage<Record<string, SessionInfo>>(
      'session_infos',
      {}
    );

    let dropped = false;
    Object.entries(sessionInfos).forEach(([id, info]) => {
      if (id !== this.sessionId && info.start && olderThanOneDay(info.start)) {
        // Delete all logs for this session
        window.localStorage.removeItem(`log_my_stream_${id}`);
        window.localStorage.removeItem(`log_pong_metadata_${id}`);
        window.localStorage.removeItem(`agent_events_${id}`);
        window.localStorage.removeItem(`custom_logs_${id}`);
        delete sessionInfos[id];
        dropped = true;
      }
    });
    if (dropped) {
      try {
        writeLocalStorage('session_infos', sessionInfos);
      } catch (_e) {
        // Listed with no logs; the next join tries again.
      }
    }
  }

  /**
   * Read all logs from the current session from localStorage.
   * This method should only be called in the conlog_my_stream_structor to populate
   * the logs on the PresenceLogger instance object.
   */
  private _read() {
    this.myStreamStatusLog = readLocalStorage<StreamInfoLog[]>(
      `log_my_stream_${this.sessionId}`,
      []
    );
    // Potentially needs to be sorted but in principle should already
    // be sorted
    // .sort((info_a, info_b) => info_a.t_first - info_b.t_first);

    this.agentPongMetadataLogs = readLocalStorage<
      Record<AgentPubKeyB64, PongMetadataInfo[]>
    >(`log_pong_metadata_${this.sessionId}`, {});

    this.agentEvents = readLocalStorage<Record<AgentPubKeyB64, SimpleEvent[]>>(
      `agent_events_${this.sessionId}`,
      {}
    );

    this.customLogs = readLocalStorage<CustomLog[]>(
      `custom_logs_${this.sessionId}`,
      []
    );
  }

  /**
   * Declare this session ended. Updates the session info in localStorage
   * with an end timestamp.
   */
  endSession() {
    const sessionInfos = readLocalStorage<Record<string, SessionInfo>>(
      'session_infos',
      {}
    );
    const existingSessionInfo = sessionInfos[this.sessionId];
    if (!existingSessionInfo) {
      // THIS CASE SHOULD NEVER HAPPEN. A session info should have been created
      // created in the constructor and available at this point.
      sessionInfos[this.sessionId] = {
        end: Date.now(),
      };
    } else {
      sessionInfos[this.sessionId] = {
        start: existingSessionInfo.start,
        end: Date.now(),
      };
    }

    try {
      writeLocalStorage('session_infos', sessionInfos);
    } catch (e) {
      console.warn('PresenceLogger: could not store the session info', e);
    }

    // write logs to localStorage
    this.write();
  }

  /**
   * Stores this session's logs. Never throws (review C2): logging must
   * not break a join, the 15 s interval or a teardown. When the store is
   * full it gives up the oldest OTHER session's logs and tries once more;
   * if that fails too the logs stay in memory, still served to
   * diagnostics, and the next write tries again.
   */
  write(): void {
    try {
      this._writeAll();
      return;
    } catch (_e) {
      if (!this._dropOldestOtherSession()) {
        console.warn('PresenceLogger: log store is full; keeping logs in memory');
        return;
      }
    }
    try {
      this._writeAll();
    } catch (e) {
      console.warn('PresenceLogger: log store is full; keeping logs in memory', e);
    }
  }

  /** Deletes the oldest stored session that is not this one. False when
   *  there is none. */
  private _dropOldestOtherSession(): boolean {
    const infos = readLocalStorage<Record<string, SessionInfo>>('session_infos', {});
    // A session that has ended first: one with no `end` may be open in
    // another window right now. Oldest first within each group.
    const oldest = Object.entries(infos)
      .filter(([id]) => id !== this.sessionId)
      .sort(([, a], [, b]) =>
        Number(a.end === undefined) - Number(b.end === undefined) || (a.start ?? 0) - (b.start ?? 0),
      )[0];
    if (!oldest) return false;
    const [id] = oldest;
    for (const key of ['log_my_stream_', 'log_pong_metadata_', 'agent_events_', 'custom_logs_']) {
      window.localStorage.removeItem(`${key}${id}`);
    }
    delete infos[id];
    try {
      writeLocalStorage('session_infos', infos);
    } catch (_e) {
      // The entry stays listed with no logs; harmless, and retried later.
    }
    return true;
  }

  /** Lists this session again if its entry is gone (another window gave
   *  it up on a full store, or the join could not write it): an unlisted
   *  session is invisible to the range read, the export and the cleanup. */
  private _relist(): void {
    const infos = readLocalStorage<Record<string, SessionInfo>>('session_infos', {});
    if (infos[this.sessionId]) return;
    infos[this.sessionId] = { start: this._callStartMs ?? Date.now() };
    writeLocalStorage('session_infos', infos);
  }

  private _writeAll(): void {
    this._relist();
    // The custom logs first: they hold the call-start markers, which
    // decide what room every other entry belongs to.
    writeLocalStorage<CustomLog[]>(
      `custom_logs_${this.sessionId}`,
      this.customLogs
    );

    // Write my audio/video stream logs
    writeLocalStorage<StreamInfoLog[]>(
      `log_my_stream_${this.sessionId}`,
      this.myStreamStatusLog
    );

    // Write agent pong metadata
    writeLocalStorage<Record<AgentPubKeyB64, PongMetadataInfo[]>>(
      `log_pong_metadata_${this.sessionId}`,
      this.agentPongMetadataLogs
    );

    writeLocalStorage<Record<AgentPubKeyB64, SimpleEvent[]>>(
      `agent_events_${this.sessionId}`,
      this.agentEvents
    );
  }

  logMyStreamInfo(info: StreamAndTrackInfo) {
    const now = Date.now();
    const latestLog = this.myStreamStatusLog[this.myStreamStatusLog.length - 1];

    // Compare current info with info of latest log and if its equal, update the
    // `t_last` timestamp only, otherwise push a new `StreamInfoLog`
    const isSameInfo = latestLog ? isEqual(info, latestLog.info) : false;
    if (isSameInfo) {
      const newInfo: StreamInfoLog = {
        t_first: latestLog.t_first,
        t_last: now,
        info,
      };
      this.myStreamStatusLog[this.myStreamStatusLog.length - 1] = newInfo;
      this.emit('my-stream-info', newInfo);
    } else {
      const newInfo = {
        t_first: now,
        t_last: now,
        info,
      };
      this.myStreamStatusLog.push(newInfo);
      this.emit('my-stream-info', newInfo);
    }
  }

  logAgentPongMetaData(agent: AgentPubKeyB64, data: PongMetaDataV1) {
    const agentMetadataLogs = this.agentPongMetadataLogs[agent] || [];
    const latestMetadata = agentMetadataLogs[agentMetadataLogs.length - 1];

    // Strip fields that change every pong so the dedup compare sees the
    // payload as equal across cycles where no actual state changed.
    // `knownAgents` has a per-pong `lastSeen` heartbeat. `pingT0` is the
    // sender's outgoing ping timestamp echoed back for live RTT — it
    // differs on every pong and otherwise defeats dedup completely
    // (one entry per pong, ~1.9KB each).
    const cleanedData = structuredClone(data); // Make a clone to not delete the field on the original object
    delete cleanedData.knownAgents;
    delete cleanedData.pingT0;

    // Compare current info with info of latest log and if its equal, update the
    // `t_last` timestamp and `n_pongs` value only, otherwise push a new
    // `PongMetadataInfo` log
    const isSameMetadata = latestMetadata
      ? isEqual(cleanedData, latestMetadata.metaData)
      : false;
    if (isSameMetadata) {
      const newInfo: PongMetadataInfo = {
        t_first: latestMetadata.t_first,
        t_last: Date.now(),
        n_pongs: latestMetadata.n_pongs + 1,
        metaData: latestMetadata.metaData,
      };
      agentMetadataLogs[agentMetadataLogs.length - 1] = newInfo;
      this.agentPongMetadataLogs[agent] = agentMetadataLogs;
      this.emit('agent-pong-metadata', { agent, info: newInfo });
    } else {
      const newInfo = {
        t_first: Date.now(),
        t_last: Date.now(),
        n_pongs: 1,
        metaData: cleanedData,
      };
      agentMetadataLogs.push(newInfo);
      this.agentPongMetadataLogs[agent] = agentMetadataLogs;
      this.emit('agent-pong-metadata', { agent, info: newInfo });
    }
  }

  logAgentEvent(input: SimpleEvent) {
    const event = { ...input, timestamp: this._inThisCall(input.timestamp) };
    const agentEvents = this.agentEvents[event.agent] || [];
    agentEvents.push(event);
    this.agentEvents[event.agent] = agentEvents;
    this.emit('simple-event', event);
  }

  /**
   * Log a custom message. If no timestamp is provided, the timestamp
   * is taken as the timestamp at the time of logging.
   *
   * @param msg
   * @param timestamp
   */
  logCustomMessage(msg: string, timestamp?: number) {
    const event: CustomLog = {
      timestamp: this._inThisCall(timestamp || Date.now()),
      log: msg,
    };
    this.customLogs.push(event);
    this.emit('custom-log', event);
  }

  /**
   * A timestamp for an entry of this call: never before the call's own
   * start marker. An entry belongs to the room of the newest marker at
   * or before it (`entriesOfRoom`), so one stamped earlier (a custom
   * event the user backdated, a wall clock that stepped back) would be
   * filed under the room this window was in before, and served there
   * (second review 2026-11-26).
   */
  private _inThisCall(timestamp: number): number {
    return this._callStartMs === undefined ? timestamp : Math.max(timestamp, this._callStartMs);
  }

  /**
   * Every stored session's entries that belong to THIS room
   * (`entriesOfRoom`), with the current session taken from memory (it is
   * ahead of its stored copy by up to the write interval). Empty for a
   * logger built with no room.
   */
  private _roomLogs(): Array<{ agentEvents: SimpleEvent[]; customLogs: CustomLog[] }> {
    const roomKey = this.roomKey;
    if (roomKey === undefined) return [];
    const sessionInfos = readLocalStorage<Record<string, SessionInfo>>('session_infos', {});
    const others = Object.keys(sessionInfos)
      .filter(id => id !== this.sessionId)
      .map(id => ({
        agentEvents: Object.values(
          readLocalStorage<Record<AgentPubKeyB64, SimpleEvent[]>>(`agent_events_${id}`, {}),
        ).flat(),
        customLogs: readLocalStorage<CustomLog[]>(`custom_logs_${id}`, []),
      }));
    return [...others, this._memorySession()].map(s => entriesOfRoom(s, roomKey));
  }

  private _memorySession(): { agentEvents: SimpleEvent[]; customLogs: CustomLog[] } {
    return { agentEvents: Object.values(this.agentEvents).flat(), customLogs: this.customLogs };
  }

  /**
   * This room's agent events and custom logs with
   * `fromMs <= timestamp < untilMs`, from every stored session. Unlike
   * `getRecentAgentEvents`, which is the current session's last
   * `DIAGNOSTIC_WINDOW_MS`, this reaches an earlier call (a diagnostic
   * request that names a range). It parses every stored session, so the
   * caller bounds how often it runs (`DiagnosticsHub`).
   */
  getLogsInRange(fromMs: number, untilMs: number): { agentEvents: SimpleEvent[]; customLogs: CustomLog[] } {
    const inRange = (t: number) => t >= fromMs && t < untilMs;
    const all = this._roomLogs();
    return {
      agentEvents: all.flatMap(s => s.agentEvents).filter(e => inRange(e.timestamp)),
      customLogs: all.flatMap(s => s.customLogs).filter(l => inRange(l.timestamp)),
    };
  }

  /**
   * This room's agent events from the current session newer than
   * `sinceMs` milliseconds ago. Default is `DIAGNOSTIC_WINDOW_MS` — see
   * its docblock for the consumer this serves. A session is one window
   * and can hold an earlier room's call inside that window; those
   * entries are left out (`entriesOfRoom`).
   */
  getRecentAgentEvents(sinceMs: number = DIAGNOSTIC_WINDOW_MS): Record<AgentPubKeyB64, SimpleEvent[]> {
    const cutoff = Date.now() - sinceMs;
    const result: Record<AgentPubKeyB64, SimpleEvent[]> = {};
    for (const e of this._memoryRoomEntries().agentEvents) {
      if (e.timestamp >= cutoff) (result[e.agent] = result[e.agent] || []).push(e);
    }
    return result;
  }

  /**
   * This room's custom logs from the current session newer than
   * `sinceMs` milliseconds ago. Default is `DIAGNOSTIC_WINDOW_MS`,
   * matching getRecentAgentEvents.
   */
  getRecentCustomLogs(sinceMs: number = DIAGNOSTIC_WINDOW_MS): CustomLog[] {
    const cutoff = Date.now() - sinceMs;
    return this._memoryRoomEntries().customLogs.filter(log => log.timestamp >= cutoff);
  }

  private _memoryRoomEntries(): { agentEvents: SimpleEvent[]; customLogs: CustomLog[] } {
    return this.roomKey === undefined
      ? { agentEvents: [], customLogs: [] }
      : entriesOfRoom(this._memorySession(), this.roomKey);
  }
}
