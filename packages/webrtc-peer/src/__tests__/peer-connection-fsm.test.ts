import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PeerConnectionFSM, NEGOTIATION_NOTE_FIRST, NEGOTIATION_NOTE_EVERY } from '../peer-connection-fsm';
import type { PeerConnectionFSMOptions } from '../peer-connection-fsm';
import { DefaultReconnectPolicy } from '../reconnect-policy';
import { DEFAULT_CONFIG } from '../types';
import type { ConnectionPhase, EstablishmentTimeline, FSMTransitionEntry } from '../types';
import { MockRTCPeerConnection, createMockStream } from './test-helpers';

function createFSM(overrides: Partial<PeerConnectionFSMOptions> = {}) {
  const transitionLog: FSMTransitionEntry[] = [];
  const onSignal = vi.fn();
  let _mockPc: MockRTCPeerConnection | undefined;

  const fsm = new PeerConnectionFSM({
    remoteAgent: 'agent-abc123',
    connectionId: 'conn-001',
    polite: true,
    onSignal,
    onTransition: (entry) => transitionLog.push(entry),
    createPeerConnection: (config) => {
      _mockPc = new MockRTCPeerConnection(config);
      return _mockPc as unknown as RTCPeerConnection;
    },
    ...overrides,
  });

  // Return object with getter — do NOT destructure mockPc, use ctx.mockPc
  return {
    fsm,
    get mockPc(): MockRTCPeerConnection { return _mockPc!; },
    transitionLog,
    onSignal,
  };
}

/** Helper: advance FSM to connected state */
async function getConnectedFSM(overrides: Partial<PeerConnectionFSMOptions> = {}) {
  const ctx = createFSM(overrides);
  ctx.fsm.connect();
  // SDP exchange — answer brings signaling back to stable → connecting
  await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
  expect(ctx.fsm.state).toBe('connecting');

  // Composite readiness: ICE + DTLS + data channel
  ctx.mockPc.simulateConnectionState('connected');
  const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
  if (dc?.simulateOpen) dc.simulateOpen();

  expect(ctx.fsm.state).toBe('connected');
  return ctx;
}

describe('PeerConnectionFSM', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('initial state', () => {
    it('starts in idle state', () => {
      const ctx = createFSM();
      expect(ctx.fsm.state).toBe('idle');
    });

    it('has no peer initially', () => {
      const ctx = createFSM();
      expect(ctx.fsm.peer).toBeNull();
    });

    it('view model shows idle phase', () => {
      const ctx = createFSM();
      const vm = ctx.fsm.viewModel;
      expect(vm.phase).toBe('idle');
      expect(vm.statusText).toBe('Not connected');
      expect(vm.healthy).toBe(false);
      expect(vm.retry).toBeNull();
      expect(vm.quality).toBeNull();
      expect(vm.tracks).toBeNull();
    });
  });

  describe('valid transitions', () => {
    it('idle → signaling on connect()', () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      expect(ctx.fsm.state).toBe('signaling');
      expect(ctx.fsm.peer).not.toBeNull();
      // Transition log: idle→signaling + "new peer session" entry
      expect(ctx.transitionLog.length).toBeGreaterThanOrEqual(1);
      expect(ctx.transitionLog[0].fromState).toBe('idle');
      expect(ctx.transitionLog[0].toState).toBe('signaling');
    });

    it('idle → signaling (then auto-advances) on receiving remote offer', async () => {
      const ctx = createFSM();
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'remote-offer' });

      // Receiving an offer auto-transitions to signaling, then the mock immediately
      // processes setRemoteDescription + setLocalDescription which brings signaling
      // back to stable, advancing to connecting
      expect(ctx.fsm.peer).not.toBeNull();
      // Should have gone through signaling
      const signalingTransition = ctx.transitionLog.find(t => t.toState === 'signaling');
      expect(signalingTransition).toBeDefined();
    });

    it('signaling → connecting when SDP exchange completes', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });

      expect(ctx.fsm.state).toBe('connecting');
      const connectingTransition = ctx.transitionLog.find(t => t.toState === 'connecting');
      expect(connectingTransition).toBeDefined();
      expect(connectingTransition!.trigger).toContain('signaling stable');
    });

    it('connecting → connected on media readiness (ICE + DTLS), before the data channel opens', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      // ICE + DTLS connected — media can flow now (§6.1). The data channel is
      // deliberately left closed; it is no longer a gate on `connected`.
      ctx.mockPc.simulateConnectionState('connected');

      expect(ctx.fsm.state).toBe('connected');
      expect(ctx.fsm.viewModel.dataChannelReady).toBe(false);
      const connectedTransition = ctx.transitionLog.find(t => t.toState === 'connected');
      expect(connectedTransition).toBeDefined();
      expect(connectedTransition!.trigger).toContain('media readiness');

      // When the channel later opens, the readiness flag flips without any
      // phase change.
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');
      expect(ctx.fsm.viewModel.dataChannelReady).toBe(true);
    });

    it('emits a single establishment-timeline with per-stage ms on reaching connected (§6.6)', async () => {
      const ctx = createFSM();
      const timelines: EstablishmentTimeline[] = [];
      ctx.fsm.on('establishment-timeline', (e) => timelines.push(e.data as EstablishmentTimeline));

      ctx.fsm.connect(); // establishment start (t0)
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      vi.advanceTimersByTime(100);
      ctx.mockPc.simulateIceConnectionState('connected'); // ICE up at +100
      vi.advanceTimersByTime(50);
      ctx.mockPc.simulateConnectionState('connected');    // DTLS+connected at +150

      expect(ctx.fsm.state).toBe('connected');
      expect(timelines).toHaveLength(1);
      const tl = timelines[0];
      expect(tl.wasReconnect).toBe(false);
      expect(tl.iceMs).toBe(100);
      expect(tl.dtlsMs).toBe(150);
      expect(tl.connectedMs).toBe(150);
      // Promotion happens on ICE+DTLS, so the data channel isn't open yet.
      expect(tl.dataChannelMs).toBeNull();

      // The DC opening later does NOT emit a second timeline.
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(timelines).toHaveLength(1);
    });

    it('connected → reconnecting on ICE disconnection (after grace)', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      // 'disconnected' is recoverable — FSM stays in connected during grace
      expect(ctx.fsm.state).toBe('connected');

      // Advance past iceDisconnectedGraceMs (default 15_000)
      vi.advanceTimersByTime(15_001);

      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('connected → reconnecting on ICE failure', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('failed');

      // 'failed' bypasses the grace
      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('connected → reconnecting on connectionState=failed (not terminal)', async () => {
      const ctx = await getConnectedFSM();

      // connectionState 'failed' is recoverable, not a dead end — the bounded
      // retry count, not the first failure, is what eventually reaches 'failed'.
      ctx.mockPc.simulateConnectionState('failed');

      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('connectionState=failed with ICE healthy is attributed to DTLS (full reconnect)', async () => {
      const ctx = await getConnectedFSM();

      // ICE provably connected, then the aggregate connectionState fails:
      // the only transport left to blame is DTLS → full-reconnect strategy.
      ctx.mockPc.simulateIceConnectionState('connected');
      ctx.mockPc.simulateConnectionState('failed');

      expect(ctx.fsm.state).toBe('reconnecting');
      expect(ctx.fsm.viewModel.retry?.strategy).toBe('full-reconnect');
    });

    it('ICE transport failure is attributed to ICE (ice restart first)', async () => {
      const ctx = await getConnectedFSM();

      // iceConnectionState 'failed' is an ICE failure regardless of any
      // aggregate connectionState — recover via the fast-path ICE restart.
      ctx.mockPc.simulateIceConnectionState('failed');

      expect(ctx.fsm.state).toBe('reconnecting');
      expect(ctx.fsm.viewModel.retry?.strategy).toBe('ice-restart');
    });

    it('connected → reconnecting on iceConnectionState=closed', async () => {
      const ctx = await getConnectedFSM();

      // 'closed' used to be lumped in with 'new'/'checking' as benign, so an
      // externally-closed pc left the FSM claiming `connected` forever with
      // no phase change to tell anyone otherwise
      // (MAINTAINABILITY_ASSESSMENT.md §3.12).
      ctx.mockPc.simulateIceConnectionState('closed');

      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('iceConnectionState=closed forces a full reconnect, not an ICE restart', async () => {
      const ctx = await getConnectedFSM();

      // restartIce() on a closed pc does nothing; only a fresh peer recovers.
      ctx.mockPc.simulateIceConnectionState('closed');

      expect(ctx.fsm.viewModel.retry?.strategy).toBe('full-reconnect');
    });

    it('our own close does not re-enter recovery when the pc reports ICE closed', async () => {
      const ctx = await getConnectedFSM();

      // `_onEnterState('closed')` sets the state before destroying the peer,
      // and `_handleTransportFailure` only acts from connected/connecting, so
      // a self-inflicted ICE 'closed' must stay terminal.
      ctx.fsm.close('peer left');
      ctx.mockPc.simulateIceConnectionState('closed');

      expect(ctx.fsm.state).toBe('closed');
    });

    it('connected → closed on explicit close', async () => {
      const ctx = await getConnectedFSM();

      ctx.fsm.close('peer left');

      expect(ctx.fsm.state).toBe('closed');
    });

    it('signaling → closed on explicit close', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.close('cancelled');

      expect(ctx.fsm.state).toBe('closed');
    });

    it('signaling → disconnected on SDP timeout', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      expect(ctx.fsm.state).toBe('signaling');

      vi.advanceTimersByTime(15_001);

      expect(ctx.fsm.state).toBe('disconnected');
    });

    it('connecting → disconnected on connection timeout', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      vi.advanceTimersByTime(7_001);

      expect(ctx.fsm.state).toBe('disconnected');
    });

    it('disconnected → signaling on retry (via connect)', () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      vi.advanceTimersByTime(15_001);
      expect(ctx.fsm.state).toBe('disconnected');

      ctx.fsm.connect();
      expect(ctx.fsm.state).toBe('signaling');
    });

    it('disconnected auto-retries with exponential backoff + jitter (attempt 0: 300-1299ms)', () => {
      // Declared change: flat 500-2000ms jitter replaced by exponential
      // backoff (base*2^attempt, capped, then jittered) — see the
      // 'spaces disconnected retries exponentially' test in the
      // 'reconnection' describe for the full attempt sequence.
      const ctx = createFSM();
      ctx.fsm.connect();
      // SDP timeout → disconnected
      vi.advanceTimersByTime(15_001);
      expect(ctx.fsm.state).toBe('disconnected');

      // Retry hasn't fired yet at 299ms (attempt 0 base delay alone is 300ms)
      vi.advanceTimersByTime(299);
      expect(ctx.fsm.state).toBe('disconnected');

      // By 1300ms the retry must have fired (attempt 0 max = 300 base + 999 jitter)
      vi.advanceTimersByTime(1001);
      expect(ctx.fsm.state).toBe('signaling');
    });

    it('failed → idle after cleanup timer', async () => {
      // Reach 'failed' the only way it now happens: reconnect retries exhausted.
      const policy = {
        maxAttempts: 1,
        nextRetryDelayMs: () => null,
        strategy: () => 'full-reconnect' as const,
      };
      const ctx = await getConnectedFSM({ reconnectPolicy: policy });

      // Transport failure → reconnecting → policy returns null → failed
      ctx.mockPc.simulateIceConnectionState('failed');
      expect(ctx.fsm.state).toBe('failed');

      // Cleanup timer (5s)
      vi.advanceTimersByTime(5_001);
      expect(ctx.fsm.state).toBe('idle');
    });
  });

  describe('invalid transitions (blocked)', () => {
    it('closed → signaling is blocked', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.close('test');
      expect(ctx.fsm.state).toBe('closed');

      ctx.fsm.connect();
      expect(ctx.fsm.state).toBe('closed');

      const blocked = ctx.transitionLog.find(t => t.trigger.includes('BLOCKED'));
      expect(blocked).toBeDefined();
      expect(blocked!.fromState).toBe('closed');
    });

    it('close is idempotent', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.close('first');
      ctx.fsm.close('second');

      expect(ctx.fsm.state).toBe('closed');
    });
  });

  describe('timer management', () => {
    it('cancels SDP timeout when transitioning to connecting', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      // Advance past original SDP timeout — should NOT go to disconnected from signaling
      // (connecting has its own 7s timeout)
      vi.advanceTimersByTime(7_001);
      // It should have gone to disconnected from the connecting timeout, not the signaling one
      // The key point is the SDP timeout was cancelled
      expect(ctx.fsm.state).toBe('disconnected');
      // Verify the transition was from connecting, not signaling
      const lastDisconnected = ctx.transitionLog.filter(t => t.toState === 'disconnected').pop();
      expect(lastDisconnected!.fromState).toBe('connecting');
    });

    it('cancels connection timeout when transitioning to connected', async () => {
      const ctx = await getConnectedFSM();

      // Advance past all timeouts — should stay connected
      vi.advanceTimersByTime(60_000);
      expect(ctx.fsm.state).toBe('connected');
    });

    it('cancels all timers on destroy', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.destroy();

      vi.advanceTimersByTime(60_000);
      // No errors, no transitions after destroy
    });
  });

  describe('reconnection', () => {
    it('attempts ICE restart first (fast path)', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      // Grace window — FSM stays in connected
      vi.advanceTimersByTime(15_001);
      expect(ctx.fsm.state).toBe('reconnecting');

      // First attempt: delay 0ms for attempt 0
      vi.advanceTimersByTime(1);
      expect(ctx.mockPc.restartIce).toHaveBeenCalled();
    });

    it('reconnection succeeds when ICE recovers (after grace expires)', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(15_001);
      expect(ctx.fsm.state).toBe('reconnecting');

      // Trigger reconnect attempt
      vi.advanceTimersByTime(1);

      // ICE recovers — fire connect event
      ctx.mockPc.simulateIceConnectionState('connected');
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.readyState === 'open') {
        // Already open, re-trigger readiness
        ctx.mockPc.simulateConnectionState('connected');
      }

      // The FSM should detect composite readiness and return to connected
      // (data channel was already open from initial connection)
      expect(ctx.fsm.state).toBe('connected');
    });

    it('escalates to full reconnect after ICE restart max attempts', async () => {
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({
          maxAttempts: 10,
          iceRestartMaxAttempts: 2,
        }),
      });
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');

      // ICE fails
      ctx.mockPc.simulateIceConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');

      // Attempt 0 (ICE restart, delay=0)
      vi.advanceTimersByTime(1);
      vi.advanceTimersByTime(7_001); // ICE restart timeout

      // Attempt 1 (ICE restart, delay=300+jitter)
      vi.advanceTimersByTime(2000);
      vi.advanceTimersByTime(7_001);

      // Attempt 2 should be full reconnect (delay=1200+jitter)
      vi.advanceTimersByTime(5000);

      // FSM should still be reconnecting (full reconnect in progress)
      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('goes to failed when retries are exhausted', async () => {
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 1, iceRestartMaxAttempts: 1 }),
      });
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(15_001); // grace expires
      expect(ctx.fsm.state).toBe('reconnecting');

      // Attempt 0 (ICE restart)
      vi.advanceTimersByTime(1);
      // ICE restart timeout
      vi.advanceTimersByTime(7_001);

      // Retries exhausted — should go to failed, not disconnected (which auto-retries)
      expect(ctx.fsm.state).toBe('failed');
    });

    it('gives up cleanly: retry limit reached in disconnected transitions to failed (not BLOCKED)', () => {
      // maxAttempts: 0 means the very first entry to 'disconnected' already
      // has _disconnectedRetryCount (0) >= maxAttempts (0), so the give-up
      // guard fires immediately instead of scheduling a jittered retry.
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 0 }),
      });
      ctx.fsm.connect();
      expect(ctx.fsm.state).toBe('signaling');

      // SDP exchange timeout: signaling → disconnected, which immediately
      // hits the exhausted retry-limit guard.
      vi.advanceTimersByTime(15_001);

      // Entering disconnected with the limit already hit must reach failed,
      // not get silently refused and left stuck in disconnected.
      expect(ctx.fsm.state).toBe('failed');
      expect(ctx.transitionLog.some(t => t.trigger.startsWith('BLOCKED:'))).toBe(false);
    });

    it('a connected path that dies and never recovers reaches failed within maxAttempts (bounded, no infinite churn)', async () => {
      // The headline reconnection scenario: an established connection's transport
      // dies (e.g. network change with no usable path) and never comes back.
      // Recovery must be BOUNDED — the FSM exhausts its retry budget and lands in
      // failed → idle, rather than spinning new peer sessions forever.
      const ctx = await getConnectedFSM({
        reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 3, iceRestartMaxAttempts: 1 }),
      });

      // Transport fails and the mock never re-connects (no driven 'connect').
      ctx.mockPc.simulateConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');

      // Drive every retry + attempt-timeout timer to completion.
      await vi.advanceTimersByTimeAsync(120_000);

      // Terminal: failed, or idle after the failed→idle cleanup timer.
      expect(['failed', 'idle']).toContain(ctx.fsm.state);

      // Full-reconnect attempts are bounded by the policy's maxAttempts (3),
      // not unbounded — this is the "no infinite churn" guarantee.
      const fullReconnects = ctx.transitionLog.filter(t =>
        t.trigger.includes('(full reconnect)'),
      ).length;
      expect(fullReconnects).toBeLessThanOrEqual(3);
      expect(fullReconnects).toBeGreaterThan(0);
    });

    it('resets reconnect count on successful reconnection', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(15_001); // grace expires → reconnecting
      vi.advanceTimersByTime(1); // first reconnect attempt

      // Recover
      ctx.mockPc.simulateIceConnectionState('connected');
      ctx.mockPc.simulateConnectionState('connected');

      expect(ctx.fsm.state).toBe('connected');
      expect(ctx.fsm.viewModel.retry).toBeNull();
    });

    it('spaces disconnected retries exponentially (base*2^n, capped, jittered)', () => {
      // Deterministic jitter = 0 so only the exponential component is checked.
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
      try {
        const ctx = createFSM();
        ctx.fsm.connect();

        // Expected delay per disconnected entry: min(7000, 300*2^attempt).
        const expectedDelays = [300, 600, 1200, 2400, 4800, 7000]; // attempt 5: 9600 -> capped

        for (const delay of expectedDelays) {
          // SDP exchange timeout (signaling → disconnected) arms the retry timer.
          // Advance by exactly the timeout so no slop bleeds into the retry
          // timer's own countdown checked immediately below.
          vi.advanceTimersByTime(DEFAULT_CONFIG.sdpExchangeTimeoutMs);
          expect(ctx.fsm.state).toBe('disconnected');

          // Retry has not fired one tick before the expected delay.
          vi.advanceTimersByTime(delay - 1);
          expect(ctx.fsm.state).toBe('disconnected');

          // Retry fires exactly at the expected delay, returning to signaling.
          vi.advanceTimersByTime(1);
          expect(ctx.fsm.state).toBe('signaling');
        }
      } finally {
        randomSpy.mockRestore();
      }
    });
  });

  describe('view model', () => {
    it('updates on state transitions', () => {
      const ctx = createFSM();
      const phases: ConnectionPhase[] = [];

      ctx.fsm.onViewModelChange((vm) => {
        phases.push(vm.phase);
      });

      ctx.fsm.connect();

      expect(phases).toContain('idle');
      expect(phases).toContain('signaling');
    });

    it('shows progress in signaling phase', () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      const vm = ctx.fsm.viewModel;
      expect(vm.phase).toBe('signaling');
      expect(vm.progress).toBeGreaterThanOrEqual(0);
      expect(vm.progress).toBeLessThanOrEqual(1);
    });

    it('shows retry info when reconnecting', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      // Advance past grace; the cascading reconnect-attempt (delay=0)
      // fires too, so the first attempt has begun by the time we read.
      vi.advanceTimersByTime(15_001);

      const vm = ctx.fsm.viewModel;
      expect(vm.phase).toBe('reconnecting');
      expect(vm.retry).not.toBeNull();
      expect(vm.retry!.attemptNumber).toBe(1);
      expect(vm.retry!.maxAttempts).toBe(10);
      expect(vm.statusText).toContain('Reconnecting');
    });

    it('shows quality info when connected', async () => {
      const ctx = await getConnectedFSM();

      const vm = ctx.fsm.viewModel;
      expect(vm.phase).toBe('connected');
      expect(vm.quality).not.toBeNull();
      expect(vm.healthy).toBe(true);
    });

    it('tracks sending/receiving state', async () => {
      const ctx = createFSM();
      const stream = createMockStream(true, true);
      ctx.fsm.connect(stream);

      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();

      const vm = ctx.fsm.viewModel;
      expect(vm.tracks).not.toBeNull();
      expect(vm.tracks!.audioSending).toBe(true);
      expect(vm.tracks!.videoSending).toBe(true);
    });

    it('unsubscribe works', () => {
      const ctx = createFSM();
      const listener = vi.fn();
      const unsub = ctx.fsm.onViewModelChange(listener);

      expect(listener).toHaveBeenCalledTimes(1);

      unsub();
      ctx.fsm.connect();

      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe('transition logging', () => {
    it('logs every valid transition with metadata', () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      // First entry is the transition, second is the "new peer session" entry
      expect(ctx.transitionLog.length).toBeGreaterThanOrEqual(1);
      expect(ctx.transitionLog[0]).toMatchObject({
        fromState: 'idle',
        toState: 'signaling',
        trigger: 'connect() called',
        remoteAgent: 'agent-abc123',
        connectionId: 'conn-001',
      });
      expect(ctx.transitionLog[0].timestamp).toBeGreaterThan(0);
      expect(ctx.transitionLog[0].transportSnapshot).toBeDefined();
      // Entry action log includes peerSessionId
      const sessionEntry = ctx.transitionLog.find(e => e.trigger.includes('new peer session'));
      expect(sessionEntry).toBeDefined();
      expect(sessionEntry!.peerSessionId).toBe(1);
    });

    it('logs blocked transitions with BLOCKED prefix', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.close('test');
      ctx.fsm.connect();

      const blocked = ctx.transitionLog.find(t => t.trigger.includes('BLOCKED'));
      expect(blocked).toBeDefined();
      expect(blocked!.fromState).toBe('closed');
      expect(blocked!.toState).toBe('signaling');
    });
  });

  describe('destroy', () => {
    it('prevents further operations', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.destroy();

      // connect should be a no-op
      ctx.fsm.connect();
    });

    it('clears all timers', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      ctx.fsm.destroy();

      vi.advanceTimersByTime(60_000);
    });

    it('destroys the peer', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      const peer = ctx.fsm.peer;
      expect(peer).not.toBeNull();

      ctx.fsm.destroy();
      expect(peer!.destroyed).toBe(true);
    });
  });

  describe('media management', () => {
    it('addLocalStream adds tracks when peer exists', () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      const stream = createMockStream(true, true);
      ctx.fsm.addLocalStream(stream);

      expect(ctx.mockPc.addTrack).toHaveBeenCalledTimes(2);
    });

    it('send delegates to peer data channel', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      // No data channel open yet, but send should not throw
      ctx.fsm.send('hello');
    });
  });

  describe('reconnect policy', () => {
    it('uses default policy with quadratic backoff', () => {
      const policy = new DefaultReconnectPolicy();

      expect(policy.nextRetryDelayMs({
        retryCount: 0, elapsedMs: 0, retryReason: 'ice-failed', lastStrategy: 'ice-restart',
      })).toBe(0);

      const delay1 = policy.nextRetryDelayMs({
        retryCount: 1, elapsedMs: 100, retryReason: 'ice-failed', lastStrategy: 'ice-restart',
      });
      expect(delay1).toBeGreaterThanOrEqual(300);
      expect(delay1).toBeLessThanOrEqual(1300);

      const delay2 = policy.nextRetryDelayMs({
        retryCount: 2, elapsedMs: 500, retryReason: 'ice-failed', lastStrategy: 'ice-restart',
      });
      expect(delay2).toBeGreaterThanOrEqual(1200);
      expect(delay2).toBeLessThanOrEqual(2200);

      expect(policy.nextRetryDelayMs({
        retryCount: 10, elapsedMs: 30000, retryReason: 'ice-failed', lastStrategy: 'ice-restart',
      })).toBeNull();
    });

    it('uses ICE restart for first attempts, then full reconnect', () => {
      const policy = new DefaultReconnectPolicy();

      expect(policy.strategy({ retryCount: 0, elapsedMs: 0, retryReason: 'ice-failed', lastStrategy: 'ice-restart' })).toBe('ice-restart');
      expect(policy.strategy({ retryCount: 2, elapsedMs: 200, retryReason: 'ice-failed', lastStrategy: 'ice-restart' })).toBe('ice-restart');
      expect(policy.strategy({ retryCount: 3, elapsedMs: 300, retryReason: 'ice-failed', lastStrategy: 'ice-restart' })).toBe('full-reconnect');
    });

    it('always uses full reconnect for DTLS failure', () => {
      const policy = new DefaultReconnectPolicy();

      expect(policy.strategy({
        retryCount: 0, elapsedMs: 0, retryReason: 'dtls-failed', lastStrategy: 'ice-restart',
      })).toBe('full-reconnect');
    });

    it('honors a custom maxAttempts', () => {
      const policy = new DefaultReconnectPolicy({ maxAttempts: 2 });
      const ctx = (retryCount: number) => ({
        retryCount, elapsedMs: 0, retryReason: 'ice-failed' as const, lastStrategy: 'ice-restart' as const,
      });

      expect(policy.maxAttempts).toBe(2);
      expect(policy.nextRetryDelayMs(ctx(1))).not.toBeNull();
      expect(policy.nextRetryDelayMs(ctx(2))).toBeNull();
    });

    it('with maxAttempts Infinity never stops retrying', () => {
      const policy = new DefaultReconnectPolicy({ maxAttempts: Infinity });

      expect(policy.nextRetryDelayMs({
        retryCount: 1_000_000, elapsedMs: 0, retryReason: 'ice-failed', lastStrategy: 'ice-restart',
      })).not.toBeNull();
    });

    it('honors custom backoff parameters', () => {
      const policy = new DefaultReconnectPolicy({ baseDelayMs: 100, maxDelayMs: 500, jitterMs: 0 });

      // n=0 → 0; n=2 → min(4*100, 500)=400; n=10 → min(100*100,500)=500
      expect(policy.nextRetryDelayMs({ retryCount: 0, elapsedMs: 0, retryReason: 'ice-failed', lastStrategy: 'ice-restart' })).toBe(0);
      expect(policy.nextRetryDelayMs({ retryCount: 2, elapsedMs: 0, retryReason: 'ice-failed', lastStrategy: 'ice-restart' })).toBe(400);
      expect(policy.nextRetryDelayMs({ retryCount: 9, elapsedMs: 0, retryReason: 'ice-failed', lastStrategy: 'ice-restart' })).toBe(500);
    });

    it('honors a custom iceRestartMaxAttempts before escalating', () => {
      const policy = new DefaultReconnectPolicy({ iceRestartMaxAttempts: 1 });
      const ctx = (retryCount: number) => ({
        retryCount, elapsedMs: 0, retryReason: 'ice-failed' as const, lastStrategy: 'ice-restart' as const,
      });

      expect(policy.strategy(ctx(0))).toBe('ice-restart');
      expect(policy.strategy(ctx(1))).toBe('full-reconnect');
    });
  });

  describe('entry actions', () => {
    it('entering signaling creates a peer (via connect)', () => {
      const ctx = createFSM();
      expect(ctx.fsm.peer).toBeNull();

      ctx.fsm.connect();

      expect(ctx.fsm.state).toBe('signaling');
      expect(ctx.fsm.peer).not.toBeNull();
      expect(ctx.fsm.peerSessionId).toBe(1);
    });

    it('entering signaling creates a peer (via remote signal on idle)', async () => {
      const ctx = createFSM();
      expect(ctx.fsm.peer).toBeNull();

      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock' },
        'remote-conn',
        1,
      );

      // Mock processes the offer synchronously, so FSM may advance past signaling
      expect(['signaling', 'connecting']).toContain(ctx.fsm.state);
      expect(ctx.fsm.peer).not.toBeNull();
      expect(ctx.fsm.peerSessionId).toBe(1);
    });

    it('connect(stream) attaches stream via entry action', () => {
      const ctx = createFSM();
      const stream = createMockStream(true, true);

      ctx.fsm.connect(stream);

      expect(ctx.fsm.state).toBe('signaling');
      // Stream was attached — mock addTrack should have been called
      expect(ctx.mockPc.addTrack).toHaveBeenCalled();
    });

    it('entering closed destroys the peer', () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      const peerBeforeClose = ctx.fsm.peer;
      expect(peerBeforeClose).not.toBeNull();

      ctx.fsm.close('test');

      expect(ctx.fsm.state).toBe('closed');
      // Entry action destroys peer and sets it to null
      expect(ctx.fsm.peer).toBeNull();
      expect(peerBeforeClose!.destroyed).toBe(true);
    });

    it('full reconnect increments peerSessionId via self-transition', async () => {
      const ctx = await getConnectedFSM();
      const sessionBefore = ctx.fsm.peerSessionId;

      // Trigger transport failure → reconnecting
      ctx.mockPc.simulateIceConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');

      // Advance past reconnect policy delay (ICE restart first 3 attempts)
      // Skip to attempt 3+ which uses full-reconnect strategy
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(20_000);
      }

      // After full reconnect, session should have incremented
      expect(ctx.fsm.peerSessionId).toBeGreaterThan(sessionBefore);
    });
  });

  describe('signal session validation', () => {
    it('drops stale non-offer signals', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      // Establish remote session = 5 via offer
      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock' },
        'remote-conn',
        5,
      );
      expect(ctx.fsm.remotePeerSessionId).toBe(5);

      // Stale candidate from session 3
      const logBefore = ctx.transitionLog.length;
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'stale', sdpMLineIndex: 0 } as any,
        'remote-conn',
        3,
      );
      // Should have logged the drop via structured transition log
      const dropEntry = ctx.transitionLog.slice(logBefore).find(
        e => e.trigger.includes('Dropped stale')
      );
      expect(dropEntry).toBeDefined();
      expect(dropEntry!.trigger).toContain('remote session 3');
    });

    it('accepts current-session non-offer signals', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock' },
        'remote-conn',
        2,
      );

      const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'good', sdpMLineIndex: 0 } as any,
        'remote-conn',
        2,
      );
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('offers always accepted and update remote session', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      // Offer with session 1
      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock-1' },
        'remote-conn',
        1,
      );
      expect(ctx.fsm.remotePeerSessionId).toBe(1);

      // Offer with session 10 — accepted, updates remote
      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock-10' },
        'remote-conn',
        10,
      );
      expect(ctx.fsm.remotePeerSessionId).toBe(10);
    });

    it('offer with lower session is accepted but does not downgrade', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock-5' },
        'remote-conn',
        5,
      );
      expect(ctx.fsm.remotePeerSessionId).toBe(5);

      // Offer with session 3 — accepted (offers always pass) but remote stays at 5
      await ctx.fsm.handleRemoteSignal(
        { type: 'offer', sdp: 'mock-3' },
        'remote-conn',
        3,
      );
      expect(ctx.fsm.remotePeerSessionId).toBe(5);
    });

    it('re-latches when the remote FSM was recreated (non-offer with new remoteConnectionId and regressed session)', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      // Latch remote FSM "A" at a high session via an offer.
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-a' }, 'remote-A', 11);
      expect(ctx.fsm.remotePeerSessionId).toBe(11);

      // Remote side recreated its FSM at the same epoch: new id, counter restarted.
      const logBefore = ctx.transitionLog.length;
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMLineIndex: 0 } as any,
        'remote-B',
        1,
      );

      // Must NOT log a stale drop. The candidate belongs to a remote peer
      // we hold no description from yet, so it is kept (2026-11-30: it
      // used to go to the pc holding remote-A's description) and reaches
      // the peer once remote-B's own description has been applied.
      expect(
        ctx.transitionLog.slice(logBefore).some(t => t.trigger.includes('Dropped stale'))
      ).toBe(false);
      expect(ctx.fsm.remotePeerSessionId).toBe(1);
      expect(ctx.mockPc.addIceCandidate).toHaveBeenCalledTimes(0);
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-b' }, 'remote-B', 1);
      await Promise.resolve();
      const pcNow = (ctx.fsm as any).peer.pc;
      expect(pcNow.addIceCandidate).toHaveBeenCalledTimes(1);
    });

    it('still drops non-offers from an abandoned (tombstoned) remote FSM', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-a' }, 'remote-A', 3);
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-b' }, 'remote-B', 1); // remote recreated; A is now abandoned

      const logBefore = ctx.transitionLog.length;
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMLineIndex: 0 } as any,
        'remote-A',
        3,
      ); // resurrected dead burst

      const dropEntry = ctx.transitionLog.slice(logBefore).find(
        t => t.trigger.includes('Dropped stale candidate')
      );
      expect(dropEntry).toBeDefined();
    });

    it('drops a tombstoned remote connectionId even when the latch is null after a local retry (review F1)', async () => {
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 10, iceRestartMaxAttempts: 0 }),
      });
      ctx.fsm.connect();

      // Reach `connected` (ICE failure only escalates to `reconnecting` from
      // `connected`, per VALID_TRANSITIONS — `connecting` goes to
      // `disconnected` instead). Latch dead FSM "A" at a high session via
      // the initial answer.
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer-a' }, 'remote-A', 11);
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');

      // Relatch to live FSM "B" via a non-offer — this tombstones A.
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMLineIndex: 0 } as any,
        'remote-B',
        1,
      );
      expect(ctx.fsm.remoteConnectionId).toBe('remote-B');

      // A local full reconnect (our own ICE failure, unrelated to the
      // remote) nulls the latch via `_newPeerSession()`.
      ctx.mockPc.simulateIceConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');
      vi.advanceTimersByTime(1); // attempt 0 fires as full-reconnect (iceRestartMaxAttempts: 0)
      expect(ctx.fsm.remoteConnectionId).toBeNull();

      const sessionBefore = ctx.fsm.remotePeerSessionId;
      const logBefore = ctx.transitionLog.length;

      // A resurrected answer from the DEAD, tombstoned session "A" arrives.
      // Pre-fix: the differing-id/tombstone check requires a non-null latch,
      // so with the latch null this fell through to the raw counter compare
      // (11 >= sessionBefore) and was wrongly accepted/updated.
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'resurrected' }, 'remote-A', 11);

      expect(
        ctx.transitionLog.slice(logBefore).some(t => t.trigger.includes('Dropped stale answer'))
      ).toBe(true);
      // Must not have updated the session counter from the dropped signal.
      expect(ctx.fsm.remotePeerSessionId).toBe(sessionBefore);
    });

    it('resets the remote session counter when an offer adopts a new remote connectionId (review F2)', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      // Latch A at a high session.
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-a' }, 'remote-A', 11);
      expect(ctx.fsm.remotePeerSessionId).toBe(11);

      // Remote recreates: its first signal is a fresh offer at a low
      // session, in a new namespace (different connectionId).
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-b' }, 'remote-B', 1);
      expect(ctx.fsm.remoteConnectionId).toBe('remote-B');
      expect(ctx.fsm.remotePeerSessionId).toBe(1);

      // B's subsequent candidate at session 1 (B's own namespace) must be
      // accepted, not dropped as stale against A's leftover counter.
      const logBefore = ctx.transitionLog.length;
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMLineIndex: 0 } as any,
        'remote-B',
        1,
      );
      expect(
        ctx.transitionLog.slice(logBefore).some(t => t.trigger.includes('Dropped stale'))
      ).toBe(false);
      expect(ctx.mockPc.addIceCandidate).toHaveBeenCalledTimes(1);
    });

    it('a still-live remote FSM keeps sending after our own local full reconnect (no false tombstone)', async () => {
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 10, iceRestartMaxAttempts: 0 }),
      });
      ctx.fsm.connect();

      // Latch live remote FSM "B" and reach `connected`.
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer-b' }, 'remote-B', 1);
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');
      expect(ctx.fsm.remoteConnectionId).toBe('remote-B');

      // WE do a local full reconnect (our own ICE failure) — remote's FSM
      // is untouched. `_newPeerSession()` only nulls the latch; it does not
      // tombstone — tombstoning happens only at call sites that know the
      // remote FSM was actually recreated.
      ctx.mockPc.simulateIceConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');
      vi.advanceTimersByTime(1);
      expect(ctx.fsm.remoteConnectionId).toBeNull();

      // B — the SAME still-alive remote FSM — answers our fresh offer.
      const logBefore = ctx.transitionLog.length;
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'still-alive' }, 'remote-B', 2);

      expect(
        ctx.transitionLog.slice(logBefore).some(t => t.trigger.includes('Dropped stale'))
      ).toBe(false);
      expect(ctx.fsm.remoteConnectionId).toBe('remote-B');
    });

    it('un-tombstones a remote connectionId when it is re-adopted (re-review N1)', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();

      // Latch live B.
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-b' }, 'remote-B', 1);
      expect(ctx.fsm.remoteConnectionId).toBe('remote-B');

      // A resurrected candidate from a never-seen id "A" relatches onto A
      // (the accepted F3 trade — an unseen id is trusted on first sight) and
      // tombstones B, the id it displaced.
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host', sdpMLineIndex: 0 } as any,
        'remote-A',
        1,
      );
      expect(ctx.fsm.remoteConnectionId).toBe('remote-A');

      // B recovers the latch via a fresh offer — offers bypass the
      // tombstone check entirely, so this must succeed even though B is
      // currently tombstoned.
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'mock-b-2' }, 'remote-B', 2);
      expect(ctx.fsm.remoteConnectionId).toBe('remote-B');

      // B's subsequent candidates must be accepted — not dropped as
      // "abandoned" — for the rest of the FSM's life, now that B has been
      // un-tombstoned on re-adoption.
      const logBefore = ctx.transitionLog.length;
      const candidatesBefore = ctx.mockPc.addIceCandidate.mock.calls.length;
      await ctx.fsm.handleRemoteSignal(
        { candidate: 'candidate:2 1 udp 1 10.0.0.2 5000 typ host', sdpMLineIndex: 0 } as any,
        'remote-B',
        2,
      );
      expect(
        ctx.transitionLog.slice(logBefore).some(t => t.trigger.includes('Dropped stale'))
      ).toBe(false);
      expect(ctx.mockPc.addIceCandidate.mock.calls.length).toBe(candidatesBefore + 1);
    });

    it('adopts a fresh namespace when the latch is null and the id is unseen (re-review N2)', async () => {
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 10, iceRestartMaxAttempts: 0 }),
      });
      ctx.fsm.connect();

      // Latch A at a high session and reach `connected`.
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer-a' }, 'remote-A', 11);
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');
      expect(ctx.fsm.remotePeerSessionId).toBe(11);

      // A local full reconnect nulls the latch. `_session.remote` (11) is
      // untouched — it belongs to no namespace right now.
      ctx.mockPc.simulateIceConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');
      vi.advanceTimersByTime(1);
      expect(ctx.fsm.remoteConnectionId).toBeNull();
      expect(ctx.fsm.remotePeerSessionId).toBe(11);

      // A fresh, never-seen id "C" answers at session 1. With the latch
      // null, this is first contact of a new namespace — must be adopted,
      // not dropped against A's leftover counter.
      const logBefore = ctx.transitionLog.length;
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'from-c' }, 'remote-C', 1);

      expect(
        ctx.transitionLog.slice(logBefore).some(t => t.trigger.includes('Dropped stale'))
      ).toBe(false);
      expect(ctx.fsm.remoteConnectionId).toBe('remote-C');
      expect(ctx.fsm.remotePeerSessionId).toBe(1);
    });
  });

  describe('DTLS stall watchdog', () => {
    it('Mode A: DTLS stall triggers transition to disconnected', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      // ICE connects, but DTLS/data-channel do NOT complete
      ctx.mockPc.simulateIceConnectionState('connected');

      // Advance past the DTLS stall timeout (5s) — async because watchdog uses await
      await vi.advanceTimersByTimeAsync(5_001);

      expect(ctx.fsm.state).toBe('disconnected');
      const stallTransition = ctx.transitionLog.find(t =>
        t.trigger.includes('DTLS stall after') && t.toState === 'disconnected'
      );
      expect(stallTransition).toBeDefined();
      expect(stallTransition!.fromState).toBe('connecting');
    });

    it('Mode A: connection-timeout is cancelled when ICE connects', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      // ICE connects — should cancel the 15s connection-timeout
      ctx.mockPc.simulateIceConnectionState('connected');

      // DTLS watchdog fires at 5s → disconnected
      await vi.advanceTimersByTimeAsync(5_001);
      expect(ctx.fsm.state).toBe('disconnected');

      // Verify it was the DTLS stall, not the connection timeout
      const disconnectTransitions = ctx.transitionLog.filter(t => t.toState === 'disconnected');
      const lastDisconnect = disconnectTransitions[disconnectTransitions.length - 1];
      expect(lastDisconnect!.trigger).toContain('DTLS stall');
      expect(lastDisconnect!.trigger).not.toContain('connection timeout');
    });

    it('Mode A: watchdog is cancelled on successful connection', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      // ICE connects — starts watchdog
      ctx.mockPc.simulateIceConnectionState('connected');

      // Full connection completes before watchdog fires
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');

      // Advance past watchdog — should stay connected
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ctx.fsm.state).toBe('connected');
    });

    it('Mode B: ICE never connects, connection-timeout fires at 7s', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      // Do NOT simulate ICE reaching connected — stays in checking
      vi.advanceTimersByTime(7_001);

      expect(ctx.fsm.state).toBe('disconnected');
      const timeoutTransition = ctx.transitionLog.find(t =>
        t.trigger.includes('connection timeout') && t.toState === 'disconnected'
      );
      expect(timeoutTransition).toBeDefined();
    });

    it('uses dtlsStallTimeoutMs config value', async () => {
      const ctx = createFSM({ config: { ...DEFAULT_CONFIG, dtlsStallTimeoutMs: 2_000 } });
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      ctx.mockPc.simulateIceConnectionState('connected');

      // Should NOT have fired yet at 1.5s
      await vi.advanceTimersByTimeAsync(1_500);
      expect(ctx.fsm.state).toBe('connecting');

      // Should fire at 2s
      await vi.advanceTimersByTimeAsync(501);
      expect(ctx.fsm.state).toBe('disconnected');
    });

    it('dtlsStallCount increments across retries', async () => {
      const ctx = createFSM();

      // First connection attempt — DTLS stall
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateIceConnectionState('connected');
      await vi.advanceTimersByTimeAsync(5_001);
      expect(ctx.fsm.state).toBe('disconnected');

      const stall1 = ctx.transitionLog.find(t =>
        t.trigger.includes('stall #1') && t.toState === 'disconnected'
      );
      expect(stall1).toBeDefined();

      // Second connection attempt — another DTLS stall
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateIceConnectionState('connected');
      await vi.advanceTimersByTimeAsync(5_001);
      expect(ctx.fsm.state).toBe('disconnected');

      const stall2 = ctx.transitionLog.find(t =>
        t.trigger.includes('stall #2') && t.toState === 'disconnected'
      );
      expect(stall2).toBeDefined();
    });

    it('dtlsStallCount resets on successful connection', async () => {
      const ctx = createFSM();

      // First attempt — DTLS stall (stall #1)
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateIceConnectionState('connected');
      await vi.advanceTimersByTimeAsync(5_001);
      expect(ctx.fsm.state).toBe('disconnected');

      // Second attempt — succeeds, resetting the counter
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateIceConnectionState('connected');
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');

      // Tear the established connection down. ICE is healthy, so a failed
      // aggregate connectionState is a DTLS failure → reconnecting (full
      // reconnect), from which a fresh connect() is valid. The successful
      // connection above already reset the stall counter.
      ctx.mockPc.simulateConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');

      // Third attempt — DTLS stall again: should be stall #1, not #2
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateIceConnectionState('connected');
      await vi.advanceTimersByTimeAsync(5_001);
      expect(ctx.fsm.state).toBe('disconnected');

      // Find stall #1 that occurred AFTER the successful connection
      const allStall1s = ctx.transitionLog.filter(t =>
        t.trigger.includes('stall #1') && t.toState === 'disconnected'
      );
      // Should have two "stall #1" entries: one before success, one after reset
      expect(allStall1s.length).toBe(2);
    });
  });

  describe('ICE disconnected grace period', () => {
    it('stays in connected immediately after ICE → disconnected', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');

      // No transition yet — grace window pending
      expect(ctx.fsm.state).toBe('connected');
    });

    it('does not transition before grace window expires', async () => {
      const ctx = await getConnectedFSM();
      ctx.mockPc.simulateIceConnectionState('disconnected');

      vi.advanceTimersByTime(14_999);

      expect(ctx.fsm.state).toBe('connected');
    });

    it('transitions to reconnecting after grace expires', async () => {
      const ctx = await getConnectedFSM();
      ctx.mockPc.simulateIceConnectionState('disconnected');

      vi.advanceTimersByTime(15_001);

      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('stays in connected if ICE recovers within grace', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(5_000);

      // ICE heals on its own
      ctx.mockPc.simulateIceConnectionState('connected');

      // Advance past where the grace would have fired
      vi.advanceTimersByTime(20_000);

      expect(ctx.fsm.state).toBe('connected');
      // No reconnect was scheduled
      expect(ctx.mockPc.restartIce).not.toHaveBeenCalled();
    });

    it('ICE → failed during grace bypasses grace and transitions immediately', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(5_000);
      expect(ctx.fsm.state).toBe('connected');

      ctx.mockPc.simulateIceConnectionState('failed');

      // Immediate — no further timer advancement needed
      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('flicker disconnected→connected→disconnected restarts the grace window', async () => {
      const ctx = await getConnectedFSM();

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(10_000); // 10s into first grace
      ctx.mockPc.simulateIceConnectionState('connected');
      vi.advanceTimersByTime(2_000);
      ctx.mockPc.simulateIceConnectionState('disconnected');

      // 12s elapsed total since first disconnect; if grace had not been
      // restarted, we'd be 3s past expiry. Verify we're still connected.
      vi.advanceTimersByTime(10_000);
      expect(ctx.fsm.state).toBe('connected');

      // 5s more — total 15s001ms since the second 'disconnected'
      vi.advanceTimersByTime(5_001);
      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('grace timer is cleared on FSM destroy', async () => {
      const ctx = await getConnectedFSM();
      ctx.mockPc.simulateIceConnectionState('disconnected');
      expect(ctx.fsm.state).toBe('connected');

      ctx.fsm.destroy();

      // Advance past where grace would have fired — no errors, no new transitions
      const transitionsBefore = ctx.transitionLog.length;
      vi.advanceTimersByTime(60_000);

      // No new transitions emitted post-destroy
      expect(ctx.transitionLog.length).toBe(transitionsBefore);
    });

    it('grace timer is cleared on close()', async () => {
      const ctx = await getConnectedFSM();
      ctx.mockPc.simulateIceConnectionState('disconnected');

      ctx.fsm.close('user left');
      expect(ctx.fsm.state).toBe('closed');

      // The grace fires — should be a no-op since FSM is closed
      vi.advanceTimersByTime(20_000);

      // Still closed, never transitioned through reconnecting
      expect(ctx.fsm.state).toBe('closed');
      const reconnectingTransitions = ctx.transitionLog.filter(
        t => t.toState === 'reconnecting'
      );
      expect(reconnectingTransitions.length).toBe(0);
    });

    it('grace timer is cleared when full reconnect creates a new peer', async () => {
      // Use a policy that goes straight to full reconnect
      const ctx = createFSM({
        reconnectPolicy: new DefaultReconnectPolicy({
          maxAttempts: 10,
          iceRestartMaxAttempts: 0,
        }),
      });
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');

      ctx.mockPc.simulateIceConnectionState('disconnected');
      // Grace expires → reconnecting → full reconnect (new peer session)
      vi.advanceTimersByTime(15_001);
      vi.advanceTimersByTime(1); // first reconnect attempt
      // The state-transition into reconnecting calls _clearAllTimers() so
      // the new peer's listeners start fresh; verify advancing more time
      // doesn't produce a phantom failure transition from a stale grace.
      const transitionCount = ctx.transitionLog.length;
      vi.advanceTimersByTime(20_000);

      // No phantom transition from a stale grace timer firing on the
      // destroyed peer — _clearAllTimers() cancelled it.
      const phantomFailures = ctx.transitionLog
        .slice(transitionCount)
        .filter(t => t.trigger.includes('ice-disconnected'));
      expect(phantomFailures.length).toBe(0);
    });

    it('respects custom iceDisconnectedGraceMs in config', async () => {
      const ctx = createFSM({
        config: { ...DEFAULT_CONFIG, iceDisconnectedGraceMs: 3_000 },
      });
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      ctx.mockPc.simulateConnectionState('connected');
      const dc = ctx.mockPc.createDataChannel.mock.results[0]?.value;
      if (dc?.simulateOpen) dc.simulateOpen();
      expect(ctx.fsm.state).toBe('connected');

      ctx.mockPc.simulateIceConnectionState('disconnected');
      vi.advanceTimersByTime(2_999);
      expect(ctx.fsm.state).toBe('connected');

      vi.advanceTimersByTime(2);
      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('connecting → ICE disconnected acts immediately (no grace)', async () => {
      // Outside `connected`, the grace is intentionally bypassed: there's
      // no established connection to preserve and a 15s wait would just
      // delay legitimate retries during initial setup.
      const ctx = createFSM();
      ctx.fsm.connect();
      await ctx.fsm.handleRemoteSignal({ type: 'answer', sdp: 'mock-answer' });
      expect(ctx.fsm.state).toBe('connecting');

      ctx.mockPc.simulateIceConnectionState('disconnected');

      // _handleTransportFailure during 'connecting' transitions to
      // 'disconnected' (FSM phase, not iceState) — see fsm code.
      expect(ctx.fsm.state).toBe('disconnected');
    });
  });

  /**
   * The 2026-11-24 offer loop (see rtc-peer.test.ts for the mechanism).
   * The FSM's part: a peer it builds because a remote signal arrived
   * waits for the remote offer, and a negotiation loop goes straight to
   * a full reconnect instead of waiting out the data-channel watchdog.
   */
  describe('offer loop guards', () => {
    const offersSent = (onSignal: ReturnType<typeof vi.fn>) =>
      onSignal.mock.calls.filter(c => c[0]?.type === 'offer').length;

    it('built on a candidate that overtook its offer: sends no offer, then answers the offer', async () => {
      const ctx = createFSM();
      await ctx.fsm.handleRemoteSignal({ candidate: 'candidate:1 1 udp 1 10.0.0.1 1 typ host', sdpMid: '0' });
      await vi.advanceTimersByTimeAsync(50);
      expect(ctx.fsm.state).toBe('signaling');
      expect(offersSent(ctx.onSignal)).toBe(0);
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'remote-offer' });
      expect(ctx.onSignal.mock.calls.map(c => c[0]?.type).filter(Boolean)).toEqual(['answer']);
    });

    it('negative control: connect() offers at once', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      await vi.advanceTimersByTimeAsync(50);
      expect(offersSent(ctx.onSignal)).toBe(1);
    });

    it('a fresh peer built by our own full reconnect offers', async () => {
      const ctx = await getConnectedFSM();
      ctx.onSignal.mockClear();
      ctx.mockPc.simulateConnectionState('failed');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(offersSent(ctx.onSignal)).toBeGreaterThan(0);
    });

    it('a negotiation loop while already reconnecting replaces the halted peer (review L2)', async () => {
      const ctx = await getConnectedFSM({ polite: false });
      ctx.mockPc.simulateConnectionState('failed');
      expect(ctx.fsm.state).toBe('reconnecting');
      const halted = ctx.fsm.peer;
      (halted as any)._emit({ type: 'negotiation-loop', data: { offers: 8, windowMs: 2000 } });
      // Through the reconnect policy (counted and paced): at once for the
      // first attempt on the impolite side.
      await vi.advanceTimersByTimeAsync(50);
      // The halted peer offers nothing more (no ICE restart, no track
      // add), so it must not be the one the FSM keeps: a fresh peer
      // session replaces it, a full reconnect whatever the first reason was.
      expect(ctx.fsm.peer).not.toBe(halted);
      expect(ctx.fsm.state).toBe('reconnecting');
    });

    it('negotiation loops while reconnecting are counted, and end in failed like any other retry (second review)', async () => {
      const ctx = await getConnectedFSM({ polite: false, reconnectPolicy: new DefaultReconnectPolicy({ maxAttempts: 3, baseDelayMs: 0, jitterMs: 0 }) });
      ctx.mockPc.simulateConnectionState('failed');
      for (let i = 0; i < 20 && ctx.fsm.state === 'reconnecting'; i++) {
        (ctx.fsm.peer as any)?._emit({ type: 'negotiation-loop', data: { offers: 8, windowMs: 2000 } });
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(ctx.fsm.state).not.toBe('reconnecting');
    });

    it('a higher-session offer with no remote connection id does not throw', async () => {
      const ctx = await getConnectedFSM();
      await expect(ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: 'x' }, undefined, 99)).resolves.toBeUndefined();
    });

    it('a negotiation loop before the link ever connected gives the attempt up for a retry', async () => {
      const ctx = createFSM();
      ctx.fsm.connect();
      expect(ctx.fsm.state).toBe('signaling');
      (ctx.fsm.peer as any)._emit({ type: 'negotiation-loop', data: { offers: 8, windowMs: 2000 } });
      expect(ctx.fsm.state).toBe('disconnected');
    });

    it('a negotiation loop on a connected link goes straight to a full reconnect (the polite side after its yield)', async () => {
      // Impolite here: the polite side waits SYMMETRIC_RECONNECT_YIELD_MS
      // first, pinned in two-peer-integration.test.ts.
      const ctx = await getConnectedFSM({ polite: false });
      const first = ctx.mockPc;
      (ctx.fsm.peer as any)._emit({ type: 'negotiation-loop', data: { offers: 8, windowMs: 2000 } });
      expect(ctx.transitionLog.some(t => t.toState === 'reconnecting' && t.trigger.includes('negotiation-loop'))).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ctx.mockPc).not.toBe(first);
    });
  });
});

describe('negotiation notes in the transition log', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sdp = (id: string, version: number) => `v=0\r\no=- ${id} ${version} IN IP4 127.0.0.1\r\ns=-\r\n`;
  const triggers = (log: FSMTransitionEntry[], text: string) =>
    log.filter(e => e.fromState === e.toState && e.trigger.includes(text)).map(e => e.trigger);
  const offers = (onSignal: ReturnType<typeof vi.fn>) =>
    onSignal.mock.calls.map(c => c[0]).filter((d: any) => d?.type === 'offer');

  it('an unanswered offer is resent and each resend is logged', async () => {
    const ctx = createFSM({ polite: false });
    ctx.fsm.connect();
    await vi.advanceTimersByTimeAsync(5);
    expect(offers(ctx.onSignal)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000 + 4000);
    expect(offers(ctx.onSignal)).toHaveLength(3);
    expect(triggers(ctx.transitionLog, 'Resent')).toEqual([
      'Resent unanswered offer (resend 1)',
      'Resent unanswered offer (resend 2)',
    ]);
    ctx.fsm.destroy();
  });

  it('the host switch reaches the peer: no resend while it says no', async () => {
    let allowed = false;
    const ctx = createFSM({ polite: false, offerResend: () => allowed });
    ctx.fsm.connect();
    await vi.advanceTimersByTimeAsync(5);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(offers(ctx.onSignal)).toHaveLength(1);
    expect(triggers(ctx.transitionLog, 'Resent')).toEqual([]);
    allowed = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(offers(ctx.onSignal)).toHaveLength(2);
    ctx.fsm.destroy();
  });

  it('old offers, a repeated offer and a misdirected answer each get their line, and a flood of one kind is thinned', async () => {
    const ctx = createFSM({ polite: true });
    await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp('77', 2) });
    await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp('77', 4) });
    const applied = ctx.mockPc.setRemoteDescription.mock.calls.length;

    await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp('77', 4) });
    expect(triggers(ctx.transitionLog, 'repeated')).toEqual(['Answered a repeated offer again (1)']);

    const flood = NEGOTIATION_NOTE_EVERY + 2;
    for (let i = 0; i < flood; i++) await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp('77', 3) });
    const dropped = triggers(ctx.transitionLog, 'Dropped old offer');
    expect(dropped).toHaveLength(NEGOTIATION_NOTE_FIRST + 1); // the first few, then the sixteenth
    expect(dropped[0]).toBe('Dropped old offer (version 3, applied 4)');
    expect(ctx.mockPc.setRemoteDescription).toHaveBeenCalledTimes(applied);
    // One kind's flood does not silence another kind.
    expect(triggers(ctx.transitionLog, 'repeated')).toHaveLength(1);
    await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp('77', 4) });
    expect(triggers(ctx.transitionLog, 'repeated')).toHaveLength(2);
    ctx.fsm.destroy();

    const other = createFSM({ polite: false });
    other.fsm.connect();
    await vi.advanceTimersByTimeAsync(5);
    await other.fsm.handleRemoteSignal({ type: 'answer', sdp: sdp('77', 2), re: 'not ours 0' } as any);
    expect(triggers(other.transitionLog, 'Dropped answer')).toEqual(['Dropped answer to another offer']);
    expect(other.mockPc.signalingState).toBe('have-local-offer');
    other.fsm.destroy();
  });

  it('a new peer session starts its notes afresh', async () => {
    const ctx = await getConnectedFSM();
    const dropOld = async (id: string, times: number) => {
      await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp(id, 4) });
      for (let i = 0; i < times; i++) await ctx.fsm.handleRemoteSignal({ type: 'offer', sdp: sdp(id, 3) });
    };
    await dropOld('77', NEGOTIATION_NOTE_FIRST + 1);
    expect(triggers(ctx.transitionLog, 'Dropped old offer')).toHaveLength(NEGOTIATION_NOTE_FIRST);

    const firstPc = ctx.mockPc;
    ctx.mockPc.simulateIceConnectionState('closed'); // full reconnect
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.mockPc).not.toBe(firstPc);

    await dropOld('78', 1);
    expect(triggers(ctx.transitionLog, 'Dropped old offer')).toHaveLength(NEGOTIATION_NOTE_FIRST + 1);
    ctx.fsm.destroy();
  });
});

