import type { LiveSubscriptionStats } from '../host/live-media';
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import { encodeHashToBase64 } from '@holochain/client';
import type { AgentPubKey } from '@holochain/client';
import {
  StreamsStore,
  SDP_EXCHANGE_TIMEOUT,
  SDP_TIMEOUT_CEILING_MS,
  SDP_BACKSTOP_MULTIPLIER,
  SDP_BACKSTOP_RETRY_HEADROOM_MS,
  SDP_BACKSTOP_CEILING_MS,
} from '../streams-store';
import {
  ANNOTATIONS_MODULE_ID,
  applyStroke,
  emptyAnnotations,
  parseAnnotationsPayload,
  readShareAnnotationsEpoch,
  visibleStrokes,
} from '../room/annotation-policy';
import { ManualClock } from '../clock.testing';
import { CARRIER_STATS_LOG_INTERVAL_MS, formatPeerStats } from '../carrier-stats-log';
import { encodeDiagnosticRange, padDiagnosticRange, parseDiagnosticRange } from '../diagnostic-snapshot-policy';
import { makeFakeDeps, FakeLogger, FakeKeyValueStore, FakeLiveMedia } from '../store-deps.testing';
import type { FakeDeps, FakeLiveSub, FakeTransport } from '../store-deps.testing';
import {
  PING_INTERVAL,
  PRESENT_STALENESS_MS,
  SIGNAL_CARRIER_DOWN_MS,
  PRESENCE_CARRIER_HOLD_MAX_MS,
} from '../presence-policy';
import { SIGNALS_SILENCE_VIDEO_MS,
  SIGNALS_RTT_COLLAPSED_MS,
  SIGNALS_RTT_DEGRADED_MS,
} from '@lightningrodlabs/signals-media';
import { CAP_VOICE_BATCH, CAP_SDP_FSM, CAP_SDP_FSM_SCREEN } from '../transport/wire-contract';
import { encodeRtcAction } from '../rtc-message-policy';
import { DEAD_TRACK_REFRESH_BUDGET, deadTrackRefreshBudget } from '../transport/track-health-policy';
import { SIGNALS_LEVEL_HOLD_MS } from '../transport/carrier-stats-policy';
import {
  CAPTURE_REOPEN_MIN_INTERVAL_MS,
  CAPTURE_REOPEN_MAX_ATTEMPTS,
} from '../capture-reconcile-policy';
import { VOICE_BATCH_FRAMES } from '@lightningrodlabs/signals-media';
import { voiceController, voiceHostFor } from '../room/modules/voice';
import { filmstripController, filmstripHostFor } from '../room/modules/video-filmstrip';
import { MODULE_ID_BY_KIND, signalsSendTimings } from '../room/modules/signals-media-host';
import { parseConversationPayload, DEFAULT_CONVERSATION_PAYLOAD } from '../room/modules/conversation';
import type { RoomSignal, StoreEventPayload } from '../types';
import type { AudioSourceCapture, LocalModelsApi } from '@theweave/api';
import type { RoomStore } from '../room/room-store';
import type { CropFrame, PixelRect, ScreenAcquisition, ScreenCropDeps, ShareArea } from '../screen-share-crop';
import type { PresenceHost } from '../host/host';
// Registry side effects: the share-annotations block reads module types from it
// (reactions is not imported: emoji-picker-element needs requestAnimationFrame).
import '../room/modules/wal';
import '../room/modules/raise-hand';
import '../room/modules/screen-share';
import '../room/modules/profile';
import { PeerProfiles } from '../host/peer-profiles';
import { profileHash, type PeerProfileV1 } from '../peer-profile-policy';
import { PROFILE_MODULE_ID } from '../profile-exchange';

/**
 * Phase 6 item 2 — the point of the phase: the wiring between the pure
 * decision functions and the world is executed here, in node, against
 * fake deps. Until this suite, the apply halves were verified nowhere —
 * the harness MIRRORS this glue (`decideSlotWrite` is shared code, but
 * the dispatch around it was modeled), and every production bug in the
 * assessment lived exactly in this layer:
 *
 *   transport event → routeTransportPhase → decideSlotWrite → actual
 *   slot mutation (both §3.1(c) causes), and present set →
 *   computeSignalsTargets → actual sendMessage traffic (§3.1(b)).
 *
 * The fake transport can do the nasty things the field does — vanish
 * with no event, replace an FSM in place, emit a duplicate `closed` —
 * and the negative controls below assert it really produced those
 * shapes, so the suite cannot go tautological (working agreement 3).
 */

const myPubKey = new Uint8Array(39).fill(1);
const myPubKeyB64 = encodeHashToBase64(myPubKey as unknown as AgentPubKey);
const peerAKey = new Uint8Array(39).fill(2) as AgentPubKey;
const peerA = encodeHashToBase64(peerAKey);
const peerBKey = new Uint8Array(39).fill(3) as AgentPubKey;
const peerB = encodeHashToBase64(peerBKey);
/** Alphabetically LOWER than `myPubKey` (fill(1)) — the initiator arm's
 *  ordering condition (`handlePongUi` only initiates toward a lower
 *  peer key; see the acceptor arm's `pubKey64 > this.myPubKeyB64` gate
 *  for the converse). Used by the D2 caps-race wiring test below, where
 *  the store itself must be the initiator. */
const peerLowerKey = new Uint8Array(39).fill(0) as AgentPubKey;
const peerLower = encodeHashToBase64(peerLowerKey);

type Started = FakeDeps & {
  store: StreamsStore;
  clock: ManualClock;
  logger: FakeLogger;
  events: StoreEventPayload[];
};

const live: StreamsStore[] = [];

/** Construct with fakes, start(), capture store events. */
function makeStarted(
  prepare?: (fakes: FakeDeps) => void
): Started {
  const clock = new ManualClock(1_000_000);
  const fakes = makeFakeDeps({ clock, myPubKey });
  prepare?.(fakes);
  const logger = new FakeLogger();
  const store = new StreamsStore(fakes.deps, logger.asPresenceLogger());
  const events: StoreEventPayload[] = [];
  store.start();
  live.push(store);
  store.onEvent(ev => events.push(ev));
  return { ...fakes, clock, store, logger, events };
}

function knownFresh(clock: ManualClock, ...peers: string[]) {
  const entry = (p: string) => [
    p,
    { pubkey: p, type: 'known', lastSeen: clock.now(), appVersion: undefined },
  ];
  return Object.fromEntries(peers.map(entry));
}

function message(
  from: AgentPubKey,
  msgType: string,
  payload: string
): RoomSignal {
  return { type: 'Message', from_agent: from, msg_type: msgType, payload };
}

/** A PongUi from `from` echoing a pingT0 `rttMs` in the past — seeds the
 *  peer record's `signalsRttEwma` at the raw RTT on the first sample (`foldSignalsRtt`,
 *  first-sample-seeds-raw). Carries `moduleStatesAt` so it doesn't read
 *  as a legacy no-stamp pong (same shape as the Task 7 `pongEchoing`
 *  fixture in the cadence describe below). */
function pongEchoingRtt(
  from: AgentPubKey,
  clock: ManualClock,
  rttMs: number
): RoomSignal {
  return message(
    from,
    'PongUi',
    JSON.stringify({
      formatVersion: 1,
      data: {
        connectionStatuses: {},
        pingT0: clock.now() - rttMs,
        moduleStatesAt: 1,
      },
    })
  );
}

/** The `sdpExchangeTimeoutMs` the store's most recent `ensureConnection`
 *  call passed to the media transport — the FSM's own per-attempt SDP
 *  override, distinct from the store's tracked backstop timer (review
 *  C1). `FakeTransport.ensureCalls` types `opts` as `unknown`; this is
 *  the one place that narrows it back. */
function lastSdpOverride(media: FakeTransport): number | undefined {
  const calls = media.ensureCalls;
  const opts = calls[calls.length - 1]?.opts as
    | { sdpExchangeTimeoutMs?: number }
    | undefined;
  return opts?.sdpExchangeTimeoutMs;
}

afterEach(() => {
  // Unbind the module singletons even when a test fails mid-way; a bound
  // controller would leak the store (and its clock) into the next test.
  for (const store of live.splice(0)) {
    try {
      store.disconnect('wiring-test-cleanup');
    } catch {
      // disconnect() twice is not part of the contract; cleanup only.
    }
  }
});

describe('start() wiring', () => {
  it('creates the three transports through the factory and subscribes the bus once', () => {
    const { bus, transports } = makeStarted();
    expect(bus.subscriberCount).toBe(1);
    expect(Object.keys(transports).sort()).toEqual([
      'media',
      'screen-share-in',
      'screen-share-out',
    ]);
  });

  it('gives transports live storage closures but snapshots dtlsStallTimeoutMs (the declared knob-timing distinction)', () => {
    const { local, transports } = makeStarted(f => {
      f.local.setItem('dtlsStallTimeoutMs', '7777');
    });
    const options = transports.media!.options;
    // Snapshot: taken once, at transport construction.
    expect(options.configOverrides?.dtlsStallTimeoutMs).toBe(7777);
    // Live closures: a Settings edit is visible on the next read.
    const before = (options.iceServers as () => RTCIceServer[])();
    expect(before.some(s => String(s.urls).includes('turn:example.test'))).toBe(false);
    local.setItem('turnUrl', 'turn:example.test:3478');
    local.setItem('turnUsername', 'u');
    local.setItem('turnCredential', 'c');
    const after = (options.iceServers as () => RTCIceServer[])();
    expect(after.some(s => String(s.urls).includes('turn:example.test'))).toBe(true);
    expect((options.trickleICE as () => boolean)()).toBe(true);
    local.setItem('trickleICE', 'false');
    expect((options.trickleICE as () => boolean)()).toBe(false);
    // The snapshot did not move.
    expect(options.configOverrides?.dtlsStallTimeoutMs).toBe(7777);
  });

  it('start() reads blockedAgents from session storage and the kill switch from local storage', () => {
    const { store } = makeStarted(f => {
      f.session.setItem('blockedAgents', JSON.stringify([peerB]));
      f.local.setItem('disableAllWebrtc', 'true');
    });
    expect(get(store.blockedAgents)).toEqual([peerB]);
    expect(store.webrtcGloballyDisabled).toBe(true);
  });
});

describe('incoming wire → transport routing (real handleSignal glue)', () => {
  it('answers PingUi with a PongUi to the sender, echoing t0', async () => {
    const { bus } = makeStarted();
    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 424242 })));
    const pongs = bus.sentOfType('PongUi');
    expect(pongs).toHaveLength(1);
    expect(pongs[0].to).toEqual([peerA]);
    const meta = JSON.parse(pongs[0].payload!);
    expect(meta.data.pingT0).toBe(424242);
  });

  it('routes SdpFsm into the media transport', async () => {
    const { bus, transports } = makeStarted();
    await bus.deliver(
      message(
        peerAKey,
        'SdpFsm',
        JSON.stringify({
          connection_id: 'remote-conn-1',
          peer_session_id: 4,
          epoch: 2,
          data: { type: 'offer', payload: { sdp: 'x' } },
        })
      )
    );
    const processed = transports.media!.processedSignals;
    expect(processed).toHaveLength(1);
    expect(processed[0]).toMatchObject({
      from: peerA,
      connectionId: 'remote-conn-1',
      peerSessionId: 4,
      epoch: 2,
    });
    expect(transports['screen-share-in']!.processedSignals).toHaveLength(0);
    expect(transports['screen-share-out']!.processedSignals).toHaveLength(0);
  });

  it("routes SdpFsmScreen by the sender's declared role and drops malformed dir", async () => {
    const { bus, transports, logger } = makeStarted();
    const screen = (dir: unknown) =>
      message(
        peerAKey,
        'SdpFsmScreen',
        JSON.stringify({
          connection_id: 'sc-1',
          dir,
          data: { type: 'offer', payload: {} },
        })
      );
    // Their sharer side talks to our incoming-share transport…
    await bus.deliver(screen('sharer'));
    expect(transports['screen-share-in']!.processedSignals).toHaveLength(1);
    // …their viewer side answers our outgoing share…
    await bus.deliver(screen('viewer'));
    expect(transports['screen-share-out']!.processedSignals).toHaveLength(1);
    // …and an unknown dir is dropped, touching no transport.
    await bus.deliver(screen('sideways'));
    expect(transports['screen-share-in']!.processedSignals).toHaveLength(1);
    expect(transports['screen-share-out']!.processedSignals).toHaveLength(1);
    expect(transports.media!.processedSignals).toHaveLength(0);
    expect(
      logger.customMessages.some(m => m.startsWith('Dropped SdpFsmScreen'))
    ).toBe(true);
  });
});

describe('outgoing transport signal → wire envelope', () => {
  it('wraps media FSM signals as SdpFsm with the wire field names', () => {
    const { bus, transports } = makeStarted();
    transports.media!.options.onOutgoingSignal({
      to: peerA,
      connectionId: 'c-out',
      peerSessionId: 7,
      epoch: 3,
      data: { type: 'offer', payload: { sdp: 'y' } },
    });
    const sent = bus.sentOfType('SdpFsm');
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([peerA]);
    expect(JSON.parse(sent[0].payload!)).toEqual({
      connection_id: 'c-out',
      peer_session_id: 7,
      epoch: 3,
      data: { type: 'offer', payload: { sdp: 'y' } },
    });
  });

  it('stamps SdpFsmScreen with this side\'s role', () => {
    const { bus, transports } = makeStarted();
    const signal = {
      to: peerA,
      connectionId: 's-out',
      data: {},
    };
    transports['screen-share-out']!.options.onOutgoingSignal(signal);
    transports['screen-share-in']!.options.onOutgoingSignal(signal);
    const sent = bus.sentOfType('SdpFsmScreen');
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[0].payload!).dir).toBe('sharer');
    expect(JSON.parse(sent[1].payload!).dir).toBe('viewer');
  });
});

describe('slot lifecycle applied from transport events (the exit criterion)', () => {
  it('install → connected → in-place FSM replacement (no close event) → failed → trailing duplicate closed', () => {
    const { store, transports, logger, events } = makeStarted();
    const media = transports.media!;

    // signaling installs the slot, not yet connected.
    media.emitPhase(peerA, 'conn-1', 'signaling');
    let slot = get(store._openConnections)[peerA];
    expect(slot).toBeDefined();
    expect(slot.connectionId).toBe('conn-1');
    expect(slot.connected).toBe(false);

    // connected flips the slot and reaches consumers.
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    slot = get(store._openConnections)[peerA];
    expect(slot.connected).toBe(true);
    expect(logger.eventsNamed('Connected')).toHaveLength(1);
    expect(events.some(e => e.type === 'peer-connected')).toBe(true);

    // Transport-owned recovery phases must NOT clear the slot (the
    // documented bounded exception to the carrier invariant).
    media.emitPhase(peerA, 'conn-1', 'reconnecting', 'connected');
    expect(get(store._openConnections)[peerA].connected).toBe(true);

    // The §3.1(c) route: ConnectionManager replaced the FSM in place —
    // fsm.destroy() emits no transition, so the first sign of life is
    // `signaling` under a NEW connectionId. The slot must adopt it.
    media.emitPhase(peerA, 'conn-2', 'signaling');
    slot = get(store._openConnections)[peerA];
    expect(slot.connectionId).toBe('conn-2');
    expect(slot.connected).toBe(false);
    expect(logger.eventsNamed('Superseded')).toHaveLength(1);
    // Negative control: the fake really produced the nasty shape — no
    // closed/failed ever reached us for conn-1.
    expect(
      media.emitted.filter(
        e =>
          e.type === 'connection-state-change' &&
          e.connectionId === 'conn-1' &&
          (e.phase === 'closed' || e.phase === 'failed')
      )
    ).toHaveLength(0);

    // failed clears the slot…
    media.emitPhase(peerA, 'conn-2', 'failed', 'signaling');
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(logger.eventsNamed('FsmClose')).toHaveLength(1);
    const disconnects = events.filter(e => e.type === 'peer-disconnected');

    // …and the trailing duplicate closed (field-real, pinned by the
    // harness) is absorbed: no throw, no second FsmClose, no re-fired
    // peer-disconnected.
    media.emitPhase(peerA, 'conn-2', 'closed', 'failed');
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(logger.eventsNamed('FsmClose')).toHaveLength(1);
    expect(events.filter(e => e.type === 'peer-disconnected')).toEqual(disconnects);
    // Negative control: both terminal events for conn-2 really fired.
    expect(
      media.emitted.filter(
        e =>
          e.type === 'connection-state-change' &&
          e.connectionId === 'conn-2' &&
          (e.phase === 'failed' || e.phase === 'closed')
      )
    ).toHaveLength(2);
  });

  it('screen-share (sharer side): install → connected → adopt-on-replacement → stale events guarded → failed clears (review F1)', () => {
    const { store, transports, logger } = makeStarted();
    const out = transports['screen-share-out']!;

    // signaling installs the outgoing slot, not yet connected.
    out.emitPhase(peerA, 'ss-1', 'signaling');
    let slot = get(store._screenShareConnectionsOutgoing)[peerA];
    expect(slot).toMatchObject({
      connectionId: 'ss-1',
      connected: false,
      direction: 'outgoing',
      video: true,
    });

    // connected flips the flag through _handleScreenShareConnected.
    out.emitPhase(peerA, 'ss-1', 'connected', 'connecting');
    expect(get(store._screenShareConnectionsOutgoing)[peerA].connected).toBe(true);

    // In-place FSM replacement (sharer re-initiated at a higher epoch —
    // the Phase 3.5 field-real route): signaling under a NEW id, no
    // close for the old one. The slot must adopt.
    out.emitPhase(peerA, 'ss-2', 'signaling');
    slot = get(store._screenShareConnectionsOutgoing)[peerA];
    expect(slot.connectionId).toBe('ss-2');
    expect(slot.connected).toBe(false);
    const superseded = logger.eventsNamed('Superseded');
    expect(superseded).toHaveLength(1);
    expect(superseded[0].detail).toContain('screen-transport-replace');
    // Negative control: no closed/failed ever fired for ss-1.
    expect(
      out.emitted.filter(
        e =>
          e.type === 'connection-state-change' &&
          e.connectionId === 'ss-1' &&
          (e.phase === 'closed' || e.phase === 'failed')
      )
    ).toHaveLength(0);

    // Stale events from the replaced connection must not mutate the new
    // slot: a late connected may not flip the flag, a late closed may
    // not clear it (both supersede guards in the screen apply half).
    out.emitPhase(peerA, 'ss-1', 'connected', 'connecting');
    slot = get(store._screenShareConnectionsOutgoing)[peerA];
    expect(slot.connectionId).toBe('ss-2');
    expect(slot.connected).toBe(false);
    out.emitPhase(peerA, 'ss-1', 'closed', 'connected');
    expect(get(store._screenShareConnectionsOutgoing)[peerA]).toBeDefined();

    // failed clears the live slot; the trailing duplicate closed is a
    // no-op (same idempotency contract as the media path).
    out.emitPhase(peerA, 'ss-2', 'failed', 'signaling');
    expect(get(store._screenShareConnectionsOutgoing)[peerA]).toBeUndefined();
    out.emitPhase(peerA, 'ss-2', 'closed', 'failed');
    expect(get(store._screenShareConnectionsOutgoing)[peerA]).toBeUndefined();
  });

  it('screen-share (viewer side): install → connected fires the event → remote stream wires screenShareStream → failed clears both (review F1)', () => {
    const { store, transports, events } = makeStarted();
    const inc = transports['screen-share-in']!;

    inc.emitPhase(peerA, 'sv-1', 'signaling');
    expect(get(store._screenShareConnectionsIncoming)[peerA]).toMatchObject({
      connectionId: 'sv-1',
      connected: false,
      direction: 'incoming',
      video: false,
    });

    inc.emitPhase(peerA, 'sv-1', 'connected', 'connecting');
    expect(get(store._screenShareConnectionsIncoming)[peerA].connected).toBe(true);
    expect(events.some(e => e.type === 'peer-screen-share-connected')).toBe(true);

    // The viewer's stream mirror (`screenShareStream`, the unscheduled
    // -table row Phase 3 wired) is set on remote-stream…
    const fakeStream = {
      getTracks: () => [],
      getAudioTracks: () => [],
      getVideoTracks: () => [{}],
    } as unknown as MediaStream;
    inc.emit({
      type: 'remote-stream',
      peer: peerA,
      connectionId: 'sv-1',
      stream: fakeStream,
    });
    expect(store._peerRecord(peerA)?.screenShareStream).toBe(fakeStream);
    expect(get(store._screenShareConnectionsIncoming)[peerA].video).toBe(true);

    // …and dies with the connection, so paint-restore cannot resurrect
    // a dead share.
    inc.emitPhase(peerA, 'sv-1', 'failed', 'connected');
    expect(get(store._screenShareConnectionsIncoming)[peerA]).toBeUndefined();
    expect(store._peerRecord(peerA)?.screenShareStream).toBeUndefined();
    expect(events.some(e => e.type === 'peer-screen-share-disconnected')).toBe(true);
  });

  it('a vanished connection (no event at all) keeps its slot — never assume you will be told', () => {
    const { store, clock, transports } = makeStarted();
    const media = transports.media!;
    store._knownAgents.set(knownFresh(clock, peerA));
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    const emittedBefore = media.emitted.length;

    media.vanish(peerA);

    // Negative control: vanish really emitted nothing.
    expect(media.emitted.length).toBe(emittedBefore);
    // The slot still claims connected — clearing a wedged slot depends
    // entirely on the FSM emitting `failed`. This is the documented
    // bounded exception, pinned so a change here is a decision, not an
    // accident.
    expect(get(store._openConnections)[peerA].connected).toBe(true);
  });

  it('slot writes from real events drive the signals send set (§3.1(b) wiring)', () => {
    const { store, clock, transports } = makeStarted();
    const media = transports.media!;
    store._knownAgents.set(knownFresh(clock, peerA));
    expect(get(store._signalsTargets)).toEqual(new Set([peerA]));

    // WebRTC comes up: the signals carrier stands down for this peer.
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    expect(get(store._signalsTargets)).toEqual(new Set());
    expect(get(store._presentPeers)).toContain(peerA);

    // WebRTC dies: signals resumes covering the (still-present) peer.
    media.emitPhase(peerA, 'conn-1', 'failed', 'connected');
    expect(get(store._signalsTargets)).toEqual(new Set([peerA]));
  });
});

describe('the error path is forensic-only (Round 3 item 1 as amended by review F2)', () => {
  it('THE LOG-ONLY PIN: a media error logs FsmError with the root-cause text and mutates NOTHING', () => {
    const { store, clock, transports, logger, events } = makeStarted();
    const media = transports.media!;

    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    store._ensurePeerRecord(peerA).pendingInits = [{ connectionId: 'conn-1', t0: clock.now() }];
    store._ensurePeerRecord(peerA).iceDisconnectedAt = clock.now() - 1000;

    media.emit({
      type: 'error',
      peer: peerA,
      connectionId: 'conn-1',
      error: new Error('setRemoteDescription failed: InvalidStateError'),
    });

    // The forensic landed, carrying the exception text that used to be
    // dropped at the ConnectionManager boundary.
    const errors = logger.eventsNamed('FsmError');
    expect(errors).toHaveLength(1);
    expect(errors[0].detail).toContain('InvalidStateError');

    // …and NOTHING else moved: errors are symptoms; the FSM owns
    // recovery and the failed/closed phases own teardown.
    expect(get(store._openConnections)[peerA]).toMatchObject({
      connectionId: 'conn-1',
      connected: true,
    });
    expect(media.closeCalls).toHaveLength(0);
    expect(store._peerRecord(peerA)?.pendingInits).toHaveLength(1);
    expect(store._peerRecord(peerA)?.iceDisconnectedAt).toBeDefined();
    expect(store._peerRecord(peerA)?.lastDisconnectTime).toBeUndefined();
    expect(events.filter(e => e.type === 'peer-disconnected')).toHaveLength(0);
    expect(
      logger
        .eventsNamed('CarrierSwitch')
        .filter(e => e.detail?.startsWith('webrtc->signals')),
    ).toHaveLength(0);

    // A later error for the same connection is another forensic entry,
    // still write-free.
    media.emit({
      type: 'error',
      peer: peerA,
      connectionId: 'conn-1',
      error: new Error('again'),
    });
    expect(logger.eventsNamed('FsmError')).toHaveLength(2);
    expect(get(store._openConnections)[peerA]).toBeDefined();
  });

  it('THE FORENSIC-SURVIVAL PIN: an error before establishment must not preempt IceNeverConnected on the eventual phase close', () => {
    const { store, transports, logger } = makeStarted();
    const media = transports.media!;

    // signaling stakes the establishment-timing record (t0).
    media.emitPhase(peerA, 'conn-1', 'signaling');
    // A negotiation exception mid-handshake: log-only, so the timing
    // record must survive it (review F1's hazard — the first cut's
    // error teardown wiped it via a nested close before emitting).
    media.emit({
      type: 'error',
      peer: peerA,
      connectionId: 'conn-1',
      error: new Error('negotiation exploded'),
    });
    // The FSM gives up: the phase close row emits the failure-side
    // latency forensic exactly once.
    media.emitPhase(peerA, 'conn-1', 'failed', 'signaling');
    expect(logger.eventsNamed('IceNeverConnected')).toHaveLength(1);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
  });

  it('a stale error from a replaced FSM is attributed as SupersededError and cannot touch the adopted connection', () => {
    const { store, transports, logger } = makeStarted();
    const media = transports.media!;

    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    // In-place replacement: signaling under a new id, no close for conn-1.
    media.emitPhase(peerA, 'conn-2', 'signaling');

    media.emit({
      type: 'error',
      peer: peerA,
      connectionId: 'conn-1',
      error: new Error('stale'),
    });

    expect(get(store._openConnections)[peerA]).toMatchObject({
      connectionId: 'conn-2',
    });
    expect(logger.eventsNamed('SupersededError')).toHaveLength(1);
    expect(logger.eventsNamed('FsmError')).toHaveLength(0);
    expect(media.closeCalls).toHaveLength(0);
  });

  it('screen-share errors are log-only too: no slot change, no view event, teardown arrives with the phase', () => {
    const { store, transports, logger, events } = makeStarted();
    const inc = transports['screen-share-in']!;

    inc.emitPhase(peerA, 'sv-1', 'signaling');
    inc.emitPhase(peerA, 'sv-1', 'connected', 'connecting');
    inc.emit({
      type: 'error',
      peer: peerA,
      connectionId: 'sv-1',
      error: new Error('screen boom'),
    });

    // Logged with the screen attribution; the share survives the symptom.
    expect(
      logger.eventsNamed('FsmError').filter(e => e.detail?.includes('path=screen')),
    ).toHaveLength(1);
    expect(get(store._screenShareConnectionsIncoming)[peerA]).toBeDefined();
    expect(
      events.filter(e => e.type === 'peer-screen-share-disconnected'),
    ).toHaveLength(0);

    // The verdict is the phase: failed clears the slot and fires the
    // view event exactly once.
    inc.emitPhase(peerA, 'sv-1', 'failed', 'connected');
    expect(get(store._screenShareConnectionsIncoming)[peerA]).toBeUndefined();
    expect(
      events.filter(e => e.type === 'peer-screen-share-disconnected'),
    ).toHaveLength(1);
  });
});

describe('screen-share track-ended watch (Task 2): the display-capture gesture-equivalent', () => {
  /** A display-capture track ending is a user/platform action (the
   *  browser's native "Stop sharing" bar, the OS revoking capture) — there
   *  is no picker-less way to re-acquire it, so `ended` here is the ONE
   *  documented gesture-equivalent (intent.ts, IntentGesture). This pins
   *  that `screenShareOn` wires `track.onended` to write intent AND tear
   *  the share down, closing what was previously a real gap: before this
   *  task, stopping a share from outside the app UI left the pane open. */
  class FakeScreenTrack {
    readyState: 'live' | 'ended' = 'live';

    onended: (() => void) | null = null;

    stop(): void {
      if (this.readyState === 'ended') return;
      this.readyState = 'ended';
      this.onended?.();
    }
  }

  class FakeScreenStream {
    constructor(private tracks: FakeScreenTrack[]) {}

    getTracks(): FakeScreenTrack[] {
      return this.tracks;
    }

    getVideoTracks(): FakeScreenTrack[] {
      return this.tracks;
    }

    getAudioTracks(): FakeScreenTrack[] {
      return [];
    }
  }

  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  it('ending the display track tears the share down and clears screenShare intent', async () => {
    const track = new FakeScreenTrack();
    const { store, events } = makeStarted(fakes => {
      fakes.deps.acquireScreen = async () => ({
        stream: new FakeScreenStream([track]) as unknown as MediaStream,
        area: null,
      });
    });

    await store.screenShareOn();

    // Sanity: the share is actually up before we end it, so the
    // assertions below prove teardown rather than a no-op.
    expect(get(store._myModuleStates)['screen-share']?.active).toBe(true);
    expect(get(store.localIntent).screenShare.wanted).toBe(true);

    track.stop(); // the platform/browser ends the share, not the app
    await flush();
    await flush();

    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(events.some(e => e.type === 'my-screen-share-off')).toBe(true);
  });
});

describe('screen acquisition through deps.acquireScreen (the host seam)', () => {
  class FakeScreenTrack {
    readyState: 'live' | 'ended' = 'live';

    onended: (() => void) | null = null;

    stop(): void {
      this.readyState = 'ended';
    }
  }

  const screenStream = (track: FakeScreenTrack) =>
    ({
      getTracks: () => [track],
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
    }) as unknown as MediaStream;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('screenShareOn awaits deps.acquireScreen and shares the stream it returns', async () => {
    const track = new FakeScreenTrack();
    const stream = screenStream(track);
    let resolveAcquire: ((s: ScreenAcquisition) => void) | undefined;
    const acquireScreen = vi.fn(
      () => new Promise<ScreenAcquisition>(r => { resolveAcquire = r; })
    );
    const { store, transports } = makeStarted(fakes => {
      fakes.deps.acquireScreen = acquireScreen;
    });
    expect(store.canShareScreen).toBe(true);

    const on = store.screenShareOn();
    // Nothing is shared or declared while the host's picker is open.
    await Promise.resolve();
    expect(acquireScreen).toHaveBeenCalledTimes(1);
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(transports['screen-share-out']!.addTrackCalls).toHaveLength(0);

    resolveAcquire!({ stream, area: null });
    await on;

    expect(store.screenShareStream).toBe(stream);
    expect(transports['screen-share-out']!.addTrackCalls).toEqual([track]);
    expect(get(store.localIntent).screenShare.wanted).toBe(true);
    expect(get(store._myModuleStates)['screen-share']?.active).toBe(true);
  });

  it('without the seam, canShareScreen is false and screenShareOn writes no intent', async () => {
    const { store, events, transports } = makeStarted();
    expect(store.canShareScreen).toBe(false);
    await store.screenShareOn();
    expect(store.screenShareStream).toBeFalsy();
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(transports['screen-share-out']!.addTrackCalls).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it('a canceled picker writes no intent and raises no error event', async () => {
    const { store, events } = makeStarted(fakes => {
      fakes.deps.acquireScreen = async () => {
        throw new Error('Selection canceled by user');
      };
    });
    await store.screenShareOn();
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(events.filter(e => e.type === 'error')).toEqual([]);
  });

  it('negative control: a failed acquisition writes no intent but raises the error event', async () => {
    const { store, events } = makeStarted(fakes => {
      fakes.deps.acquireScreen = async () => {
        throw new Error('NotAllowedError');
      };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await store.screenShareOn();
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(events.filter(e => e.type === 'error')).toEqual([
      {
        type: 'error',
        error: 'Failed to get media devices (screen share): Error: NotAllowedError',
      },
    ]);
  });
});

describe('acceptor eligibility through the started store (Round 3 item 2)', () => {
  const conversationEnvelope = (clock: ManualClock, payload: object) => ({
    moduleId: 'conversation',
    active: true,
    payload: JSON.stringify(payload),
    updatedAt: clock.now(),
  });

  it('an inactive conversation module ignores inbound video InitRequests; activating it answers (the declared symmetry change)', async () => {
    const { store, clock, bus, logger } = makeStarted();
    // The peer (alphabetically higher than us — the acceptor arm's
    // ordering condition) declares the sdp-fsm capability.
    store._peerModuleStates.set({
      [peerA]: {
        conversation: conversationEnvelope(clock, { caps: ['sdp-fsm'] }),
      },
    });

    // Our conversation module is inactive: the acceptor now refuses,
    // where the pre-predicate code would have sent InitAccept.
    await bus.deliver(
      message(
        peerAKey,
        'InitRequest',
        JSON.stringify({ connection_id: 'ir-1', connection_type: 'video' })
      )
    );
    expect(bus.sentOfType('InitAccept')).toHaveLength(0);
    expect(
      logger.customMessages.some(m => m.includes('conversation module inactive'))
    ).toBe(true);

    // Activate the module: the same request is now answered.
    store._myModuleStates.set({
      conversation: conversationEnvelope(clock, {}),
    });
    await bus.deliver(
      message(
        peerAKey,
        'InitRequest',
        JSON.stringify({ connection_id: 'ir-2', connection_type: 'video' })
      )
    );
    const accepts = bus.sentOfType('InitAccept');
    expect(accepts).toHaveLength(1);
    expect(accepts[0].to).toEqual([peerA]);
  });

  it('a peer without the sdp-fsm capability is refused even with the conversation module active', async () => {
    const { store, clock, bus, logger } = makeStarted();
    store._myModuleStates.set({
      conversation: conversationEnvelope(clock, {}),
    });
    // Declared empty caps — "baseline only", which excludes sdp-fsm.
    store._peerModuleStates.set({
      [peerA]: { conversation: conversationEnvelope(clock, { caps: [] }) },
    });
    await bus.deliver(
      message(
        peerAKey,
        'InitRequest',
        JSON.stringify({ connection_id: 'ir-3', connection_type: 'video' })
      )
    );
    expect(bus.sentOfType('InitAccept')).toHaveLength(0);
    expect(
      logger.customMessages.some(m => m.includes('lacks sdp-fsm capability'))
    ).toBe(true);
  });
});

describe('caps-unknown vs lacks-cap — the D2 join-race fix (Task 4)', () => {
  const conversationEnvelope = (clock: ManualClock, payload: object) => ({
    moduleId: 'conversation',
    active: true,
    payload: JSON.stringify(payload),
    updatedAt: clock.now(),
  });

  // `moduleStatesAt` is required for a non-legacy pong: without it, an
  // empty `moduleStates` reads as "legacy pong, no stamp" and
  // unconditionally sweeps every held peer module entry
  // (`decideModuleStateMerge`'s `legacy-pong-unconditional-sweep` row) —
  // which would delete the very conversation entry the ModuleState push
  // just set. A same-build peer's pong always carries this stamp.
  const bareSignalsPong = (clock: ManualClock) =>
    JSON.stringify({
      formatVersion: 1,
      data: { connectionStatuses: {}, moduleStatesAt: clock.now() },
    });

  it('acceptor: an InitRequest from a peer whose conversation payload has not arrived is dropped with a distinct "caps not yet received" log, never "lacks sdp-fsm capability"', async () => {
    const { store, clock, bus, logger } = makeStarted();
    store._myModuleStates.set({
      conversation: conversationEnvelope(clock, {}),
    });
    // No entry at all for peerA in _peerModuleStates — their conversation
    // payload (and therefore their declared caps) has not arrived yet.
    // This is the D2 shape: distinct from the "declared empty caps"
    // scenario above, which IS a known, capability-less peer.
    expect(get(store._peerModuleStates)[peerA]).toBeUndefined();

    await bus.deliver(
      message(
        peerAKey,
        'InitRequest',
        JSON.stringify({ connection_id: 'ir-caps-unknown', connection_type: 'video' })
      )
    );

    expect(bus.sentOfType('InitAccept')).toHaveLength(0);
    expect(
      logger.customMessages.some(m => m.includes('caps not yet received'))
    ).toBe(true);
    expect(
      logger.customMessages.some(m => m.includes('lacks sdp-fsm capability'))
    ).toBe(false);
  });

  it('initiator: the join-race end to end — no InitRequest while the peer\'s payload is unknown, and the very next pong after it lands drives the init with no parking machinery needed', async () => {
    const { store, clock, bus } = makeStarted();
    store._myModuleStates.set({
      conversation: conversationEnvelope(clock, {}),
    });

    // Peer pongs immediately after joining — their conversation payload
    // (and caps) has not arrived yet. Pre-fix, `webrtcAvailableFor`
    // reported no caps here and `decideWebrtcEligibility` returned
    // `peer-lacks-sdp-fsm-cap`, indistinguishable from a genuinely old
    // build — dropping this join's first InitRequest.
    await bus.deliver(message(peerLowerKey, 'PongUi', bareSignalsPong(clock)));
    expect(bus.sentOfType('InitRequest')).toHaveLength(0);

    // The payload lands (a real 'ModuleState' push, exercising the same
    // wiring a late module-state broadcast uses).
    await bus.deliver(
      message(
        peerLowerKey,
        'ModuleState',
        JSON.stringify(conversationEnvelope(clock, { caps: ['sdp-fsm'] }))
      )
    );
    expect(bus.sentOfType('InitRequest')).toHaveLength(0);

    // No parking/re-drive trigger is needed: the initiator drive is
    // already level-triggered per pong (`decideInitRetry`), so the very
    // next pong re-evaluates eligibility with caps now known and drives
    // the init on its own.
    await bus.deliver(message(peerLowerKey, 'PongUi', bareSignalsPong(clock)));
    const inits = bus.sentOfType('InitRequest');
    expect(inits).toHaveLength(1);
    expect(inits[0].to).toEqual([peerLower]);
  });
});

describe('per-peer WebRTC disable is a union of our intent and the peer\'s broadcast (Task 4 review finding B)', () => {
  const conversationEnvelope = (clock: ManualClock, payload: object) => ({
    moduleId: 'conversation',
    active: true,
    payload: JSON.stringify(payload),
    updatedAt: clock.now(),
  });

  const bareSignalsPong = (clock: ManualClock) =>
    JSON.stringify({
      formatVersion: 1,
      data: { connectionStatuses: {}, moduleStatesAt: clock.now() },
    });

  it('a peer who has broadcast a per-peer disable-with-us is never sent an InitRequest, even though our own intent never disabled them', async () => {
    const { store, clock, bus } = makeStarted();
    store._myModuleStates.set({
      conversation: conversationEnvelope(clock, {}),
    });
    // The peer (lower key — we are the key-designated initiator) declares
    // sdp-fsm capability AND has disabled WebRTC specifically with us on
    // their end. Our own intent never touched `disabledWith` for this
    // peer — `_localIntent.webrtc.disabledWith` is empty throughout this
    // test. If the eligibility conjunct only read our own intent (the
    // bug this test catches), we would wrongly attempt to initiate every
    // pong cycle, and the peer would silently refuse each one (their own
    // eligibility check, evaluated with their own intent) — continuous
    // one-sided churn.
    store._peerModuleStates.set({
      [peerLower]: {
        conversation: conversationEnvelope(clock, {
          caps: ['sdp-fsm'],
          disableWebrtcWith: [myPubKeyB64],
        }),
      },
    });
    expect(get(store._localIntent).webrtc.disabledWith.has(peerLower)).toBe(false);

    await bus.deliver(message(peerLowerKey, 'PongUi', bareSignalsPong(clock)));
    await bus.deliver(message(peerLowerKey, 'PongUi', bareSignalsPong(clock)));

    expect(bus.sentOfType('InitRequest')).toHaveLength(0);
    // The union is honored in both directions: webrtcDisabled itself
    // reports the link disabled, sourced from the peer's broadcast half.
    expect(store.webrtcDisabled(peerLower)).toBe(true);
  });

  it('a peer who has broadcast a GLOBAL webrtc disable is never sent an InitRequest', async () => {
    const { store, clock, bus } = makeStarted();
    store._myModuleStates.set({
      conversation: conversationEnvelope(clock, {}),
    });
    store._peerModuleStates.set({
      [peerLower]: {
        conversation: conversationEnvelope(clock, {
          caps: ['sdp-fsm'],
          webrtcDisabled: true,
        }),
      },
    });

    await bus.deliver(message(peerLowerKey, 'PongUi', bareSignalsPong(clock)));
    await bus.deliver(message(peerLowerKey, 'PongUi', bareSignalsPong(clock)));

    expect(bus.sentOfType('InitRequest')).toHaveLength(0);
    expect(store.webrtcDisabled(peerLower)).toBe(true);
  });
});

describe("setCarrierMode teardown — regression pin for the previous/_applyIntent ordering bug (Task 4 review finding A)", () => {
  it('switching to signals tears down an open WebRTC connection', async () => {
    const { store, transports } = makeStarted();
    const media = transports.media!;

    // Get a connected slot up via the real transport-event routing —
    // `setCarrierMode` must find it in `_openConnections` for the
    // teardown branch to do anything observable.
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'signaling');
    expect(get(store._openConnections)[peerA]?.connected).toBe(true);

    // `carrierMode()` starts at 'webrtc' (default), so this actually
    // flips the mode and must run the teardown branch, not the
    // previous-equals-mode early return. `setCarrierMode` read
    // `previous = this.carrierMode()` AFTER calling `_applyIntent` at one
    // point in development; since `carrierMode()` now reads the
    // `webrtcGloballyDisabled` getter (sourced from `_localIntent`, the
    // same record `_applyIntent` had just updated), `previous` came back
    // already equal to `mode` and the teardown below never ran. This test
    // is the regression pin for that ordering bug — see the fix report
    // for the RED-under-bad-ordering / GREEN-under-the-fix reproduction.
    await store.setCarrierMode('signals');

    expect(
      media.closeCalls.some(
        c => c.peer === peerA && c.reason === 'carrier-mode-signals'
      )
    ).toBe(true);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(store.webrtcGloballyDisabled).toBe(true);
  });
});

describe('module-state merge through the started store (Round 3 item 3)', () => {
  const envelopeOf = (
    moduleId: string,
    updatedAt: number,
    active = true,
    payload = '{}'
  ) => ({ moduleId, active, payload, updatedAt });

  const pongPayload = (
    moduleStates: Record<string, unknown> | undefined,
    moduleStatesAt: number | undefined
  ) =>
    JSON.stringify({
      formatVersion: 1,
      data: { connectionStatuses: {}, moduleStates, moduleStatesAt },
    });

  it('push-then-stale-pong keeps the module (the flicker interleave); a genuinely newer pong sweeps it', async () => {
    const { store, bus } = makeStarted();

    // Peer activates 'clock' at t=2000 (their clock) and pushes.
    await bus.deliver(
      message(peerAKey, 'ModuleState', JSON.stringify(envelopeOf('clock', 2000)))
    );
    expect(get(store._peerModuleStates)[peerA]?.clock).toBeDefined();

    // An in-flight pong serialized at t=1500 — before the activation —
    // carries no module states. Pre-policy, this deleted the module and
    // it flickered back ~2s later. It must survive.
    await bus.deliver(message(peerAKey, 'PongUi', pongPayload(undefined, 1500)));
    expect(get(store._peerModuleStates)[peerA]?.clock).toBeDefined();

    // A pong serialized after the entry's stamp is genuine deactivation
    // evidence and sweeps it.
    await bus.deliver(message(peerAKey, 'PongUi', pongPayload(undefined, 2500)));
    expect(get(store._peerModuleStates)[peerA]?.clock).toBeUndefined();
  });

  it('a stale push loses to a newer held entry, in the real handleSignal glue (declared change)', async () => {
    const { store, bus } = makeStarted();
    await bus.deliver(
      message(
        peerAKey,
        'ModuleState',
        JSON.stringify(envelopeOf('clock', 3000, true, '{"v":"newer"}'))
      )
    );
    await bus.deliver(
      message(
        peerAKey,
        'ModuleState',
        JSON.stringify(envelopeOf('clock', 2500, true, '{"v":"stale"}'))
      )
    );
    expect(get(store._peerModuleStates)[peerA]?.clock?.payload).toBe('{"v":"newer"}');
  });

  it('a pong entry stamped newer than the held entry replaces it; a stale pong entry does not', async () => {
    const { store, bus } = makeStarted();
    await bus.deliver(
      message(
        peerAKey,
        'ModuleState',
        JSON.stringify(envelopeOf('clock', 2000, true, '{"v":"pushed"}'))
      )
    );
    // Stale pong entry (t=1500) loses.
    await bus.deliver(
      message(
        peerAKey,
        'PongUi',
        pongPayload({ clock: envelopeOf('clock', 1500, true, '{"v":"old"}') }, 1500)
      )
    );
    expect(get(store._peerModuleStates)[peerA]?.clock?.payload).toBe('{"v":"pushed"}');
    // Newer pong entry (t=2600) wins.
    await bus.deliver(
      message(
        peerAKey,
        'PongUi',
        pongPayload({ clock: envelopeOf('clock', 2600, true, '{"v":"healed"}') }, 2600)
      )
    );
    expect(get(store._peerModuleStates)[peerA]?.clock?.payload).toBe('{"v":"healed"}');
  });
});

describe('the manual clock drives the ambient cadences through start()', () => {
  it('the presence tick armed by start() evicts a stale peer with no store write', () => {
    const { store, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    const seen: string[][] = [];
    const unsub = store._activeAgents.subscribe(v => seen.push(Object.keys(v)));
    expect(seen[seen.length - 1]).toEqual([peerA]);
    // No writes; only time. The interval from start() must re-evaluate.
    clock.advance(PRESENT_STALENESS_MS + PING_INTERVAL);
    expect(seen[seen.length - 1]).toEqual([]);
    unsub();
  });

  it('pingAgents stamps t0 from the store clock and sweeps pending inits after PENDING_HANDSHAKE_TTL_MS', async () => {
    const { store, clock, bus } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    store._ensurePeerRecord(peerA).pendingInits = [{ connectionId: 'stale-init', t0: clock.now() }];

    await store.pingAgents();
    const pings = bus.sentOfType('PingUi');
    expect(pings).toHaveLength(1);
    expect(JSON.parse(pings[0].payload!).t0).toBe(clock.now());
    // Inside the TTL: the reservation survives.
    expect(store._peerRecord(peerA)?.pendingInits).toHaveLength(1);

    clock.advance(20_001);
    await store.pingAgents();
    // Past the TTL: swept by the pure prune through the real call site.
    expect(store._peerRecord(peerA)?.pendingInits).toBeUndefined();
  });

  it('a signal-carrier outage on a WebRTC call reads as delayed room updates, not a dropped connection', async () => {
    const { store, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    const carrierDiff = () => get(store.intentDiffs).find(d => d.scope === 'carrier');
    const silentTicks = async () => {
      for (let i = 0; i < 5; i++) {
        clock.advance(PING_INTERVAL);
        await store.pingAgents();
      }
    };
    // Negative control first: the same outage with the peer on signals.
    await silentTicks();
    expect(carrierDiff()?.reason).toBe('carrier-down');
    // The peer's media link is WebRTC and connected: nothing rides signals.
    store._openConnections.update(c => {
      c[peerA] = { connectionId: 'c1', connected: true, video: false, audio: true } as never;
      return c;
    });
    clock.advance(PING_INTERVAL);
    await store.pingAgents();
    expect(get(store._signalsTargets).size).toBe(0);
    expect(carrierDiff()).toMatchObject({
      reason: 'carrier-down-media-on-webrtc',
      copy: 'Room updates delayed — audio and video not affected',
    });
  });

  it('holds a peer through a signal-carrier outage, then drops it past PRESENCE_CARRIER_HOLD_MAX_MS, with no peer-left-presence during the hold (Task 8)', async () => {
    const { store, clock, events } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    expect(get(store._presentPeers)).toEqual([peerA]);

    // Silent ticks: no PongUi delivered, so lastSeen never refreshes.
    // By SIGNAL_CARRIER_DOWN_MS (== PRESENT_STALENESS_MS) the carrier
    // flips down in the same breath peerA's own ping-freshness expires
    // (both windows are 3 ticks by design — the exact scenario this
    // task exists for). A couple more silent ticks confirm the hold
    // keeps applying, not just surviving the one boundary tick.
    for (let i = 0; i < 5; i++) {
      clock.advance(PING_INTERVAL);
      await store.pingAgents();
    }
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'carrier-down',
    });
    // Held, not evidenced: activeAgents/openConnections/media all say
    // absent, yet the peer is still present because the carrier — not
    // the peer — is what went quiet.
    expect(get(store._presentPeers)).toEqual([peerA]);
    expect(events.some(e => e.type === 'peer-left-presence')).toBe(false);

    // Past the cap: absence wins even though the carrier is still down.
    clock.advance(PRESENCE_CARRIER_HOLD_MAX_MS);
    expect(get(store._presentPeers)).toEqual([]);
    expect(events.some(e => e.type === 'peer-left-presence')).toBe(true);
  });

  it('holds through a mid-cycle crossing where pingAgents() is the FIRST evaluator to see it (review C1)', async () => {
    const { store, clock } = makeStarted();

    // Stamp lastSeen 500ms into the cycle, off the presence-tick's own
    // 2000ms phase, so the staleness/carrier-down crossing (lastSeen +
    // 6000 = +6500) falls strictly BETWEEN two ticks (+6000 and +8000)
    // instead of landing exactly on one — pingAgents(), not the tick
    // interval, is then the first evaluator to observe it.
    clock.advance(500);
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();

    // Three pre-crossing ticks: still ping-fresh throughout.
    clock.advance(1500); // -> +2000
    clock.advance(2000); // -> +4000
    clock.advance(2000); // -> +6000
    expect(get(store._presentPeers)).toEqual([peerA]);

    // pingAgents() lands at +6600 — past the +6500 crossing, and
    // strictly before the next tick at +8000. Without forensics-first
    // (review C1), its own `_knownAgents.set()` write would re-derive
    // `_presentPeers` against a still-`undefined` carrierDownSince and
    // wipe `_lastComputedPresent` to [] before forensics ever runs.
    clock.advance(600); // -> +6600
    await store.pingAgents();
    expect(get(store._presentPeers)).toEqual([peerA]);
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'carrier-down',
    });

    // The next tick (+8000) confirms the hold persists, not just the
    // single evaluation that caught the crossing.
    clock.advance(1400); // -> +8000
    expect(get(store._presentPeers)).toEqual([peerA]);
  });
});

describe('start()/disconnect() symmetry', () => {
  it('disconnect notifies peers, destroys each transport exactly once, unsubscribes and disarms timers', async () => {
    const { store, clock, bus, transports } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA, peerB));
    expect(bus.subscriberCount).toBe(1);
    expect(clock.pendingTimerCount).toBeGreaterThan(0);

    store.disconnect('wiring-test');
    live.length = 0; // cleaned up here; afterEach must not double-disconnect

    const leaves = bus.sentOfType('LeaveUi');
    expect(leaves).toHaveLength(1);
    expect(leaves[0].to.sort()).toEqual([peerA, peerB].sort());
    // Exactly once per transport — the duplicated media destroy() call
    // deleted in Phase 6 stays deleted.
    expect(transports.media!.destroyCount).toBe(1);
    expect(transports['screen-share-in']!.destroyCount).toBe(1);
    expect(transports['screen-share-out']!.destroyCount).toBe(1);
    expect(bus.subscriberCount).toBe(0);
    expect(clock.pendingTimerCount).toBe(0);
    expect(get(store._openConnections)).toEqual({});
    // The module singletons are unbound (a bound controller would leak
    // this store into the next session).
    expect(voiceController.isBound).toBe(false);
    expect(filmstripController.isBound).toBe(false);

    // A signal delivered after disconnect reaches nothing: no pong.
    await bus.deliver(message(peerAKey, 'PingUi', ''));
    expect(bus.sentOfType('PongUi')).toHaveLength(0);
  });
});

describe('encoder-start retry (the §9 item 2 flag wedge)', () => {
  // The retry cadence is the presence tick: `_signalsTargets` notifies
  // once per tick (the derived chain rebuilds its objects), so the
  // reconcilers re-run within PING_INTERVAL of a failed start. These
  // tests are the pin the reconcilers' comments cite — if store
  // notification semantics ever get memoized, the retry dies and these
  // go red.
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  /** Arm the voice gate: a present signals target + mic WANTED (intent).
   *  Task 3 replacement #3 gates the signals encoders on intent, not on a
   *  held handle, so the arm is an intent write. */
  function armVoice(started: Started) {
    const { store, clock } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    store._localIntent.update(i => ({
      ...i,
      mic: { wanted: true, muted: false, includeSystemAudio: false },
    }));
  }

  /** One presence tick with the target peer kept ping-fresh. */
  async function tick(started: Started) {
    const { store, clock } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    clock.advance(PING_INTERVAL);
    await flush();
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a suspended AudioContext is resumed on every tick while signals voice should be capturing', async () => {
    // The voice carrier pulls audio through an AudioWorklet, which
    // delivers nothing while the context is suspended; the carrier itself
    // reads the context only at a capture start and at a track swap.
    const started = makeStarted();
    vi.spyOn(voiceController, 'startCapture').mockResolvedValue(true);
    const ctx = { state: 'suspended', resume: vi.fn(async () => {}) };
    (started.store.micSource as unknown as { _audioContext: unknown })._audioContext = ctx;
    // Negative control: with no signals voice wanted, nothing resumes it.
    await tick(started);
    expect(ctx.resume).not.toHaveBeenCalled();
    armVoice(started);
    await tick(started);
    const afterFirst = ctx.resume.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    await tick(started);
    expect(ctx.resume.mock.calls.length).toBeGreaterThan(afterFirst);
    // A running context is left alone.
    ctx.state = 'running';
    const settled = ctx.resume.mock.calls.length;
    await tick(started);
    expect(ctx.resume.mock.calls.length).toBe(settled);
    (started.store.micSource as unknown as { _audioContext: unknown })._audioContext = null;
  });

  it('a startCapture that resolves false is retried on the next presence tick', async () => {
    const spy = vi
      .spyOn(voiceController, 'startCapture')
      .mockResolvedValue(false);
    const started = makeStarted();
    armVoice(started);

    await tick(started);
    expect(spy).toHaveBeenCalledTimes(1);
    // The failure resolved: the flag converged to reality.
    expect(started.store.voiceEncoderRunning).toBe(false);

    await tick(started);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(started.store.voiceEncoderRunning).toBe(false);
  });

  it('a startCapture that REJECTS resets the flag and retries — the wedge: no rejection arm left the flag true forever', async () => {
    const spy = vi
      .spyOn(voiceController, 'startCapture')
      .mockRejectedValue(new Error('NotAllowedError: mic denied'));
    const started = makeStarted();
    armVoice(started);

    await tick(started);
    expect(spy).toHaveBeenCalledTimes(1);
    // Without the rejection arm this read `true` while no encoder ran,
    // and every later reconcile no-opped: signals audio off until the
    // mic/target gate cycled.
    expect(started.store.voiceEncoderRunning).toBe(false);

    await tick(started);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a healthy start is not re-invoked by the tick (the flag gates the reconciler)', async () => {
    const spy = vi
      .spyOn(voiceController, 'startCapture')
      .mockResolvedValue(true);
    const started = makeStarted();
    armVoice(started);

    await tick(started);
    await tick(started);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(started.store.voiceEncoderRunning).toBe(true);
  });

  it('the filmstrip reconciler retries a rejected startCapture the same way', async () => {
    const spy = vi
      .spyOn(filmstripController, 'startCapture')
      .mockRejectedValue(new Error('camera busy'));
    const started = makeStarted();
    // Keep the WebRTC reconciler's own camera open from failing (node has
    // no getUserMedia): a failed open now turns the camera off
    // (`_cameraOpenFailed`), and this test is about the encoder flag.
    vi.spyOn(started.store.cameraSource, 'acquire').mockResolvedValue(null);
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    started.store._localIntent.update(i => ({ ...i, camera: { wanted: true } }));

    await tick(started);
    expect(spy).toHaveBeenCalledTimes(1);
    await tick(started);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('the capture reconciler (Task 3): intent reconciled against capture lifecycle', () => {
  // The round's highest-risk seam: the store no longer acquires the mic /
  // camera inline nor gates the signals encoders on "is a handle held".
  // The reconciler owns the acquire handles and reconciles them against
  // `localIntent` on the presence tick; the signals reconcilers read
  // `intent.mic.wanted` / `intent.camera.wanted`. These tests drive the
  // real started store over fake capture devices.
  class FakeTrack {
    readyState: 'live' | 'ended' = 'live';

    enabled = true;

    onended: (() => void) | null = null;

    onmute: (() => void) | null = null;

    onunmute: (() => void) | null = null;

    muted = false;

    constructor(public kind: 'audio' | 'video') {}

    stop(): void {
      if (this.readyState === 'ended') return;
      this.readyState = 'ended';
      this.onended?.();
    }
  }

  class FakeStream {
    constructor(private tracks: FakeTrack[]) {}

    getTracks(): FakeTrack[] {
      return this.tracks;
    }

    getAudioTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'audio');
    }

    getVideoTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'video');
    }
  }

  /** Minimal MediaStream stand-in — node has none, and the store's mic /
   *  camera open branch does `new MediaStream()` + add/get/removeTrack. */
  class FakeMediaStream {
    private tracks: FakeTrack[] = [];

    addTrack(t: FakeTrack): void {
      this.tracks.push(t);
    }

    removeTrack(t: FakeTrack): void {
      this.tracks = this.tracks.filter(x => x !== t);
    }

    getTracks(): FakeTrack[] {
      return this.tracks;
    }

    getAudioTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'audio');
    }

    getVideoTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'video');
    }
  }

  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  beforeEach(() => {
    (globalThis as any).MediaStream = FakeMediaStream;
  });

  /** Record every getUserMedia call and hand back a scripted stream. */
  function installNavigator(
    respond: (constraints: unknown) => Promise<FakeStream>
  ): { calls: unknown[] } {
    const calls: unknown[] = [];
    // node 22 (0.7 devshell): `navigator` is a getter-only global — use
    // defineProperty, not assignment (see the screen-share block above).
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async (constraints: unknown) => {
            calls.push(constraints);
            return respond(constraints);
          },
        },
      },
      configurable: true,
      writable: true,
    });
    return { calls };
  }

  /** Fire the presence-tick site: the `_signalsTargets` subscription runs
   *  captureReconciler.tick() once per tick, the same cadence and pin as
   *  the encoder reconcilers. Kept ping-fresh so a target stays present. */
  async function presenceTick(started: Started) {
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    started.clock.advance(PING_INTERVAL);
    await flush();
    await flush();
  }

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).navigator;
    delete (globalThis as any).MediaStream;
  });

  it('(a) audioOn(true) acquires the mic through the reconciler and applies mute', async () => {
    const track = new FakeTrack('audio');
    installNavigator(async () => new FakeStream([track]));
    const started = makeStarted();

    await started.store.audioOn(true);
    await flush();

    expect(started.store.micSource.lifecycle.state).toBe('live');
    expect(started.store.micSource.track).toBe(track as unknown as MediaStreamTrack);
    expect(started.store.micSource.muted).toBe(false);
  });

  it('(a2) audioOff after audioOn(true) mutes but keeps the device live', async () => {
    // audioOff is `audio-mute`: the mic stays WANTED (fast re-enable, no
    // renegotiation), so the reconciler keeps the handle and only the mute
    // flips. (audioOn(false) from scratch never acquires — a never-wanted
    // mic stays unwanted, intent.ts — and is not a production path.)
    const track = new FakeTrack('audio');
    installNavigator(async () => new FakeStream([track]));
    const started = makeStarted();

    await started.store.audioOn(true);
    await flush();
    expect(started.store.micSource.muted).toBe(false);

    await started.store.audioOff();
    await flush();

    expect(started.store.micSource.lifecycle.state).toBe('live');
    expect(started.store.micSource.muted).toBe(true);
    expect(get(started.store.localIntent).mic.wanted).toBe(true);
  });

  it('(b) a killed track is reopened on the next tick and the new track reaches peers via replaceTrack', async () => {
    const trackA = new FakeTrack('audio');
    const trackB = new FakeTrack('audio');
    const nav = installNavigator(
      (() => {
        let n = 0;
        return async () => new FakeStream([[trackA, trackB][n++]!]);
      })()
    );
    const started = makeStarted();
    const media = started.transports.media!;

    await started.store.audioOn(true);
    await flush();
    expect(started.store.micSource.track).toBe(trackA as unknown as MediaStreamTrack);
    media.replaceCalls.length = 0;

    // The device dies underneath the held handle (Incident B / D3).
    trackA.stop();
    expect(started.store.micSource.lifecycle.state).toBe('ended');

    // Tick site drives the reopen. Two ticks clear the reopen pacing
    // interval (PING_INTERVAL < CAPTURE_REOPEN_MIN_INTERVAL_MS).
    await presenceTick(started);
    await presenceTick(started);

    expect(nav.calls.length).toBe(2); // opened a fresh device
    expect(started.store.micSource.track).toBe(trackB as unknown as MediaStreamTrack);
    // The reopen swaps the corpse for the new track on every peer transport.
    expect(
      media.replaceCalls.some(
        c => c.newTrack === (trackB as unknown as MediaStreamTrack)
      )
    ).toBe(true);
  });

  it("(b') the signals-audio gate reads intent, not device observation: wanted mic with a dead device still runs the encoder", async () => {
    // Mutation guard (Step 5 i): if `_reconcileSignalsAudio` reverts to a
    // device-held observation, this goes red — intent says wanted, but no
    // handle is held / no live track exists.
    const spy = vi.spyOn(voiceController, 'startCapture').mockResolvedValue(true);
    const started = makeStarted();
    // Intent: mic wanted. No fake navigator installed, so the reconciler's
    // acquire fails and no live track ever exists — the dead-device case.
    started.store._localIntent.update(i => ({
      ...i,
      mic: { wanted: true, muted: false, includeSystemAudio: false },
    }));

    await presenceTick(started);

    expect(started.store.micSource.lifecycle.state).not.toBe('live');
    expect(spy).toHaveBeenCalled();
    expect(started.store.voiceEncoderRunning).toBe(true);
  });

  it('(c) a device that keeps failing is retried to the ceiling then reported exactly once', async () => {
    installNavigator(async () => {
      throw new Error('NotAllowedError: mic denied');
    });
    const started = makeStarted();
    const errors: string[] = [];
    started.store.onEvent(e => {
      if (e.type === 'error') errors.push(e.error);
    });

    // Gesture: attempt 1 (audioOn ticks once).
    await started.store.audioOn(true);
    await flush();

    // Drive further paced ticks well past the ceiling.
    for (let i = 0; i < 10; i += 1) {
      started.clock.advance(CAPTURE_REOPEN_MIN_INTERVAL_MS);
      await started.store.captureReconciler.tick();
      await flush();
    }

    expect(started.store.captureReconciler.micAttemptState.attemptsSinceGesture).toBe(
      CAPTURE_REOPEN_MAX_ATTEMPTS + 1
    );
    expect(errors.filter(e => e.includes('Microphone'))).toHaveLength(1);
  });

  it('(c2) getUserMedia is called exactly CAPTURE_REOPEN_MAX_ATTEMPTS times then stops', async () => {
    const nav = installNavigator(async () => {
      throw new Error('mic denied');
    });
    const started = makeStarted();

    await started.store.audioOn(true);
    await flush();
    for (let i = 0; i < 10; i += 1) {
      started.clock.advance(CAPTURE_REOPEN_MIN_INTERVAL_MS);
      await started.store.captureReconciler.tick();
      await flush();
    }

    expect(nav.calls.length).toBe(CAPTURE_REOPEN_MAX_ATTEMPTS);
  });

  it('(d) a fresh gesture resets the retry pacing and reopens immediately', async () => {
    const trackA = new FakeTrack('audio');
    const trackB = new FakeTrack('audio');
    const nav = installNavigator(
      (() => {
        let n = 0;
        return async () => new FakeStream([[trackA, trackB][n++]!]);
      })()
    );
    const started = makeStarted();

    await started.store.audioOn(true);
    await flush();
    expect(nav.calls.length).toBe(1);

    trackA.stop(); // device dies
    // No clock advance: the reopen interval has NOT elapsed. A bare tick
    // would hold (paced). The gesture must reset pacing and reopen now.
    await started.store.captureReconciler.tick();
    await flush();
    expect(nav.calls.length).toBe(1); // confirm: paced, no reopen yet

    await started.store.audioOn(true); // the gesture
    await flush();

    expect(nav.calls.length).toBe(2); // reopened immediately despite pacing
    expect(started.store.micSource.track).toBe(trackB as unknown as MediaStreamTrack);
  });

  it('(e) inbound request-track-refresh with a dead source defers instead of pushing a dead track', async () => {
    // Incident B's exact wedge: a peer asks us to refresh tracks, our mic
    // died, and the old code replaceTrack'd the corpse and logged success.
    const track = new FakeTrack('audio');
    installNavigator(async () => new FakeStream([track]));
    const started = makeStarted();
    const media = started.transports.media!;

    // Bring up mic + an open connection to peerA.
    await started.store.audioOn(true);
    await flush();
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    media.refreshMediaCalls.length = 0;

    // The mic dies underneath us.
    track.stop();
    expect(started.store.micSource.lifecycle.state).toBe('ended');

    // Inbound request-track-refresh over the real data-channel glue.
    media.emit({
      type: 'data-channel-message',
      peer: peerA,
      connectionId: 'conn-1',
      data: encodeRtcAction('request-track-refresh'),
    });

    expect(media.refreshMediaCalls).toHaveLength(0);
    expect(
      started.logger.customMessages.some(m =>
        m.includes('source dead, deferring to capture reconciler')
      )
    ).toBe(true);
    // The dishonest "replaceTrack: refreshed via transport" success line
    // must NOT appear for this dead-source refresh.
    expect(
      started.logger.customMessages.some(m => m.includes('refreshed via transport'))
    ).toBe(false);
  });

  it('(f) a failed camera open turns the camera off; the next click acquires and reaches peers', async () => {
    // Declared behavior change (2026-11-20): two nodes on one machine, the
    // second camera open failed (the first node held the camera) and the
    // reconcilers asked again every few seconds, each ask a permission
    // prompt. A failed open now turns the camera intent off, so asking
    // again takes a click. Supersedes review finding #1's transient retry.
    const camTrack = new FakeTrack('video');
    let calls = 0;
    installNavigator(async () => {
      calls += 1;
      if (calls === 1) throw new Error('NotReadableError: camera busy');
      return new FakeStream([camTrack]);
    });
    const started = makeStarted();
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    started.store._knownAgents.set(knownFresh(started.clock, peerA));

    await started.store.videoOn();
    await flush();
    expect(get(started.store.localIntent).camera.wanted).toBe(false);
    expect(started.events.filter(e => e.type === 'error')).toHaveLength(1);

    // No more asks: later ticks leave the camera alone.
    for (let i = 0; i < 4; i++) {
      started.clock.advance(CAPTURE_REOPEN_MIN_INTERVAL_MS);
      await presenceTick(started);
    }
    expect(calls).toBe(1);

    // The click asks again, and this time the track reaches the peer.
    media.addTrackCalls.length = 0;
    await started.store.videoOn();
    await flush();
    expect(calls).toBe(2);
    expect(get(started.store.localIntent).camera.wanted).toBe(true);
    expect(
      media.addTrackCalls.some(t => t === (camTrack as unknown as MediaStreamTrack))
    ).toBe(true);
    expect(started.events.some(e => e.type === 'my-video-on')).toBe(true);
  });

  it('(f2) a camera that is already off is not touched by a failed open', async () => {
    installNavigator(async () => {
      throw new Error('NotReadableError: camera busy');
    });
    const started = makeStarted();
    // A failure with nothing wanted (another consumer's open): no intent
    // write, no error.
    await started.store.cameraSource.acquire({ id: 'other' }).catch(() => null);
    await flush();
    expect(get(started.store.localIntent).camera.wanted).toBe(false);
    expect(started.events.filter(e => e.type === 'error')).toHaveLength(0);
  });

  // Task 6: the store recomputes `intentDiffs` at the SAME presence-tick
  // site where the reconciler runs, so the UI can never show a diff the
  // reconciler is not acting on. These pin that wiring — the pure
  // `describeIntentDiffs` decision is table-tested in intent-diff-policy.
  it('(e) a dead-but-wanted mic surfaces a pending mic diff on the tick', async () => {
    installNavigator(async () => {
      throw new Error('NotAllowedError: mic denied');
    });
    const started = makeStarted();

    // Gesture: mic wanted; the reconciler's acquire fails (no live device).
    await started.store.audioOn(true);
    await flush();
    expect(started.store.micSource.lifecycle.state).toBe('failed');

    // Recompute happens in the presence-tick subscription, not in audioOn.
    await presenceTick(started);

    const diffs = get(started.store.intentDiffs);
    const mic = diffs.find(d => d.scope === 'mic');
    expect(mic?.severity).toBe('pending');
    expect(mic?.copy).toBe('Microphone unavailable — retrying…');
  });

  it('(f) once the reconciler exhausts its attempts the mic diff goes failed', async () => {
    installNavigator(async () => {
      throw new Error('NotAllowedError: mic denied');
    });
    const started = makeStarted();

    await started.store.audioOn(true);
    await flush();
    // Drive paced ticks past the ceiling; report-failure bumps the count
    // past the max so the diff's severity flips to 'failed'.
    for (let i = 0; i < CAPTURE_REOPEN_MAX_ATTEMPTS + 2; i += 1) {
      started.clock.advance(CAPTURE_REOPEN_MIN_INTERVAL_MS);
      await started.store.captureReconciler.tick();
      await flush();
    }
    expect(
      started.store.captureReconciler.micAttemptState.attemptsSinceGesture
    ).toBeGreaterThanOrEqual(CAPTURE_REOPEN_MAX_ATTEMPTS);

    // A recompute tick reflects the exhausted state.
    await presenceTick(started);

    const mic = get(started.store.intentDiffs).find(d => d.scope === 'mic');
    expect(mic?.severity).toBe('failed');
    expect(mic?.copy).toBe('Microphone unavailable');
  });
});

describe('InitAccept lifecycle (§9 item 5)', () => {
  /** Seed a pending init and deliver the matching video InitAccept. */
  async function acceptVideo(started: Started, connectionId: string) {
    started.store._ensurePeerRecord(peerA).pendingInits = [
      { connectionId, t0: started.clock.now() },
    ];
    await started.bus.deliver(
      message(
        peerAKey,
        'InitAccept',
        JSON.stringify({ connection_id: connectionId, connection_type: 'video' })
      )
    );
  }

  // The store's tracked SDP backstop with no RTT sample: SDP_EXCHANGE_TIMEOUT
  // (the FSM's own no-sample default) * SDP_BACKSTOP_MULTIPLIER, plus
  // SDP_BACKSTOP_RETRY_HEADROOM_MS (review C1 — the backstop is pinned
  // strictly greater than the FSM's per-attempt timeout AND its first
  // in-place backoff retry, never equal to either; see
  // _computeSdpBackstopTimeout). This is a declared change from the
  // pre-review-C1 value of a flat SDP_EXCHANGE_TIMEOUT.
  const NO_SAMPLE_BACKSTOP_MS =
    SDP_EXCHANGE_TIMEOUT * SDP_BACKSTOP_MULTIPLIER + SDP_BACKSTOP_RETRY_HEADROOM_MS;

  it('the initiator slot install goes through the slot policy; the tracked SDP timer tears down its own attempt', async () => {
    const started = makeStarted();
    const { store, clock, transports } = started;
    const media = transports.media!;
    await acceptVideo(started, 'init-1');

    // The slot exists, keyed to the transport-returned connectionId,
    // fresh (connected: false), with SdpExchange status — the same
    // decideSlotWrite apply the transport event glue runs, not a
    // hand-written update.
    const slot = get(store._openConnections)[peerA];
    expect(slot).toBeDefined();
    expect(slot.connectionId).toBe('init-1');
    expect(slot.connected).toBe(false);
    expect(get(store._connectionStatuses)[peerA]?.type).toBe('SdpExchange');

    // No RTT sample: the FSM's own per-attempt timeout is undefined (its
    // own 15s default applies inside the FSM, out of view here).
    expect(lastSdpOverride(media)).toBeUndefined();

    // The attempt never connects: ITS OWN backstop timer fires and tears
    // it down, at NO_SAMPLE_BACKSTOP_MS (38_000) — NOT the plain
    // SDP_EXCHANGE_TIMEOUT (15_000) it used before review C1.
    clock.advance(NO_SAMPLE_BACKSTOP_MS - 1);
    expect(get(store._openConnections)[peerA]).toBeDefined();
    clock.advance(1);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(
      media.closeCalls.some(c => c.reason === 'SDP exchange timeout')
    ).toBe(true);
    expect(get(store._connectionStatuses)[peerA]?.type).toBe('Disconnected');
  });

  it('THE SUCCESSOR PIN: a replacement attempt survives the predecessor SDP timer firing', async () => {
    const started = makeStarted();
    const { store, clock, transports } = started;
    const media = transports.media!;
    await acceptVideo(started, 'init-1');

    // Halfway through the backstop window the transport replaces the FSM
    // in place (the adopt route) — a successor attempt now owns the slot.
    clock.advance(NO_SAMPLE_BACKSTOP_MS / 2);
    media.emitPhase(peerA, 'conn-2', 'signaling');
    expect(get(store._openConnections)[peerA].connectionId).toBe('conn-2');

    // The predecessor's deadline passes. Before §9 item 5 the untracked
    // timer saw SdpExchange status + an unconnected slot and destroyed
    // the SUCCESSOR. Attempt-scoping makes it a no-op.
    clock.advance(NO_SAMPLE_BACKSTOP_MS / 2);
    expect(get(store._openConnections)[peerA]?.connectionId).toBe('conn-2');
    expect(media.closeCalls).toHaveLength(0);
    expect(get(store._connectionStatuses)[peerA]?.type).toBe('SdpExchange');
    // Forensics: the predecessor still leaves its one record.
    const ev = started.logger.agentEvents.filter(e => e.event === 'SdpBackstop');
    expect(ev.map(e => e.detail)).toEqual([
      `superseded by=conn-2 ageMs=${NO_SAMPLE_BACKSTOP_MS} rearms=0 windowMs=${NO_SAMPLE_BACKSTOP_MS}`,
    ]);
  });

  /** The one SdpBackstop event, if any, for this peer. */
  function backstopEvents(started: Started) {
    return started.logger.agentEvents.filter(e => e.event === 'SdpBackstop');
  }

  it('the backstop counts silence, not attempt age: a progressing attempt survives past the old deadline (2026-09-30 Uruguay replay)', async () => {
    const started = makeStarted();
    const { store, clock, transports } = started;
    const media = transports.media!;
    await acceptVideo(started, 'init-1');

    // The FSM retries in place under the SAME connectionId, each phase
    // change well inside the window — the shape of the field log, where
    // the backstop tore down faa13eef mid-ICE 6.6 s after its last phase
    // change.
    const step = NO_SAMPLE_BACKSTOP_MS / 2;
    for (const phase of ['connecting', 'disconnected', 'signaling', 'connecting'] as const) {
      clock.advance(step);
      media.emitPhase(peerA, 'init-1', phase);
    }
    // 2x the window since InitAccept: before this change the attempt was
    // torn down at 1x.
    expect(get(store._openConnections)[peerA]?.connectionId).toBe('init-1');
    expect(media.closeCalls.some(c => c.reason === 'SDP exchange timeout')).toBe(false);
    expect(backstopEvents(started)).toHaveLength(0);

    // Then it goes SILENT: the window runs from the last phase change.
    clock.advance(NO_SAMPLE_BACKSTOP_MS - 1);
    expect(get(store._openConnections)[peerA]).toBeDefined();
    clock.advance(1);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(media.closeCalls.some(c => c.reason === 'SDP exchange timeout')).toBe(true);

    // Forensics: one event, carrying what the next field log needs.
    const ev = backstopEvents(started);
    expect(ev).toHaveLength(1);
    expect(ev[0].connectionId).toBe('init-1');
    expect(ev[0].detail).toBe(
      `fired lastPhase=connecting ageMs=${4 * step + NO_SAMPLE_BACKSTOP_MS} ` +
        `silentMs=${NO_SAMPLE_BACKSTOP_MS} rearms=4 windowMs=${NO_SAMPLE_BACKSTOP_MS}`
    );
  });

  it('the window is frozen per attempt: an RTT that recovers mid-attempt never shrinks it below what the FSM was given (review I1)', async () => {
    const started = makeStarted();
    const { store, clock, transports } = started;
    const media = transports.media!;
    // RTT spike at InitAccept: the FSM gets the 30 s ceiling and the
    // backstop window is 2x that plus headroom (68 s).
    store._ensurePeerRecord(peerA).signalsRttEwma = 2_000;
    await acceptVideo(started, 'init-1');
    expect(lastSdpOverride(media)).toBe(SDP_TIMEOUT_CEILING_MS);
    const window = SDP_BACKSTOP_CEILING_MS;

    clock.advance(1_000);
    media.emitPhase(peerA, 'init-1', 'connecting');
    // The RTT recovers: recomputed now, the window would be 20 s — less
    // than the 30 s the FSM still has for its next signaling phase.
    store._ensurePeerRecord(peerA).signalsRttEwma = 300;
    clock.advance(1_000);
    media.emitPhase(peerA, 'init-1', 'signaling');

    clock.advance(window - 1);
    expect(get(store._openConnections)[peerA]?.connectionId).toBe('init-1');
    clock.advance(1);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(backstopEvents(started)[0]?.detail).toBe(
      `fired lastPhase=signaling ageMs=${2_000 + window} silentMs=${window} rearms=2 windowMs=${window}`
    );
  });

  it('an attempt whose FSM vanished with no event, replaced by a new InitAccept, still leaves its record', async () => {
    const started = makeStarted();
    const { clock, transports } = started;
    await acceptVideo(started, 'init-1');
    clock.advance(5_000);
    // The silent-destroy shape (fsm.destroy() emits no transition), then
    // the slot is gone and a fresh InitAccept arrives.
    transports.media!.vanish(peerA);
    started.store._openConnections.update(c => { delete c[peerA]; return c; });
    await acceptVideo(started, 'init-2');
    expect(backstopEvents(started).map(e => [e.connectionId, e.detail])).toEqual([
      ['init-1', `replaced by=init-2 ageMs=5000 rearms=0 windowMs=${NO_SAMPLE_BACKSTOP_MS}`],
    ]);
  });

  it('a re-accept onto the attempt that is already armed continues it: same age, one more re-arm, no record yet', async () => {
    const started = makeStarted();
    const { clock } = started;
    await acceptVideo(started, 'init-1');
    clock.advance(5_000);
    // The FSM is still alive, so the transport hands back the same id.
    started.store._openConnections.update(c => { delete c[peerA]; return c; });
    await acceptVideo(started, 'init-2');
    expect(backstopEvents(started)).toHaveLength(0);
    clock.advance(NO_SAMPLE_BACKSTOP_MS);
    expect(backstopEvents(started).map(e => e.detail)).toEqual([
      `fired lastPhase=init-accept ageMs=${5_000 + NO_SAMPLE_BACKSTOP_MS} ` +
        `silentMs=${NO_SAMPLE_BACKSTOP_MS} rearms=1 windowMs=${NO_SAMPLE_BACKSTOP_MS}`,
    ]);
  });

  it('a silent attempt is still torn down at the window — the wedge the backstop exists for', async () => {
    const started = makeStarted();
    const { store, clock } = started;
    await acceptVideo(started, 'init-1');
    clock.advance(NO_SAMPLE_BACKSTOP_MS);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    const ev = backstopEvents(started);
    expect(ev).toHaveLength(1);
    expect(ev[0].detail).toBe(
      `fired lastPhase=init-accept ageMs=${NO_SAMPLE_BACKSTOP_MS} ` +
        `silentMs=${NO_SAMPLE_BACKSTOP_MS} rearms=0 windowMs=${NO_SAMPLE_BACKSTOP_MS}`
    );
  });

  it("another attempt's phase changes do not extend the armed attempt's deadline", async () => {
    const started = makeStarted();
    const { store, clock, transports } = started;
    const media = transports.media!;
    await acceptVideo(started, 'init-1');
    clock.advance(NO_SAMPLE_BACKSTOP_MS / 2);
    // `disconnected` routes to ignore (no slot adoption), so the slot is
    // still init-1's; only the decision can tell the events apart.
    media.emitPhase(peerA, 'other-conn', 'disconnected');
    clock.advance(NO_SAMPLE_BACKSTOP_MS / 2);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(backstopEvents(started)[0]?.detail).toMatch(/^fired .* rearms=0 /);
  });

  it('a connected attempt disarms the backstop and logs how long establishment took', async () => {
    const started = makeStarted();
    const { clock, transports } = started;
    const media = transports.media!;
    await acceptVideo(started, 'init-1');
    clock.advance(1_000);
    media.emitPhase(peerA, 'init-1', 'connecting');
    clock.advance(2_000);
    media.emitPhase(peerA, 'init-1', 'connected', 'connecting');
    // The backstop's own handle is cleared (the connected path arms
    // unrelated timers of its own, so the total count is not the signal).
    const record = started.store._peerRecords.get(peerA);
    expect(record?.sdpTimeoutTimer).toBeUndefined();
    expect(record?.sdpBackstop).toBeUndefined();
    const ev = backstopEvents(started);
    expect(ev).toHaveLength(1);
    expect(ev[0].detail).toBe(`disarm phase=connected ageMs=3000 rearms=1 windowMs=${NO_SAMPLE_BACKSTOP_MS}`);
    // Nothing fires later.
    clock.advance(NO_SAMPLE_BACKSTOP_MS * 2);
    expect(backstopEvents(started)).toHaveLength(1);
  });

  it('a closed attempt disarms too (the timer no longer outlives its attempt)', async () => {
    const started = makeStarted();
    const { clock, transports } = started;
    await acceptVideo(started, 'init-1');
    const armed = clock.pendingTimerCount;
    transports.media!.emitPhase(peerA, 'init-1', 'closed', 'signaling');
    expect(clock.pendingTimerCount).toBe(armed - 1);
    expect(backstopEvents(started)[0]?.detail).toBe(`disarm phase=closed ageMs=0 rearms=0 windowMs=${NO_SAMPLE_BACKSTOP_MS}`);
  });

  it('a new attempt after teardown replaces the tracked timer; disconnect() disarms it', async () => {
    const started = makeStarted();
    const { store, clock } = started;
    await acceptVideo(started, 'init-1');
    const armed = clock.pendingTimerCount;

    // A fresh attempt for the same peer re-arms, not stacks.
    started.transports.media!.emitPhase(peerA, 'init-1', 'closed', 'signaling');
    await acceptVideo(started, 'init-2');
    expect(clock.pendingTimerCount).toBe(armed);

    // disconnect() leaves no timer behind (start/disconnect symmetry).
    store.disconnect('sdp-timer-hygiene');
    live.length = 0;
    expect(clock.pendingTimerCount).toBe(0);
    expect(store._peerRecords.get(peerA)?.sdpBackstop).toBeUndefined();
  });

  it('peer-leave wipes the init-retry cooldown and reconcile throttle; a plain close keeps the cooldown (the rejoin-inheritance fix)', async () => {
    const started = makeStarted();
    const { store, clock, bus, transports } = started;
    const media = transports.media!;
    store._knownAgents.set(knownFresh(clock, peerA));

    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    store._ensurePeerRecord(peerA).lastReconcileTime = clock.now();

    // A close STAMPS the cooldown and leaves the throttle alone — the
    // retry-gap semantics, unchanged.
    media.emitPhase(peerA, 'conn-1', 'failed', 'connected');
    expect(store._peerRecord(peerA)?.lastDisconnectTime).toBeDefined();
    expect(store._peerRecord(peerA)?.lastReconcileTime).toBeDefined();

    // The peer LEAVES mid-connection: the leave row's deletes must win
    // even though the nested close (transport closes first) re-stamps
    // the cooldown on the way down — the executor-order pin.
    media.emitPhase(peerA, 'conn-2', 'signaling');
    media.emitPhase(peerA, 'conn-2', 'connected', 'connecting');
    await bus.deliver(message(peerAKey, 'LeaveUi', ''));
    expect(store._peerRecord(peerA)?.lastDisconnectTime).toBeUndefined();
    expect(store._peerRecord(peerA)?.lastReconcileTime).toBeUndefined();

    // And the no-slot leave clears them too (the clears are
    // unconditional per leave, as they always were on this path).
    store._ensurePeerRecord(peerA).lastDisconnectTime = clock.now();
    store._ensurePeerRecord(peerA).lastReconcileTime = clock.now();
    await bus.deliver(message(peerAKey, 'LeaveUi', ''));
    expect(store._peerRecord(peerA)?.lastDisconnectTime).toBeUndefined();
    expect(store._peerRecord(peerA)?.lastReconcileTime).toBeUndefined();
  });

  it('an elevated signals RTT: the FSM override sits at the raised 30s ceiling, and the tracked backstop is 2x that (review C1) (Task 9)', async () => {
    const started = makeStarted();
    const { store, clock, bus, transports } = started;
    const media = transports.media!;
    // Seed peerA's signalsRttEwma = 2_000ms before the InitAccept arrives.
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 2_000));

    await acceptVideo(started, 'init-1');
    expect(get(store._openConnections)[peerA]).toBeDefined();

    // The FSM's own per-attempt timeout (sdpExchangeTimeoutMs, passed to
    // ensureConnection): min(SDP_TIMEOUT_CEILING_MS, 20 * 2_000) = 30_000.
    expect(lastSdpOverride(media)).toBe(SDP_TIMEOUT_CEILING_MS);

    // The store's own tracked backstop is deliberately NOT the same value
    // (review C1 — sharing it destroyed the FSM's in-place recovery retry
    // mid-flight): min(SDP_BACKSTOP_CEILING_MS, 2 * 30_000 + 8_000) = 68_000.
    clock.advance(2 * SDP_TIMEOUT_CEILING_MS + SDP_BACKSTOP_RETRY_HEADROOM_MS - 1);
    expect(get(store._openConnections)[peerA]).toBeDefined();
    clock.advance(1);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(
      media.closeCalls.some(c => c.reason === 'SDP exchange timeout')
    ).toBe(true);
  });

  it('a low signals RTT: the FSM override is unaffected, and the tracked backstop is 2x it, not equal to it (review C1) (Task 9)', async () => {
    const started = makeStarted();
    const { store, clock, bus, transports } = started;
    const media = transports.media!;
    // Seed peerA's signalsRttEwma = 400ms: 20 * 400 = 8_000, well under
    // both the old and new ceiling.
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 400));

    await acceptVideo(started, 'init-1');

    // FSM override: 20 * 400 = 8_000 — unaffected by review C1.
    expect(lastSdpOverride(media)).toBe(8_000);

    // Backstop: 2 * 8_000 + 8_000 = 24_000. Before review C1 this timer
    // shared the override's value (8_000) and would already have fired
    // by now.
    clock.advance(23_999);
    expect(get(store._openConnections)[peerA]).toBeDefined();
    clock.advance(1);
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    expect(
      media.closeCalls.some(c => c.reason === 'SDP exchange timeout')
    ).toBe(true);
  });

  it('invariant: the tracked backstop always arms strictly greater than the FSM per-attempt override, across RTTs (review C1)', async () => {
    const cases: Array<{
      rttMs: number | undefined;
      expectedOverride: number | undefined;
      expectedBackstop: number;
    }> = [
      // No sample: FSM falls back to its own default (undefined here);
      // the backstop is 2x SDP_EXCHANGE_TIMEOUT plus the retry headroom.
      { rttMs: undefined, expectedOverride: undefined, expectedBackstop: 38_000 },
      // Below the floor multiplier: unaffected by either ceiling.
      { rttMs: 400, expectedOverride: 8_000, expectedBackstop: 24_000 },
      // Ceiling-bound override: the backstop's own doubling plus headroom
      // lands exactly at SDP_BACKSTOP_CEILING_MS (68_000), by construction
      // (SDP_BACKSTOP_CEILING_MS = 2 * SDP_TIMEOUT_CEILING_MS + headroom).
      { rttMs: 2_000, expectedOverride: 30_000, expectedBackstop: 68_000 },
      // Deep into the plausible RTT range: override still ceiling-bound,
      // backstop still just the doubled ceiling plus headroom.
      { rttMs: 5_000, expectedOverride: 30_000, expectedBackstop: 68_000 },
    ];

    for (const { rttMs, expectedOverride, expectedBackstop } of cases) {
      const started = makeStarted();
      const { store, clock, bus, transports } = started;
      const media = transports.media!;
      if (rttMs !== undefined) {
        await bus.deliver(pongEchoingRtt(peerAKey, clock, rttMs));
      }

      await acceptVideo(started, 'init-1');
      expect(lastSdpOverride(media)).toBe(expectedOverride);
      expect(expectedBackstop).toBeGreaterThan(
        expectedOverride ?? SDP_EXCHANGE_TIMEOUT
      );

      clock.advance(expectedBackstop - 1);
      expect(get(store._openConnections)[peerA]).toBeDefined();
      clock.advance(1);
      expect(get(store._openConnections)[peerA]).toBeUndefined();
      expect(
        media.closeCalls.some(c => c.reason === 'SDP exchange timeout')
      ).toBe(true);
    }
  });
});

describe('diagnostic attempt timeout scales with signals RTT (Task 9)', () => {
  it('an elevated signals RTT (5_000ms) scales the per-attempt timeout to 4x RTT (20_000ms)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 5_000));

    await store.requestDiagnosticLogs(peerA);
    expect(get(store._pendingDiagnosticRequests)[peerA]?.attempts).toBe(1);

    // 4 * 5_000 = 20_000, under DIAGNOSTIC_ATTEMPT_TIMEOUT_MAX_MS (30_000).
    clock.advance(19_999);
    expect(get(store._pendingDiagnosticRequests)[peerA]?.attempts).toBe(1);
    clock.advance(1);
    expect(get(store._pendingDiagnosticRequests)[peerA]?.attempts).toBe(2);
  });

  it('no RTT sample keeps the per-attempt timeout at the unscaled 8_000ms default', async () => {
    const started = makeStarted();
    const { store, clock } = started;

    await store.requestDiagnosticLogs(peerA);
    expect(get(store._pendingDiagnosticRequests)[peerA]?.attempts).toBe(1);

    clock.advance(7_999);
    expect(get(store._pendingDiagnosticRequests)[peerA]?.attempts).toBe(1);
    clock.advance(1);
    expect(get(store._pendingDiagnosticRequests)[peerA]?.attempts).toBe(2);
  });
});

describe('the RTCMessage send seam (§9 item 6)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a broadcast reaches every open-connection peer, and one failing send does not stop the rest', async () => {
    const started = makeStarted();
    const { store, transports } = started;
    const media = transports.media!;
    media.emitPhase(peerA, 'conn-a', 'signaling');
    media.emitPhase(peerB, 'conn-b', 'signaling');

    // peerA's channel throws; the per-peer catch must let peerB's send
    // proceed (the unified catch is per peer, not per broadcast).
    const realSend = media.send.bind(media);
    vi.spyOn(media, 'send').mockImplementation((peer, data) => {
      if (peer === peerA) throw new Error('channel closed');
      realSend(peer, data);
    });

    // changeAudioInput broadcasts unconditionally (no consumer holds
    // the mic in node, so MicSource just stores the id).
    await store.changeAudioInput('device-2');

    const frames = media.sentData.filter(f => {
      const parsed = JSON.parse(String(f.data)) as {
        type?: string;
        message?: string;
      };
      return parsed.type === 'action' && parsed.message === 'change-audio-input';
    });
    expect(frames.map(f => f.peer)).toEqual([peerB]);
  });
});

describe('signals media cadence gates the senders (Task 7)', () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** ModuleData sends for one module, envelope-parsed. */
  function moduleData(bus: Started['bus'], moduleId: string) {
    return bus
      .sentOfType('ModuleData')
      .map(m => JSON.parse(m.payload!) as { moduleId: string; chunk: string })
      .filter(p => p.moduleId === moduleId);
  }

  /** Drive one encoded voice packet through the bound carrier — the
   *  package's real `handleEncodedPacket` send path, minus the codec. */
  function encodeVoiceFrame(ts = 0) {
    (
      voiceController as unknown as {
        handleEncodedPacket(p: unknown): void;
      }
    ).handleEncodedPacket({
      type: 'key',
      timestampUs: ts,
      data: new Uint8Array(2),
    });
  }

  /** Drive one filmstrip clip through the bound controller's send site. */
  function sendFilmstripClip() {
    (
      filmstripController as unknown as {
        _handleClipFromWorker(m: unknown): void;
      }
    )._handleClipFromWorker({
      bytes: new ArrayBuffer(2),
      w: 1,
      h: 1,
      n: 1,
      p: 1,
      t0: 1,
      capturedAt: 1,
    });
  }

  /** A PongUi from peerA echoing a pingT0 `rttMs` in the past — the real
   *  foldSignalsRtt input (first sample seeds the EWMA at the raw RTT).
   *  Carries `moduleStatesAt` matching the capsDeclaration stamp so the
   *  pong does not read as a legacy no-stamp pong, whose unconditional
   *  sweep would wipe the caps declaration between sends. */
  function pongEchoing(started: Started, rttMs: number): RoomSignal {
    return message(
      peerAKey,
      'PongUi',
      JSON.stringify({
        formatVersion: 1,
        data: {
          connectionStatuses: {},
          pingT0: started.clock.now() - rttMs,
          moduleStatesAt: 1,
        },
      })
    );
  }

  /** peerA's conversation payload declaring `caps`. */
  function capsDeclaration(caps: string[]): RoomSignal {
    return message(
      peerAKey,
      'ModuleState',
      JSON.stringify({
        moduleId: 'conversation',
        active: true,
        payload: JSON.stringify({ caps }),
        updatedAt: 1,
      })
    );
  }

  it('a signal from a peer stamps when we last heard from them; a leave clears it (review wave 2026-11-26)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    expect(store.heardFromAgoMs(peerA)).toBeNull();
    await bus.deliver(pongEchoing(started, 100));
    clock.advance(700);
    expect(store.heardFromAgoMs(peerA)).toBe(700);
    await bus.deliver(message(peerAKey, 'LeaveUi', ''));
    expect(store.heardFromAgoMs(peerA)).toBeNull();
  });

  it('silence from every signals target sheds video and keeps voice, though the RTT average is frozen', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(pongEchoing(started, 100));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({ mode: 'full', reason: 'healthy' });

    // The stall: nothing arrives, so the average stays at 100 ms.
    clock.advance(SIGNALS_SILENCE_VIDEO_MS);
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({ mode: 'voice-only', reason: 'peers-silent' });

    // Heard again: full on the next evaluation.
    await bus.deliver(pongEchoing(started, 100));
    await store.pingAgents();
    expect(store.signalsCadence().mode).toBe('full');
  });

  it('paused cadence (collapsed RTT) stops ModuleData sends without tearing down capture', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    const stopSpy = vi.spyOn(voiceController, 'stopCapture');

    // Baseline: full cadence, one legacy frame per encoded chunk.
    expect(store.signalsCadence().mode).toBe('full');
    encodeVoiceFrame();
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(1);

    // Drive peerA's RTT EWMA above SIGNALS_RTT_COLLAPSED_MS through the
    // fake bus (a pong echoing an old t0), then run the ping cycle the
    // per-tick evaluation rides.
    await bus.deliver(pongEchoing(started, SIGNALS_RTT_COLLAPSED_MS + 1_000));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'rtt-collapsed',
    });

    // The gate holds for voice AND filmstrip…
    encodeVoiceFrame();
    encodeVoiceFrame();
    sendFilmstripClip();
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(1);
    expect(moduleData(bus, 'video-filmstrip')).toHaveLength(0);
    // …while capture is untouched: paused gates the send, not the
    // pipeline — teardown stays owned by the reconcilers/_signalsTargets,
    // and the peer is still a signals target.
    expect(stopSpy).not.toHaveBeenCalled();
    expect(get(store._signalsTargets).has(peerA)).toBe(true);
  });

  it('carrier-down pauses immediately (no pong from any peer for SIGNAL_CARRIER_DOWN_MS)', async () => {
    const started = makeStarted();
    const { store, clock, bus, logger } = started;
    // peerA has ponged at least once (a lastSeen stamp) — never-ponged
    // peers are excluded from decideSignalCarrier by declared design.
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    expect(store.signalsCadence().mode).toBe('full');

    // Three silent ticks: the forensics call inside pingAgents flips the
    // carrier down and forces the cadence to paused in the same breath.
    clock.advance(SIGNAL_CARRIER_DOWN_MS);
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'carrier-down',
    });
    expect(
      logger.customMessages.some(m => m.startsWith('SignalCarrierDown'))
    ).toBe(true);
    encodeVoiceFrame();
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);
  });

  it('carrier recovery resets the stale RTT EWMA to the degraded threshold — cadence resumes at voice-only on the recovery tick, not the paused wait nor a bare full jump (final-review wave F5, amended per re-review N2)', async () => {
    const started = makeStarted();
    const { store, clock, bus, logger } = started;
    store._knownAgents.set(knownFresh(clock, peerA));

    // Collapse the RTT EWMA well past SIGNALS_RTT_COLLAPSED_MS.
    await bus.deliver(pongEchoing(started, SIGNALS_RTT_COLLAPSED_MS + 5_000));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'rtt-collapsed',
    });

    // Silence pongs for SIGNAL_CARRIER_DOWN_MS: the carrier itself drops.
    clock.advance(SIGNAL_CARRIER_DOWN_MS);
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'carrier-down',
    });
    expect(
      logger.customMessages.some(m => m.startsWith('SignalCarrierDown'))
    ).toBe(true);

    // Recovery: a fresh, healthy pong arrives and the carrier flips up.
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(pongEchoing(started, 0));
    await store.pingAgents();
    expect(
      logger.customMessages.some(m => m.startsWith('SignalCarrierUp'))
    ).toBe(true);

    // The up-flip resets the collapsed-era EWMA sample to
    // SIGNALS_RTT_DEGRADED_MS, not delete (N2): no stale collapsed
    // reading survives the flip, but the probe lands at voice-only, not a
    // bare jump straight to full sending both voice and filmstrip into a
    // relay that just recovered.
    expect(store.signalsCadence()).toEqual({
      mode: 'voice-only',
      reason: 'rtt-degraded',
    });
    sendFilmstripClip();
    encodeVoiceFrame();
    await flush();
    expect(moduleData(bus, 'video-filmstrip')).toHaveLength(0);
    expect(moduleData(bus, 'voice')).toHaveLength(1);

    // A fresh, healthy pong then walks the EWMA down and the cadence on
    // to full, same as any other recovery from voice-only.
    await walkRecovery(started, mode => mode === 'voice-only');
    expect(store.signalsCadence().mode).toBe('full');
  });

  it('voice-only cadence (degraded RTT) drops filmstrip clips but keeps voice flowing', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));

    sendFilmstripClip();
    await flush();
    expect(moduleData(bus, 'video-filmstrip')).toHaveLength(1);

    await bus.deliver(pongEchoing(started, SIGNALS_RTT_DEGRADED_MS + 500));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'voice-only',
      reason: 'rtt-degraded',
    });

    sendFilmstripClip();
    encodeVoiceFrame();
    await flush();
    expect(moduleData(bus, 'video-filmstrip')).toHaveLength(1);
    expect(moduleData(bus, 'voice')).toHaveLength(1);
  });

  it('voice batches VOICE_BATCH_FRAMES frames per signal when every target holds the cap; RED rides the batch primary', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    expect(store.signalsTargetsAllHaveCap(CAP_VOICE_BATCH)).toBe(true);
    // The batching gate (F2) is a once-per-tick cache read via
    // voiceBatchEligible() — a tick must run before the sender sees it.
    await store.pingAgents();

    // Two frames buffer; the third flushes ONE packed signal.
    encodeVoiceFrame(0);
    encodeVoiceFrame(20_000);
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);
    encodeVoiceFrame(40_000);
    await flush();
    const sent = moduleData(bus, 'voice');
    expect(sent).toHaveLength(1);
    const batch1 = JSON.parse(sent[0].chunk) as {
      v: number;
      frames: Array<{ seq: number; red?: Array<{ seq: number }> }>;
    };
    expect(batch1.v).toBe(2);
    expect(batch1.frames.map(f => f.seq)).toEqual([1, 2, 3]);
    expect(batch1.frames).toHaveLength(VOICE_BATCH_FRAMES);
    expect(batch1.frames.every(f => f.red === undefined)).toBe(true);

    // Second batch: no redundant copies either. They were removed
    // 2026-11-24: the receiver's reorder window (`voice-reorder.ts`)
    // made them recover nothing, on wifi and on a mobile link, at 40% of
    // the voice bytes.
    encodeVoiceFrame();
    encodeVoiceFrame();
    encodeVoiceFrame();
    await flush();
    const sent2 = moduleData(bus, 'voice');
    expect(sent2).toHaveLength(2);
    const batch2 = JSON.parse(sent2[1].chunk) as typeof batch1;
    expect(batch2.frames.map(f => f.seq)).toEqual([4, 5, 6]);
    expect(batch2.frames.every(f => f.red === undefined)).toBe(true);
  });

  it('a mixed room (one target without the cap) falls back to legacy per-frame for everyone', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA, peerB));
    // peerA declares the cap; peerB declares nothing (baseline caps only).
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    expect(store.signalsTargetsAllHaveCap(CAP_VOICE_BATCH)).toBe(false);

    encodeVoiceFrame();
    encodeVoiceFrame();
    encodeVoiceFrame();
    await flush();
    const sent = moduleData(bus, 'voice');
    expect(sent).toHaveLength(3);
    // Legacy single-frame shape (no v2 envelope), each one broadcast to
    // BOTH targets — the one-broadcast constraint the cap rule exists for.
    for (const s of sent) {
      expect((JSON.parse(s.chunk) as { v?: number }).v).toBeUndefined();
    }
    const raw = bus.sentOfType('ModuleData');
    expect(raw[0].to.slice().sort()).toEqual([peerA, peerB].sort());
  });

  it('stopCapture drops buffered batch frames instead of sending them (stale audio)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    await store.pingAgents(); // F2: batching gate is a once-per-tick cache

    encodeVoiceFrame();
    encodeVoiceFrame();
    await voiceController.stopCapture();
    encodeVoiceFrame(); // starts a NEW batch; must not flush the old one
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);
  });

  /** Walk the RTT EWMA back down with fresh pongs, one presence tick per
   *  iteration, until the cadence leaves `stopAt` (bounded). Returns the
   *  mode observed after each tick. */
  async function walkRecovery(
    started: Started,
    stopWhile: (mode: string) => boolean
  ): Promise<string[]> {
    const { store, clock, bus } = started;
    const modes: string[] = [];
    for (let i = 0; i < 12 && stopWhile(store.signalsCadence().mode); i++) {
      store._knownAgents.set(knownFresh(clock, peerA));
      await bus.deliver(pongEchoing(started, 0));
      clock.advance(PING_INTERVAL);
      await store.pingAgents();
      modes.push(store.signalsCadence().mode);
    }
    return modes;
  }

  it('a pause discards a partially-accumulated batch — the first post-resume flush carries only fresh frames (review I1)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    await store.pingAgents(); // F2: batching gate is a once-per-tick cache

    // Two frames buffered pre-pause — stale audio by resume time.
    encodeVoiceFrame(111);
    encodeVoiceFrame(222);
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);

    // Collapse the RTT → paused; a frame encoded while paused is dropped.
    await bus.deliver(pongEchoing(started, SIGNALS_RTT_COLLAPSED_MS + 1_000));
    await store.pingAgents();
    expect(store.signalsCadence().mode).toBe('paused');
    encodeVoiceFrame(333);
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);

    // Recover past 'paused' (voice sends in 'voice-only' too).
    await walkRecovery(started, mode => mode === 'paused');
    expect(store.signalsCadence().mode).not.toBe('paused');

    // The next flush contains ONLY post-resume frames: the pre-pause
    // timestamps are gone, and their seqs are simply absent — they read
    // as ordinary loss at the receiver (truthful accounting).
    encodeVoiceFrame(444);
    encodeVoiceFrame(555);
    encodeVoiceFrame(666);
    await flush();
    const sent = moduleData(bus, 'voice');
    expect(sent).toHaveLength(1);
    const batch = JSON.parse(sent[0].chunk) as {
      frames: Array<{ seq: number; ts: number }>;
    };
    expect(batch.frames.map(f => f.ts)).toEqual([444, 555, 666]);
    // seqs 1,2 (buffered pre-pause) never reached the wire; the frame
    // encoded while paused never consumed a seq at all.
    // The discarded frames gave their numbers back (review wave
    // 2026-11-26): a gap here would hold the receiver's reorder window.
    expect(batch.frames.map(f => f.seq)).toEqual([1, 2, 3]);
  });

  it('a cap flip mid-batch flushes the buffered frames per-frame, in seq order (review I2)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    await store.pingAgents(); // F2: batching gate is a once-per-tick cache

    // Two frames buffer under the cap gate…
    encodeVoiceFrame(111);
    encodeVoiceFrame(222);
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);

    // …then a caps-silent peer becomes a signals target (mixed room). The
    // flip is a raw-evaluation fact immediately, but the sender only sees
    // it on the next tick (F2 — the flip now takes effect within one
    // tick, not same-chunk; the mid-batch flush below is what makes that
    // safe, so this is a declared cadence change, not a regression).
    store._knownAgents.set(knownFresh(clock, peerA, peerB));
    expect(store.signalsTargetsAllHaveCap(CAP_VOICE_BATCH)).toBe(false);
    await store.pingAgents();

    // The next frame flushes the buffered two per-frame FIRST, then
    // itself: 3 legacy sends in seq order — nothing stranded, nothing
    // reordered behind newer frames.
    encodeVoiceFrame(333);
    await flush();
    const sent = moduleData(bus, 'voice');
    expect(sent).toHaveLength(3);
    const parsed = sent.map(
      s => JSON.parse(s.chunk) as { seq: number; ts: number; v?: number }
    );
    expect(parsed.map(p => p.v)).toEqual([undefined, undefined, undefined]);
    expect(parsed.map(p => p.seq)).toEqual([1, 2, 3]);
    expect(parsed.map(p => p.ts)).toEqual([111, 222, 333]);
  });

  it('a caps-silent peer\'s first pong grows the target set synchronously — the batch gate closes within the same tick, not just at the next pingAgents (re-review N1)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    await store.pingAgents(); // batching gate active for peer A alone

    // Two frames buffer under the cap gate.
    encodeVoiceFrame(111);
    encodeVoiceFrame(222);
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);

    // A caps-silent peer B's FIRST pong arrives — no pingAgents() call
    // anywhere in this test after this point. B enters _knownAgents ->
    // _activeAgents -> _presentPeers -> _signalsTargets synchronously off
    // the pong handler, inside this single bus.deliver.
    await bus.deliver(
      message(
        peerBKey,
        'PongUi',
        JSON.stringify({
          formatVersion: 1,
          data: { connectionStatuses: {} },
        })
      )
    );
    expect(get(store._signalsTargets).has(peerB)).toBe(true);

    // The next chunk, encoded in the SAME tick, must go out legacy
    // per-frame to both targets — NOT a v2 batch, which every released
    // build's decoder would throw on for B (bare JSON.parse, seq
    // undefined). Before the fix, `_voiceBatchCapAllTargets` stayed
    // stale-true from peer A's tick and this chunk (plus the 2 buffered)
    // would have gone out as one v2 batch instead.
    encodeVoiceFrame(333);
    await flush();
    const sent = moduleData(bus, 'voice');
    expect(sent).toHaveLength(3);
    const parsed = sent.map(s => JSON.parse(s.chunk) as { v?: number });
    expect(parsed.map(p => p.v)).toEqual([undefined, undefined, undefined]);
  });

  it('the mute gate clears the batch buffer — a mute discards stale pre-mute frames (final-review wave F4)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(capsDeclaration([CAP_VOICE_BATCH]));
    await store.pingAgents(); // F2: batching gate is a once-per-tick cache

    // Two frames buffer pre-mute — stale audio by unmute time.
    encodeVoiceFrame(111);
    encodeVoiceFrame(222);
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);

    // Drive the carrier's mute gate (`encodePcm`, one 20 ms block out of
    // the capture worklet) directly against a disabled track, without
    // standing up an AudioWorklet. The encoder must not be reached.
    const controller = voiceController as unknown as {
      encodingTrack: { enabled: boolean } | null;
      encoder: { encode: (pcm: Float32Array, ts: number) => void } | null;
      encodePcm(pcm: Float32Array, timestampUs: number): void;
    };
    // The track the capture graph is pulling from, NOT the acquire-time
    // handle: during a system-audio share those differ, and the handle's
    // copy is the microphone, which mute disables while the share plays on.
    const encode = vi.fn();
    controller.encodingTrack = { enabled: false };
    controller.encoder = { encode };
    controller.encodePcm(new Float32Array(960), 0);
    expect(encode).not.toHaveBeenCalled();
    // Negative control: the same block on an enabled track is encoded.
    controller.encodingTrack = { enabled: true };
    controller.encodePcm(new Float32Array(960), 0);
    expect(encode).toHaveBeenCalledTimes(1);
    controller.encodingTrack = null;
    controller.encoder = null;

    // Re-enable and encode fresh frames: the first post-unmute flush must
    // carry only the fresh trio, not the stale pre-mute pair.
    encodeVoiceFrame(444);
    encodeVoiceFrame(555);
    encodeVoiceFrame(666);
    await flush();
    const sent = moduleData(bus, 'voice');
    expect(sent).toHaveLength(1);
    const batch = JSON.parse(sent[0].chunk) as {
      frames: Array<{ seq: number; ts: number }>;
    };
    expect(batch.frames.map(f => f.ts)).toEqual([444, 555, 666]);
    // The discarded frames gave their numbers back (review wave
    // 2026-11-26): a gap here would hold the receiver's reorder window.
    expect(batch.frames.map(f => f.seq)).toEqual([1, 2, 3]);
  });

  it('recovery walks paused → voice-only → full via the per-tick re-evaluation, and sends resume (review I3)', async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));

    // Collapse: sends stop.
    await bus.deliver(pongEchoing(started, SIGNALS_RTT_COLLAPSED_MS + 1_000));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'paused',
      reason: 'rtt-collapsed',
    });
    encodeVoiceFrame();
    sendFilmstripClip();
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(0);
    expect(moduleData(bus, 'video-filmstrip')).toHaveLength(0);

    // Fresh pongs walk the EWMA down; each ping cycle re-evaluates. The
    // hysteresis recovers ONE level per evaluation — never paused → full
    // in a single tick.
    const modes = [
      'paused',
      ...(await walkRecovery(started, mode => mode !== 'full')),
    ];
    const transitions = modes.filter((m, i) => i === 0 || m !== modes[i - 1]);
    expect(transitions).toEqual(['paused', 'voice-only', 'full']);

    // Sends actually resume at full — voice AND filmstrip. This is the
    // permanently-muted-audio pin: if the per-tick re-evaluation ever
    // breaks, the walk above never reaches 'full' and this fails.
    encodeVoiceFrame();
    sendFilmstripClip();
    await flush();
    expect(moduleData(bus, 'voice')).toHaveLength(1);
    expect(moduleData(bus, 'video-filmstrip')).toHaveLength(1);
  });

  it("a rejoining peer does not inherit the departed session's collapsed RTT EWMA (review M5)", async () => {
    const started = makeStarted();
    const { store, clock, bus } = started;
    store._knownAgents.set(knownFresh(clock, peerA));
    await bus.deliver(pongEchoing(started, SIGNALS_RTT_COLLAPSED_MS + 1_000));
    await store.pingAgents();
    expect(store.signalsCadence().mode).toBe('paused');

    // The peer LEAVES: the media peer-leave cleanup row deletes their
    // signalsRttEwma entry (closeCleanupPlan recordReset:
    // 'media-leave-residue', via resetPeerRecord).
    await bus.deliver(message(peerAKey, 'LeaveUi', ''));

    // They rejoin ping-fresh. With no sample, the very next evaluation is
    // full/no-sample — not a ~5-tick hysteresis walk-back against the
    // departed session's collapsed EWMA on a healthy network.
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    expect(store.signalsCadence()).toEqual({
      mode: 'full',
      reason: 'no-sample',
    });
  });
});

describe('system audio (spec Section 4): the capture seam, the mixin swap, and every way it ends', () => {
  // Local fakes copied from the capture-reconciler block above (block-
  // scoped there by that block's own convention) plus a FakeAudioContext
  // identical to mic-source-mixin.test.ts's, since this block drives the
  // mixin path through the started store rather than MicSource directly.
  class FakeTrack {
    readyState: 'live' | 'ended' = 'live';

    enabled = true;

    onended: (() => void) | null = null;

    constructor(public kind: 'audio' | 'video', public label = '') {}

    stop(): void {
      if (this.readyState === 'ended') return;
      this.readyState = 'ended';
      this.onended?.();
    }
  }

  class FakeStream {
    constructor(private tracks: FakeTrack[]) {}

    getTracks(): FakeTrack[] {
      return this.tracks;
    }

    getAudioTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'audio');
    }

    getVideoTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'video');
    }
  }

  /** Minimal MediaStream stand-in — node has none, and the store's mic
   *  open branch does `new MediaStream()` + add/get/removeTrack. */
  class FakeMediaStream {
    private tracks: FakeTrack[] = [];

    addTrack(t: FakeTrack): void {
      this.tracks.push(t);
    }

    removeTrack(t: FakeTrack): void {
      this.tracks = this.tracks.filter(x => x !== t);
    }

    getTracks(): FakeTrack[] {
      return this.tracks;
    }

    getAudioTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'audio');
    }

    getVideoTracks(): FakeTrack[] {
      return this.tracks.filter(t => t.kind === 'video');
    }
  }

  /** Counts graph operations; a source node remembers the stream it wraps. */
  class FakeAudioContext {
    readonly sampleRate = 48000;

    state = 'running';

    sources: Array<{ stream: FakeStream; connected: boolean }> = [];

    destinations: Array<{ track: FakeTrack }> = [];

    /** Every createMediaStreamSource throws (a context that is gone) —
     *  the mixin-dropped row needs both MicSource source-node sites to fail. */
    failAlways = false;

    createMediaStreamSource(stream: FakeStream) {
      if (this.failAlways) throw new Error('createMediaStreamSource failed');
      const node = {
        stream,
        connected: false,
        connect: () => { node.connected = true; },
        disconnect: () => { node.connected = false; },
      };
      this.sources.push(node);
      return node;
    }

    createMediaStreamDestination() {
      const track = new FakeTrack('audio', 'mixed');
      this.destinations.push({ track });
      return { stream: new FakeStream([track]) };
    }

    resume = async () => {};

    close = async () => {};
  }

  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  /** Record every getUserMedia call and hand back a scripted stream. */
  function installNavigator(
    respond: (constraints: unknown) => Promise<FakeStream>
  ): { calls: unknown[] } {
    const calls: unknown[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async (constraints: unknown) => {
            calls.push(constraints);
            return respond(constraints);
          },
        },
      },
      configurable: true,
      writable: true,
    });
    return { calls };
  }

  type FakeCapture = {
    track: FakeTrack; label: string; canExcludeSelf: boolean; endedReason?: string;
    stop: ReturnType<typeof vi.fn>; onended?: () => void;
  };
  function fakeCapture(over: Partial<FakeCapture> = {}): FakeCapture {
    const c: FakeCapture = {
      track: new FakeTrack('audio', 'system'), label: 'System audio', canExcludeSelf: true,
      stop: vi.fn(), ...over,
    };
    return c;
  }

  function makeStartedWithCapture(capture: () => Promise<FakeCapture | null>) {
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock, myPubKey });
    const logger = new FakeLogger();
    const calls: unknown[] = [];
    fakes.deps.captureAudioSources = async opts => {
      calls.push(opts);
      return (await capture()) as unknown as AudioSourceCapture | null;
    };
    const store = new StreamsStore(fakes.deps, logger.asPresenceLogger());
    const events: StoreEventPayload[] = [];
    store.start();
    live.push(store);
    store.onEvent(ev => events.push(ev));
    return { ...fakes, clock, store, logger, calls, events };
  }

  beforeEach(() => {
    (globalThis as any).MediaStream = FakeMediaStream;
    (globalThis as any).AudioContext = FakeAudioContext;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).navigator;
    delete (globalThis as any).MediaStream;
    delete (globalThis as any).AudioContext;
  });

  it('without the seam, canCaptureAudioSources is false and systemAudioOn is a no-op', async () => {
    const started = makeStarted();
    expect(started.store.canCaptureAudioSources).toBe(false);
    await started.store.systemAudioOn();
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
  });

  it('systemAudioOn: picker → mixed output reaches every media transport via replaceTrack exactly once; intent and the readable follow', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const capture = fakeCapture();
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await flush();
    const media = started.transports.media!;
    media.replaceCalls.length = 0;

    await started.store.systemAudioOn();
    await flush();

    expect(started.calls).toHaveLength(1);
    expect((started.calls[0] as { audioContext?: unknown }).audioContext).toBeDefined();
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    expect(get(started.store.systemAudio)).toEqual({ label: 'System audio', canExcludeSelf: true });
    expect(started.store.micSource.outputMode).toBe('mixed');
    expect(media.replaceCalls).toHaveLength(1);
    expect(media.replaceCalls[0].oldTrack).toBe(device as unknown as MediaStreamTrack);
    expect(media.replaceCalls[0].newTrack).toBe(started.store.micSource.track);
    expect(typeof capture.onended).toBe('function');
  });

  it('systemAudioOff: swaps back to the device track once, stops the capture, clears intent and the readable; onended is NOT fired', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const capture = fakeCapture();
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    await flush();
    const media = started.transports.media!;
    media.replaceCalls.length = 0;

    started.store.systemAudioOff();
    await flush();

    expect(capture.stop).toHaveBeenCalledTimes(1);
    expect(media.replaceCalls).toHaveLength(1);
    expect(media.replaceCalls[0].newTrack).toBe(device as unknown as MediaStreamTrack);
    expect(started.store.micSource.outputMode).toBe('device');
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(get(started.store.systemAudio)).toBeNull();
    expect(started.logger.agentEvents.some(e => e.event === 'SystemAudioEnded')).toBe(false);
  });

  it('the host ending the grant (capture.onended) → intent system-audio-ended, mix torn, SystemAudioEnded logged with the reason', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const capture = fakeCapture({ endedReason: 'user-stopped' });
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    await flush();
    const media = started.transports.media!;
    media.replaceCalls.length = 0;

    capture.track.stop();          // what the host's end does to the track (fires no intent by itself)
    capture.onended!();            // the api's single end notification
    await flush();

    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(get(started.store.systemAudio)).toBeNull();
    expect(started.store.micSource.outputMode).toBe('device');
    expect(media.replaceCalls).toHaveLength(1);
    expect(capture.stop).not.toHaveBeenCalled();
    const logged = started.logger.agentEvents.find(e => e.event === 'SystemAudioEnded');
    expect(logged?.detail).toBe('reason=user-stopped; via=capture-ended');
    // The label (a window title, user-chosen free text) is not written into
    // a log that `DiagnosticResponse` exports to peers.
    expect(logged?.detail).not.toContain('System audio');
  });

  it('a stale onended (from a capture that was already replaced or stopped) is ignored', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const first = fakeCapture();
    const started = makeStartedWithCapture(async () => first);
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    started.store.systemAudioOff();
    await flush();
    first.onended!();
    await flush();
    expect(started.logger.agentEvents.some(e => e.event === 'SystemAudioEnded')).toBe(false);
  });

  it('picker cancelled (null) → nothing changes and no intent is written', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const started = makeStartedWithCapture(async () => null);
    await started.store.audioOn(true);
    const intentBefore = get(started.store.localIntent);
    await started.store.systemAudioOn();
    expect(get(started.store.localIntent)).toEqual(intentBefore);
    expect(started.store.micSource.outputMode).toBe('device');
    expect(get(started.store.systemAudio)).toBeNull();
  });

  it('with the microphone never turned on, the share still starts and reaches every peer — and no getUserMedia runs', async () => {
    const { calls: gum } = installNavigator(async () => new FakeStream([new FakeTrack('audio', 'device')]));
    const capture = fakeCapture();
    const started = makeStartedWithCapture(async () => capture);
    const media = started.transports.media!;

    await started.store.systemAudioOn();
    await flush();

    expect(started.calls).toHaveLength(1); // the picker DID open
    // Sharing what you are playing neither needs nor opens the mic.
    expect(gum).toEqual([]);
    expect(started.store.micSource.deviceTrack).toBeNull();
    expect(started.store.micSource.outputMode).toBe('mixed');
    expect(get(started.store.localIntent).mic.wanted).toBe(false);
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    expect(get(started.store.systemAudio)).toEqual({ label: 'System audio', canExcludeSelf: true });
    // The one output track reaches peers as an open, not a swap.
    expect(media.addTrackCalls).toEqual([started.store.micSource.track]);
  });

  it('the microphone turning on under a running share joins the graph without touching the peers', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const started = makeStartedWithCapture(async () => fakeCapture());
    const media = started.transports.media!;
    await started.store.systemAudioOn();
    await flush();
    const shared = started.store.micSource.track;
    const addsBefore = media.addTrackCalls.length;

    await started.store.audioOn(true);
    await flush();

    expect(started.store.micSource.deviceTrack).toBe(device as unknown as MediaStreamTrack);
    expect(started.store.micSource.track).toBe(shared); // same track: in-place
    expect(media.replaceCalls).toHaveLength(0);
    expect(media.addTrackCalls).toHaveLength(addsBefore);
  });

  it('a microphone that will not open does not stop the share: it starts without one', async () => {
    // Permission denied or the device unplugged while the mic is wanted.
    // The share used to be refused here, because the mix had to be built
    // on a device track.
    installNavigator(async () => { throw new Error('NotAllowedError'); });
    const started = makeStartedWithCapture(async () => fakeCapture());
    await started.store.audioOn(true);
    await flush();
    expect(started.store.micSource.lifecycle.state).not.toBe('live');
    expect(started.store.systemAudioRequest).toEqual({ ok: true });

    await started.store.systemAudioOn();
    await flush();

    expect(started.calls).toHaveLength(1);
    expect(started.store.micSource.outputMode).toBe('mixed');
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    expect(started.events.filter(e => e.type === 'error')).toEqual([]);
  });

  it('systemAudioRequest is the one gate: it reports the reason the row disables on, in the store\'s order', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    let resolve!: (c: FakeCapture) => void;
    const started = makeStartedWithCapture(() => new Promise(res => { resolve = res; }));
    // The microphone is no part of this decision, on or off.
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
    await started.store.audioOn(true);
    await flush();
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
    const pending = started.store.systemAudioOn();
    expect(started.store.systemAudioRequest).toEqual({ ok: false, reason: 'request-pending' });
    resolve(fakeCapture());
    await pending;
    await flush();
    expect(started.store.systemAudioRequest).toEqual({ ok: false, reason: 'already-active' });
    started.store.systemAudioOff();
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
    // Without the seam the reason is the seam, whatever else is true.
    const bare = makeStarted();
    expect(bare.store.systemAudioRequest).toEqual({ ok: false, reason: 'no-seam' });
  });

  it('MicSource dropping the mixin on its own (a failed rebuild after a device change) ends the share: intent, readable, capture, log', async () => {
    const device1 = new FakeTrack('audio', 'd1');
    const device2 = new FakeTrack('audio', 'd2');
    let n = 0;
    installNavigator(async () => new FakeStream([[device1, device2][n++]!]));
    const capture = fakeCapture();
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    await flush();
    expect(get(started.store.systemAudio)).not.toBeNull();
    // Every source-node build now throws: the in-place swap and the rebuild.
    const ctx = started.store.micSource.ensureAudioContext() as unknown as { failAlways: boolean };
    ctx.failAlways = true;
    await started.store.changeAudioInput('other');
    await flush();
    expect(started.store.micSource.outputMode).toBe('device');
    // Before the binding existed the readable kept saying "Including" over
    // a device-only output, and the host grant stayed open.
    expect(get(started.store.systemAudio)).toBeNull();
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(capture.stop).toHaveBeenCalledTimes(1);
    const logged = started.logger.agentEvents.find(e => e.event === 'SystemAudioEnded');
    expect(logged?.detail).toBe('reason=mix-failed; via=mixin-dropped');
  });

  it('an interleaved second systemAudioOn — fired before the first request resolves — opens no second picker (review round 1 finding)', async () => {
    // The prior pre-await guard (`if (this._systemAudioCapture) return;`)
    // only covers the state AFTER a picker resolves. A double-click while
    // the host picker is still open passes that guard on the second call
    // and would open a second picker — `_systemAudioPending` closes the
    // in-flight window too, so neither call observes it as clear.
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    let resolveSeam!: (c: FakeCapture | null) => void;
    const started = makeStartedWithCapture(
      () => new Promise<FakeCapture | null>(r => { resolveSeam = r; })
    );
    await started.store.audioOn(true);
    await flush();
    const media = started.transports.media!;
    media.replaceCalls.length = 0;

    const first = started.store.systemAudioOn();
    const second = started.store.systemAudioOn(); // fired while the first is still in flight
    resolveSeam(fakeCapture());
    await first;
    await second;
    await flush();

    expect(started.calls).toHaveLength(1);
    expect(
      started.logger.customMessages.filter(m => m === 'IntentChange: system-audio-on')
    ).toHaveLength(1);
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    expect(media.replaceCalls).toHaveLength(1);
    expect(started.events.some(e => e.type === 'error')).toBe(false);
  });

  it('with no Web Audio the mix cannot be built, so the share is refused rather than reported as on (review round 1 minor)', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const capture = fakeCapture();
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await flush();
    // Deleted before the call, not just before setMixin: MicSource caches
    // its AudioContext on first success, so the seam's own
    // `ensureAudioContext()` call (before the await) must fail too, or
    // the cached instance would let the later `setMixin` succeed anyway.
    delete (globalThis as any).AudioContext;
    const setMixin = vi.spyOn(started.store.micSource, 'setMixin');

    await started.store.systemAudioOn();
    await flush();

    // The refusal hands the track back before stopping the capture, so
    // MicSource never keeps a refused track whatever order the host's
    // `stop()` tears it down in. Spied rather than read off `outputMode`
    // because MicSource's own build-mix failure arm also drops the mixin
    // — this pins the store's half of it.
    expect(setMixin.mock.calls[setMixin.mock.calls.length - 1]?.[0]).toBeNull();
    expect(capture.stop).toHaveBeenCalledTimes(1);
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(get(started.store.systemAudio)).toBeNull();
    expect(started.store.micSource.outputMode).toBe('device');
  });

  it('a throwing seam emits an error event and clears the pending flag for the next request', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    let shouldThrow = true;
    const started = makeStartedWithCapture(async () => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('nope');
      }
      return fakeCapture();
    });
    await started.store.audioOn(true);
    await flush();

    await started.store.systemAudioOn();
    expect(started.events.some(e => e.type === 'error')).toBe(true);
    expect(started.calls).toHaveLength(1);

    // The pending flag cleared in `finally`: the next request reaches the seam again.
    await started.store.systemAudioOn();
    expect(started.calls).toHaveLength(2);
  });

  /** What the host iframe throws on a refusal: another copy's class, so only name and reason cross. */
  function hostRefusal(reason: 'unsupported' | 'disabled'): Error {
    const e = new Error(`The host cannot capture audio sources: ${reason}`);
    e.name = 'AudioSourceUnavailableError';
    (e as { reason?: string }).reason = reason;
    return e;
  }

  it('the host refuses as unsupported: the reason is recorded, no intent, no error event, and no second request reaches the seam', async () => {
    const started = makeStartedWithCapture(async () => { throw hostRefusal('unsupported'); });

    await started.store.systemAudioOn();
    await flush();

    expect(started.store.systemAudioRequest).toEqual({ ok: false, reason: 'host-refused', hostRefused: 'unsupported' });
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(get(started.store.systemAudio)).toBeNull();
    expect(started.events.some(e => e.type === 'error')).toBe(false);

    // This machine cannot capture and that does not change in a session.
    await started.store.systemAudioOn();
    expect(started.calls).toHaveLength(1);
  });

  it('the host refuses as disabled: the reason is recorded but a retry reaches the seam, and a grant clears it', async () => {
    let refuse = true;
    const started = makeStartedWithCapture(async () => {
      if (refuse) throw hostRefusal('disabled');
      return fakeCapture();
    });

    await started.store.systemAudioOn();
    await flush();
    expect(started.store.systemAudioRequest).toEqual({ ok: true, hostRefused: 'disabled' });
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(started.events.some(e => e.type === 'error')).toBe(false);

    // The user turned Audio Sources back on in Moss and clicked again.
    refuse = false;
    await started.store.systemAudioOn();
    await flush();
    expect(started.calls).toHaveLength(2);
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    started.store.systemAudioOff();
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
  });

  it('a cancelled picker after a disabled refusal clears the reason: the host got as far as the picker', async () => {
    let refuse = true;
    const started = makeStartedWithCapture(async () => {
      if (refuse) throw hostRefusal('disabled');
      return null;
    });
    await started.store.systemAudioOn();
    expect(started.store.systemAudioRequest).toEqual({ ok: true, hostRefused: 'disabled' });
    refuse = false;
    await started.store.systemAudioOn();
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
  });

  it('a generic failure after a disabled refusal clears the reason: the label no longer claims Audio Sources is off', async () => {
    let refuse = true;
    const started = makeStartedWithCapture(async () => {
      if (refuse) throw hostRefusal('disabled');
      throw new Error('Only one audio source picker may be open at a time.');
    });
    await started.store.systemAudioOn();
    expect(started.store.systemAudioRequest).toEqual({ ok: true, hostRefused: 'disabled' });
    refuse = false;
    await started.store.systemAudioOn();
    expect(started.events.some(e => e.type === 'error')).toBe(true);
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
  });

  it('a cancelled picker records nothing and the row stays enabled', async () => {
    const started = makeStartedWithCapture(async () => null);
    await started.store.systemAudioOn();
    await flush();
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
    expect(started.events.some(e => e.type === 'error')).toBe(false);
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
  });

  it('negative control: an error that is not a host refusal records nothing and keeps the generic error event', async () => {
    const started = makeStartedWithCapture(async () => {
      const e = new Error('The host cannot capture audio sources: quota');
      e.name = 'AudioSourceUnavailableError';
      (e as { reason?: string }).reason = 'quota';
      throw e;
    });
    await started.store.systemAudioOn();
    expect(started.events.some(e => e.type === 'error')).toBe(true);
    expect(started.store.systemAudioRequest).toEqual({ ok: true });
  });

  it('the grant lands while a device reopen is in flight and that reopen fails: the share runs on without a microphone (PR #5 re-review)', async () => {
    const device1 = new FakeTrack('audio', 'd1');
    let rejectOpen!: () => void;
    let n = 0;
    installNavigator(() => {
      n += 1;
      if (n === 1) return Promise.resolve(new FakeStream([device1]));
      return new Promise<FakeStream>((_res, rej) => { rejectOpen = () => rej(new Error('NotAllowedError')); });
    });
    const capture = fakeCapture();
    let resolveSeam!: (c: FakeCapture) => void;
    const started = makeStartedWithCapture(() => new Promise(res => { resolveSeam = res; }));
    await started.store.audioOn(true);
    await flush();
    // The request gate passed while the mic was live; the device dies
    // while the host picker is up, and a consumer's acquire starts a
    // replacement that will fail.
    const pending = started.store.systemAudioOn();
    device1.stop();
    const opening = started.store.micSource.acquire({ id: 'voice-2' });
    resolveSeam(capture);
    await pending;

    rejectOpen();
    await opening;
    await flush();

    // The mixin recorded mid-open is settled by that open either way.
    // It used to be dropped here, because a mix needed a device; now the
    // share simply carries on with no microphone in it.
    expect(started.store.micSource.outputMode).toBe('mixed');
    expect(started.store.micSource.deviceTrack).toBeNull();
    expect(get(started.store.systemAudio)).not.toBeNull();
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    expect(capture.stop).not.toHaveBeenCalled();
    expect(started.logger.agentEvents.some(e => e.event === 'SystemAudioEnded')).toBe(false);
  });

  it('a mic-less share starts the signals voice encoder, and turning it off stops it', async () => {
    const startSpy = vi.spyOn(voiceController, 'startCapture').mockResolvedValue(true);
    const stopSpy = vi.spyOn(voiceController, 'stopCapture').mockResolvedValue(undefined);
    installNavigator(async () => new FakeStream([new FakeTrack('audio', 'device')]));
    const started = makeStartedWithCapture(async () => fakeCapture());
    // A signals-carried peer present, and the microphone never turned on.
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    started.clock.advance(PING_INTERVAL);
    await flush();
    expect(startSpy).not.toHaveBeenCalled();

    await started.store.systemAudioOn();
    await flush();

    // Driven by the gesture, not left to the next presence tick: peers
    // on signals would otherwise hear nothing for up to PING_INTERVAL.
    expect(get(started.store.localIntent).mic.wanted).toBe(false);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(started.store.voiceEncoderRunning).toBe(true);

    started.store.systemAudioOff();
    await flush();

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(started.store.voiceEncoderRunning).toBe(false);
  });

  it('a capture that resolves already ended is not installed (Review Focus 2)', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const capture = fakeCapture({ endedReason: 'stream-lost' });
    capture.track.stop();
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    await flush();
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
    expect(started.store.micSource.outputMode).toBe('device');
    expect(get(started.store.systemAudio)).toBeNull();
  });

  it('muting while included silences the microphone and leaves the share audible to peers', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const started = makeStartedWithCapture(async () => fakeCapture());
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    await flush();

    await started.store.audioOff();

    expect(started.store.micSource.outputMode).toBe('mixed');
    // The track peers receive stays enabled — muting yourself must not
    // take the music down with your voice — while the mic's own branch
    // goes silent.
    expect((started.store.micSource.track as unknown as FakeTrack).enabled).toBe(true);
    expect(device.enabled).toBe(false);
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(true);
    expect(get(started.store.localIntent).mic.muted).toBe(true);

    await started.store.audioOn(true);
    expect(device.enabled).toBe(true);
    expect((started.store.micSource.track as unknown as FakeTrack).enabled).toBe(true);
  });

  it('disconnect stops an active capture without a gesture write beyond session-end', async () => {
    const device = new FakeTrack('audio', 'device');
    installNavigator(async () => new FakeStream([device]));
    const capture = fakeCapture();
    const started = makeStartedWithCapture(async () => capture);
    await started.store.audioOn(true);
    await started.store.systemAudioOn();
    await flush();
    started.store.disconnect('test');
    expect(capture.stop).toHaveBeenCalledTimes(1);
    expect(get(started.store.systemAudio)).toBeNull();
    expect(get(started.store.localIntent).mic.includeSystemAudio).toBe(false);
  });
});

describe('TrackMuted/TrackUnmuted forensics on remote tracks (2026-09-24 incident)', () => {
  type FakeRemoteTrack = {
    kind: 'audio' | 'video';
    muted: boolean;
    readyState: 'live' | 'ended';
    enabled: boolean;
    onmute: (() => void) | null;
    onunmute: (() => void) | null;
  };
  const remoteTrack = (kind: 'audio' | 'video', muted: boolean): FakeRemoteTrack => ({
    kind, muted, readyState: 'live', enabled: true, onmute: null, onunmute: null,
  });
  const streamOf = (tracks: FakeRemoteTrack[]) => ({
    id: 'remote-stream',
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
  });

  it('logs TrackMuted from onmute, and a log-only TrackUnmuted for a track that arrived unmuted', () => {
    const { store, transports, logger } = makeStarted();
    const media = transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    // Video, not audio: an audio track would route into the analyser
    // setup, which needs an AudioContext this node environment lacks.
    const track = remoteTrack('video', false);
    media.emit({
      type: 'remote-track',
      peer: peerA,
      connectionId: 'conn-1',
      track: track as unknown as MediaStreamTrack,
      stream: streamOf([track]) as unknown as MediaStream,
    });
    expect(get(store._openConnections)[peerA]?.video).toBe(true);
    expect(track.onmute).not.toBeNull();
    expect(track.onunmute).not.toBeNull();

    track.muted = true;
    track.onmute!();
    // Log-only: muting touches no slot state.
    expect(get(store._openConnections)[peerA]?.video).toBe(true);
    expect(get(store._openConnections)[peerA]?.videoMuted).not.toBe(true);
    const muted = logger.eventsNamed('TrackMuted');
    expect(muted).toHaveLength(1);
    expect(muted[0].agent).toBe(peerA);
    expect(muted[0].connectionId).toBe('conn-1');
    expect(muted[0].detail).toBe('video');

    track.muted = false;
    track.onunmute!();
    const unmuted = logger.eventsNamed('TrackUnmuted');
    expect(unmuted).toHaveLength(1);
    expect(unmuted[0].detail).toContain('re-unmute');
  });

  it('keeps the arrived-muted branch intact: onunmute still marks the track ready (Review Focus 5)', () => {
    const { store, transports, logger } = makeStarted();
    const media = transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    const track = remoteTrack('video', true);
    media.emit({
      type: 'remote-track',
      peer: peerA,
      connectionId: 'conn-1',
      track: track as unknown as MediaStreamTrack,
      stream: streamOf([track]) as unknown as MediaStream,
    });
    expect(logger.eventsNamed('TrackArrivedMuted')).toHaveLength(1);
    // The `connected` slot write seeds `video: false`; not yet ready.
    expect(get(store._openConnections)[peerA]?.video).toBe(false);
    expect(get(store._openConnections)[peerA]?.videoMuted).toBe(true);

    track.muted = false;
    track.onunmute!();
    expect(logger.eventsNamed('TrackUnmuted')).toHaveLength(1);
    expect(get(store._openConnections)[peerA]?.video).toBe(true);

    track.muted = true;
    track.onmute!();
    expect(logger.eventsNamed('TrackMuted')).toHaveLength(1);
  });
});

describe('stats forensics (2026-09-24 incident, spec Part 2)', () => {
  // refreshTracksForPeer and the request-refresh arm console.warn by
  // design; keep the suite output pristine.
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
  });
  const flush = () => new Promise<void>(r => setTimeout(r, 0));
  const statsOf = (reports: Record<string, unknown>[]) => ({
    raw: new Map(reports.map((r, i) => [`r${i}`, r])) as unknown as RTCStatsReport,
  });

  it('logs our outbound bytes when a peer asks for a track refresh', async () => {
    const { transports, logger } = makeStarted();
    const media = transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    media.getStats = async () =>
      statsOf([
        { type: 'outbound-rtp', kind: 'audio', bytesSent: 1000 },
        { type: 'outbound-rtp', kind: 'video', bytesSent: 50_000 },
      ]);

    media.emit({
      type: 'data-channel-message',
      peer: peerA,
      connectionId: 'conn-1',
      data: encodeRtcAction('request-track-refresh'),
    });
    await flush();

    expect(
      logger.customMessages.some(m =>
        m.startsWith(`Track refresh outbound [${peerA.slice(0, 8)}]: audioSent=1000 videoSent=50000`)
      )
    ).toBe(true);
  });

  it('outbound log survives a rejecting getStats (Review Focus 4)', async () => {
    const { transports, logger } = makeStarted();
    const media = transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    media.getStats = async () => {
      throw new Error('pc closed');
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      media.emit({
        type: 'data-channel-message',
        peer: peerA,
        connectionId: 'conn-1',
        data: encodeRtcAction('request-track-refresh'),
      });
      await flush();
      await flush();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toHaveLength(0);
    // The refresh receipt itself is still logged; only the stats line is absent.
    expect(
      logger.customMessages.some(m => m.includes('request-track-refresh received from'))
    ).toBe(true);
    expect(logger.customMessages.some(m => m.includes('Track refresh outbound'))).toBe(false);
  });

  it('logs a candidate-pair state histogram when no pair is selected 2s after connected', async () => {
    const { transports, logger, clock } = makeStarted();
    const media = transports.media!;
    media.setIceConnectionState(peerA, 'connected');
    media.getStats = async () =>
      statsOf([
        { type: 'candidate-pair', state: 'in-progress' },
        { type: 'candidate-pair', state: 'failed' },
        { type: 'candidate-pair', state: 'failed' },
        { type: 'inbound-rtp', kind: 'audio', bytesReceived: 1 },
      ]);
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');

    clock.advance(2000);
    await flush();

    const line = logger.customMessages.find(m =>
      m.startsWith(`ICE pair [${peerA.slice(0, 8)}]: no selected pair`)
    );
    expect(line).toBeDefined();
    expect(line).toContain('states=in-progress=1,failed=2');
    expect(line).toContain('ice=connected');
    // Negative control: the selected-pair line is NOT logged.
    expect(logger.customMessages.some(m => /ICE pair \[.*\]: local=/.test(m))).toBe(false);
  });

  it('logs the selected pair, not the histogram, when the transport names one', async () => {
    const { transports, logger, clock } = makeStarted();
    const media = transports.media!;
    media.getStats = async () =>
      statsOf([
        { id: 'p', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r' },
        { id: 'l', type: 'local-candidate', candidateType: 'srflx', address: '1.2.3.4', port: 1, protocol: 'udp' },
        { id: 'r', type: 'remote-candidate', candidateType: 'relay', address: '5.6.7.8', port: 2 },
        { id: 't', type: 'transport', selectedCandidatePairId: 'p' },
      ]);
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    clock.advance(2000);
    await flush();
    expect(logger.customMessages.some(m => m.includes('no selected pair'))).toBe(false);
    expect(logger.customMessages.some(m => m.includes(`ICE pair [${peerA.slice(0, 8)}]: local=srflx`))).toBe(true);
  });
});

describe('dead-track escalation (2026-09-24 incident, spec Part 1)', () => {
  // refreshTracksForPeer and the request-refresh arm console.warn by
  // design; keep the suite output pristine.
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
  });
  const inbound = (audioBytes: number) => ({
    raw: new Map([
      ['a', { type: 'inbound-rtp', kind: 'audio', bytesReceived: audioBytes, packetsReceived: 1 }],
    ]) as unknown as RTCStatsReport,
  });

  /** Open a connected media slot to peerA that expects audio, with
   *  getStats scripted from a mutable byte counter. The slot's `audio`
   *  flag is set directly: the remote-stream glue would route an audio
   *  track into the analyser, which needs an AudioContext node lacks. */
  function openStalledLink(connectionId = 'conn-1') {
    const started = makeStarted();
    const media = started.transports.media!;
    const counter = { bytes: 1000 };
    media.getStats = async () => inbound(counter.bytes);
    media.emitPhase(peerA, connectionId, 'signaling');
    media.emitPhase(peerA, connectionId, 'connected', 'connecting');
    get(started.store._openConnections)[peerA].audio = true;
    return { ...started, media, counter };
  }

  const refreshFramesTo = (media: FakeTransport, peer: string) =>
    media.sentData.filter(d => d.peer === peer && d.data === encodeRtcAction('request-track-refresh')).length;

  const poll = async (store: StreamsStore, n: number) => {
    for (let i = 0; i < n; i += 1) await store.trackHealth.checkTrackHealth();
  };

  it('(a) requests DEAD_TRACK_REFRESH_BUDGET refreshes, then closes with the named reason', async () => {
    const { store, media, logger } = openStalledLink();
    // Bytes frozen at 1000 from the first poll on. Crossings happen on
    // polls 3, 5, 7 (requests) and 9 (escalation).
    await poll(store, 8);
    expect(refreshFramesTo(media, peerA)).toBe(DEAD_TRACK_REFRESH_BUDGET);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    expect(store._peerRecord(peerA)?.refreshRequestsSent).toBe(DEAD_TRACK_REFRESH_BUDGET);

    await poll(store, 1);
    expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
    expect(get(store._openConnections)[peerA]).toBeUndefined();
    const ev = logger.eventsNamed('DeadTrackEscalation');
    expect(ev).toHaveLength(1);
    expect(ev[0].agent).toBe(peerA);
    expect(ev[0].connectionId).toBe('conn-1');
    expect(ev[0].detail).toContain(`refreshes=${DEAD_TRACK_REFRESH_BUDGET} budget=${DEAD_TRACK_REFRESH_BUDGET}`);
    // The close ran the existing cleanup row: session bookkeeping wiped,
    // the escalation count survived, lastDisconnectTime stamped.
    expect(store._peerRecord(peerA)?.refreshRequestsSent).toBeUndefined();
    expect(store._peerRecord(peerA)?.staleCycles).toBeUndefined();
    expect(store._peerRecord(peerA)?.deadTrackEscalations).toBe(1);
    expect(store._peerRecord(peerA)?.lastDisconnectTime).toBeDefined();
    expect(logger.eventsNamed('CarrierSwitch').some(e => e.detail?.includes('webrtc->signals'))).toBe(true);
  });

  it('(b) the next connection to the same peer gets the doubled budget', async () => {
    const { store, media } = openStalledLink();
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3); // through the first escalation
    expect(store._peerRecord(peerA)?.deadTrackEscalations).toBe(1);
    media.sentData.length = 0;
    media.closeCalls.length = 0;

    media.emitPhase(peerA, 'conn-2', 'signaling');
    media.emitPhase(peerA, 'conn-2', 'connected', 'connecting');
    get(store._openConnections)[peerA].audio = true;
    const budget = deadTrackRefreshBudget(1);
    expect(budget).toBe(2 * DEAD_TRACK_REFRESH_BUDGET);
    await poll(store, 2 * budget + 2);
    expect(refreshFramesTo(media, peerA)).toBe(budget);
    expect(media.closeCalls).toHaveLength(0);
    await poll(store, 1);
    expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
    expect(store._peerRecord(peerA)?.deadTrackEscalations).toBe(2);
  });

  it('(c) bytes resuming resets the refresh budget', async () => {
    const { store, media, counter } = openStalledLink();
    await poll(store, 3); // one request
    expect(refreshFramesTo(media, peerA)).toBe(1);
    expect(store._peerRecord(peerA)?.refreshRequestsSent).toBe(1);

    counter.bytes = 2000; // flow resumes
    await poll(store, 1);
    expect(store._peerRecord(peerA)?.refreshRequestsSent).toBe(0);

    // Freeze again: a full budget is available before escalation.
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 1);
    expect(refreshFramesTo(media, peerA)).toBe(1 + DEAD_TRACK_REFRESH_BUDGET);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    await poll(store, 1);
    expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
  });

  it('(d) a failing refresh send still consumes the budget: a dead data channel must not prevent escalation', async () => {
    const { store, media, logger } = openStalledLink();
    media.send = () => {
      throw new Error('data channel closed');
    };
    // Crossing on poll 3; the stale counters are not reset because the
    // send failed, so every later poll crosses again: attempts on polls
    // 3, 4, 5 and escalation on poll 6.
    await poll(store, 5);
    expect(store._peerRecord(peerA)?.refreshRequestsSent).toBe(DEAD_TRACK_REFRESH_BUDGET);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    await poll(store, 1);
    expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
    expect(logger.eventsNamed('DeadTrackEscalation')).toHaveLength(1);
  });

  it('(e) a vanished transport (phase idle, slot still connected) holds: no request, no escalation, no loop (Review Focus 3)', async () => {
    const { store, media, logger } = openStalledLink();
    media.vanish(peerA); // the §3.1(c) shape: no closed event will ever come; getPhase reports 'idle'
    expect(get(store._openConnections)[peerA]?.connected).toBe(true);
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3);
    expect(refreshFramesTo(media, peerA)).toBe(0);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    expect(logger.eventsNamed('DeadTrackEscalation')).toHaveLength(0);
    // The slot outlives the transport (the bounded exception); nothing here
    // clears it, and nothing here churns on it either.
    expect(get(store._openConnections)[peerA]).toBeDefined();
    expect(store._peerRecord(peerA)?.deadTrackEscalations ?? 0).toBe(0);
  });

  it('(f) holds while the transport is recovering, then escalates once it is connected again', async () => {
    const { store, media, logger } = openStalledLink();
    // Enter the FSM's own recovery window: the slot keeps connected:true
    // (transport-owns-recovery route) but the phase is not 'connected'.
    media.emitPhase(peerA, 'conn-1', 'reconnecting', 'connected');
    expect(get(store._openConnections)[peerA]?.connected).toBe(true);
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3);
    expect(refreshFramesTo(media, peerA)).toBe(0);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    expect(logger.eventsNamed('DeadTrackEscalation')).toHaveLength(0);

    // Reconnection succeeded: same connectionId, phase back to connected.
    media.emitPhase(peerA, 'conn-1', 'connected', 'reconnecting');
    // lastBytesReceived is still written under the hold, so the first
    // post-recovery poll already counts a stale cycle against the last held sample.
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 1);
    expect(refreshFramesTo(media, peerA)).toBe(DEAD_TRACK_REFRESH_BUDGET);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    await poll(store, 1);
    expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
  });

  it('(g) holds through the FSM\'s ICE-disconnected grace inside phase connected, then resumes', async () => {
    const { store, media, logger } = openStalledLink();
    // The FSM stays in phase `connected` while ICE is `disconnected`
    // (its own grace runs there); the record's iceDisconnectedAt is the
    // store's one authority for that window.
    media.emit({
      type: 'ice-diagnostic',
      peer: peerA,
      connectionId: 'conn-1',
      diag: { kind: 'ice-state', state: 'disconnected' },
    });
    expect(store._peerRecord(peerA)?.iceDisconnectedAt).toBeDefined();
    expect(media.getPhase(peerA)).toBe('connected');
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3);
    expect(refreshFramesTo(media, peerA)).toBe(0);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    expect(logger.eventsNamed('DeadTrackEscalation')).toHaveLength(0);

    media.emit({
      type: 'ice-diagnostic',
      peer: peerA,
      connectionId: 'conn-1',
      diag: { kind: 'ice-state', state: 'connected' },
    });
    expect(store._peerRecord(peerA)?.iceDisconnectedAt).toBeUndefined();
    // lastBytesReceived was written under the hold, so the first poll
    // after it already counts a stale cycle against the last held sample.
    await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 1);
    expect(refreshFramesTo(media, peerA)).toBe(DEAD_TRACK_REFRESH_BUDGET);
    expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
    await poll(store, 1);
    expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
  });

  // 2026-11-30 field export (0.17.2): the peer turned its camera off on a
  // WebRTC link, its static canvas keepalive sent no video bytes, and the
  // slot's `video` flag (set on track arrival, cleared only by the legacy
  // `video-off` action no build since v0.16.3 sends) kept video expected,
  // so this seat spent its budget and closed a healthy audio link.
  describe('a peer that said its camera is off (cameraOn: false)', () => {
    /** Audio flowing (counter advances every poll), video frozen at
     *  `videoBytes`; the slot expects both, as after a video track arrived. */
    function openCameraOffLink(cameraOn: boolean | undefined) {
      const started = makeStarted();
      const media = started.transports.media!;
      const counter = { audio: 1000, video: 50_000 };
      media.getStats = async () => {
        counter.audio += 1000;
        return {
          raw: new Map([
            ['a', { type: 'inbound-rtp', kind: 'audio', bytesReceived: counter.audio, packetsReceived: 1 }],
            ['v', { type: 'inbound-rtp', kind: 'video', bytesReceived: counter.video, packetsReceived: 1 }],
          ]) as unknown as RTCStatsReport,
        };
      };
      media.emitPhase(peerA, 'conn-1', 'signaling');
      media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
      const slot = get(started.store._openConnections)[peerA];
      slot.audio = true;
      slot.video = true;
      setCameraOn(started, cameraOn);
      return { ...started, media, counter };
    }

    function setCameraOn(started: ReturnType<typeof makeStarted>, cameraOn: boolean | undefined) {
      const payload: Record<string, unknown> = { micMuted: false, caps: ['sdp-fsm'] };
      if (cameraOn !== undefined) payload.cameraOn = cameraOn;
      started.store._peerModuleStates.update(s => ({
        ...s,
        [peerA]: {
          conversation: { moduleId: 'conversation', active: true, payload: JSON.stringify(payload), updatedAt: started.clock.now() },
        },
      }));
    }

    it('(h) frozen video bytes neither request a refresh nor escalate', async () => {
      const { store, media, logger } = openCameraOffLink(false);
      await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3);
      expect(refreshFramesTo(media, peerA)).toBe(0);
      expect(media.closeCalls.some(c => c.peer === peerA)).toBe(false);
      expect(logger.eventsNamed('DeadTrackEscalation')).toHaveLength(0);
      expect(store._peerRecord(peerA)?.staleCycles).toEqual({ audio: 0, video: 0 });
    });

    it('(h-control) the same link with cameraOn: true escalates', async () => {
      const { store, media } = openCameraOffLink(true);
      await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3);
      expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
    });

    it('(h-unknown) cameraOn absent keeps the pre-fix behavior: escalates', async () => {
      const { store, media } = openCameraOffLink(undefined);
      await poll(store, 2 * DEAD_TRACK_REFRESH_BUDGET + 3);
      expect(media.closeCalls).toContainEqual({ peer: peerA, reason: 'dead-track-escalation' });
    });

    it('(i) a camera-off clears a stale video count, so a later camera-on starts from zero', async () => {
      const started = openCameraOffLink(true);
      const { store, media } = started;
      await poll(store, 2); // poll 2: video stale 1
      expect(store._peerRecord(peerA)?.staleCycles?.video).toBe(1);
      setCameraOn(started, false);
      await poll(store, 1);
      expect(store._peerRecord(peerA)?.staleCycles?.video).toBe(0);
      setCameraOn(started, true);
      await poll(store, 1); // frozen again: stale 1, not 2
      expect(store._peerRecord(peerA)?.staleCycles?.video).toBe(1);
      expect(refreshFramesTo(media, peerA)).toBe(0);
    });
  });
});

describe('StreamsStore.connect carries both host seams (release 0.16.0 Review Focus 3)', () => {
  // Drives the PRODUCTION static connect — the one place room-container
  // binds the host — rather than the constructor, so a connect signature
  // that drops or reorders a seam fails here. connect's own ambient reads
  // (window storage + page-lifecycle listeners, document visibility,
  // navigator.mediaDevices) are stubbed as globals; everything else is
  // connect's real glue, including systemClock timers that disconnect()
  // disarms.
  beforeEach(() => {
    const noop = () => {};
    vi.stubGlobal('window', {
      localStorage: new FakeKeyValueStore(),
      sessionStorage: new FakeKeyValueStore(),
      addEventListener: noop,
      removeEventListener: noop,
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: noop,
      removeEventListener: noop,
    });
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [], ondevicechange: null },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function fakeRoomStore(): RoomStore {
    return {
      client: {
        client: { myPubKey },
        onSignal: () => () => {},
        sendMessage: async () => {},
        networkSource: () => ({
          stats: async () => { throw new Error('no conductor'); },
          agentInfos: async () => [],
        }),
      },
      allAgents: {
        subscribe(cb: (val: unknown) => void) {
          cb({ status: 'complete', value: [] });
          return () => {};
        },
      },
    } as unknown as RoomStore;
  }

  it('connect(roomStore, logger, host, roomKey) exposes every host seam on the store', async () => {
    const fakeCaptureAudioSources = async () => null;
    const fakeAcquireScreen = async () => ({ stream: {} as MediaStream, area: null });
    const fakeLocalModels = {
      asr: { warmUp: async () => {} },
    } as unknown as LocalModelsApi;
    const host: Pick<PresenceHost, 'acquireScreen' | 'captureAudioSources' | 'localModels'> = {
      acquireScreen: fakeAcquireScreen,
      captureAudioSources: fakeCaptureAudioSources,
      localModels: fakeLocalModels,
    };

    const store = await StreamsStore.connect(
      fakeRoomStore(),
      new FakeLogger().asPresenceLogger(),
      host,
      'room-key'
    );

    try {
      // Each assertion catches one seam connect fails to carry from the
      // host into the deps record (checked by hand as negative controls:
      // dropping a member from connect's deps record fails exactly its
      // line). The without-seams case below is the other half: a seam
      // the host lacks reads as absent, not as a default.
      expect(store.canShareScreen).toBe(true);
      expect(store.canCaptureAudioSources).toBe(true);
      expect(store.localModels).toBe(fakeLocalModels);
      expect(store.transcripts?.roomKey).toBe('room-key');
    } finally {
      // Inside the test, while the global stubs are still installed —
      // not left to the suite's afterEach, whose order against this
      // describe's unstub hook would otherwise decide what disconnect sees.
      store.disconnect('wiring-test-connect-seams');
    }
  });

  it('connect hands the room client\'s network source to the store (review 2026-12-10)', async () => {
    // The one line that turns the conductor-connection log on in
    // production. Without this pin a merge that dropped it left every
    // suite green.
    const roomStore = fakeRoomStore();
    const source = { stats: async () => { throw new Error('no conductor'); }, agentInfos: async () => [] };
    (roomStore.client as unknown as { networkSource: unknown }).networkSource = () => source;
    const store = await StreamsStore.connect(roomStore, new FakeLogger().asPresenceLogger(), {}, 'room-key');
    try {
      expect((store as unknown as { deps: { network?: unknown } }).deps.network).toBe(source);
    } finally {
      store.disconnect('wiring-test-connect-network');
    }
  });

  it('a first ping the conductor does not accept does not fail the join (2026-12-09)', async () => {
    // With the send timeout a busy conductor rejects the first ping after
    // seconds, not a minute. The join goes on and the interval is armed.
    const roomStore = fakeRoomStore();
    let pingSends = 0;
    (roomStore.client as unknown as { sendMessage: unknown }).sendMessage = async (
      _to: unknown,
      msgType: string
    ) => {
      if (msgType === 'PingUi') {
        pingSends += 1;
        throw new Error('Request timed out in 5000 ms: send_direct_signal');
      }
    };
    (roomStore as unknown as { allAgents: unknown }).allAgents = {
      subscribe(cb: (val: unknown) => void) {
        cb({ status: 'complete', value: [peerAKey] });
        return () => {};
      },
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const store = await StreamsStore.connect(
      roomStore,
      new FakeLogger().asPresenceLogger(),
      {},
      'room-key'
    );
    try {
      expect(pingSends).toBe(1);
      expect((store as unknown as { pingInterval: unknown }).pingInterval).toBeDefined();
    } finally {
      store.disconnect('wiring-test-connect-first-ping');
      errors.mockRestore();
    }
  });

  it('a method-style host keeps its `this` through the captureAudioSources seam', async () => {
    // A host class whose seam reads instance state, as a second host
    // implementation may. connect wraps the seam, so the store's bare call
    // (`seam(opts)` in systemAudioOn) still reaches the method on its host.
    class MethodHost {
      readonly calls: unknown[] = [];
      async captureAudioSources(opts: unknown): Promise<null> {
        this.calls.push(opts);
        return null; // a canceled picker
      }
    }
    const host = new MethodHost();
    const store = await StreamsStore.connect(
      fakeRoomStore(),
      new FakeLogger().asPresenceLogger(),
      host as unknown as Pick<PresenceHost, 'captureAudioSources'>,
      'room-key'
    );
    try {
      expect(store.canCaptureAudioSources).toBe(true);
      await store.systemAudioOn();
      expect(host.calls).toHaveLength(1);
    } finally {
      store.disconnect('wiring-test-connect-method-host');
    }
  });

  it('a host without the optional seams yields none of them', async () => {
    const store = await StreamsStore.connect(
      fakeRoomStore(),
      new FakeLogger().asPresenceLogger(),
      {},
      'room-key'
    );
    try {
      expect(store.canShareScreen).toBe(false);
      expect(store.canCaptureAudioSources).toBe(false);
      expect(store.localModels).toBeUndefined();
      expect(store.transcripts?.roomKey).toBe('room-key');
    } finally {
      store.disconnect('wiring-test-connect-no-seams');
    }
  });
});

describe('peer tile (spec 2026-09-30): cameraOn on the wire, silence stamps on the tick, peerTileFor', () => {
  class FakeTrack {
    readyState: 'live' | 'ended' = 'live';
    enabled = true;
    onended: (() => void) | null = null;
    onmute: (() => void) | null = null;
    onunmute: (() => void) | null = null;
    muted = false;
    constructor(public kind: 'audio' | 'video') {}
    stop(): void { this.readyState = 'ended'; this.onended?.(); }
  }
  class FakeStream {
    constructor(private tracks: FakeTrack[]) {}
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  }
  class FakeMediaStream {
    private tracks: FakeTrack[] = [];
    addTrack(t: FakeTrack) { this.tracks.push(t); }
    removeTrack(t: FakeTrack) { this.tracks = this.tracks.filter(x => x !== t); }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  }
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  function installCamera(track: FakeTrack) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: async () => new FakeStream([track]) } },
      configurable: true,
      writable: true,
    });
  }

  function myConversation(started: ReturnType<typeof makeStarted>): Record<string, unknown> | null {
    const env = get(started.store._myModuleStates)['conversation'];
    return env ? JSON.parse(env.payload) : null;
  }

  function peerConversation(started: ReturnType<typeof makeStarted>, peer: string, payload: Record<string, unknown>) {
    started.store._peerModuleStates.update(s => ({
      ...s,
      [peer]: {
        conversation: { moduleId: 'conversation', active: true, payload: JSON.stringify(payload), updatedAt: started.clock.now() },
      },
    }));
  }

  beforeEach(() => { (globalThis as any).MediaStream = FakeMediaStream; });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).navigator;
    delete (globalThis as any).MediaStream;
  });

  it('videoOn/videoOff write cameraOn to my conversation payload and send no video-on/off RTC action', async () => {
    installCamera(new FakeTrack('video'));
    const started = makeStarted();
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    media.sentData.length = 0;

    await started.store.videoOn();
    await flush();
    expect(myConversation(started)?.cameraOn).toBe(true);

    started.store.videoOff();
    await flush();
    expect(myConversation(started)?.cameraOn).toBe(false);

    // The send side of the data-channel actions is gone (spec decision 7).
    const actions = media.sentData.map(c => String(c.data));
    expect(actions.some(a => a.includes('video-on') || a.includes('video-off'))).toBe(false);
  });

  it('the receive arm of video-off still clears conn.video for a legacy sender (Review Focus 5)', async () => {
    const started = makeStarted();
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    started.store._openConnections.update(c => { c[peerA] = { ...c[peerA], video: true }; return c; });
    media.emit({ type: 'data-channel-message', peer: peerA, connectionId: 'conn-1', data: encodeRtcAction('video-off') });
    expect(get(started.store._openConnections)[peerA]?.video).toBe(false);
  });

  it('the tick stamps audioSilentSince for a present, reachable, silent peer and clears it when voice flows', async () => {
    const started = makeStarted();
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    peerConversation(started, peerA, { micMuted: false, cameraOn: false, caps: ['sdp-fsm'] });
    started.clock.advance(PING_INTERVAL);
    await flush(); await flush();
    const t0 = started.store._peerRecords.get(peerA)?.audioSilentSince;
    // Stamped when the peer first reads present and silent (the roster
    // write itself notifies the subscription), so not necessarily on the
    // advanced tick; the point is that it is set and then held.
    expect(t0).toBeTypeOf('number');
    expect(t0).toBeLessThanOrEqual(started.clock.now());

    started.clock.advance(PING_INTERVAL);
    await flush(); await flush();
    expect(started.store._peerRecords.get(peerA)?.audioSilentSince).toBe(t0); // kept, not refreshed

    voiceController.peerLastRecvMs.set(peerA, started.clock.now());
    started.clock.advance(PING_INTERVAL);
    await flush(); await flush();
    expect(started.store._peerRecords.get(peerA)?.audioSilentSince).toBeUndefined();
    voiceController.peerLastRecvMs.delete(peerA);
  });

  it('peerTileFor: audio over signals while WebRTC is still signaling shows no line (the 2026-09-30 log)', async () => {
    const started = makeStarted();
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    peerConversation(started, peerA, { micMuted: false, cameraOn: false, caps: ['sdp-fsm'] });
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    voiceController.peerLastRecvMs.set(peerA, started.clock.now());
    const tile = started.store.peerTileFor(peerA);
    expect(tile).toMatchObject({ background: 'avatar', audio: 'live', statusLine: undefined, attention: 'none' });
    voiceController.peerLastRecvMs.delete(peerA);
  });

  it('peerTileFor: a never-connected attempt closed by the backstop is "no audio", never a reconnect wording', async () => {
    const started = makeStarted();
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    peerConversation(started, peerA, { micMuted: false, cameraOn: false, caps: ['sdp-fsm'] });
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'closed', 'signaling');
    // three ticks of silence past the grace
    for (let i = 0; i < 3; i++) { started.clock.advance(PING_INTERVAL); await flush(); await flush(); }
    const tile = started.store.peerTileFor(peerA);
    expect(tile.statusLine).toBe('no audio — reconnecting…');
    expect(tile.attention).toBe('wait');
    expect((started.store as any).peerReconnecting).toBeUndefined();
  });

  it('I2: a peer that drops out of the present set without a leave signal loses both stamps and gets the full grace on return', async () => {
    const started = makeStarted();
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    peerConversation(started, peerA, { micMuted: false, cameraOn: true, caps: ['sdp-fsm'] });
    for (let i = 0; i < 3; i++) { started.clock.advance(PING_INTERVAL); await flush(); await flush(); }
    const rec = started.store._peerRecords.get(peerA)!;
    expect(rec.audioSilentSince).toBeTypeOf('number');
    expect(rec.videoSilentSince).toBeTypeOf('number');
    expect(started.store.peerTileFor(peerA).statusLine).toBeDefined(); // past grace

    // Drop out of the present set: no roster entry, silence past the staleness
    // window and the carrier-hold cap.
    started.store._knownAgents.set({});
    for (let i = 0; i < 40 && get(started.store._presentPeers).includes(peerA); i++) {
      started.clock.advance(PING_INTERVAL); await flush(); await flush();
    }
    expect(get(started.store._presentPeers).includes(peerA)).toBe(false);
    started.clock.advance(PING_INTERVAL); await flush(); await flush();
    expect(started.store._peerRecords.get(peerA)?.audioSilentSince).toBeUndefined();
    expect(started.store._peerRecords.get(peerA)?.videoSilentSince).toBeUndefined();

    // Return: the first present tick stamps fresh, so no line yet.
    const returnedAt = started.clock.now();
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    await flush(); await flush();
    expect(get(started.store._presentPeers).includes(peerA)).toBe(true);
    expect(started.store._peerRecords.get(peerA)?.videoSilentSince).toBeGreaterThanOrEqual(returnedAt);
    const tile = started.store.peerTileFor(peerA);
    expect(tile.statusLine).toBeUndefined();
    expect(tile.reason).toBe('silent-under-grace');
  });

  it('I3: cameraOn on the wire means wanted AND live — a failed acquire writes false, the next click\'s acquire writes true', async () => {
    let fail = true;
    const track = new FakeTrack('video');
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            if (fail) throw new Error('NotAllowedError');
            return new FakeStream([track]);
          },
        },
      },
      configurable: true,
      writable: true,
    });
    const started = makeStarted();
    await started.store.videoOn();
    await flush();
    expect(myConversation(started)?.cameraOn).toBe(false);

    fail = false;
    await started.store.videoOn(); // a failed open turned the camera off: asking again is a click
    await flush();
    expect(myConversation(started)?.cameraOn).toBe(true);
  });
});

describe('audioLevelFor: the tile meter\'s one level read (2026-10-01 stuck-meter report)', () => {
  afterEach(() => {
    voiceController.peerAudioLevels.delete(peerA);
    voiceController.peerLastRecvMs.delete(peerA);
  });

  it('a signals peak is read while frames are fresh and expires when they stop', () => {
    const started = makeStarted();
    voiceController.peerAudioLevels.set(peerA, 0.8);
    voiceController.peerLastRecvMs.set(peerA, started.clock.now());
    expect(started.store.audioLevelFor(peerA)).toBe(0.8);

    // Frames stop (the peer muted, their cadence paused, or they dropped):
    // the map still holds 0.8 — the meter must not.
    started.clock.advance(SIGNALS_LEVEL_HOLD_MS);
    expect(voiceController.peerAudioLevels.get(peerA)).toBe(0.8);
    expect(started.store.audioLevelFor(peerA)).toBe(0);
  });

  it('on a connected WebRTC link a leftover signals peak is never read', () => {
    const started = makeStarted();
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    voiceController.peerAudioLevels.set(peerA, 0.8);
    voiceController.peerLastRecvMs.set(peerA, started.clock.now());
    // No analyser in node → the WebRTC level is 0, as for a muted peer.
    expect(started.store.audioLevelFor(peerA)).toBe(0);
  });
});

describe('share annotations: the epoch the store stamps (spec "Clearing")', () => {
  it('activating a share-type module stamps annotationsEpoch from the clock and keeps the payload fields', async () => {
    const { store, clock } = makeStarted();
    await store.activateModule('wal', JSON.stringify({ weaveUrl: 'weave://x' }));
    const payload = JSON.parse(get(store._myModuleStates)['wal'].payload);
    expect(payload).toEqual({ weaveUrl: 'weave://x', annotationsEpoch: clock.now() });
  });

  it('negative control: activating an agent-type module stamps nothing', async () => {
    const { store } = makeStarted();
    await store.activateModule('raise-hand');
    expect(JSON.parse(get(store._myModuleStates)['raise-hand'].payload)).toEqual({});
  });

  it('a share module with no payload gets an object holding only the epoch', async () => {
    const { store, clock } = makeStarted();
    await store.activateModule('screen-share');
    expect(JSON.parse(get(store._myModuleStates)['screen-share'].payload)).toEqual({
      annotationsEpoch: clock.now(),
    });
  });

  it('clearShareAnnotations rewrites the share payload with a newer epoch and broadcasts it', async () => {
    const { store, clock, bus } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.activateModule('screen-share');
    const first = JSON.parse(get(store._myModuleStates)['screen-share'].payload).annotationsEpoch;
    clock.advance(1000);
    await store.clearShareAnnotations('screen-share');
    const second = JSON.parse(get(store._myModuleStates)['screen-share'].payload).annotationsEpoch;
    expect(second).toBeGreaterThan(first);
    const sent = bus.sentOfType('ModuleState');
    expect(sent).toHaveLength(2);
    const last = JSON.parse(sent[1].payload!);
    expect(last.moduleId).toBe('screen-share');
    expect(JSON.parse(last.payload).annotationsEpoch).toBe(second);
  });

  it('clearShareAnnotations on a module that is not active does nothing', async () => {
    const { store, clock, bus } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.clearShareAnnotations('screen-share');
    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(bus.sentOfType('ModuleState')).toHaveLength(0);
  });
});

describe('share annotations: the wire round trip (spec "Approaches considered", A)', () => {
  const annotationsOf = (store: StreamsStore, author: string) =>
    parseAnnotationsPayload(get(store._peerModuleStates)[author]?.[ANNOTATIONS_MODULE_ID]?.payload);

  /** A second started store with its own key, so a signal sent by one can
   *  be delivered to the other. */
  function makePeerStore(clock: ManualClock, key: AgentPubKey) {
    const fakes = makeFakeDeps({ clock, myPubKey: key });
    const logger = new FakeLogger();
    const store = new StreamsStore(fakes.deps, logger.asPresenceLogger());
    store.start();
    live.push(store);
    return { ...fakes, store };
  }

  it('a board write leaves the author as one ModuleState and lands in the peer\'s view under the share epoch', async () => {
    const { store: author, clock, bus } = makeStarted();
    const viewer = makePeerStore(clock, peerAKey);
    author._knownAgents.set(knownFresh(clock, peerA));
    // The viewer already holds the sharer's (peerB's) share envelope.
    const shareEnv = { moduleId: 'screen-share', active: true, payload: JSON.stringify({ annotationsEpoch: 9 }), updatedAt: clock.now() };
    viewer.store._peerModuleStates.set({ [peerB]: { 'screen-share': shareEnv } });

    const board = applyStroke(emptyAnnotations(), peerB, 'screen-share', { id: 's1', epoch: 9, color: 1, pts: [0, 0, 100, 100] });
    await author.updateModuleState(ANNOTATIONS_MODULE_ID, JSON.stringify(board));
    const sent = bus.sentOfType('ModuleState');
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([peerA]);

    await viewer.bus.deliver(message(myPubKey as unknown as AgentPubKey, 'ModuleState', sent[0].payload!));
    const epoch = readShareAnnotationsEpoch(get(viewer.store._peerModuleStates)[peerB]['screen-share']);
    const visible = visibleStrokes([{ author: myPubKeyB64, payload: annotationsOf(viewer.store, myPubKeyB64) }], peerB, 'screen-share', epoch);
    expect(visible.map(v => v.stroke.id)).toEqual(['s1']);
  });

  it('a store that joins after the write gets the board from a pong', async () => {
    const { store: author, clock } = makeStarted();
    const board = applyStroke(emptyAnnotations(), peerB, 'screen-share', { id: 's1', epoch: 9, color: 1, pts: [0, 0, 100, 100] });
    await author.updateModuleState(ANNOTATIONS_MODULE_ID, JSON.stringify(board));

    const late = makePeerStore(clock, peerAKey);
    await late.bus.deliver(
      message(
        myPubKey as unknown as AgentPubKey,
        'PongUi',
        JSON.stringify({
          formatVersion: 1,
          data: {
            connectionStatuses: {},
            moduleStates: get(author._myModuleStates),
            moduleStatesAt: clock.now(),
          },
        }),
      ),
    );
    expect(annotationsOf(late.store, myPubKeyB64)).toEqual(board);
  });

  it('the sharer\'s clear-all empties the viewer\'s board with one ModuleState, and a leave removes a peer\'s strokes (Review Focus 5)', async () => {
    const { store: sharer, clock, bus } = makeStarted();
    sharer._knownAgents.set(knownFresh(clock, peerA));
    await sharer.activateModule('screen-share');
    const shareSignal = bus.sentOfType('ModuleState')[0];
    const viewer = makePeerStore(clock, peerAKey);
    await viewer.bus.deliver(message(myPubKey as unknown as AgentPubKey, 'ModuleState', shareSignal.payload!));
    const epochBefore = readShareAnnotationsEpoch(get(viewer.store._peerModuleStates)[myPubKeyB64]['screen-share']);

    // peerB drew on the sharer's screen under that epoch; the viewer holds it.
    const theirs = applyStroke(emptyAnnotations(), myPubKeyB64, 'screen-share', { id: 'b1', epoch: epochBefore, color: 2, pts: [0, 0, 50, 50] });
    await viewer.bus.deliver(
      message(peerBKey, 'ModuleState', JSON.stringify({ moduleId: ANNOTATIONS_MODULE_ID, active: true, payload: JSON.stringify(theirs), updatedAt: clock.now() })),
    );
    const authors = () => [{ author: peerB, payload: annotationsOf(viewer.store, peerB) }];
    const epoch = () => readShareAnnotationsEpoch(get(viewer.store._peerModuleStates)[myPubKeyB64]['screen-share']);
    expect(visibleStrokes(authors(), myPubKeyB64, 'screen-share', epoch())).toHaveLength(1);

    clock.advance(1000);
    await sharer.clearShareAnnotations('screen-share');
    const clearSignal = bus.sentOfType('ModuleState')[1];
    await viewer.bus.deliver(message(myPubKey as unknown as AgentPubKey, 'ModuleState', clearSignal.payload!));
    expect(epoch()).toBeGreaterThan(epochBefore);
    expect(visibleStrokes(authors(), myPubKeyB64, 'screen-share', epoch())).toHaveLength(0);

    // Review Focus 5: peerB leaves; the viewer drops peerB's module states.
    await viewer.bus.deliver(message(peerBKey, 'LeaveUi', ''));
    expect(get(viewer.store._peerModuleStates)[peerB]).toBeUndefined();
  });
});

describe('WebRTC send stats (2026-11-21)', () => {
  const statsOf = (bytesSent: number, extra: Record<string, unknown>[] = []) => ({
    raw: new Map(
      [
        { type: 'outbound-rtp', kind: 'audio', bytesSent },
        ...extra,
      ].map((r, i) => [`r${i}`, r]),
    ) as unknown as RTCStatsReport,
  });

  function connectedTo(peers: string[], bytesFor: (peer: string) => number, extra: Record<string, unknown>[] = []) {
    const started = makeStarted();
    const media = started.transports.media!;
    media.getStats = async (peer: string) => statsOf(bytesFor(peer), extra);
    for (const p of peers) {
      media.emitPhase(p, `conn-${p.slice(0, 4)}`, 'signaling');
      media.emitPhase(p, `conn-${p.slice(0, 4)}`, 'connected', 'connecting');
    }
    return { ...started, media };
  }

  it('two polls give each person a rate, and our tile the sum', async () => {
    const bytes = { [peerA]: 0, [peerB]: 0 };
    const { store, clock } = connectedTo([peerA, peerB], p => bytes[p], [
      { type: 'outbound-rtp', kind: 'video', bytesSent: 0, frameWidth: 640, frameHeight: 360, framesPerSecond: 30 },
      { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0.01, jitter: 0.004 },
    ]);
    await store.trackHealth.checkTrackHealth();
    expect(store.webrtcSendFor(peerA)?.kbps).toBeNull();
    expect(store.ownWebrtcSend()).toBeNull();

    clock.advance(2000);
    bytes[peerA] = 250_000; // 1000 kbps
    bytes[peerB] = 125_000; // 500 kbps
    await store.trackHealth.checkTrackHealth();
    expect(store.webrtcSendFor(peerA)).toMatchObject({
      kbps: 1000,
      video: { width: 640, height: 360, fps: 30 },
      remoteLossPercent: 1,
      remoteJitterMs: 4,
    });
    expect(store.ownWebrtcSend()).toEqual({ kbps: 1500, peers: 2, limitation: null });
  });

  it('a closed link drops its send stats, so neither tile shows them', async () => {
    let bytes = 0;
    const { store, clock, media } = connectedTo([peerA], () => bytes);
    await store.trackHealth.checkTrackHealth();
    clock.advance(2000);
    bytes = 250_000;
    await store.trackHealth.checkTrackHealth();
    expect(store.webrtcSendFor(peerA)?.kbps).toBe(1000);

    media.emitPhase(peerA, `conn-${peerA.slice(0, 4)}`, 'failed', 'connected');
    expect(store.webrtcSendFor(peerA)).toBeUndefined();
    expect(store.ownWebrtcSend()).toBeNull();
    // The close cleanup row deletes the entry, not just hides it.
    expect(store.webrtcSendStats.has(peerA)).toBe(false);
  });
});

describe('signals traffic accounting (2026-11-23)', () => {
  it('every store send and every received Message is counted at the bus seam', async () => {
    const { store, bus } = makeStarted();
    await store.sendModuleData('voice', 'abcd', [peerA, peerB]);
    const each = JSON.stringify({ moduleId: 'voice', chunk: 'abcd' }).length + 'ModuleData'.length;
    expect(store.signalsTraffic.totals().tx.voice).toEqual({ msgs: 1, bytes: 2 * each });
    expect(store.signalsTraffic.peerTotals(peerA).txBytes).toBe(each);

    await bus.deliver(message(peerBKey, 'LeaveUi', ''));
    expect(store.signalsTraffic.totals().rx.other).toEqual({ msgs: 1, bytes: 'LeaveUi'.length });
    expect(store.signalsTraffic.peerTotals(peerB).rxBytes).toBe('LeaveUi'.length);
  });
});

describe('signals RTT during a stall (2026-11-23)', () => {
  it('with pongs arriving, the displayed round trip is the average', async () => {
    const { store, bus, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    clock.advance(200);
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 200));
    expect(store.signalsRttFor(peerA)).toEqual({ rttMs: 200, atLeast: false });
  });

  it('with no pong, it rises with the age of the unanswered ping, marked as a lower bound', async () => {
    const { store, bus, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    clock.advance(200);
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 200));

    clock.advance(1800);
    await store.pingAgents(); // unanswered from here on
    clock.advance(2000);
    await store.pingAgents();
    clock.advance(1500);
    expect(store.signalsRttFor(peerA)).toEqual({ rttMs: 3500, atLeast: true });
    // The average the cadence policy and the SDP timeouts read is unchanged.
    expect(store._peerRecord(peerA)?.signalsRttEwma).toBe(200);

    // The late pong for the first unanswered ping moves the bound to the next one.
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 3500));
    expect(store.signalsRttFor(peerA).rttMs).toBeGreaterThanOrEqual(1500);
  });

  it('a peer that never answered a ping shows no round trip', async () => {
    const { store, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    clock.advance(9000);
    expect(store.signalsRttFor(peerA)).toEqual({ rttMs: null, atLeast: false });
  });
});

describe('WebRTC loss between polls (2026-11-23)', () => {
  it('the tile shows the last window\'s loss, not the average since the call began', async () => {
    const { store, transports } = makeStarted();
    const media = transports.media!;
    let counters = { packetsReceived: 99_000, packetsLost: 1000 };
    media.getStats = async () => ({
      raw: new Map([['a', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 1, ...counters }]]) as unknown as RTCStatsReport,
    });
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');

    await store.trackHealth.checkTrackHealth();
    expect(store.statsFor(peerA).lossPercent).toBe(1);

    counters = { packetsReceived: 99_080, packetsLost: 1020 };
    await store.trackHealth.checkTrackHealth();
    expect(store.statsFor(peerA).lossPercent).toBe(20);

    counters = { packetsReceived: 99_180, packetsLost: 1020 };
    await store.trackHealth.checkTrackHealth();
    expect(store.statsFor(peerA).lossPercent).toBe(0);
  });
});

describe('the periodic stats record (2026-11-23)', () => {
  const statsEvents = (logger: FakeLogger, name: string) => logger.eventsNamed(name);

  it('logs one CarrierStats per present peer and one SignalsTraffic for the seat on the presence tick, per interval', async () => {
    const { store, bus, clock, logger } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.pingAgents();
    clock.advance(200);
    await bus.deliver(pongEchoingRtt(peerAKey, clock, 200));

    // The presence tick drives it; nothing before one interval has passed.
    clock.advance(PING_INTERVAL);
    expect(statsEvents(logger, 'CarrierStats')).toHaveLength(0);
    for (let t = 0; t < CARRIER_STATS_LOG_INTERVAL_MS; t += PING_INTERVAL) {
      store._knownAgents.set(knownFresh(clock, peerA));
      clock.advance(PING_INTERVAL);
    }
    const peer = statsEvents(logger, 'CarrierStats');
    expect(peer).toHaveLength(1);
    expect(peer[0].agent).toBe(peerA);
    expect(peer[0].detail).toMatch(/^carrier=(signals|none) rtt=\d+\+? /);
    expect(peer[0].detail).toMatch(/ \| bytes tx=\d+ rx=\d+$/);

    const seat = statsEvents(logger, 'SignalsTraffic');
    expect(seat).toHaveLength(1);
    expect(seat[0].agent).toBe(store.myPubKeyB64);
    // The ping we sent and the pong we received are in the seat's traffic.
    expect(seat[0].detail).toMatch(/^tx .*ping=\d+\/\d+/);
    expect(seat[0].detail).toMatch(/ \| rx .*pong=1\/\d+ \| cadence=full paused=0/);
    // The page's own timer lag (loop-lag.ts), armed by start().
    expect(seat[0].detail).toMatch(/ \| lag=\d+\/\d+\/\d+\/\d+/);
  });

  it('a WebRTC peer\'s record carries what we send them', async () => {
    const { store, clock, logger, transports } = makeStarted();
    const media = transports.media!;
    let bytes = 0;
    media.getStats = async () => ({
      raw: new Map([['a', { type: 'outbound-rtp', kind: 'audio', bytesSent: bytes }]]) as unknown as RTCStatsReport,
    });
    store._knownAgents.set(knownFresh(clock, peerA));
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    await store.trackHealth.checkTrackHealth();
    for (let t = 0; t <= CARRIER_STATS_LOG_INTERVAL_MS; t += PING_INTERVAL) {
      store._knownAgents.set(knownFresh(clock, peerA));
      clock.advance(PING_INTERVAL);
      bytes += 250_000;
      await store.trackHealth.checkTrackHealth();
    }
    const peer = statsEvents(logger, 'CarrierStats');
    expect(peer.length).toBeGreaterThanOrEqual(1);
    expect(peer[0].detail).toMatch(/^carrier=webrtc .* \| rtc kbps=1000 /);
    expect(peer[0].detail).not.toContain('arx');
  });
});

describe('the conductor\'s connections in the log (2026-12-07)', () => {
  // A peer's kitsune agent id is the 32 key bytes of its holo hash in
  // base64url: the 43 characters after `uhCAk`, bar the last one.
  const NODE = 'd3fa8aff34e47cf9b92f797b330c63820220e36242e525878acce8d04bb7d6e6';
  const infoFor = (peer: string) =>
    JSON.stringify({
      agentInfo: JSON.stringify({ agent: peer.slice(5, 47) + 'A', createdAt: '1', isTombstone: false, url: `https://relay-b.example/${NODE}` }),
      signature: 's',
    });
  const network = (calls: { n: number }) => ({
    stats: async () => {
      calls.n++;
      return {
        transport_stats: {
          peer_urls: ['https://relay-a.example/aaaa'],
          connections: [{ pub_key: NODE, send_message_count: 9, send_bytes: 5000, recv_message_count: 8, recv_bytes: 4000, opened_at_s: 1_796_667_349, is_direct: false }],
        },
      };
    },
    agentInfos: async () => [infoFor(peerA)],
  });
  const flush = () => new Promise<void>(r => setTimeout(r, 0));
  const links = (logger: FakeLogger) => logger.eventsNamed('NetworkLink');

  it('logs a present peer\'s link once the conductor answered, and the seat record counts the connections', async () => {
    const calls = { n: 0 };
    const { store, clock, logger } = makeStarted(fakes => { fakes.deps.network = network(calls); });
    store._knownAgents.set(knownFresh(clock, peerA));
    clock.advance(PING_INTERVAL); // the tick asks the conductor
    await flush();
    expect(calls.n).toBe(1);
    store._knownAgents.set(knownFresh(clock, peerA));
    clock.advance(PING_INTERVAL); // the next tick logs what it answered
    expect(links(logger)).toHaveLength(1);
    expect(links(logger)[0].agent).toBe(peerA);
    expect(links(logger)[0].detail).toMatch(/^direct=0 relay=relay-b\.example open=1796667349 tx=5000 rx=4000 age=\d+$/);
    for (let t = 0; t < CARRIER_STATS_LOG_INTERVAL_MS; t += PING_INTERVAL) {
      store._knownAgents.set(knownFresh(clock, peerA));
      clock.advance(PING_INTERVAL);
      await flush();
    }
    // An unchanged link is not logged again inside its interval.
    expect(links(logger)).toHaveLength(1);
    const seat = logger.eventsNamed('SignalsTraffic');
    expect(seat[0].detail).toMatch(/ \| net conns=1 direct=0 home=relay-a\.example age=\d+$/);
  });

  it('negative control: with no network source nothing is logged and the seat record has no net part', async () => {
    const { store, clock, logger } = makeStarted();
    for (let t = 0; t <= CARRIER_STATS_LOG_INTERVAL_MS; t += PING_INTERVAL) {
      store._knownAgents.set(knownFresh(clock, peerA));
      clock.advance(PING_INTERVAL);
      await flush();
    }
    expect(links(logger)).toEqual([]);
    expect(logger.eventsNamed('SignalsTraffic')[0].detail).not.toContain('net ');
  });

  it('after disconnect the conductor is not asked again', async () => {
    const calls = { n: 0 };
    const { store, clock } = makeStarted(fakes => { fakes.deps.network = network(calls); });
    clock.advance(PING_INTERVAL);
    await flush();
    const before = calls.n;
    await store.disconnect('test');
    clock.advance(60_000);
    await flush();
    expect(calls.n).toBe(before);
  });
});

describe('diagnostic requests that name a time range (2026-11-23)', () => {
  // In the past of the suite's clock (1,000,000): a responder cuts a
  // range that ends in the future.
  const range = { fromMs: 100_000, untilMs: 700_000 };

  it('a plain request still sends the empty payload every build understands', async () => {
    const { store, bus } = makeStarted();
    await store.requestDiagnosticLogs(peerA);
    expect(bus.sentOfType('DiagnosticRequest').map(m => m.payload)).toEqual(['']);
  });

  it('requesting a span sends the range now minus the span to now, padded, and retries carry the same range', async () => {
    const { store, bus, clock } = makeStarted();
    store.diagnosticsHub.noteConversationParticipant(peerA);
    const expected = padDiagnosticRange({ fromMs: clock.now() - 600_000, untilMs: clock.now() });
    await store.requestRoomLogs(600_000);
    clock.advance(8_000); // the first attempt times out
    const payloads = bus.sentOfType('DiagnosticRequest').map(m => m.payload);
    expect(payloads).toHaveLength(2);
    expect(payloads.map(p => parseDiagnosticRange(p!))).toEqual([expected, expected]);
  });

  it('a responder answers a range from its stored logs in that range, and says so', async () => {
    const { bus, logger } = makeStarted();
    logger.rangeLogs = {
      agentEvents: [{ agent: peerB, timestamp: 300_000, event: 'Connected' }],
      customLogs: [{ timestamp: 200_000, log: 'from the earlier call' }],
    };
    await bus.deliver(message(peerAKey, 'DiagnosticRequest', encodeDiagnosticRange(range)));
    expect(logger.rangeReads).toEqual([range]);
    const [response] = bus.sentOfType('DiagnosticResponse');
    expect(response.to).toEqual([peerA]);
    const snapshot = JSON.parse(response.payload!);
    expect(snapshot.range).toEqual(range);
    expect(snapshot.customLogs.map((l: { log: string }) => l.log)).toEqual(['from the earlier call']);
    expect(snapshot.agentEvents).toHaveLength(1);
  });

  it('a repeated request for the same range is answered without reading the store again (review I1)', async () => {
    const { bus, logger, clock } = makeStarted();
    logger.rangeLogs = { agentEvents: [], customLogs: [{ timestamp: 200_000, log: 'earlier' }] };
    for (let i = 0; i < 4; i++) {
      await bus.deliver(message(peerAKey, 'DiagnosticRequest', encodeDiagnosticRange(range)));
      clock.advance(1_000);
    }
    expect(logger.rangeReads).toHaveLength(1);
    expect(bus.sentOfType('DiagnosticResponse')).toHaveLength(4);
    clock.advance(120_000);
    await bus.deliver(message(peerAKey, 'DiagnosticRequest', encodeDiagnosticRange(range)));
    expect(logger.rangeReads).toHaveLength(2);
  });

  it('a second requester with another range gets that range, not a silent default (third review)', async () => {
    // The 10 s read limit of the second round answered it with the
    // default window and no notice; the export then carried the wrong span.
    const { bus, logger, clock } = makeStarted();
    await bus.deliver(message(peerAKey, 'DiagnosticRequest', encodeDiagnosticRange({ fromMs: 100_000, untilMs: 700_000 })));
    clock.advance(3_000);
    await bus.deliver(message(peerBKey, 'DiagnosticRequest', encodeDiagnosticRange({ fromMs: 200_000, untilMs: 700_000 })));
    expect(logger.rangeReads).toHaveLength(2);
    const responses = bus.sentOfType('DiagnosticResponse').map(m => JSON.parse(m.payload!));
    expect(responses.map(r => r.range?.fromMs)).toEqual([100_000, 200_000]);
  });

  it('a ranged request where everyone failed: the retry of a failed peer keeps the range (third review)', async () => {
    const { store, bus, clock } = makeStarted();
    store.diagnosticsHub.noteConversationParticipant(peerA);
    const spanRange = padDiagnosticRange({ fromMs: clock.now() - 600_000, untilMs: clock.now() });
    await store.requestRoomLogs(600_000);
    clock.advance(120_000); // every attempt timed out
    expect(Object.keys(get(store._failedDiagnosticRequests))).toEqual([peerA]);
    bus.sent.length = 0;
    await store.requestDiagnosticLogs(peerA);
    expect(bus.sentOfType('DiagnosticRequest')[0].payload).toBe(encodeDiagnosticRange(spanRange));
  });

  it('a per-peer request with nothing open does not reuse an old range (second review)', async () => {
    const { store, bus } = makeStarted();
    // A ranged request to everyone with nobody to ask leaves nothing open.
    await store.requestRoomLogs(600_000);
    expect(bus.sentOfType('DiagnosticRequest')).toHaveLength(0);
    await store.requestDiagnosticLogs(peerA);
    expect(bus.sentOfType('DiagnosticRequest').map(m => m.payload)).toEqual(['']);
  });

  it('a responder cuts a range a peer made too wide before it reads anything (review C1)', async () => {
    const { bus, logger, clock } = makeStarted();
    await bus.deliver(message(peerAKey, 'DiagnosticRequest', encodeDiagnosticRange({ fromMs: 0, untilMs: 1e15 })));
    const [read] = logger.rangeReads;
    expect(read.untilMs).toBeLessThanOrEqual(clock.now() + 60_000);
    expect(read.untilMs - read.fromMs).toBeLessThanOrEqual(6 * 3_600_000);
  });

  it('a per-peer retry while a ranged request is open keeps the range (review I4)', async () => {
    const { store, bus, clock } = makeStarted();
    store.diagnosticsHub.noteConversationParticipant(peerA); // so the request is really open
    const spanRange = padDiagnosticRange({ fromMs: clock.now() - 600_000, untilMs: clock.now() });
    await store.requestRoomLogs(600_000);
    bus.sent.length = 0;
    await store.requestDiagnosticLogs(peerA);
    expect(bus.sentOfType('DiagnosticRequest').map(m => m.payload)).toEqual([encodeDiagnosticRange(spanRange)]);
    expect((store.exportMergedLogsAll() as { range?: unknown }).range).toEqual(spanRange);
  });

  it('a responder answers a plain request from its default window: no range read, no range field', async () => {
    const { bus, logger } = makeStarted();
    await bus.deliver(message(peerAKey, 'DiagnosticRequest', ''));
    expect(logger.rangeReads).toEqual([]);
    expect(JSON.parse(bus.sentOfType('DiagnosticResponse')[0].payload!).range).toBeUndefined();
  });

  it('the merged export reads our own logs from the same range, names it, and a consumed export resets it', async () => {
    const { store, logger, clock } = makeStarted();
    store.diagnosticsHub.noteConversationParticipant(peerA);
    logger.rangeLogs = { agentEvents: [], customLogs: [{ timestamp: 200_000, log: 'ours, earlier' }] };
    const spanRange = padDiagnosticRange({ fromMs: clock.now() - 900_000, untilMs: clock.now() });
    await store.requestRoomLogs(900_000);
    const merged = store.exportMergedLogsAll() as { range?: unknown; entries: Array<{ detail: string }> };
    expect(merged.range).toEqual(spanRange);
    expect(merged.entries.map(e => e.detail)).toContain('ours, earlier');
    expect(logger.rangeReads).toEqual([spanRange]);

    store.clearReceivedDiagnostics();
    expect((store.exportMergedLogsAll() as { range?: unknown }).range).toBeUndefined();
  });
});

describe('a join with WebRTC already off announces it (field run 2026-11-30)', () => {
  // The kill switch survives in local storage across sessions, but the
  // join activated the conversation module with the default payload
  // (`webrtcDisabled: false`); only the toggle wrote the true value. The
  // peer then sent an InitRequest every retry interval for the whole call
  // and this side dropped each one without a log line.
  const myConversation = (store: StreamsStore) =>
    parseConversationPayload(get(store._myModuleStates)['conversation']);

  it('activateModule("conversation") with no payload carries the stored kill switch', async () => {
    const { store } = makeStarted(f => {
      f.local.setItem('disableAllWebrtc', 'true');
    });
    await store.activateModule('conversation');
    expect(myConversation(store)?.webrtcDisabled).toBe(true);
  });

  it('the first payload sync of a session carries it too', async () => {
    const { store } = makeStarted(f => {
      f.local.setItem('disableAllWebrtc', 'true');
    });
    await store._syncConversationPayload({ micMuted: false });
    const payload = myConversation(store);
    expect(payload?.webrtcDisabled).toBe(true);
    expect(payload?.micMuted).toBe(false);
  });

  it('negative control: with the switch not stored, the join announces WebRTC on', async () => {
    const { store } = makeStarted();
    await store.activateModule('conversation');
    expect(myConversation(store)?.webrtcDisabled).toBe(false);
  });
});

describe('the media preference', () => {
  const myConversation = (store: StreamsStore) =>
    parseConversationPayload(get(store._myModuleStates)['conversation']);

  it('a store whose storage holds live-first announces it in its first payload', async () => {
    const { store } = makeStarted(f => {
      f.local.setItem('mediaPreference', 'live-first');
    });
    await store.activateModule('conversation');
    expect(myConversation(store)?.mediaPreference).toBe('live-first');
    expect(store.mediaPreference).toBe('live-first');
  });

  it('a default store announces webrtc-first (negative control)', async () => {
    const { store } = makeStarted();
    await store.activateModule('conversation');
    expect(myConversation(store)?.mediaPreference).toBe('webrtc-first');
  });

  it('setMediaPreference sends a ModuleState holding it and stores the key', async () => {
    const { store, clock, bus, local } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    await store.setMediaPreference('live-first');
    expect(store.mediaPreference).toBe('live-first');
    expect(local.getItem('mediaPreference')).toBe('live-first');
    const sent = bus.sentOfType('ModuleState');
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0].payload!);
    expect(body.moduleId).toBe('conversation');
    expect(JSON.parse(body.payload).mediaPreference).toBe('live-first');
  });
});

/**
 * The signals-media host seam (adoption round, 2026-12-02). The carriers
 * live in `@lightningrodlabs/signals-media`; what is Presence's is the
 * host record built from the store (`room/modules/signals-media-host.ts`,
 * `voice.ts`, `video-filmstrip.ts`) and the four module registrations.
 * The package's own suites cover the carriers against a fake host; these
 * tests cover the mapping onto the real store.
 */
describe('the signals-media host seam', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const sentModules = (bus: Started['bus']) =>
    bus
      .sentOfType('ModuleData')
      .map(m => ({ to: m.to, ...(JSON.parse(m.payload!) as { moduleId: string; chunk: string }) }));

  it('each message kind goes out as its own module id, to the targets given', async () => {
    const { store, bus } = makeStarted();
    const host = voiceHostFor(store);
    const before = sentModules(bus).length;
    await host.send('voice', 'a', new Set([peerA]));
    await host.send('voice-ack', 'b', new Set([peerB]));
    await host.send('filmstrip', 'c', new Set([peerA, peerB]));
    await host.send('filmstrip-feedback', 'd', new Set([peerA]));
    expect(sentModules(bus).slice(before)).toEqual([
      { to: [peerA], moduleId: 'voice', chunk: 'a' },
      { to: [peerB], moduleId: 'voice-rx', chunk: 'b' },
      { to: [peerA, peerB], moduleId: 'video-filmstrip', chunk: 'c' },
      { to: [peerA], moduleId: 'video-filmstrip-rx', chunk: 'd' },
    ]);
    // The ids are wire surface: 0.17.2 sends and routes exactly these.
    expect(MODULE_ID_BY_KIND).toEqual({
      voice: 'voice',
      'voice-ack': 'voice-rx',
      filmstrip: 'video-filmstrip',
      'filmstrip-feedback': 'video-filmstrip-rx',
    });
  });

  it('received module data reaches the matching carrier entry point', async () => {
    const { bus } = makeStarted();
    const calls: string[] = [];
    vi.spyOn(voiceController, 'receiveFrame').mockImplementation(((p: string, c: string) => { calls.push(`voice.receiveFrame ${p === peerA} ${c}`); }) as never);
    vi.spyOn(voiceController, 'receiveAck').mockImplementation(((p: string, c: string) => { calls.push(`voice.receiveAck ${p === peerA} ${c}`); }) as never);
    vi.spyOn(filmstripController, 'receiveFrame').mockImplementation(((p: string, c: string) => { calls.push(`filmstrip.receiveFrame ${p === peerA} ${c}`); }) as never);
    vi.spyOn(filmstripController, 'receiveFeedback').mockImplementation(((p: string, c: string) => { calls.push(`filmstrip.receiveFeedback ${p === peerA} ${c}`); }) as never);
    const data = (moduleId: string, chunk: string) =>
      message(peerAKey, 'ModuleData', JSON.stringify({ moduleId, chunk }));
    await bus.deliver(data('voice', '1'));
    await bus.deliver(data('voice-rx', '2'));
    await bus.deliver(data('video-filmstrip', '3'));
    await bus.deliver(data('video-filmstrip-rx', '4'));
    expect(calls).toEqual([
      'voice.receiveFrame true 1',
      'voice.receiveAck true 2',
      'filmstrip.receiveFrame true 3',
      'filmstrip.receiveFeedback true 4',
    ]);
  });

  it('the host reads the store authorities: targets, cadence, batching, the clock, the log, and how long ago a peer was heard', async () => {
    const started = makeStarted();
    const { store, clock, bus, logger } = started;
    const host = voiceHostFor(store);
    expect(host.targets()).toBe(get(store._signalsTargets));
    store._knownAgents.set(knownFresh(clock, peerA));
    expect([...host.targets()]).toEqual([peerA]);
    expect(host.cadence()).toBe(store.signalsCadence().mode);
    expect(host.batchEligible()).toBe(store.voiceBatchEligible());
    expect(host.clock.now()).toBe(clock.now());
    // Timers run on the injected clock: a carrier timer is disarmed with
    // the store's, and counted by the disconnect-symmetry test.
    const pending = clock.pendingTimerCount;
    const id = host.clock.setTimeout!(() => {}, 1000);
    expect(clock.pendingTimerCount).toBe(pending + 1);
    host.clock.clearTimeout!(id);
    expect(clock.pendingTimerCount).toBe(pending);
    expect(host.heardFromAgoMs!(peerA)).toBeNull();
    await bus.deliver(message(peerAKey, 'PingUi', ''));
    clock.advance(250);
    expect(host.heardFromAgoMs!(peerA)).toBe(250);
    const log = vi.spyOn(logger.asPresenceLogger(), 'logCustomMessage');
    host.log('VoiceSendWindow test line');
    expect(log).toHaveBeenCalledWith('VoiceSendWindow test line');
    // One send-timing record for both carriers, so the filmstrip rate
    // policy sees voice sends.
    expect(host.sendTimings!()).toBe(filmstripHostFor(store).sendTimings!());
  });

  it('videoExpected: a present peer whose camera is on and who has no connected WebRTC link', () => {
    // Rate-ceiling spec D7: the carrier keeps the last frame up while this
    // is true. The three false cases are what clears a held frame.
    const { store, clock } = makeStarted();
    const conversation = (peer: string, cameraOn: boolean | undefined) =>
      store._peerModuleStates.update(s => ({
        ...s,
        [peer]: {
          conversation: {
            moduleId: 'conversation',
            active: true,
            payload: JSON.stringify({ micMuted: false, ...(cameraOn === undefined ? {} : { cameraOn }) }),
            updatedAt: clock.now(),
          },
        },
      }));
    const host = filmstripHostFor(store);
    store._knownAgents.set(knownFresh(clock, peerA));
    conversation(peerA, true);
    expect(host.videoExpected!(peerA)).toBe(true);
    expect(store.filmstripVideoExpected(peerA)).toBe(true);
    // The camera is off, or the payload does not say.
    conversation(peerA, false);
    expect(host.videoExpected!(peerA)).toBe(false);
    conversation(peerA, undefined);
    expect(host.videoExpected!(peerA)).toBe(false);
    conversation(peerA, true);
    // A connected WebRTC slot: video comes over WebRTC.
    store._openConnections.update(c => {
      c[peerA] = { connectionId: 'c1', connected: false, video: false, audio: true } as never;
      return c;
    });
    expect(host.videoExpected!(peerA)).toBe(true);
    store._openConnections.update(c => {
      c[peerA] = { connectionId: 'c1', connected: true, video: false, audio: true } as never;
      return c;
    });
    expect(host.videoExpected!(peerA)).toBe(false);
    store._openConnections.set({});
    expect(host.videoExpected!(peerA)).toBe(true);
    // Outside the present set.
    conversation(peerB, true);
    expect(host.videoExpected!(peerB)).toBe(false);
  });

  it('peerTileFor reads the age of the frame the carrier holds', () => {
    const { store, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    const age = vi.spyOn(filmstripController, 'shownFrameAgeMs').mockReturnValue(null);
    expect(store.peerTileFor(peerA).background).toBe('avatar');
    age.mockReturnValue(12_000);
    const tile = store.peerTileFor(peerA);
    expect(age).toHaveBeenCalledWith(peerA);
    expect(tile.background).toBe('filmstrip');
    // The age itself reaches the policy: with a muted peer (no audio
    // line ahead of the video arms) a frame of 12 s is held and dimmed,
    // and one of 5 s is not.
    store._peerModuleStates.update(s => ({
      ...s,
      [peerA]: {
        conversation: {
          moduleId: 'conversation',
          active: true,
          payload: JSON.stringify({ micMuted: true, cameraOn: true }),
          updatedAt: clock.now(),
        },
      },
    }));
    expect(store.peerTileFor(peerA)).toMatchObject({ background: 'filmstrip', videoHeld: true, reason: 'video-held' });
    age.mockReturnValue(5000);
    expect(store.peerTileFor(peerA)).toMatchObject({ background: 'filmstrip', videoHeld: false });
  });

  it('a voice send through the bound carrier lands in the shared send timings', async () => {
    // The filmstrip rate policy steps video down when voice sends slow
    // (`FILMSTRIP_VOICE_SLOW_MS`) and sizes clips by whether voice is
    // being sent; both read these samples.
    const { store, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA));
    signalsSendTimings.drain();
    (voiceController as unknown as { handleEncodedPacket(p: unknown): void }).handleEncodedPacket({
      type: 'key',
      timestampUs: 0,
      data: new Uint8Array(2),
    });
    // The sample is recorded when the send settles.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const drained = signalsSendTimings.drain();
    expect(drained.voice).toHaveLength(1);
    expect(drained.voice[0].bytes).toBeGreaterThan(0);
    expect(drained.filmstrip).toEqual([]);
  });

  it('voice takes the microphone OUTPUT and opens no device; the camera is acquired as the filmstrip consumer', async () => {
    const { store } = makeStarted();
    const micAcquire = vi.spyOn(store.micSource, 'acquire').mockResolvedValue(null);
    const onTrackChanged = () => {};
    expect(await voiceHostFor(store).acquireMic(onTrackChanged)).toBeNull();
    expect(micAcquire).toHaveBeenCalledWith({ id: 'voice', outputOnly: true, onTrackChanged });
    const camAcquire = vi.spyOn(store.cameraSource, 'acquire').mockResolvedValue(null);
    expect(await filmstripHostFor(store).acquireCamera(onTrackChanged)).toBeNull();
    expect(camAcquire).toHaveBeenCalledWith({ id: 'video-filmstrip', onTrackChanged });
  });

  it('a suspended AudioContext is resumed when the carrier asks for it: capture runs on it', () => {
    const { store } = makeStarted();
    const resume = vi.fn(async () => {});
    const ctx = { state: 'suspended', resume } as unknown as AudioContext;
    const ensure = vi.spyOn(store.micSource, 'ensureAudioContext').mockReturnValue(ctx);
    expect(voiceHostFor(store).audioContext()).toBe(ctx);
    expect(resume).toHaveBeenCalledTimes(1);
    // Negative control: a running context is left alone.
    ensure.mockReturnValue({ state: 'running', resume } as unknown as AudioContext);
    voiceHostFor(store).audioContext();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("statsFor joins the pong RTT with the voice carrier's jitter and loss", async () => {
    const { store } = makeStarted();
    const triple = () => {
      const { rttMs, jitterMs, lossPercent } = store.statsFor(peerA);
      return { rttMs, jitterMs, lossPercent };
    };
    expect(store.statsFor(peerA).carrier).toBe('signals');
    expect(triple()).toEqual({ rttMs: null, jitterMs: null, lossPercent: null });
    voiceController.voiceRxStats.set(peerA, { jitterMs: 12.5, lossPercent: 3 });
    expect(triple()).toEqual({ rttMs: null, jitterMs: 12.5, lossPercent: 3 });
    store.signalsStats.set(peerA, { rttMs: 140, jitterMs: null, lossPercent: null });
    expect(triple()).toEqual({ rttMs: 140, jitterMs: 12.5, lossPercent: 3 });
    voiceController.voiceRxStats.delete(peerA);
    expect(triple()).toEqual({ rttMs: 140, jitterMs: null, lossPercent: null });
  });
});

describe('relay detection (2026-12-03 field log: one side never saw its own TURN link)', () => {
  const statsWith = (reports: Record<string, unknown>[]) => ({
    raw: new Map(reports.map((r, i) => [String(r.id ?? i), r])) as unknown as RTCStatsReport,
  });
  const relayedPair = (state: string) => [
    { id: 'L', type: 'local-candidate', candidateType: 'relay' },
    { id: 'R', type: 'remote-candidate', candidateType: 'srflx' },
    { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', state },
    { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
  ];

  it('every health poll reads the selected pair, and the answer is broadcast in the pair snapshot', async () => {
    const { store, transports, logger } = makeStarted();
    const media = transports.media!;
    let reports: Record<string, unknown>[] = [];
    media.getStats = async () => statsWith(reports);
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');

    // No selected pair yet: unknown, nothing written.
    await store.trackHealth.checkTrackHealth();
    expect(get(store._openConnections)[peerA].relayed).toBeUndefined();

    // The selected pair shows in-progress (Chromium consent check): still read.
    reports = relayedPair('in-progress');
    await store.trackHealth.checkTrackHealth();
    expect(get(store._openConnections)[peerA].relayed).toBe(true);
    expect(get(store._openConnections)[peerA].relayLocal).toBe(true);
    // Our end is the relay, and the only local candidate is a relay: forced.
    expect(store.peerLinkFor(peerA)).toMatchObject({
      relayed: true,
      relayOwnEnd: true,
      forcedTurn: true,
    });
    expect(logger.customMessages.filter(m => m.includes("relayed via TURN"))).toHaveLength(1);

    // Unknown again keeps the answer; a later poll that says no clears it.
    reports = [];
    await store.trackHealth.checkTrackHealth();
    expect(get(store._openConnections)[peerA].relayed).toBe(true);
    reports = relayedPair('succeeded').map(r =>
      r.id === 'L' ? { ...r, candidateType: 'srflx' } : r,
    );
    await store.trackHealth.checkTrackHealth();
    expect(get(store._openConnections)[peerA].relayed).toBe(false);
    expect(store.peerLinkFor(peerA).relayed).toBeUndefined();
  });

  it('forced comes from the link (relay-only local candidates), not from the current setting', async () => {
    const { store, transports, local } = makeStarted();
    const media = transports.media!;
    let reports = relayedPair('succeeded');
    media.getStats = async () => statsWith(reports);
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    await store.trackHealth.checkTrackHealth();
    expect(store.peerLinkFor(peerA).forcedTurn).toBe(true);
    // Turning the switch off mid-call does not relabel the built link.
    local.setItem('iceTransportPolicy', 'all');
    expect(store.peerLinkFor(peerA).forcedTurn).toBe(true);
    // A link that also gathered a host candidate relayed because it had to.
    reports = [...relayedPair('succeeded'), { id: 'H', type: 'local-candidate', candidateType: 'host' }];
    await store.trackHealth.checkTrackHealth();
    expect(store.peerLinkFor(peerA).forcedTurn).toBe(false);
  });

  it('an unchanged answer is not logged again', async () => {
    const { store, transports, logger } = makeStarted();
    const media = transports.media!;
    media.getStats = async () => statsWith(relayedPair('succeeded'));
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    for (let i = 0; i < 3; i += 1) await store.trackHealth.checkTrackHealth();
    expect(logger.customMessages.filter(m => m.includes('relayed via TURN'))).toHaveLength(1);
  });

  it('stats read before the slot was replaced do not land on the new connection', async () => {
    const { store, transports } = makeStarted();
    const media = transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    media.getStats = async () => {
      // The FSM replaces the connection while getStats is in flight.
      media.emitPhase(peerA, 'conn-2', 'signaling');
      media.emitPhase(peerA, 'conn-2', 'connected', 'connecting');
      return statsWith(relayedPair('succeeded'));
    };
    await store.trackHealth.checkTrackHealth();
    const slot = get(store._openConnections)[peerA];
    expect(slot.connectionId).toBe('conn-2');
    expect(slot.relayed).toBeUndefined();
  });

  it('a relay seen only at the far end reports our own end as direct', async () => {
    const { store, transports } = makeStarted();
    const media = transports.media!;
    media.getStats = async () =>
      statsWith(
        relayedPair('succeeded').map(r =>
          r.id === 'L' ? { ...r, candidateType: 'srflx' } : r.id === 'R' ? { ...r, candidateType: 'relay' } : r,
        ),
      );
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    await store.trackHealth.checkTrackHealth();
    expect(store.peerLinkFor(peerA)).toMatchObject({ relayed: true, relayOwnEnd: false });
  });
});

describe('profile exchange', () => {
  type Seat = FakeDeps & { store: StreamsStore; key: AgentPubKey; b64: string; cache: PeerProfiles; own: { p: PeerProfileV1 | undefined }; cursor: number };

  function makeSeat(clock: ManualClock, key: AgentPubKey, own: PeerProfileV1 | undefined, withExchange = true): Seat {
    const fakes = makeFakeDeps({ clock, myPubKey: key });
    const b64 = encodeHashToBase64(key);
    const cache = new PeerProfiles(fakes.local, b64);
    const ownRef = { p: own };
    if (withExchange) {
      fakes.deps.ownProfile = () => ownRef.p;
      fakes.deps.peerProfiles = cache;
    }
    const store = new StreamsStore(fakes.deps, new FakeLogger().asPresenceLogger());
    store.start();
    live.push(store);
    return { ...fakes, store, key, b64, cache, own: ownRef, cursor: 0 };
  }

  /** Carry every message one seat sent to the other, both ways, until
   *  nothing new is sent. */
  async function pump(x: Seat, y: Seat): Promise<void> {
    for (let rounds = 0; rounds < 20; rounds++) {
      let moved = 0;
      for (const [from, to] of [[x, y], [y, x]] as const) {
        const fresh = from.bus.sent.slice(from.cursor);
        from.cursor = from.bus.sent.length;
        for (const m of fresh) {
          if (!m.to.includes(to.b64)) continue;
          moved++;
          await to.bus.deliver(message(from.key, m.msgType, m.payload ?? ''));
        }
      }
      await Promise.resolve();
      if (moved === 0) return;
    }
    throw new Error('pump did not settle');
  }

  const profileData = (seat: Seat, since = 0) =>
    seat.bus.sent
      .slice(since)
      .filter(m => m.msgType === 'ModuleData' && JSON.parse(m.payload!).moduleId === PROFILE_MODULE_ID);

  function pongData(seat: Seat) {
    const pongs = seat.bus.sentOfType('PongUi');
    return JSON.parse(pongs[pongs.length - 1].payload!).data as Record<string, unknown>;
  }

  it('a pong built by the store carries profileHash = profileHash(ownProfile()) and no other profile field, at both build sites', async () => {
    const clock = new ManualClock(1_000_000);
    const own = { nickname: 'Ana', avatar: 'data:image/jpeg;base64,AA' };
    const seat = makeSeat(clock, myPubKey, own);
    seat.store._knownAgents.set(knownFresh(clock, peerA));
    await seat.bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: clock.now() })));
    const fromPing = pongData(seat);
    expect(fromPing.profileHash).toBe(profileHash(own));
    expect(Object.keys(fromPing).filter(k => /profile|nickname|avatar/i.test(k))).toEqual(['profileHash']);

    await (seat.store as unknown as { _sendImmediatePongToAll(): Promise<void> })._sendImmediatePongToAll();
    const immediate = pongData(seat);
    expect(immediate.profileHash).toBe(profileHash(own));
    expect(Object.keys(immediate).filter(k => /profile|nickname|avatar/i.test(k))).toEqual(['profileHash']);
  });

  it('two stores: after one ping round each holds the other\'s profile, and a later round sends no profile module data', async () => {
    const clock = new ManualClock(1_000_000);
    const ana = makeSeat(clock, myPubKey, { nickname: 'Ana' });
    const bo = makeSeat(clock, peerAKey, { nickname: 'Bo', avatar: 'data:image/png;base64,B' });
    ana.store._knownAgents.set(knownFresh(clock, bo.b64));
    bo.store._knownAgents.set(knownFresh(clock, ana.b64));

    await ana.store.pingAgents();
    await bo.store.pingAgents();
    await pump(ana, bo);
    expect(ana.cache.get(bo.b64)).toEqual({ profile: { nickname: 'Bo', avatar: 'data:image/png;base64,B' }, hash: profileHash({ nickname: 'Bo', avatar: 'data:image/png;base64,B' }) });
    expect(bo.cache.get(ana.b64)).toEqual({ profile: { nickname: 'Ana' }, hash: profileHash({ nickname: 'Ana' }) });

    const anaMark = ana.bus.sent.length;
    const boMark = bo.bus.sent.length;
    clock.advance(PING_INTERVAL);
    await ana.store.pingAgents();
    await bo.store.pingAgents();
    await pump(ana, bo);
    // Negative control: the round did carry pongs both ways.
    expect(ana.bus.sent.slice(anaMark).some(m => m.msgType === 'PongUi')).toBe(true);
    expect(bo.bus.sent.slice(boMark).some(m => m.msgType === 'PongUi')).toBe(true);
    expect(profileData(ana, anaMark)).toEqual([]);
    expect(profileData(bo, boMark)).toEqual([]);
  });

  it('a changed own profile changes the next pong\'s hash and the peer fetches it again', async () => {
    const clock = new ManualClock(1_000_000);
    const ana = makeSeat(clock, myPubKey, { nickname: 'Ana' });
    const bo = makeSeat(clock, peerAKey, { nickname: 'Bo' });
    ana.store._knownAgents.set(knownFresh(clock, bo.b64));
    bo.store._knownAgents.set(knownFresh(clock, ana.b64));
    await bo.store.pingAgents();
    await pump(ana, bo);
    const firstHash = bo.cache.get(ana.b64)?.hash;
    expect(firstHash).toBe(profileHash({ nickname: 'Ana' }));

    ana.own.p = { nickname: 'Ana Renamed' };
    clock.advance(PING_INTERVAL);
    await bo.store.pingAgents();
    await pump(ana, bo);
    expect(pongData(ana).profileHash).toBe(profileHash({ nickname: 'Ana Renamed' }));
    expect(bo.cache.get(ana.b64)).toEqual({ profile: { nickname: 'Ana Renamed' }, hash: profileHash({ nickname: 'Ana Renamed' }) });
  });

  it('with no ownProfile dep, the pong has no profileHash key and an ask gets no answer', async () => {
    const clock = new ManualClock(1_000_000);
    const seat = makeSeat(clock, myPubKey, undefined, false);
    seat.store._knownAgents.set(knownFresh(clock, peerA));
    await seat.bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: clock.now() })));
    expect('profileHash' in pongData(seat)).toBe(false);
    await seat.bus.deliver(
      message(peerAKey, 'ModuleData', JSON.stringify({ moduleId: PROFILE_MODULE_ID, chunk: JSON.stringify({ t: 'ask' }) })),
    );
    expect(profileData(seat)).toEqual([]);
  });

  it('with ownProfile but no peerProfiles dep, the store builds no exchange', async () => {
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock, myPubKey });
    fakes.deps.ownProfile = () => ({ nickname: 'Ana' });
    const store = new StreamsStore(fakes.deps, new FakeLogger().asPresenceLogger());
    store.start();
    live.push(store);
    store._knownAgents.set(knownFresh(clock, peerA));
    await fakes.bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: clock.now() })));
    const pongs = fakes.bus.sentOfType('PongUi');
    expect('profileHash' in JSON.parse(pongs[pongs.length - 1].payload!).data).toBe(false);
  });

  it('an ask is answered with the own profile; the answer goes to the asker only', async () => {
    const clock = new ManualClock(1_000_000);
    const seat = makeSeat(clock, myPubKey, { nickname: 'Ana' });
    seat.store._knownAgents.set(knownFresh(clock, peerA, peerB));
    await seat.bus.deliver(
      message(peerAKey, 'ModuleData', JSON.stringify({ moduleId: PROFILE_MODULE_ID, chunk: JSON.stringify({ t: 'ask' }) })),
    );
    const sent = profileData(seat);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([peerA]);
    expect(JSON.parse(JSON.parse(sent[0].payload!).chunk)).toEqual({ t: 'profile', h: profileHash({ nickname: 'Ana' }), profile: { nickname: 'Ana' } });
  });

  it('a profile hook that throws synchronously skips neither the roster merge nor the module sweep', async () => {
    const clock = new ManualClock(1_000_000);
    const seat = makeSeat(clock, myPubKey, { nickname: 'Ana' });
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exchange = seat.store.profileExchange!;
    const hookCalls: unknown[] = [];
    exchange.onPong = (peer, hash) => {
      hookCalls.push([peer, hash]);
      throw new Error('hook threw');
    };
    clock.advance(500);
    const envelope = { moduleId: 'raise-hand', active: true, payload: '{}', updatedAt: clock.now() };
    await seat.bus.deliver(
      message(peerAKey, 'PongUi', JSON.stringify({
        formatVersion: 1,
        data: {
          connectionStatuses: {},
          pingT0: clock.now() - 20,
          moduleStates: { 'raise-hand': envelope },
          moduleStatesAt: clock.now(),
          profileHash: 42,
        },
      })),
    );
    // The hook ran and threw…
    expect(hookCalls).toEqual([[peerA, 42]]);
    // …and the roster merge applied…
    expect(get(seat.store._knownAgents)[peerA]).toMatchObject({ pubkey: peerA, lastSeen: clock.now() });
    expect(get(seat.store._othersConnectionStatuses)[peerA]?.lastUpdated).toBe(clock.now());
    // …and so did the module sweep that runs after it.
    expect(get(seat.store._peerModuleStates)[peerA]?.['raise-hand']).toMatchObject({ active: true });
    expect(warns.mock.calls.some(c => String(c[0]).startsWith('Profile hook failed'))).toBe(true);
    warns.mockRestore();
  });

  it('a leave keeps the profile rate stamps: N rounds of LeaveUi, ask, profile from one peer with no clock advance give one answer and one store write', async () => {
    const clock = new ManualClock(1_000_000);
    const seat = makeSeat(clock, myPubKey, { nickname: 'Ana' });
    seat.store._knownAgents.set(knownFresh(clock, peerA));
    const writes = vi.spyOn(seat.local, 'setItem');
    const chunk = (c: unknown) =>
      seat.bus.deliver(message(peerAKey, 'ModuleData', JSON.stringify({ moduleId: PROFILE_MODULE_ID, chunk: JSON.stringify(c) })));
    for (let i = 0; i < 50; i++) {
      await seat.bus.deliver(message(peerAKey, 'LeaveUi', ''));
      await chunk({ t: 'ask' });
      const profile = { nickname: `Bo ${i}` };
      await chunk({ t: 'profile', h: profileHash(profile), profile });
    }
    expect(profileData(seat)).toHaveLength(1);
    expect(writes.mock.calls.filter(([k]) => k === 'presencePeerProfiles')).toHaveLength(1);
    // Negative control: the first round was answered and stored.
    expect(seat.cache.get(peerA)?.profile).toEqual({ nickname: 'Bo 0' });
  });
});

describe('screen share area (the crop seam, spec "Design")', () => {
  /** Same shapes as the track-ended block above: a fake track whose
   *  `stop()` fires `onended`, and a stream over a fixed track list. */
  class FakeScreenTrack {
    readyState: 'live' | 'ended' = 'live';

    onended: (() => void) | null = null;

    stopped = false;

    stop(): void {
      this.stopped = true;
      if (this.readyState === 'ended') return;
      this.readyState = 'ended';
      this.onended?.();
    }
  }

  class FakeScreenStream {
    constructor(private tracks: FakeScreenTrack[]) {}

    getTracks(): FakeScreenTrack[] {
      return this.tracks;
    }

    getVideoTracks(): FakeScreenTrack[] {
      return this.tracks;
    }

    getAudioTracks(): FakeScreenTrack[] {
      return [];
    }
  }

  interface FakeFrame extends CropFrame {
    cropped?: PixelRect;
  }

  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  /** Fake crop deps (the cropper suite's shapes): frames are pushed into
   *  the processor by hand and collected from the generator's writable. */
  function fakeCrop() {
    let push!: (f: FakeFrame) => void;
    const readable = new ReadableStream<CropFrame>({
      start(c) {
        push = f => c.enqueue(f);
      },
    });
    const written: FakeFrame[] = [];
    const writable = new WritableStream<CropFrame>({
      write(f) {
        written.push(f as FakeFrame);
      },
    });
    const genTrack = new FakeScreenTrack();
    const cropStream = new FakeScreenStream([genTrack]);
    const deps: ScreenCropDeps = {
      createProcessor: () => ({ readable }),
      createGenerator: () => ({
        track: genTrack as unknown as MediaStreamTrack,
        writable,
      }),
      cropFrame: (_f, rect) => ({ visibleRect: rect, cropped: rect, close() {} }) as FakeFrame,
      createStream: () => cropStream as unknown as MediaStream,
    };
    return { deps, push: (f: FakeFrame) => push(f), written, genTrack, cropStream };
  }

  const AREA: ShareArea = { x: 0, y: 0, width: 0.5, height: 0.5 };

  /** Start a store whose host returns `raw` and `area` from its picker,
   *  with `crop` as the crop seam (none when omitted). */
  function sharing(raw: FakeScreenTrack, area: ShareArea | null, crop?: ScreenCropDeps) {
    return makeStarted(f => {
      f.deps.acquireScreen = async () => ({
        stream: new FakeScreenStream([raw]) as unknown as MediaStream,
        area,
      });
      if (crop) f.deps.screenCrop = crop;
    });
  }

  it('a whole-screen share sends the raw capture even with screenCrop', async () => {
    const raw = new FakeScreenTrack();
    const crop = fakeCrop();
    const { store, transports } = sharing(raw, null, crop.deps);
    await store.screenShareOn();
    expect((store.screenShareStream as any).getVideoTracks()).toEqual([raw]);
    expect(transports['screen-share-out']!.addTrackCalls).toEqual([raw]);
  });

  it('a share of an area sends the cropper\'s stream, cropped from the first frame', async () => {
    const raw = new FakeScreenTrack();
    const crop = fakeCrop();
    const { store, transports } = sharing(raw, AREA, crop.deps);
    await store.screenShareOn();
    expect(store.screenShareStream).toBe(crop.cropStream);
    expect(transports['screen-share-out']!.addTrackCalls).toEqual([crop.genTrack]);
    crop.push({ visibleRect: { x: 0, y: 0, width: 1000, height: 500 }, close() {} });
    await flush();
    expect(crop.written).toHaveLength(1);
    expect(crop.written[0].cropped).toEqual({ x: 0, y: 0, width: 500, height: 250 });
    expect(get(store._myModuleStates)['screen-share']?.active).toBe(true);
  });

  it('a share of an area without screenCrop is refused, never sent whole', async () => {
    const raw = new FakeScreenTrack();
    const { store, transports, events, logger } = sharing(raw, AREA);
    await store.screenShareOn();
    expect(transports['screen-share-out']!.addTrackCalls).toEqual([]);
    expect(store.screenShareStream).toBeFalsy();
    expect(raw.stopped).toBe(true);
    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(events.some(e => e.type === 'error')).toBe(true);
    expect(events.some(e => e.type === 'my-screen-share-on')).toBe(false);
    expect(logger.customMessages).toContain('Screen share crop unavailable: no crop seam');
  });

  it('a share of an area whose cropper cannot be built is refused and logged', async () => {
    const raw = new FakeScreenTrack();
    const crop = fakeCrop();
    crop.deps.createProcessor = () => {
      throw new Error('no processor');
    };
    const { store, transports, logger } = sharing(raw, AREA, crop.deps);
    await store.screenShareOn();
    expect(transports['screen-share-out']!.addTrackCalls).toEqual([]);
    expect(raw.stopped).toBe(true);
    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(logger.customMessages.some(m => m.includes('no processor'))).toBe(true);
  });

  it('a frame that cannot be cropped is logged as a crop failure', async () => {
    const raw = new FakeScreenTrack();
    const crop = fakeCrop();
    const { store, logger } = sharing(raw, AREA, crop.deps);
    await store.screenShareOn();
    crop.push({ visibleRect: null, close() {} });
    await flush();
    expect(crop.written).toHaveLength(0);
    expect(logger.customMessages).toContain('Screen share crop failed: no-visible-rect');
  });

  it('raw track ended tears down a cropped share', async () => {
    const raw = new FakeScreenTrack();
    const crop = fakeCrop();
    const { store, events } = sharing(raw, AREA, crop.deps);
    await store.screenShareOn();
    expect(get(store._myModuleStates)['screen-share']?.active).toBe(true);
    expect(get(store.localIntent).screenShare.wanted).toBe(true);

    raw.stop(); // the platform ends the capture
    await flush();
    await flush();

    expect(get(store._myModuleStates)['screen-share']).toBeUndefined();
    expect(get(store.localIntent).screenShare.wanted).toBe(false);
    expect(events.some(e => e.type === 'my-screen-share-off')).toBe(true);
    expect(crop.genTrack.stopped).toBe(true);
  });

  it('stopScreenShare stops the cropper', async () => {
    const raw = new FakeScreenTrack();
    const crop = fakeCrop();
    const { store, events } = sharing(raw, AREA, crop.deps);
    await store.screenShareOn();
    await store.stopScreenShare();
    expect(raw.stopped).toBe(true);
    expect(crop.genTrack.stopped).toBe(true);
    // The raw track's onended was cleared before stop: one teardown, not two.
    expect(events.filter(e => e.type === 'my-screen-share-off')).toHaveLength(1);
  });
});

describe('a stalled conductor send (2026-12-09 five-seat call)', () => {
  /** Lets every promise continuation that is already runnable run. */
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));

  /** A connected media slot to peerA whose getStats the test scripts. */
  function withConnectedLink() {
    const started = makeStarted();
    const media = started.transports.media!;
    media.emitPhase(peerA, 'conn-1', 'signaling');
    media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    started.store._knownAgents.set(knownFresh(started.clock, peerA));
    return { ...started, media };
  }

  it('a ping send the conductor holds stops neither the next ping nor the stats poll', async () => {
    const { store, bus, media } = withConnectedLink();
    let polls = 0;
    media.getStats = async () => {
      polls += 1;
      return null;
    };
    const hold = bus.holdSendsOfType('PingUi');

    // Three interval ticks while every ping send is still open. Each
    // cycle completes, so none is left to run its stats poll later,
    // back to back with the others (the field defect).
    await store.pingAgents();
    await store.pingAgents();
    await store.pingAgents();
    expect(bus.sentOfType('PingUi')).toHaveLength(3);
    expect(polls).toBe(3);

    hold.release();
    await settle();
    expect(polls).toBe(3);
  });

  it('a ping send that fails is logged and does not reject the cycle', async () => {
    const { store, bus, logger } = withConnectedLink();
    const hold = bus.holdSendsOfType('PingUi');
    await store.pingAgents();
    hold.fail(new Error('Request timed out in 5000 ms: send_direct_signal'));
    await settle();
    expect(logger.customMessages.some(m => m.includes('Ping send failed') && m.includes('timed out'))).toBe(true);
    await store.pingAgents();
    expect(bus.sentOfType('PingUi')).toHaveLength(2);
  });

  it('a stats poll that never returns stops no ping and is not stacked (review finding 1)', async () => {
    const { store, bus, media } = withConnectedLink();
    let polls = 0;
    media.getStats = () => {
      polls += 1;
      return new Promise(() => {});
    };

    for (let i = 0; i < 5; i += 1) {
      void store.pingAgents();
      await settle();
    }
    expect(bus.sentOfType('PingUi')).toHaveLength(5);
    expect(polls).toBe(1);
  });

  it('a pong that is still being sent does not hold the signal queue', async () => {
    const { bus } = makeStarted();
    const hold = bus.holdSendsOfType('PongUi');

    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 1 })));
    // The next signal in the queue is processed while A's pong is open.
    await bus.deliver(message(peerBKey, 'PingUi', JSON.stringify({ t0: 2 })));
    expect(bus.sentOfType('PongUi').map(m => m.to)).toEqual([[peerA], [peerB]]);
    hold.release();
  });

  it('one pong in flight per peer: a ping from that peer is not answered until the send settles', async () => {
    const { bus } = makeStarted();
    const hold = bus.holdSendsOfType('PongUi');

    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 1 })));
    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 2 })));
    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 3 })));
    expect(bus.sentOfType('PongUi')).toHaveLength(1);

    hold.release();
    await settle();
    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 4 })));
    const pongs = bus.sentOfType('PongUi');
    expect(pongs).toHaveLength(2);
    expect(JSON.parse(pongs[1].payload!).data.pingT0).toBe(4);
  });

  it('a pong send that fails is logged and frees the peer for the next ping', async () => {
    const { bus, logger } = makeStarted();
    const hold = bus.holdSendsOfType('PongUi');

    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 1 })));
    hold.fail(new Error('Request timed out in 5000 ms: send_direct_signal'));
    await settle();
    expect(logger.customMessages.some(m => m.includes('Pong send failed') && m.includes('timed out'))).toBe(true);

    await bus.deliver(message(peerAKey, 'PingUi', JSON.stringify({ t0: 2 })));
    expect(bus.sentOfType('PongUi')).toHaveLength(2);
  });
});

describe('module broadcasts go to present peers (2026-12-11 call)', () => {
  // Field defect: the conductor's send_direct_signal returns only when
  // its slowest target is done (join_all in holochain_p2p 0.7.1), so one
  // unreachable agent among the known agents held every broadcast to
  // that list for DIRECT_SIGNAL_SEND_TIMEOUT_MS.

  /** peerA is present (ping-fresh). peerB is known and was never seen. */
  function withOneAbsentKnownAgent() {
    const started = makeStarted();
    started.store._knownAgents.set({
      ...knownFresh(started.clock, peerA),
      [peerB]: { pubkey: peerB, type: 'known', lastSeen: undefined, appVersion: undefined },
    });
    return started;
  }

  it('the fixture has one present peer and one absent known agent', () => {
    const { store } = withOneAbsentKnownAgent();
    expect(get(store._presentPeers)).toEqual([peerA]);
    expect(Object.keys(get(store._knownAgents))).toContain(peerB);
  });

  it('ModuleData with no target list goes to present peers only', async () => {
    const { store, bus } = withOneAbsentKnownAgent();
    await store.sendModuleData('transcription', 'frame');
    expect(bus.sentOfType('ModuleData').map(m => m.to)).toEqual([[peerA]]);
  });

  it('ModuleData with a target list keeps the list it was given', async () => {
    const { store, bus } = withOneAbsentKnownAgent();
    await store.sendModuleData('voice', 'abcd', [peerB]);
    expect(bus.sentOfType('ModuleData').map(m => m.to)).toEqual([[peerB]]);
  });

  it('a ModuleState push goes to present peers only', async () => {
    const { store, bus } = withOneAbsentKnownAgent();
    const before = bus.sentOfType('ModuleState').length;
    await store.activateModule('raise-hand');
    const pushes = bus.sentOfType('ModuleState').slice(before);
    expect(pushes.length).toBeGreaterThan(0);
    for (const push of pushes) expect(push.to).toEqual([peerA]);
  });

  it('with no present peer nothing is sent', async () => {
    const { store, bus } = makeStarted();
    store._knownAgents.set({
      [peerB]: { pubkey: peerB, type: 'known', lastSeen: undefined, appVersion: undefined },
    });
    await store.sendModuleData('transcription', 'frame');
    expect(bus.sentOfType('ModuleData')).toHaveLength(0);
  });

  it('a peer present by its media link alone (no fresh pong) is a target', async () => {
    const { store, bus, transports } = withOneAbsentKnownAgent();
    transports.media!.emitPhase(peerB, 'conn-b', 'signaling');
    transports.media!.emitPhase(peerB, 'conn-b', 'connected', 'connecting');
    expect([...get(store._presentPeers)].sort()).toEqual([peerA, peerB].sort());
    await store.sendModuleData('transcription', 'frame');
    expect([...bus.sentOfType('ModuleData')[0].to].sort()).toEqual([peerA, peerB].sort());
  });

  it('a blocked agent is not a target (declared change: before, it was)', async () => {
    const { store, bus, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA, peerB));
    store.blockedAgents.set([peerB]);
    await store.sendModuleData('transcription', 'frame');
    expect(bus.sentOfType('ModuleData').map(m => m.to)).toEqual([[peerA]]);
  });

  it('pings and the leave notice still go to every known agent', async () => {
    const { store, bus } = withOneAbsentKnownAgent();
    await store.pingAgents();
    expect([...bus.sentOfType('PingUi')[0].to].sort()).toEqual([peerA, peerB].sort());
    await store.disconnect();
    expect([...bus.sentOfType('LeaveUi')[0].to].sort()).toEqual([peerA, peerB].sort());
  });

  describe('the immediate pong on a new Connected status', () => {
    const peerC = encodeHashToBase64(new Uint8Array(39).fill(4) as AgentPubKey);
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));

    /** peerA and peerB are present, peerC is known and was never seen. */
    function withTwoPresentAndOneAbsent() {
      const started = makeStarted();
      started.store._knownAgents.set({
        ...knownFresh(started.clock, peerA, peerB),
        [peerC]: { pubkey: peerC, type: 'known', lastSeen: undefined, appVersion: undefined },
      });
      return started;
    }

    function connect(started: ReturnType<typeof makeStarted>) {
      const media = started.transports.media!;
      media.emitPhase(peerA, 'conn-1', 'signaling');
      media.emitPhase(peerA, 'conn-1', 'connected', 'connecting');
    }

    it('a pong send the conductor holds does not delay the pong to the next peer', async () => {
      const started = withTwoPresentAndOneAbsent();
      const before = started.bus.sentOfType('PongUi').length;
      started.bus.holdSendsOfType('PongUi');
      connect(started);
      await settle();
      const pongs = started.bus.sentOfType('PongUi').slice(before);
      expect(pongs.map(m => m.to[0]).sort()).toEqual([peerA, peerB].sort());
    });

    it('goes to present peers only', async () => {
      const started = withTwoPresentAndOneAbsent();
      const before = started.bus.sentOfType('PongUi').length;
      connect(started);
      await settle();
      const pongs = started.bus.sentOfType('PongUi').slice(before);
      expect(pongs.map(m => m.to[0]).sort()).toEqual([peerA, peerB].sort());
    });

    it('a pong that cannot be built does not throw into the connected handler', async () => {
      const started = withTwoPresentAndOneAbsent();
      (started.store as unknown as { _buildPeerLinks: () => never })._buildPeerLinks = () => {
        throw new Error('build failed');
      };
      expect(() => connect(started)).not.toThrow();
      await settle();
      expect(started.logger.customMessages.some(m => m.includes('Pong send failed') && m.includes('build failed'))).toBe(true);
    });

    it('a pong send that fails is logged', async () => {
      const started = withTwoPresentAndOneAbsent();
      const hold = started.bus.holdSendsOfType('PongUi');
      connect(started);
      await settle();
      hold.fail(new Error('Request timed out in 5000 ms'));
      await settle();
      const lines = started.logger.customMessages.filter(m => m.includes('Pong send failed'));
      expect(lines.length).toBe(2);
    });
  });
});

describe('the live carrier (Task 10): session, announcement and audience', () => {
  const ROOM_KEY = 'test-room-key';
  const ME_ID = 'aa'.repeat(32);
  const B_ID = 'bb'.repeat(32);
  const peerC = encodeHashToBase64(new Uint8Array(39).fill(4) as unknown as AgentPubKey);
  const peerD = encodeHashToBase64(new Uint8Array(39).fill(5) as unknown as AgentPubKey);
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  function makeStartedLive(opts: { live?: FakeLiveMedia; hostWebrtc?: boolean } = {}) {
    const live = opts.live ?? new FakeLiveMedia(ME_ID);
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock, myPubKey, liveMedia: live, hostWebrtc: opts.hostWebrtc });
    const logger = new FakeLogger();
    const store = new StreamsStore(fakes.deps, logger.asPresenceLogger());
    store.start();
    // `live` is the describe's own `FakeLiveMedia`; the module-level
    // `live` array holds stores for the afterEach teardown.
    (globalLive as StreamsStore[]).push(store);
    return { ...fakes, clock, store, logger, live };
  }
  const globalLive = live as unknown as StreamsStore[];
  type LiveStarted = ReturnType<typeof makeStartedLive>;

  const myConversation = (s: LiveStarted) =>
    parseConversationPayload(get(s.store._myModuleStates)['conversation']);

  function announces(s: LiveStarted, peer: string, endpoint: unknown) {
    s.store._peerModuleStates.update(m => ({
      ...m,
      [peer]: {
        conversation: {
          moduleId: 'conversation',
          active: true,
          payload: JSON.stringify({ ...DEFAULT_CONVERSATION_PAYLOAD, liveEndpoint: endpoint }),
          updatedAt: s.clock.now(),
        },
      },
    }));
  }

  function tickWithPresent(s: LiveStarted, ...peers: string[]) {
    s.store._knownAgents.set(knownFresh(s.clock, ...peers));
    s.clock.advance(PING_INTERVAL);
    // The presence tick's advance may age the stamp: refresh it.
    s.store._knownAgents.set(knownFresh(s.clock, ...peers));
  }

  it('opens one session for the room and announces its endpoint', async () => {
    const s = makeStartedLive();
    await flush();
    expect(s.live.opens).toEqual([{ roomKey: ROOM_KEY, video: { width: 640, height: 360, fps: 15 } }]);
    expect(myConversation(s)?.liveEndpoint).toEqual({
      protocol: s.live.protocol,
      endpointId: ME_ID,
      relayUrl: 'https://relay.example.test',
      directAddrs: ['192.0.2.1:4433'],
    });
    expect(s.live.sessions[0].publishing).toEqual([{ audio: true, video: false }]);
    expect(s.store.liveLinks.sessionProtocol).toBe(s.live.protocol);
  });

  it('a join that activates the conversation module keeps the announced endpoint', async () => {
    const s = makeStartedLive();
    await flush();
    await s.store.activateModule('conversation');
    expect(myConversation(s)?.liveEndpoint?.endpointId).toBe(ME_ID);
  });

  it('a session that opens before the conversation envelope exists is still announced', async () => {
    let release!: () => void;
    const live = new FakeLiveMedia(ME_ID);
    live.openGate = new Promise<void>(r => { release = r; });
    const s = makeStartedLive({ live });
    await s.store.activateModule('conversation');
    expect(myConversation(s)?.liveEndpoint).toBeUndefined();
    release();
    await flush();
    expect(myConversation(s)?.liveEndpoint?.endpointId).toBe(ME_ID);
  });

  it('a host without the seam announces nothing and opens nothing', async () => {
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock, myPubKey });
    const store = new StreamsStore(fakes.deps, new FakeLogger().asPresenceLogger());
    store.start();
    globalLive.push(store);
    await flush();
    expect(store.liveLinks.sessionProtocol).toBeUndefined();
    expect(get(store._myModuleStates)['conversation']).toBeUndefined();
  });

  it('a failed open announces nothing and the store still starts', async () => {
    const live = new FakeLiveMedia(ME_ID);
    live.failNextOpen = new Error('no bridge');
    const s = makeStartedLive({ live });
    await flush();
    expect(live.sessions).toEqual([]);
    expect(s.logger.customMessages).toContain('Live session open failed: no bridge');
    expect(s.store.liveLinks.sessionProtocol).toBeUndefined();
    expect(get(s.store._myModuleStates)['conversation']?.payload ?? '{}').not.toContain('liveEndpoint');
    // The store runs: the tick does not throw without a session.
    expect(() => s.clock.advance(PING_INTERVAL)).not.toThrow();
  });

  it('the audience is the endpoint ids of present peers on our protocol', async () => {
    const s = makeStartedLive();
    await flush();
    announces(s, peerA, { protocol: s.live.protocol, endpointId: B_ID, directAddrs: [] });
    announces(s, peerB, { protocol: s.live.protocol, endpointId: 'not-an-id', directAddrs: [] });
    announces(s, peerC, { protocol: 'other/9', endpointId: 'cc'.repeat(32), directAddrs: [] });
    announces(s, peerD, { protocol: s.live.protocol, endpointId: 'dd'.repeat(32), directAddrs: [] });
    // peerD announces a valid endpoint but is not present.
    tickWithPresent(s, peerA, peerB, peerC);
    expect(s.live.sessions[0].audiences[s.live.sessions[0].audiences.length - 1]).toEqual([B_ID]);
  });

  it('does not send the audience again when it did not change', async () => {
    const s = makeStartedLive();
    await flush();
    announces(s, peerA, { protocol: s.live.protocol, endpointId: B_ID, directAddrs: [] });
    tickWithPresent(s, peerA);
    tickWithPresent(s, peerA);
    tickWithPresent(s, peerA);
    expect(s.live.sessions[0].audiences).toEqual([[B_ID]]);
  });

  it('sends the audience again when the list changes', async () => {
    const s = makeStartedLive();
    await flush();
    announces(s, peerA, { protocol: s.live.protocol, endpointId: B_ID, directAddrs: [] });
    tickWithPresent(s, peerA);
    announces(s, peerB, { protocol: s.live.protocol, endpointId: 'cc'.repeat(32), directAddrs: [] });
    tickWithPresent(s, peerA, peerB);
    // One setAudience in flight (Task 11): the new list goes once the first settles.
    await flush();
    expect(s.live.sessions[0].audiences).toEqual([[B_ID], [B_ID, 'cc'.repeat(32)]]);
  });

  it('a rejected audience is logged and the next tick sends the list again', async () => {
    const s = makeStartedLive();
    await flush();
    announces(s, peerA, { protocol: s.live.protocol, endpointId: B_ID, directAddrs: [] });
    s.live.sessions[0].failNextAudience = new Error('bridge busy');
    tickWithPresent(s, peerA);
    await flush();
    expect(s.logger.customMessages.some(m => m.includes('Live audience failed') && m.includes('bridge busy'))).toBe(true);
    expect(s.live.sessions[0].audiences).toEqual([]);
    tickWithPresent(s, peerA);
    await flush();
    expect(s.live.sessions[0].audiences).toEqual([[B_ID]]);
  });

  // 64 hex characters, not a curve point (crates/weave-live/tests/audience.rs).
  const NOT_A_POINT = '02'.repeat(32);

  it('negative control: the fake host in refusing mode fails a list that holds an id that is not a point', async () => {
    const s = makeStartedLive();
    await flush();
    const session = s.live.sessions[0];
    session.notPoints.add(NOT_A_POINT);
    session.refuseBadIds = true;
    await expect(session.setAudience([B_ID, NOT_A_POINT])).rejects.toThrow(/not an endpoint id/);
    await expect(session.setAudience([B_ID])).resolves.toEqual({ skipped: [] });
    session.refuseBadIds = false;
    await expect(session.setAudience([B_ID, NOT_A_POINT])).resolves.toEqual({ skipped: [NOT_A_POINT] });
  });

  it('final review I3: a skipped id is logged and the next joiner is still sent', async () => {
    const s = makeStartedLive();
    await flush();
    s.live.sessions[0].notPoints.add(NOT_A_POINT);
    announces(s, peerA, { protocol: s.live.protocol, endpointId: NOT_A_POINT, directAddrs: [] });
    tickWithPresent(s, peerA);
    await flush();
    expect(s.logger.customMessages).toContain(`Live audience skipped: ${NOT_A_POINT.slice(0, 8)}`);
    announces(s, peerB, { protocol: s.live.protocol, endpointId: B_ID, directAddrs: [] });
    tickWithPresent(s, peerA, peerB);
    await flush();
    expect(s.live.sessions[0].audiences).toEqual([[NOT_A_POINT], [NOT_A_POINT, B_ID]]);
  });

  it('a lost session withdraws the endpoint and stops the audience', async () => {
    const s = makeStartedLive();
    await flush();
    expect(myConversation(s)?.liveEndpoint).toBeDefined();
    s.live.sessions[0].lose('bridge gone');
    await flush();
    expect(myConversation(s)?.liveEndpoint).toBeUndefined();
    expect(s.logger.customMessages).toContain('Live session lost: bridge gone');
    expect(s.store.liveLinks.sessionProtocol).toBeUndefined();
    announces(s, peerA, { protocol: s.live.protocol, endpointId: B_ID, directAddrs: [] });
    tickWithPresent(s, peerA);
    expect(s.live.sessions[0].audiences).toEqual([]);
  });

  it('a host without WebRTC declares no sdp-fsm capability', async () => {
    const off = makeStartedLive({ hostWebrtc: false });
    await off.store.activateModule('conversation');
    expect(myConversation(off)?.caps).not.toContain(CAP_SDP_FSM);
    expect(myConversation(off)?.caps).not.toContain(CAP_SDP_FSM_SCREEN);
    expect(off.store.webrtcGloballyDisabled).toBe(true);
    // Negative control: a host with WebRTC declares both.
    const on = makeStartedLive({ hostWebrtc: true });
    await on.store.activateModule('conversation');
    expect(myConversation(on)?.caps).toContain(CAP_SDP_FSM);
    expect(myConversation(on)?.caps).toContain(CAP_SDP_FSM_SCREEN);
    expect(on.store.webrtcGloballyDisabled).toBe(false);
  });

  it('disconnect closes the session', async () => {
    const s = makeStartedLive();
    await flush();
    await s.store.disconnect('test');
    await flush();
    expect(s.live.sessions[0].closed).toBe(true);
    expect(s.store.liveLinks.sessionProtocol).toBeUndefined();
  });

  it('a stop during a pending open closes the session that then arrives and does not announce it', async () => {
    let release!: () => void;
    const live = new FakeLiveMedia(ME_ID);
    live.openGate = new Promise<void>(r => { release = r; });
    const s = makeStartedLive({ live });
    await s.store.disconnect('test');
    release();
    await flush();
    expect(live.sessions).toHaveLength(1);
    expect(live.sessions[0].closed).toBe(true);
    expect(live.sessions[0].publishing).toEqual([]);
    expect(s.store.liveLinks.sessionProtocol).toBeUndefined();
    expect(get(s.store._myModuleStates)['conversation']?.payload ?? '{}').not.toContain('liveEndpoint');
  });

  it('the derived stores read the live links: a connected live link stands signals down', async () => {
    const s = makeStartedLive();
    await flush();
    s.store._knownAgents.set(knownFresh(s.clock, peerA));
    expect(get(s.store._signalsTargets).has(peerA)).toBe(true);
    s.store.liveLinks._liveLinks.set({ [peerA]: { rx: 'connected', peerRx: 'connected' } });
    expect(get(s.store._signalsTargets).has(peerA)).toBe(false);
  });
});

describe('the live carrier (Task 11): subscriptions, the two halves and the fallback', () => {
  const ME_ID = 'aa'.repeat(32);
  const B_ID = 'bb'.repeat(32);
  const C_ID = 'cc'.repeat(32);
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  type LiveSeat = Started & { live: FakeLiveMedia };

  /** A started store with a live seam, its session open and announced
   *  and its conversation module active. */
  async function liveSeat(
    opts: {
      live?: FakeLiveMedia | null;
      preference?: 'webrtc-first' | 'live-first';
      hostWebrtc?: boolean;
    } = {},
  ): Promise<LiveSeat> {
    const liveMedia = opts.live === null ? undefined : (opts.live ?? new FakeLiveMedia(ME_ID));
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock, myPubKey, liveMedia, hostWebrtc: opts.hostWebrtc });
    const logger = new FakeLogger();
    const store = new StreamsStore(fakes.deps, logger.asPresenceLogger());
    const events: StoreEventPayload[] = [];
    store.start();
    live.push(store);
    store.onEvent(ev => events.push(ev));
    await flush();
    await store.activateModule('conversation');
    if (opts.preference) await store.setMediaPreference(opts.preference);
    return { ...fakes, clock, store, logger, events, live: liveMedia as FakeLiveMedia };
  }

  let stamp = 0;
  const endpointOf = (s: LiveSeat, id = B_ID) => ({
    protocol: s.live ? s.live.protocol : 'test-live/1',
    endpointId: id,
    directAddrs: [],
  });

  /** Delivers the peer's conversation payload and a pong whose
   *  `peerLinks[me].liveRx` is `liveRx`. */
  async function liveSeatPong(
    s: LiveSeat,
    peerKey: AgentPubKey,
    o: {
      endpoint?: unknown;
      preference?: 'webrtc-first' | 'live-first';
      liveRx?: unknown;
      /** Extra conversation payload fields, such as `micMuted: false`. */
      extra?: Record<string, unknown>;
      /** The pong's `moduleStatesAt`; `null` sends none. Default: a new, higher stamp. */
      at?: number | null;
    } = {},
  ): Promise<void> {
    const at = o.at === undefined || o.at === null ? s.clock.now() + ++stamp : o.at;
    const payload: Record<string, unknown> = { ...DEFAULT_CONVERSATION_PAYLOAD, ...o.extra };
    if (o.endpoint !== undefined) payload.liveEndpoint = o.endpoint;
    if (o.preference !== undefined) payload.mediaPreference = o.preference;
    const data: Record<string, unknown> = {
      connectionStatuses: {},
      ...(o.at === null ? {} : { moduleStatesAt: at }),
      moduleStates: {
        conversation: {
          moduleId: 'conversation',
          active: true,
          payload: JSON.stringify(payload),
          updatedAt: at,
        },
      },
    };
    if (o.liveRx !== undefined) {
      data.peerLinks = {
        [myPubKeyB64]: {
          audioLink: 'absent',
          carrier: 'none',
          audio: 'off',
          video: 'off',
          lastSeen: 'fresh',
          liveRx: o.liveRx,
        },
      };
    }
    await s.bus.deliver(
      message(peerKey, 'PongUi', JSON.stringify({ formatVersion: 1, data })),
    );
  }

  const presenceTick = (s: LiveSeat) => s.clock.advance(PING_INTERVAL);
  const targets = (s: LiveSeat) => get(s.store._signalsTargets);
  const subsOf = (s: LiveSeat) => s.live.sessions[0].subs;
  const carrierSwitches = (s: LiveSeat) =>
    s.logger.agentEvents
      .filter(e => e.event === 'CarrierSwitch')
      .map(e => e.detail);

  /** Our receive half up: an audio block, then the handle connected
   *  (`decideLiveRx`). The block arrives before the half is connected, so
   *  it plays nothing. */
  const ourHalfUp = (sub: FakeLiveSub) => {
    sub.emitAudio(new Float32Array(960));
    sub.emitState({ state: 'connected' });
  };

  /** live-first, peerLower subscribed (our half connecting). */
  async function subscribedSeat(): Promise<LiveSeat> {
    const s = await liveSeat({ preference: 'live-first' });
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    presenceTick(s);
    return s;
  }

  /** subscribedSeat, both halves connected. */
  async function connectedSeat(): Promise<LiveSeat> {
    const s = await subscribedSeat();
    ourHalfUp(subsOf(s)[0]);
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
    return s;
  }

  it('live-first: subscribes to a present peer and sends no InitRequest', async () => {
    const s = await liveSeat({ preference: 'live-first' });
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    expect(subsOf(s)[0].origin.endpointId).toBe(B_ID);
    expect(subsOf(s)[0].maxHeight).toBe(360);
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(0);
  });

  it('the peer asking for live-first is enough to subscribe', async () => {
    const s = await liveSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), preference: 'live-first' });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(0);
  });

  it('the link is live only when both halves are connected', async () => {
    const s = await subscribedSeat();
    ourHalfUp(subsOf(s)[0]);
    // Our half only: still on signals.
    expect(targets(s).has(peerLower)).toBe(true);
    expect(s.store.statsFor(peerLower).carrier).not.toBe('live');
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
    expect(targets(s).has(peerLower)).toBe(false);
    expect(s.store.statsFor(peerLower).carrier).toBe('live');
    expect(s.store.isPeerMediaLive(peerLower)).toBe(true);
    expect(carrierSwitches(s)).toEqual(['signals->live']);
  });

  it('the peer half alone does not make the link live', async () => {
    const s = await subscribedSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
    expect(targets(s).has(peerLower)).toBe(true);
    expect(get(s.store.liveLinks._liveLinks)[peerLower]).toEqual({
      rx: 'connecting',
      peerRx: 'connected',
    });
  });

  it('a malformed liveRx in a pong is read as no report', async () => {
    const s = await subscribedSeat();
    ourHalfUp(subsOf(s)[0]);
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: { evil: true } });
    expect(get(s.store.liveLinks._liveLinks)[peerLower]).toEqual({
      rx: 'connected',
      peerRx: undefined,
    });
    expect(targets(s).has(peerLower)).toBe(true);
  });

  it('reports its receive half in the pong link snapshot', async () => {
    const s = await liveSeat({ preference: 'live-first' });
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    expect(s.store.peerLinkFor(peerLower).liveRx).toBeUndefined();
    presenceTick(s);
    expect(s.store.peerLinkFor(peerLower).liveRx).toBe('connecting');
    ourHalfUp(subsOf(s)[0]);
    expect(s.store.peerLinkFor(peerLower).liveRx).toBe('connected');
  });

  it('webrtc-first: no subscription while WebRTC is attempted', async () => {
    const s = await liveSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(0);
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(1);
  });

  /** webrtc-first, peerA (the higher key: we accept) has a media slot. */
  async function acceptedSeat(): Promise<LiveSeat> {
    const s = await liveSeat();
    await liveSeatPong(s, peerAKey, { endpoint: endpointOf(s) });
    await s.bus.deliver(
      message(peerAKey, 'InitRequest', JSON.stringify({ connection_id: 'ir-1', connection_type: 'video' })),
    );
    expect(s.bus.sentOfType('InitAccept')).toHaveLength(1);
    s.transports.media!.emitPhase(peerA, 'ir-1', 'signaling');
    expect(get(s.store._openConnections)[peerA]).toBeDefined();
    return s;
  }

  it('webrtc-first: the FSM failed phase moves the link to iroh-live', async () => {
    const s = await acceptedSeat();
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(0);
    s.transports.media!.emitPhase(peerA, 'ir-1', 'failed', 'signaling');
    expect(s.store._peerRecords.get(peerA)?.mediaEnded).toEqual({ webrtc: true, live: false });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    // And an InitRequest from the peer is now ignored.
    await s.bus.deliver(
      message(peerAKey, 'InitRequest', JSON.stringify({ connection_id: 'ir-2', connection_type: 'video' })),
    );
    expect(s.bus.sentOfType('InitAccept')).toHaveLength(1);
  });

  it('a failed phase from a replaced connection does not end the attempt', async () => {
    const s = await acceptedSeat();
    s.transports.media!.emitPhase(peerA, 'old-conn', 'failed', 'signaling');
    expect(s.store._peerRecords.get(peerA)?.mediaEnded).toEqual({ webrtc: false, live: false });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(0);
  });

  it('webrtc-first: a peer that reports liveRx makes us follow', async () => {
    const s = await acceptedSeat();
    await liveSeatPong(s, peerAKey, { endpoint: endpointOf(s), liveRx: 'connecting' });
    expect(s.transports.media!.closeCalls).toContainEqual({ peer: peerA, reason: 'attempt-live' });
    expect(get(s.store._openConnections)[peerA]).toBeUndefined();
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
  });

  it('a subscription failure marks the attempt ended and reports failed', async () => {
    const s = await subscribedSeat();
    subsOf(s)[0].emitState({ state: 'failed', reason: 'dial' });
    expect(s.store._peerRecords.get(peerLower)?.mediaEnded.live).toBe(true);
    presenceTick(s);
    expect(s.store.peerLinkFor(peerLower).liveRx).toBe('failed');
    // Live-first falls back to WebRTC.
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(1);
    expect(subsOf(s)).toHaveLength(1);
  });

  it('a peer that reports failed ends our live attempt', async () => {
    const s = await subscribedSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'failed' });
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(1);
    presenceTick(s);
    expect(subsOf(s)[0].closed).toBe(true);
    expect(s.store._peerRecords.get(peerLower)?.liveSub).toBeUndefined();
  });

  it('a host without the seam attempts WebRTC again after failed', async () => {
    const s = await liveSeat({ live: null });
    await liveSeatPong(s, peerLowerKey);
    const first = s.bus.sentOfType('InitRequest');
    expect(first).toHaveLength(1);
    const connId = JSON.parse(first[0].payload!).connection_id;
    s.transports.media!.emitPhase(peerLower, connId, 'signaling');
    s.transports.media!.emitPhase(peerLower, connId, 'failed', 'signaling');
    expect(s.store._peerRecords.get(peerLower)?.mediaEnded.webrtc).toBe(true);
    await liveSeatPong(s, peerLowerKey);
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(2);
    expect(s.store._peerRecords.get(peerLower)?.mediaEnded).toEqual({ webrtc: false, live: false });
  });

  it('a host without WebRTC subscribes, and subscribes again after a failure', async () => {
    const s = await liveSeat({ hostWebrtc: false });
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    subsOf(s)[0].emitState({ state: 'failed', reason: 'dial' });
    presenceTick(s);
    // Live is the only carrier: every eligible attempt ended, so the
    // attempt restarts and the failed receive half is forgotten with it.
    expect(subsOf(s)).toHaveLength(2);
    expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connecting');
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(0);
  });

  it('a lost session puts every live link on signals and attempts WebRTC', async () => {
    const s = await connectedSeat();
    expect(targets(s).has(peerLower)).toBe(false);
    s.live.sessions[0].lose('bridge gone');
    await flush();
    expect(get(s.store.liveLinks._liveLinks)[peerLower]).toBeUndefined();
    expect(targets(s).has(peerLower)).toBe(true);
    expect(s.store.statsFor(peerLower).carrier).not.toBe('live');
    expect(s.store._peerRecords.get(peerLower)?.mediaEnded.live).toBe(true);
    expect(carrierSwitches(s)).toContain('live->signals reason="session-lost"');
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(1);
  });

  it('a state event from a replaced subscription changes nothing', async () => {
    const s = await subscribedSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s, C_ID) });
    presenceTick(s);
    const [old, current] = subsOf(s);
    expect(current).toBeDefined();
    old.emitLateState({ state: 'connected' });
    old.emitLateState({ state: 'failed', reason: 'late' });
    const rec = s.store._peerRecords.get(peerLower)!;
    expect(rec.liveRx).toBe('connecting');
    expect(rec.mediaEnded.live).toBe(false);
    expect(rec.liveSub).toBe(current);
  });

  it('a peer leave closes the subscription and clears the ended marks', async () => {
    const s = await acceptedSeat();
    s.transports.media!.emitPhase(peerA, 'ir-1', 'failed', 'signaling');
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    await s.bus.deliver(message(peerAKey, 'LeaveUi', ''));
    expect(subsOf(s)[0].closed).toBe(true);
    const rec = s.store._peerRecords.get(peerA)!;
    expect(rec.mediaEnded).toEqual({ webrtc: false, live: false });
    expect(rec.liveSub).toBeUndefined();
    expect(rec.mediaAttempt).toBeUndefined();
    expect(get(s.store.liveLinks._liveLinks)[peerA]).toBeUndefined();
  });

  it('a changed endpoint id closes the old subscription and opens a new one', async () => {
    const s = await subscribedSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s, C_ID) });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(2);
    expect(subsOf(s)[0].closed).toBe(true);
    expect(subsOf(s)[1].origin.endpointId).toBe(C_ID);
    expect(s.store._peerRecords.get(peerLower)?.liveSubEndpointId).toBe(C_ID);
  });

  it('the fake subscription can fail after it connected', async () => {
    const s = await connectedSeat();
    expect(s.store.statsFor(peerLower).carrier).toBe('live');
    subsOf(s)[0].emitState({ state: 'failed', reason: 'gone' });
    expect(s.store.statsFor(peerLower).carrier).not.toBe('live');
    expect(targets(s).has(peerLower)).toBe(true);
    expect(carrierSwitches(s)).toEqual(['signals->live', 'live->signals reason="live-fail"']);
  });

  it('keeps one audience call in flight and then sends the newest list', async () => {
    const s = await liveSeat();
    let release!: () => void;
    s.live.sessions[0].audienceGate = new Promise<void>(r => { release = r; });
    await liveSeatPong(s, peerAKey, { endpoint: endpointOf(s) });
    presenceTick(s);
    await liveSeatPong(s, peerBKey, { endpoint: endpointOf(s, C_ID) });
    presenceTick(s);
    expect(s.live.sessions[0].audienceCalls).toEqual([[B_ID]]);
    release();
    await flush();
    await flush();
    expect(s.live.sessions[0].audienceCalls).toEqual([[B_ID], [B_ID, C_ID]]);
    expect(s.live.sessions[0].audiences).toEqual([[B_ID], [B_ID, C_ID]]);
  });

  it('start() returns at once while a session exists or an open is pending', async () => {
    let release!: () => void;
    const media = new FakeLiveMedia(ME_ID);
    media.openGate = new Promise<void>(r => { release = r; });
    const s = await liveSeat({ live: media });
    void s.store.liveLinks.start();
    expect(media.opens).toHaveLength(1);
    release();
    await flush();
    await s.store.liveLinks.start();
    expect(media.opens).toHaveLength(1);
    expect(media.sessions).toHaveLength(1);
  });

  // -- review round 1 ---------------------------------------------------

  const myConversationOf = (s: LiveSeat) =>
    parseConversationPayload(get(s.store._myModuleStates)['conversation']);

  it('a host without WebRTC announces webrtcDisabled false and no sdp-fsm caps', async () => {
    const s = await liveSeat({ hostWebrtc: false });
    const mine = myConversationOf(s)!;
    expect(mine.webrtcDisabled).toBe(false);
    expect(mine.caps).not.toContain(CAP_SDP_FSM);
    expect(mine.caps).not.toContain(CAP_SDP_FSM_SCREEN);
    expect(s.store.webrtcGloballyDisabled).toBe(true);
  });

  it('a host without WebRTC whose user chose Signals announces webrtcDisabled true', async () => {
    const s = await liveSeat({ hostWebrtc: false });
    await s.store.setCarrierMode('signals');
    expect(myConversationOf(s)!.webrtcDisabled).toBe(true);
  });

  it('an ordinary store subscribes to a host without WebRTC and sends it no InitRequest', async () => {
    const host = await liveSeat({ hostWebrtc: false, live: new FakeLiveMedia(B_ID) });
    const envelope = get(host.store._myModuleStates)['conversation'];
    expect(myConversationOf(host)?.liveEndpoint?.endpointId).toBe(B_ID);
    const s = await liveSeat();
    await s.bus.deliver(
      message(
        peerLowerKey,
        'PongUi',
        JSON.stringify({
          formatVersion: 1,
          data: {
            connectionStatuses: {},
            moduleStatesAt: envelope.updatedAt,
            moduleStates: { conversation: envelope },
          },
        }),
      ),
    );
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(1);
    expect(subsOf(s)[0].origin.endpointId).toBe(B_ID);
    expect(s.bus.sentOfType('InitRequest')).toHaveLength(0);
  });

  const pongsTo = (s: LiveSeat, peer: string) =>
    s.bus.sentOfType('PongUi').filter(m => m.to.length === 1 && m.to[0] === peer);
  const lastPongLiveRx = (s: LiveSeat, peer: string) => {
    const pongs = pongsTo(s, peer);
    const data = JSON.parse(pongs[pongs.length - 1].payload!).data;
    return data.peerLinks?.[peer]?.liveRx;
  };

  it('a connected state event sends that peer a pong at once', async () => {
    const s = await subscribedSeat();
    await flush();
    const before = pongsTo(s, peerLower).length;
    ourHalfUp(subsOf(s)[0]);
    await flush();
    expect(pongsTo(s, peerLower)).toHaveLength(before + 1);
    expect(lastPongLiveRx(s, peerLower)).toBe('connected');
    expect(s.bus.sentOfType('PingUi')).toHaveLength(0);
  });

  it('a failed state event sends that peer a pong at once', async () => {
    const s = await subscribedSeat();
    await flush();
    const before = pongsTo(s, peerLower).length;
    subsOf(s)[0].emitState({ state: 'failed', reason: 'dial' });
    await flush();
    expect(pongsTo(s, peerLower)).toHaveLength(before + 1);
    expect(lastPongLiveRx(s, peerLower)).toBe('failed');
  });

  it('no pong when the report did not change', async () => {
    const s = await subscribedSeat();
    await flush();
    const before = pongsTo(s, peerLower).length;
    subsOf(s)[0].emitState({ state: 'connecting' });
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connecting' });
    await flush();
    expect(pongsTo(s, peerLower)).toHaveLength(before);
  });

  it('a failed pong send is logged', async () => {
    const s = await subscribedSeat();
    await flush();
    const hold = s.bus.holdSendsOfType('PongUi');
    ourHalfUp(subsOf(s)[0]);
    hold.fail(new Error('conductor busy'));
    await flush();
    expect(s.logger.customMessages.some(m => m.includes('Pong send failed') && m.includes('conductor busy'))).toBe(true);
  });

  it('a state event from a handle after stop() writes nothing', async () => {
    const s = await connectedSeat();
    const sub = subsOf(s)[0];
    await s.store.liveLinks.stop();
    expect(get(s.store.liveLinks._liveLinks)).toEqual({});
    const sent = s.bus.sent.length;
    sub.emitLateState({ state: 'connected' });
    sub.emitLateState({ state: 'failed', reason: 'late' });
    await flush();
    expect(get(s.store.liveLinks._liveLinks)).toEqual({});
    expect(s.bus.sent.length).toBe(sent);
  });

  it('a state event from a handle after the session was lost writes nothing', async () => {
    const s = await connectedSeat();
    const sub = subsOf(s)[0];
    s.live.sessions[0].lose('bridge gone');
    await flush();
    expect(get(s.store.liveLinks._liveLinks)).toEqual({});
    const sent = s.bus.sent.length;
    sub.emitLateState({ state: 'connected' });
    await flush();
    expect(get(s.store.liveLinks._liveLinks)).toEqual({});
    expect(s.bus.sent.length).toBe(sent);
  });

  it('a state event from a handle after the peer left writes nothing', async () => {
    const s = await connectedSeat();
    const sub = subsOf(s)[0];
    await s.bus.deliver(message(peerLowerKey, 'LeaveUi', ''));
    await flush();
    expect(get(s.store.liveLinks._liveLinks)[peerLower]).toBeUndefined();
    const sent = s.bus.sent.length;
    sub.emitLateState({ state: 'connected' });
    await flush();
    expect(get(s.store.liveLinks._liveLinks)[peerLower]).toBeUndefined();
    expect(s.bus.sent.length).toBe(sent);
  });

  // -- Task 15: what the store gathers for the tile and the overlay ------

  describe('the live carrier: gathered inputs and the audibility check (Task 15)', () => {
    const frame = () => ({ width: 4, height: 2, data: new Uint8Array(12) });

    /** connectedSeat, a block and a frame delivered, stats with a path. */
    async function flowingSeat(): Promise<LiveSeat> {
      const s = await connectedSeatWith({ micMuted: false, cameraOn: true });
      subsOf(s)[0].statsValue = { ...subsOf(s)[0].statsValue, path: 'direct' };
      await s.store.liveLinks.checkHealth();
      subsOf(s)[0].emitAudio(new Float32Array(960));
      subsOf(s)[0].emitVideo(frame());
      return s;
    }

    /** The `mediaConnectedCount` the intent-diff input gathers. */
    const diffInputCount = (s: LiveSeat): number => (s.store as any)._mediaConnectedCount();

    it('a live link: audio link, tile, filmstrip expectation, count, path and seam', async () => {
      const s = await flowingSeat();
      expect(s.store.audioLinkFor(peerLower)).toBe('live');
      expect(s.store.peerTileFor(peerLower).background).toBe('live');
      expect(s.store.liveCarrierFor(peerLower)).toBe(true);
      expect(s.store.filmstripVideoExpected(peerLower)).toBe(false);
      expect(diffInputCount(s)).toBe(1);
      expect(s.store.livePathFor(peerLower)).toBe('direct');
      expect(s.store.canUseLiveMedia).toBe(true);
    });

    it('a peer that also has a connected WebRTC slot counts once', async () => {
      const s = await flowingSeat();
      s.store._openConnections.update(c => {
        c[peerLower] = { connectionId: 'c1', connected: true, video: false, audio: true } as never;
        return c;
      });
      expect(diffInputCount(s)).toBe(1);
    });

    it('negative control: a connected WebRTC slot alone counts one, a live link alone counts one, two peers count two', async () => {
      const s = await flowingSeat();
      s.store._openConnections.update(c => {
        c[peerA] = { connectionId: 'c2', connected: true, video: false, audio: true } as never;
        return c;
      });
      expect(diffInputCount(s)).toBe(2);
    });

    it('without the seam: canUseLiveMedia is false and livePathFor is undefined', async () => {
      const s = await liveSeat({ live: null });
      expect(s.store.canUseLiveMedia).toBe(false);
      expect(s.store.livePathFor(peerLower)).toBeUndefined();
    });

    it('the media preference is a choice only with the seam AND WebRTC', async () => {
      expect((await liveSeat()).store.canChooseMediaPreference).toBe(true);
      expect((await liveSeat({ hostWebrtc: false })).store.canChooseMediaPreference).toBe(false);
      expect((await liveSeat({ live: null })).store.canChooseMediaPreference).toBe(false);
    });

    it('a third peer whose snapshot says live counts as hearing the target (audibility outage)', async () => {
      const relayVia = async (thirdLink: string) => {
        const s = await liveSeat({ live: null });
        const third = new Uint8Array(39).fill(7) as AgentPubKey;
        const pong = async (key: AgentPubKey, peerLinks?: unknown) => {
          const at = s.clock.now() + ++stamp;
          const data: Record<string, unknown> = {
            connectionStatuses: {},
            moduleStatesAt: at,
            moduleStates: {
              conversation: {
                moduleId: 'conversation',
                active: true,
                payload: JSON.stringify({ ...DEFAULT_CONVERSATION_PAYLOAD, micMuted: false }),
                updatedAt: at,
              },
            },
          };
          if (peerLinks) data.peerLinks = peerLinks;
          await s.bus.deliver(message(key, 'PongUi', JSON.stringify({ formatVersion: 1, data })));
        };
        for (let i = 0; i < 20; i++) {
          s.clock.advance(PING_INTERVAL);
          await pong(peerLowerKey);
          await pong(third, {
            [peerLower]: { audioLink: thirdLink, carrier: 'none', audio: 'off', video: 'off', lastSeen: 'fresh' },
          });
          await s.store.pingAgents();
        }
        return s.logger.agentEvents.filter(e => e.event === 'AudibilityOutageStart').map(e => e.detail);
      };
      const heard = await relayVia('live');
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain('relay-via=');
      // Negative control: a third peer that does not hear the target.
      expect(await relayVia('down')).toEqual([]);
    });
  });

  // -- Task 12: the frozen link and the stats poll ----------------------

  const MIC_ON = { micMuted: false };
  const audioBlock = () => new Float32Array(960);
  const frozenEvents = (s: LiveSeat) =>
    s.logger.agentEvents.filter(e => e.event === 'LiveFrozen').map(e => e.detail);

  /** connectedSeat, with the peer announcing the given payload fields. */
  async function connectedSeatWith(extra: Record<string, unknown>): Promise<LiveSeat> {
    const s = await subscribedSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), extra });
    ourHalfUp(subsOf(s)[0]);
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected', extra });
    return s;
  }

  it('a connected link whose peer has the microphone on and sends no audio is torn down after two polls', async () => {
    const s = await connectedSeatWith(MIC_ON);
    await flush();
    const rec = s.store._peerRecords.get(peerLower)!;
    // The connect stamp is written with the state: the rule needs it
    // when no block ever arrived.
    expect(rec.liveConnectedSinceMs).toBe(s.clock.now());
    expect(targets(s).has(peerLower)).toBe(false);
    s.clock.advance(4000);
    await s.store.liveLinks.checkHealth();
    expect(s.store._peerRecords.get(peerLower)?.liveStaleCycles).toBe(1);
    expect(subsOf(s)[0].closed).toBe(false);
    const before = pongsTo(s, peerLower).length;
    await s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].closed).toBe(true);
    const after = s.store._peerRecords.get(peerLower)!;
    expect(after.liveRx).toBe('failed');
    expect(after.mediaEnded.live).toBe(true);
    expect(after.liveSub).toBeUndefined();
    expect(targets(s).has(peerLower)).toBe(true);
    expect(frozenEvents(s)).toEqual(['audio-frozen']);
    expect(carrierSwitches(s)).toContain('live->signals reason="live-frozen"');
    // The peer is told at once through the changed report.
    await flush();
    expect(pongsTo(s, peerLower)).toHaveLength(before + 1);
    expect(lastPongLiveRx(s, peerLower)).toBe('failed');
  });

  it('the ping cycle runs the check', async () => {
    const s = await connectedSeatWith(MIC_ON);
    s.clock.advance(4000);
    await s.store.pingAgents();
    expect(s.store._peerRecords.get(peerLower)?.liveStaleCycles).toBe(1);
    s.clock.advance(PING_INTERVAL);
    await s.store.pingAgents();
    expect(subsOf(s)[0].closed).toBe(true);
  });

  it('the ping cycle does not wait for a check that never settles', async () => {
    const s = await connectedSeatWith(MIC_ON);
    s.store.liveLinks.checkHealth = () => new Promise<void>(() => {});
    await s.store.pingAgents();
  });

  it('audio blocks keep the link', async () => {
    const s = await connectedSeatWith(MIC_ON);
    for (let i = 0; i < 6; i++) {
      s.clock.advance(2000);
      subsOf(s)[0].emitAudio(audioBlock());
      await s.store.liveLinks.checkHealth();
    }
    expect(subsOf(s)[0].closed).toBe(false);
    expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connected');
    expect(s.store._peerRecords.get(peerLower)?.liveStaleCycles).toBe(0);
    expect(frozenEvents(s)).toEqual([]);
  });

  it('stale video with audio flowing never tears the link down', async () => {
    const s = await connectedSeatWith({ micMuted: false, cameraOn: true });
    for (let i = 0; i < 12; i++) {
      s.clock.advance(4000);
      subsOf(s)[0].emitAudio(audioBlock());
      await s.store.liveLinks.checkHealth();
    }
    expect(subsOf(s)[0].closed).toBe(false);
    expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connected');
    expect(frozenEvents(s)).toEqual([]);
  });

  it('final review I3: a half that stays connecting past the frozen window is torn down as failed', async () => {
    const s = await subscribedSeat();
    s.clock.advance(4000);
    await s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].closed).toBe(false);
    await s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].closed).toBe(true);
    expect(frozenEvents(s)).toEqual(['connect-timeout']);
    expect(s.store._peerRecords.get(peerLower)?.mediaEnded.live).toBe(true);
  });

  it('final review I3: a handle connected with no audio counts as connecting, measured from the subscribe', async () => {
    const s = await subscribedSeat();
    s.clock.advance(2000);
    subsOf(s)[0].emitState({ state: 'connected' });
    s.clock.advance(2000);
    await s.store.liveLinks.checkHealth();
    await s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].closed).toBe(true);
    expect(frozenEvents(s)).toEqual(['connect-timeout']);
  });

  it('final review I3 control: a half that connects within the window is kept', async () => {
    const s = await subscribedSeat();
    s.clock.advance(2000);
    ourHalfUp(subsOf(s)[0]);
    s.clock.advance(2000);
    await s.store.liveLinks.checkHealth();
    await s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].closed).toBe(false);
    expect(frozenEvents(s)).toEqual([]);
  });

  it('a connected link with no audio is torn down whatever the peer payload says', async () => {
    const s = await connectedSeatWith({ micMuted: true, cameraOn: false });
    s.clock.advance(4000);
    await s.store.liveLinks.checkHealth();
    await s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].closed).toBe(true);
    expect(frozenEvents(s)).toEqual(['audio-frozen']);
  });

  // Presence here comes from both halves being connected (computePresentPeers
  // reads the live link). The blocks only keep the frozen rule quiet.
  it('a live-carried peer stays present through a pong outage while blocks arrive', async () => {
    const s = await connectedSeatWith(MIC_ON);
    for (let i = 0; i < 8; i++) {
      s.clock.advance(PING_INTERVAL);
      subsOf(s)[0].emitAudio(audioBlock());
      await s.store.liveLinks.checkHealth();
    }
    expect(s.clock.now() - 1_000_000).toBeGreaterThan(PRESENT_STALENESS_MS);
    expect(get(s.store._presentPeers)).toContain(peerLower);
    expect(subsOf(s)[0].closed).toBe(false);
  });

  it('the same outage with no blocks ends with the link torn down and the peer not present by media', async () => {
    const s = await connectedSeatWith(MIC_ON);
    for (let i = 0; i < 8; i++) {
      s.clock.advance(PING_INTERVAL);
      await s.store.liveLinks.checkHealth();
    }
    expect(subsOf(s)[0].closed).toBe(true);
    s.store._knownAgents.set({});
    presenceTick(s);
    expect(get(s.store._presentPeers)).not.toContain(peerLower);
  });

  it('a throw while checking one peer does not stop the others or reach the ping cycle', async () => {
    const s = await liveSeat({ preference: 'live-first' });
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s, B_ID) });
    await liveSeatPong(s, peerAKey, { endpoint: endpointOf(s, C_ID) });
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(2);
    for (const [i, key] of [peerLowerKey, peerAKey].entries()) {
      ourHalfUp(subsOf(s)[i]);
      await liveSeatPong(s, key, { endpoint: endpointOf(s, i ? C_ID : B_ID), liveRx: 'connected' });
    }
    // The first peer's teardown throws when it closes its handle.
    const realClose = subsOf(s)[0].close.bind(subsOf(s)[0]);
    subsOf(s)[0].close = () => { throw new Error('host closed badly'); };
    s.clock.advance(4000);
    await s.store.pingAgents();
    s.clock.advance(PING_INTERVAL);
    await s.store.pingAgents();
    expect(subsOf(s)[1].closed).toBe(true);
    expect(s.logger.customMessages.some(m => m.includes('host closed badly'))).toBe(true);
    subsOf(s)[0].close = realClose;
  });

  it('a block from a handle that is no longer current stamps nothing', async () => {
    const s = await subscribedSeat();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s, C_ID) });
    presenceTick(s);
    const [old] = subsOf(s);
    old.emitLateAudio(audioBlock());
    expect(s.store._peerRecords.get(peerLower)?.liveLastAudioMs).toBeUndefined();
  });

  it('a block stamps the store clock without publishing the link store', async () => {
    const s = await connectedSeatWith(MIC_ON);
    let publishes = 0;
    const off = s.store.liveLinks._liveLinks.subscribe(() => publishes++);
    publishes = 0;
    s.clock.advance(500);
    subsOf(s)[0].emitAudio(audioBlock());
    expect(s.store._peerRecords.get(peerLower)?.liveLastAudioMs).toBe(s.clock.now());
    expect(publishes).toBe(0);
    off();
  });

  it('a peer that left and returned gets a new subscription once its attempts ended', async () => {
    const s = await connectedSeatWith(MIC_ON);
    // The peer goes silent: no pongs, no present entry.
    s.store._knownAgents.set({});
    s.clock.advance(PRESENT_STALENESS_MS * 3);
    presenceTick(s);
    subsOf(s)[0].emitState({ state: 'failed', reason: 'gone' });
    // It returns.
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), extra: MIC_ON });
    const init = s.bus.sentOfType('InitRequest');
    expect(init).toHaveLength(1);
    const connId = JSON.parse(init[0].payload!).connection_id;
    s.transports.media!.emitPhase(peerLower, connId, 'signaling');
    s.transports.media!.emitPhase(peerLower, connId, 'failed', 'signaling');
    presenceTick(s);
    expect(subsOf(s)).toHaveLength(2);
    expect(subsOf(s)[1].closed).toBe(false);
  });

  it('the stats poll stores the path and the decoder', async () => {
    const s = await connectedSeatWith({ micMuted: true });
    subsOf(s)[0].statsValue = {
      ...subsOf(s)[0].statsValue,
      path: 'direct',
      decoder: 'h264-hw',
      audioBlocks: 7,
    };
    await s.store.liveLinks.checkHealth();
    expect(s.store._peerRecords.get(peerLower)?.liveStats).toMatchObject({
      path: 'direct',
      decoder: 'h264-hw',
      audioBlocks: 7,
    });
  });

  it('a stats rejection keeps the old value', async () => {
    const s = await connectedSeatWith({ micMuted: true });
    subsOf(s)[0].statsValue = { ...subsOf(s)[0].statsValue, path: 'relay' };
    await s.store.liveLinks.checkHealth();
    subsOf(s)[0].statsImpl = () => Promise.reject(new Error('host gone'));
    await s.store.liveLinks.checkHealth();
    expect(s.store._peerRecords.get(peerLower)?.liveStats?.path).toBe('relay');
  });

  it('a stats read that never settles does not stop the frozen check, and is not asked again', async () => {
    const s = await connectedSeatWith(MIC_ON);
    subsOf(s)[0].statsImpl = () => new Promise(() => {});
    s.clock.advance(4000);
    void s.store.liveLinks.checkHealth();
    void s.store.liveLinks.checkHealth();
    expect(subsOf(s)[0].statsCalls).toBe(1);
    expect(subsOf(s)[0].closed).toBe(true);
  });

  it('a stats result for a replaced handle is dropped', async () => {
    const s = await connectedSeatWith({ micMuted: true });
    let release!: (v: LiveSubscriptionStats) => void;
    subsOf(s)[0].statsImpl = () => new Promise(r => { release = r; });
    const poll = s.store.liveLinks.checkHealth();
    await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s, C_ID) });
    presenceTick(s);
    release({ ...subsOf(s)[0].statsValue, path: 'direct' });
    await poll;
    expect(s.store._peerRecords.get(peerLower)?.liveStats).toBeUndefined();
  });
  describe('the live part of the stats record (Task 16)', () => {
    const peerRecordOf = (s: LiveSeat) => (s.store as any)._carrierStatsPeerRecord(peerLower);
    const seatRecordOf = (s: LiveSeat) => (s.store as any)._carrierStatsSeatRecord();
    /** The store's own log takes a record on the presence tick, which
     *  moves the fps mark; these tests take the records themselves. */
    const endPass = (s: LiveSeat) => (s.store as any)._endLiveRecordPass();
    const withoutLogTick = (s: LiveSeat) => { (s.store.carrierStatsLog as any).tick = () => {}; };

    it('final review I5: a live peer with no stats read yet has no counts, not zeros', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      expect(peerRecordOf(s).live).toMatchObject({
        videoFrames: null, videoDropped: null, videoFailed: null, audioBlocks: null, audioDropped: null,
      });
    });

    it('a live-carried peer: carrier=live, the path, and fps as the frame count difference over the window', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      const sub = subsOf(s)[0];
      sub.statsValue = {
        ...sub.statsValue, path: 'direct', rendition: '720p', decoder: 'openh264',
        videoFrames: 100, videoFramesDropped: 1, audioBlocks: 40, playoutDelayMs: 90,
      };
      await s.store.liveLinks.checkHealth();
      const first = peerRecordOf(s);
      expect(first.carrier).toBe('live');
      expect(first.live).toMatchObject({
        path: 'direct', rendition: '720p', decoder: 'openh264', delayMs: 90,
        videoFrames: 100, videoDropped: 1, videoFailed: 0, audioBlocks: 40, audioDropped: 0, peerRx: 'connected',
      });
      expect(first.live.fps).toBeNull();
      expect([first.rttMs, first.jitterMs, first.lossPercent]).toEqual([null, null, null]);
      s.clock.advance(10_000);
      sub.statsValue = { ...sub.statsValue, videoFrames: 400 };
      await s.store.liveLinks.checkHealth();
      expect(peerRecordOf(s).live.fps).toBe(30);
    });

    it('a live-carried peer: rtt is the live link round trip in whole ms, jitter stays unknown, and the record prints it', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      const sub = subsOf(s)[0];
      sub.statsValue = { ...sub.statsValue, path: 'direct', rttMs: 23.4 };
      await s.store.liveLinks.checkHealth();
      const rec = peerRecordOf(s);
      expect(rec.carrier).toBe('live');
      // Rounded to whole milliseconds (statsForPeer).
      expect([rec.rttMs, rec.jitterMs]).toEqual([23, null]);
      expect(formatPeerStats(rec)).toContain('carrier=live rtt=23 jit=-');
    });

    it('control: a live peer whose bridge reports no round trip prints rtt=-', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      const sub = subsOf(s)[0];
      sub.statsValue = { ...sub.statsValue, path: 'direct', rttMs: null };
      await s.store.liveLinks.checkHealth();
      expect(formatPeerStats(peerRecordOf(s))).toContain('carrier=live rtt=- jit=-');
    });

    it('a count that went down is a new subscription: fps null', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      const sub = subsOf(s)[0];
      sub.statsValue = { ...sub.statsValue, videoFrames: 500 };
      await s.store.liveLinks.checkHealth();
      peerRecordOf(s);
      s.clock.advance(10_000);
      sub.statsValue = { ...sub.statsValue, videoFrames: 20 };
      await s.store.liveLinks.checkHealth();
      expect(peerRecordOf(s).live.fps).toBeNull();
    });

    it('stats absent on one record then present on the next: fps null on the second', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      expect(s.store._peerRecords.get(peerLower)?.liveStats).toBeUndefined();
      expect(peerRecordOf(s).live.fps).toBeNull();
      s.clock.advance(10_000);
      subsOf(s)[0].statsValue = { ...subsOf(s)[0].statsValue, videoFrames: 300 };
      await s.store.liveLinks.checkHealth();
      expect(peerRecordOf(s).live.fps).toBeNull();
    });

    it('a peer absent from one record pass and back with a higher count: fps null', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      const sub = subsOf(s)[0];
      sub.statsValue = { ...sub.statsValue, videoFrames: 100 };
      await s.store.liveLinks.checkHealth();
      peerRecordOf(s);
      endPass(s); // the pass ends; the peer was in it
      s.clock.advance(10_000);
      endPass(s); // a pass without the peer
      s.clock.advance(10_000);
      sub.statsValue = { ...sub.statsValue, videoFrames: 900 };
      await s.store.liveLinks.checkHealth();
      expect(peerRecordOf(s).live.fps).toBeNull();
    });

    it('control: a peer in two consecutive passes keeps its mark', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      withoutLogTick(s);
      const sub = subsOf(s)[0];
      sub.statsValue = { ...sub.statsValue, videoFrames: 100 };
      await s.store.liveLinks.checkHealth();
      peerRecordOf(s);
      seatRecordOf(s); // reading the seat record is not the end of a pass
      endPass(s);
      s.clock.advance(10_000);
      sub.statsValue = { ...sub.statsValue, videoFrames: 400 };
      await s.store.liveLinks.checkHealth();
      expect(peerRecordOf(s).live.fps).toBe(30);
    });

    it('the real log tick on a clock that moves inside a pass: the second record still has a numeric fps', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      // Like Date.now(): every read is a later time than the one before.
      const read = s.clock.now.bind(s.clock);
      let extra = 0;
      s.clock.now = () => read() + extra++;
      const sub = subsOf(s)[0];
      let frames = 0;
      const records = () => s.logger.eventsNamed('CarrierStats').filter(e => e.agent === peerLower);
      for (let i = 0; i < 80 && records().length < 2; i++) {
        frames += 3 * (PING_INTERVAL / 1000);
        sub.statsValue = { ...sub.statsValue, videoFrames: frames };
        sub.emitAudio(audioBlock());
        await s.store.liveLinks.checkHealth();
        s.clock.advance(PING_INTERVAL);
      }
      const r = records();
      expect(r).toHaveLength(2);
      expect(r[0].detail).toContain(' fps=- ');
      expect(r[1].detail).toMatch(/ fps=\d/);
    });

    it('the real log tick: the second logged record carries fps for the true interval, the first none', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      const sub = subsOf(s)[0];
      let frames = 0;
      const records = () => s.logger.eventsNamed('CarrierStats').filter(e => e.agent === peerLower);
      // 3 fps of video over time, audio each step keeps the peer present.
      for (let i = 0; i < 80 && records().length < 2; i++) {
        frames += 3 * (PING_INTERVAL / 1000);
        sub.statsValue = { ...sub.statsValue, videoFrames: frames };
        sub.emitAudio(audioBlock());
        await s.store.liveLinks.checkHealth();
        s.clock.advance(PING_INTERVAL);
      }
      const r = records();
      expect(r).toHaveLength(2);
      expect(r[0].detail).toContain('carrier=live');
      expect(r[0].detail).toContain(' fps=- ');
      expect(r[1].detail).toMatch(/ fps=3 /);
    });

    it('a peer whose carrier is not live has no live part (control: the same peer before the link connects)', async () => {
      const s = await subscribedSeat();
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      const r = peerRecordOf(s);
      expect(r.carrier).not.toBe('live');
      expect(r.live).toBeNull();
    });

    it('the seat\'s live part reads the session stats, and is null with no session', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      const session = s.live.sessions[0];
      expect(seatRecordOf(s).live).toBeNull();
      session.statsOverride = { encoder: 'openh264', sourceFps: 30, pushErrors: 2, pageSkippedPushes: 4 };
      session.videoPushed = 9;
      session.audioPushed = 70;
      await s.store.liveLinks.checkHealth();
      expect(seatRecordOf(s).live).toEqual({
        enc: 'openh264', srcFps: 30, videoPushed: 9, audioPushed: 70, pushErrors: 2, skipped: 4,
      });
    });

    it('a session stats rejection keeps the old value', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      const session = s.live.sessions[0];
      session.statsOverride = { encoder: 'a' };
      await s.store.liveLinks.checkHealth();
      session.statsImpl = () => Promise.reject(new Error('host gone'));
      await s.store.liveLinks.checkHealth();
      expect(seatRecordOf(s).live?.enc).toBe('a');
    });

    it('a session stats read that never settles is asked once and blocks no peer read', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      const session = s.live.sessions[0];
      session.statsImpl = () => new Promise(() => {});
      subsOf(s)[0].statsValue = { ...subsOf(s)[0].statsValue, path: 'relay' };
      void s.store.liveLinks.checkHealth();
      void s.store.liveLinks.checkHealth();
      await flush();
      expect(session.statsCalls).toBe(1);
      expect(s.store._peerRecords.get(peerLower)?.liveStats?.path).toBe('relay');
    });

    it('the value is dropped when the session is lost', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      await s.store.liveLinks.checkHealth();
      expect(seatRecordOf(s).live).not.toBeNull();
      s.live.sessions[0].lose('network');
      expect(seatRecordOf(s).live).toBeNull();
    });

    it('the value is dropped when the session is stopped, and a read in flight does not bring it back', async () => {
      const s = await connectedSeatWith({ micMuted: true });
      const session = s.live.sessions[0];
      let release!: (v: any) => void;
      session.statsImpl = () => new Promise(r => { release = r; });
      const poll = s.store.liveLinks.checkHealth();
      await s.store.liveLinks.stop();
      release({ videoFramesPushed: 1, audioBlocksPushed: 1, pushErrors: 0, pageSkippedPushes: 0 });
      await poll;
      expect(seatRecordOf(s).live).toBeNull();
    });

    it('control: the fake session answers with what it was given', async () => {
      const s = await liveSeat();
      const session = s.live.sessions[0];
      session.statsOverride = { encoder: 'x' };
      expect((await session.stats()).encoder).toBe('x');
      session.statsImpl = () => Promise.reject(new Error('no'));
      await expect(session.stats()).rejects.toThrow('no');
    });
  });

  describe('the send path (Task 13)', () => {
    const OFF = { audio: false, audioSource: 'silence', video: false };

    const last = <T,>(xs: T[]): T | undefined => xs[xs.length - 1];

    /** The camera counts as live. The real source needs a device, and a
     *  stubbed lifecycle makes the capture reconciler try to open one and
     *  write `camera-open-failed`, so the store's one read is replaced. */
    function cameraLive(s: LiveSeat): void {
      (s.store as any)._cameraWantedAndLive = () => true;
    }

    it('captures only while a link attempts iroh-live', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      presenceTick(s);
      expect(s.sender.calls).toEqual([OFF]);
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      expect(subsOf(s)).toHaveLength(1);
      expect(s.sender.calls).toEqual([OFF, { audio: true, audioSource: 'silence', video: false }]);
      expect(s.sender.session).toBe(s.live.sessions[0]);
    });

    it('the microphone intent chooses the source: mic wanted gives audioSource mic', async () => {
      // The capture reconciler tries a microphone this fake host lacks.
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s = await liveSeat({ preference: 'live-first' });
      (s.store as any)._applyIntent({ type: 'audio-on' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      expect(last(s.sender.calls)).toEqual({ audio: true, audioSource: 'mic', video: false });
      quiet.mockRestore();
    });

    it('a system-audio share alone also chooses the microphone output', async () => {
      // The capture reconciler tries a microphone this fake host lacks.
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s = await liveSeat({ preference: 'live-first' });
      (s.store as any)._applyIntent({ type: 'system-audio-on' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      expect(last(s.sender.calls)).toEqual({ audio: true, audioSource: 'mic', video: false });
      quiet.mockRestore();
    });

    it('asks the sender on every tick (control for the recording fake)', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      presenceTick(s);
      const before = s.sender.reconciles;
      presenceTick(s);
      expect(s.sender.reconciles).toBe(before + 1);
      expect(s.sender.calls).toEqual([OFF]);
    });

    it('publishes video when the camera is on and a link attempts iroh-live', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      cameraLive(s);
      presenceTick(s);
      // No live attempt yet: the camera alone publishes nothing.
      expect(last(s.sender.calls)).toEqual(OFF);
      expect(last(s.live.sessions[0].publishing)).toEqual({ audio: true, video: false });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      expect(last(s.sender.calls)).toEqual({ audio: true, audioSource: 'silence', video: true });
      expect(last(s.live.sessions[0].publishing)).toEqual({ audio: true, video: true });
    });

    it('stops capture when the last live attempt ends', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      cameraLive(s);
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      expect(last(s.sender.calls)?.audio).toBe(true);
      await s.store.setMediaPreference('webrtc-first');
      presenceTick(s);
      expect(last(s.sender.calls)).toEqual(OFF);
      expect(last(s.live.sessions[0].publishing)).toEqual({ audio: true, video: false });
    });

    it('final review I6: a camera gesture reconciles the sender in the same turn', async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s = await liveSeat({ preference: 'live-first' });
      (s.store as any)._cameraWantedAndLive = () => get(s.store._localIntent).camera.wanted;
      // This fake host has no camera: keep the reconciler from writing
      // camera-open-failed, so the intent stays as the gestures set it.
      (s.store as any).captureReconciler.tick = async () => {};
      (s.store as any)._cameraOpenFailed = () => {};
      (s.store as any)._applyIntent({ type: 'video-on' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      expect(last(s.sender.calls)?.video).toBe(true);
      s.store.videoOff();
      expect(last(s.sender.calls)?.video).toBe(false);
      await s.store.videoOn();
      expect(last(s.sender.calls)?.video).toBe(true);
      quiet.mockRestore();
    });

    it('final review I6: a microphone gesture reconciles the sender in the same turn', async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s = await liveSeat({ preference: 'live-first' });
      (s.store as any).captureReconciler.tick = async () => {};
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      const before = s.sender.reconciles;
      await s.store.audioOn(true);
      expect(last(s.sender.calls)?.audioSource).toBe('mic');
      expect(s.sender.reconciles).toBeGreaterThan(before);
      const afterOn = s.sender.reconciles;
      await s.store.audioOff();
      expect(s.sender.reconciles).toBeGreaterThan(afterOn);
      quiet.mockRestore();
    });

    it('a lost session stops the sender', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      const stops = s.sender.stops;
      s.live.sessions[0].lose('host gone');
      expect(s.sender.stops).toBe(stops + 1);
      presenceTick(s);
      expect(s.sender.stops).toBe(stops + 1);
    });

    it('stop() stops the sender', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      presenceTick(s);
      const stops = s.sender.stops;
      await s.store.liveLinks.stop();
      expect(s.sender.stops).toBe(stops + 1);
    });

    it('a store with no live sender ticks without one', async () => {
      const clock = new ManualClock(1_000_000);
      const fakes = makeFakeDeps({ clock, myPubKey, liveMedia: new FakeLiveMedia(ME_ID) });
      delete fakes.deps.liveSender;
      const store = new StreamsStore(fakes.deps, new FakeLogger().asPresenceLogger());
      store.start();
      live.push(store);
      await flush();
      clock.advance(PING_INTERVAL);
      expect(fakes.sender.reconciles).toBe(0);
    });
  });

  describe('the live carrier (Task 14): the receive path', () => {
    const block = (v: number): Float32Array => new Float32Array(960).fill(v);
    const frame = () => ({ width: 4, height: 2, data: new Uint8Array(12) });

    it('an audio block of the current subscription plays for that peer, and stamps', async () => {
      const s = await connectedSeat();
      subsOf(s)[0].emitAudio(block(0.25));
      expect(s.audioOut.plays).toHaveLength(1);
      expect(s.audioOut.plays[0].peer).toBe(peerLower);
      expect(s.audioOut.plays[0].samples[0]).toBeCloseTo(0.25, 6);
      expect(s.store._peerRecords.get(peerLower)?.liveLastAudioMs).toBe(s.clock.now());
    });

    it('a block from a handle that is not the current one plays nothing and stamps nothing', async () => {
      const s = await connectedSeat();
      const sub = subsOf(s)[0];
      s.store.liveLinks.onPeerLeave(peerLower);
      const stampBefore = s.store._peerRecords.get(peerLower)?.liveLastAudioMs;
      sub.emitLateAudio(block(0.25));
      expect(s.audioOut.plays).toHaveLength(0);
      expect(s.store._peerRecords.get(peerLower)?.liveLastAudioMs).toBe(stampBefore);
    });

    it('every place that clears the handle drops the playout for the peer', async () => {
      const left = await connectedSeat();
      left.store.liveLinks.onPeerLeave(peerLower);
      expect(left.audioOut.drops).toContain(peerLower);

      const failed = await connectedSeat();
      subsOf(failed)[0].emitState({ state: 'failed', reason: 'gone' });
      expect(failed.audioOut.drops).toContain(peerLower);

      const lost = await connectedSeat();
      lost.live.sessions[0].lose('host ended');
      expect(lost.audioOut.drops).toContain(peerLower);

      const stopped = await connectedSeat();
      await stopped.store.liveLinks.stop();
      expect(stopped.audioOut.drops).toContain(peerLower);

      const still = await connectedSeat();
      expect(still.audioOut.drops).toEqual([]);
    });

    describe('only the active carrier plays and paints', () => {
      it('(a) our half connected, the peer half not reported: plays and paints (final review I2), and stamps', async () => {
        const s = await subscribedSeat();
        ourHalfUp(subsOf(s)[0]);
        const got: unknown[] = [];
        s.store.liveLinks.onVideo(peerLower, f => got.push(f));
        subsOf(s)[0].emitAudio(block(0.5));
        subsOf(s)[0].emitVideo(frame());
        expect(s.audioOut.plays).toHaveLength(1);
        expect(got).toHaveLength(1);
        const rec = s.store._peerRecords.get(peerLower);
        expect(rec?.liveLastAudioMs).toBe(s.clock.now());
        expect(rec?.liveLastVideoMs).toBe(s.clock.now());
      });

      it('(b) both halves connected: both are delivered', async () => {
        const s = await connectedSeat();
        const got: unknown[] = [];
        s.store.liveLinks.onVideo(peerLower, f => got.push(f));
        subsOf(s)[0].emitAudio(block(0.5));
        subsOf(s)[0].emitVideo(frame());
        expect(s.audioOut.plays).toHaveLength(1);
        expect(got).toHaveLength(1);
      });

      it('(c) both halves connected plus a connected WebRTC slot, webrtc-first: not delivered', async () => {
        const s = await connectedSeat();
        await s.store.setMediaPreference('webrtc-first');
        s.transports.media!.emitPhase(peerLower, 'c-1', 'signaling');
        s.transports.media!.emitPhase(peerLower, 'c-1', 'connected', 'signaling');
        expect(get(s.store._openConnections)[peerLower]?.connected).toBe(true);
        const got: unknown[] = [];
        s.store.liveLinks.onVideo(peerLower, f => got.push(f));
        subsOf(s)[0].emitAudio(block(0.5));
        subsOf(s)[0].emitVideo(frame());
        expect(s.audioOut.plays).toEqual([]);
        expect(got).toEqual([]);
      });

      it('(d) the peer half fails while the handle is kept: our half still plays until the next tick closes the handle, which drops the playout once', async () => {
        const s = await connectedSeat();
        subsOf(s)[0].emitAudio(block(0.5));
        expect(s.audioOut.plays).toHaveLength(1);
        await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'failed' });
        expect(s.store._peerRecords.get(peerLower)?.liveSub).toBe(subsOf(s)[0]);
        expect(s.audioOut.drops).toEqual([]);
        subsOf(s)[0].emitAudio(block(0.5));
        expect(s.audioOut.plays).toHaveLength(2);
        presenceTick(s);
        expect(subsOf(s)[0].closed).toBe(true);
        expect(s.audioOut.drops).toEqual([peerLower]);
        subsOf(s)[0].emitLateAudio(block(0.5));
        expect(s.audioOut.plays).toHaveLength(2);
      });
    });

    it('toggleSoftMute reaches the playout, both ways', async () => {
      const s = await connectedSeat();
      s.store.toggleSoftMute(peerLower);
      s.store.toggleSoftMute(peerLower);
      expect(s.audioOut.muteCalls).toEqual([
        { peer: peerLower, muted: true },
        { peer: peerLower, muted: false },
      ]);
    });

    it('a peer muted before its live audio starts is muted before its first block', async () => {
      const s = await subscribedSeat();
      s.store.toggleSoftMute(peerLower);
      ourHalfUp(subsOf(s)[0]);
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
      subsOf(s)[0].emitAudio(block(0.1));
      expect(s.audioOut.events).toEqual([`mute ${peerLower} true`, `play ${peerLower}`]);
    });

    it('audioLevelFor reads the playout level while the carrier is live, and 0 once the block is old', async () => {
      const s = await connectedSeat();
      expect(s.store.liveLinks.liveLinkFor(peerLower)).toEqual({ rx: 'connected', peerRx: 'connected' });
      s.audioOut.levels.set(peerLower, 0.7);
      subsOf(s)[0].emitAudio(block(0.7));
      expect(s.store.audioLevelFor(peerLower)).toBe(0.7);
      s.clock.advance(SIGNALS_LEVEL_HOLD_MS);
      expect(s.store.audioLevelFor(peerLower)).toBe(0);
    });

    it('onVideo delivers frames of the current handle to every listener, once per frame', async () => {
      const s = await connectedSeat();
      const a: unknown[] = [];
      const b: unknown[] = [];
      const offA = s.store.liveLinks.onVideo(peerLower, f => a.push(f));
      s.store.liveLinks.onVideo(peerLower, f => b.push(f));
      subsOf(s)[0].emitVideo(frame());
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(1);
      offA();
      subsOf(s)[0].emitVideo(frame());
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(2);
      expect(s.store._peerRecords.get(peerLower)?.liveLastVideoMs).toBe(s.clock.now());
    });

    it('a listener that throws stops no other listener and not the stamp', async () => {
      const s = await connectedSeat();
      const got: unknown[] = [];
      s.store.liveLinks.onVideo(peerLower, () => {
        throw new Error('listener bug');
      });
      s.store.liveLinks.onVideo(peerLower, f => got.push(f));
      subsOf(s)[0].emitVideo(frame());
      expect(got).toHaveLength(1);
      expect(s.store._peerRecords.get(peerLower)?.liveLastVideoMs).toBe(s.clock.now());
    });

    it('a frame from a handle that is not the current one reaches no listener', async () => {
      const s = await connectedSeat();
      const got: unknown[] = [];
      s.store.liveLinks.onVideo(peerLower, f => got.push(f));
      const sub = subsOf(s)[0];
      s.store.liveLinks.onPeerLeave(peerLower);
      sub.emitVideo(frame());
      expect(got).toEqual([]);
    });
  });

  describe('playout keys on our receive half (final review I2 and I4)', () => {
    const block = (v: number): Float32Array => new Float32Array(960).fill(v);

    it('I4: the handle connected alone leaves our half connecting until the first audio block', async () => {
      const s = await subscribedSeat();
      subsOf(s)[0].emitState({ state: 'connected' });
      expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connecting');
      expect(s.store.peerLinkFor(peerLower).liveRx).toBe('connecting');
      subsOf(s)[0].emitAudio(block(0.2));
      expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connected');
      expect(s.store.peerLinkFor(peerLower).liveRx).toBe('connected');
    });

    it('I4: audio before the handle state counts once the handle connects', async () => {
      const s = await subscribedSeat();
      subsOf(s)[0].emitAudio(block(0.2));
      expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connecting');
      subsOf(s)[0].emitState({ state: 'connected' });
      expect(s.store._peerRecords.get(peerLower)?.liveRx).toBe('connected');
    });

    it('I4: a link with live as the only candidate and no audio stays on signals', async () => {
      const s = await liveSeat({ hostWebrtc: false });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      presenceTick(s);
      subsOf(s)[0].emitState({ state: 'connected' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
      for (let i = 0; i < 8; i++) {
        expect(targets(s).has(peerLower)).toBe(true);
        expect(s.store.liveCarrierFor(peerLower)).toBe(false);
        presenceTick(s);
        await s.store.liveLinks.checkHealth();
      }
      expect(carrierSwitches(s)).toEqual([]);
      expect(s.audioOut.plays).toEqual([]);
    });

    it('I2: our half up, the peer half not yet reported: live plays, its signals voice is muted, it stays a signals target', async () => {
      const s = await subscribedSeat();
      subsOf(s)[0].emitState({ state: 'connected' });
      expect(voiceController.isPeerMuted(peerLower)).toBe(false);
      subsOf(s)[0].emitAudio(block(0.3));
      expect(s.audioOut.plays).toHaveLength(1);
      expect(voiceController.isPeerMuted(peerLower)).toBe(true);
      expect(s.store.livePlayoutFor(peerLower)).toBe(true);
      expect(targets(s).has(peerLower)).toBe(true);
      expect(s.store.statsFor(peerLower).carrier).not.toBe('live');
    });

    it('I2: the peer half reported first, ours not up: nothing plays live, signals voice is heard', async () => {
      const s = await subscribedSeat();
      subsOf(s)[0].emitState({ state: 'connected' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
      expect(s.store.livePlayoutFor(peerLower)).toBe(false);
      expect(voiceController.isPeerMuted(peerLower)).toBe(false);
      expect(targets(s).has(peerLower)).toBe(true);
      // Our first block: we play, mute its signals voice, and leave signals.
      subsOf(s)[0].emitAudio(block(0.3));
      expect(s.audioOut.plays).toHaveLength(1);
      expect(voiceController.isPeerMuted(peerLower)).toBe(true);
      expect(targets(s).has(peerLower)).toBe(false);
    });

    it('I2: the signals voice mute follows the link down, and soft mute keeps its own say', async () => {
      const s = await subscribedSeat();
      subsOf(s)[0].emitState({ state: 'connected' });
      subsOf(s)[0].emitAudio(block(0.3));
      expect(voiceController.isPeerMuted(peerLower)).toBe(true);
      // A soft mute and unmute while live plays leave the peer muted.
      s.store.toggleSoftMute(peerLower);
      s.store.toggleSoftMute(peerLower);
      expect(voiceController.isPeerMuted(peerLower)).toBe(true);
      subsOf(s)[0].emitState({ state: 'failed', reason: 'gone' });
      expect(voiceController.isPeerMuted(peerLower)).toBe(false);
      s.store.toggleSoftMute(peerLower);
      expect(voiceController.isPeerMuted(peerLower)).toBe(true);
    });

    it('I2: a connected WebRTC slot plays instead of live', async () => {
      const s = await subscribedSeat();
      subsOf(s)[0].emitState({ state: 'connected' });
      subsOf(s)[0].emitAudio(block(0.3));
      s.transports.media!.emitPhase(peerLower, 'c-1', 'signaling');
      s.transports.media!.emitPhase(peerLower, 'c-1', 'connected', 'signaling');
      expect(s.store.livePlayoutFor(peerLower)).toBe(false);
      expect(voiceController.isPeerMuted(peerLower)).toBe(false);
      subsOf(s)[0].emitAudio(block(0.3));
      expect(s.audioOut.plays).toHaveLength(1);
    });

    it('M2: a sync throw from subscribe for one peer skips neither the other peer nor the sender', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s, B_ID) });
      await liveSeatPong(s, peerAKey, { endpoint: endpointOf(s, C_ID) });
      const session = s.live.sessions[0];
      const real = session.subscribe.bind(session);
      session.subscribe = (origin, opts) => {
        if (origin.endpointId === B_ID) throw new Error('subscribe blew up');
        return real(origin, opts);
      };
      const before = s.sender.reconciles;
      expect(() => presenceTick(s)).not.toThrow();
      expect(subsOf(s).map(x => x.origin.endpointId)).toEqual([C_ID]);
      expect(s.sender.reconciles).toBe(before + 1);
      expect(s.logger.customMessages.some(m => m.includes('subscribe blew up'))).toBe(true);
    });

    it('M2: a sync throw from setAudience or the sender is logged and stops nothing', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s) });
      const session = s.live.sessions[0];
      session.setAudience = () => { throw new Error('audience blew up'); };
      s.sender.reconcile = () => { throw new Error('sender blew up'); };
      expect(() => presenceTick(s)).not.toThrow();
      expect(subsOf(s)).toHaveLength(1);
      await flush();
      expect(s.logger.customMessages.some(m => m.includes('audience blew up'))).toBe(true);
      expect(s.logger.customMessages.some(m => m.includes('sender blew up'))).toBe(true);
    });

    it('M3: a throwing handle close skips neither the session close in stop() nor the record clear in a row', async () => {
      const s = await connectedSeat();
      subsOf(s)[0].close = () => { throw new Error('close blew up'); };
      // A row: the peer leaves.
      s.store.liveLinks.onPeerLeave(peerLower);
      expect(s.store._peerRecords.get(peerLower)?.liveSub).toBeUndefined();
      expect(get(s.store.liveLinks._liveLinks)[peerLower]).toBeUndefined();

      const t = await connectedSeat();
      subsOf(t)[0].close = () => { throw new Error('close blew up'); };
      await t.store.liveLinks.stop();
      expect(t.live.sessions[0].closed).toBe(true);
      expect(t.store._peerRecords.get(peerLower)?.liveSub).toBeUndefined();
    });

    it('render pin: room-view repaints on a live link change through _presentPeers, which derives from _liveLinks', async () => {
      const src = (await import('node:fs')).readFileSync('src/room/room-view.ts', 'utf8');
      expect(src).toMatch(/_presentPeers = new StoreSubscriber\(\s*this,\s*\(\) => this\.streamsStore\._presentPeers,/);
      const s = await subscribedSeat();
      let fired = 0;
      const unsub = s.store._presentPeers.subscribe(() => { fired++; });
      const before = fired;
      ourHalfUp(subsOf(s)[0]);
      expect(get(s.store.liveLinks._liveLinks)[peerLower]?.rx).toBe('connected');
      expect(fired).toBeGreaterThan(before);
      unsub();
    });

    it('M5: a pong with no data still reaches the pong drive', async () => {
      const s = await liveSeat({ preference: 'live-first' });
      const drive = vi.spyOn(s.store.mediaLinks, 'drivePong');
      const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await s.bus.deliver(message(peerLowerKey, 'PongUi', JSON.stringify({ formatVersion: 1 })));
      expect(drive).toHaveBeenCalledTimes(1);
      quiet.mockRestore();
    });

    it('I5: one LiveLink line per change of attempt, our half or the peer half', async () => {
      const s = await subscribedSeat();
      const lines = () => s.logger.customMessages.filter(m => m.startsWith('LiveLink '));
      const p = peerLower.slice(0, 8);
      const first = [
        `LiveLink peer=${p} att=live rx=- prx=-`,
        `LiveLink peer=${p} att=live rx=connecting prx=-`,
      ];
      expect(lines()).toEqual(first);
      presenceTick(s);
      expect(lines()).toEqual(first);
      ourHalfUp(subsOf(s)[0]);
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected' });
      expect(lines()).toEqual([
        ...first,
        `LiveLink peer=${p} att=live rx=connected prx=-`,
        `LiveLink peer=${p} att=live rx=connected prx=connected`,
      ]);
    });

    it('I2: a pong older than the last applied one does not change the peer half', async () => {
      const s = await subscribedSeat();
      const t = s.clock.now() + 10_000;
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected', at: t });
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connecting', at: t - 1 });
      expect(s.store._peerRecords.get(peerLower)?.livePeerRx).toBe('connected');
      // Control: a pong at the same or a later stamp is applied.
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connecting', at: t + 1 });
      expect(s.store._peerRecords.get(peerLower)?.livePeerRx).toBe('connecting');
      // A pong with no stamp is applied as before.
      await liveSeatPong(s, peerLowerKey, { endpoint: endpointOf(s), liveRx: 'connected', at: null });
      expect(s.store._peerRecords.get(peerLower)?.livePeerRx).toBe('connected');
    });
  });
});
