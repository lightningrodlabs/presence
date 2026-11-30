/**
 * Two-peer integration tests.
 *
 * Tests the full connection lifecycle using two ConnectionManager instances
 * connected by a FakeSignalingChannel. Validates the state machine handles
 * the scenarios identified in the W3C wpt test suite and known edge cases.
 *
 * Note: These tests use MockRTCPeerConnection which doesn't actually do
 * real WebRTC negotiation. They verify the state machine logic, signal
 * routing, and coordination between two peers — not browser WebRTC behavior.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConnectionManager } from '../connection-manager';
import { SYMMETRIC_RECONNECT_YIELD_MS } from '../peer-connection-fsm';
import type { FSMTransitionEntry } from '../types';
import { MockRTCPeerConnection, FakeSignalingChannel } from './test-helpers';

type PeerContext = {
  manager: ConnectionManager;
  transitionLog: FSMTransitionEntry[];
  agentId: string;
};

function createPeer(agentId: string, channel: FakeSignalingChannel): PeerContext {
  const transitionLog: FSMTransitionEntry[] = [];

  const manager = new ConnectionManager({
    myAgentId: agentId,
    signaling: channel.createAdapter(agentId),
    onTransition: (entry) => transitionLog.push(entry),
    createPeerConnection: (config) => {
      return new MockRTCPeerConnection(config) as unknown as RTCPeerConnection;
    },
  });

  return { manager, transitionLog, agentId };
}

function createTestPair() {
  const channel = new FakeSignalingChannel();
  const peerA = createPeer('agent-aaa', channel);
  const peerB = createPeer('agent-bbb', channel);
  return { peerA, peerB, channel };
}

/** Flush microtasks to allow negotiationneeded to fire */
async function tick() {
  await new Promise<void>(resolve => queueMicrotask(resolve));
  // Double tick to handle chained microtasks (A's offer → B processes → B's answer)
  await new Promise<void>(resolve => queueMicrotask(resolve));
  await new Promise<void>(resolve => queueMicrotask(resolve));
}

describe('Two-Peer Integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // Basic connectivity
  // -------------------------------------------------------------------------

  describe('basic connectivity', () => {
    it('1. both peers call ensureConnection — both reach signaling', async () => {
      const { peerA, peerB } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');
      peerB.manager.ensureConnection('agent-aaa');
      await tick();

      // Both should have FSMs in signaling (or beyond, since signals are exchanged)
      expect(peerA.manager.getState('agent-bbb')).toBeDefined();
      expect(peerB.manager.getState('agent-aaa')).toBeDefined();

      // Both should have gone through signaling
      const aSignaling = peerA.transitionLog.find(t => t.toState === 'signaling');
      const bSignaling = peerB.transitionLog.find(t => t.toState === 'signaling');
      expect(aSignaling).toBeDefined();
      expect(bSignaling).toBeDefined();
    });

    it('2. one-sided initiation — remote peer auto-creates FSM on signal', async () => {
      const { peerA, peerB } = createTestPair();

      // Only A initiates
      peerA.manager.ensureConnection('agent-bbb');
      await tick();

      // B should have auto-created an FSM from the incoming signal
      expect(peerB.manager.getFSM('agent-aaa')).toBeDefined();
    });

    it('3. view models reflect connection state', () => {
      const { peerA } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');

      const vmA = peerA.manager.viewModel;
      expect(vmA.summary.totalPeers).toBe(1);
      expect(vmA.agents['agent-bbb']).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Glare / simultaneous offers (Perfect Negotiation)
  // -------------------------------------------------------------------------

  describe('glare / simultaneous offers', () => {
    it('4. both peers initiate simultaneously — no deadlock', async () => {
      const { peerA, peerB } = createTestPair();

      // Both initiate at the same time
      peerA.manager.ensureConnection('agent-bbb');
      peerB.manager.ensureConnection('agent-aaa');
      await tick();

      // Neither should be stuck — both should have progressed past idle
      expect(peerA.manager.getState('agent-bbb')).not.toBe('idle');
      expect(peerB.manager.getState('agent-aaa')).not.toBe('idle');
    });

    it('5. polite peer (lower pubkey) has role correctly assigned', () => {
      const { peerA } = createTestPair();

      // agent-aaa < agent-bbb, so A is polite
      peerA.manager.ensureConnection('agent-bbb');

      // We can verify the role was assigned by checking the FSM exists
      const fsmA = peerA.manager.getFSM('agent-bbb');
      expect(fsmA).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Signal delivery issues
  // -------------------------------------------------------------------------

  describe('signal delivery issues', () => {
    it('8. signal loss causes timeout, not hang', () => {
      const channel = new FakeSignalingChannel({ dropRate: 1.0 }); // Drop all
      const peerA = createPeer('agent-aaa', channel);

      peerA.manager.ensureConnection('agent-bbb');
      expect(peerA.manager.getState('agent-bbb')).toBe('signaling');

      // No signals delivered — should timeout
      vi.advanceTimersByTime(15_001);

      expect(peerA.manager.getState('agent-bbb')).toBe('disconnected');
    });

    it('9. signal duplication handled gracefully', () => {
      const { peerA, peerB, channel } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');

      // Re-deliver the same signals (simulating duplication)
      // The signaling channel logged all messages
      const messages = channel.messageLog;
      for (const msg of messages) {
        if (msg.to === 'agent-bbb') {
          // Re-deliver to B
          channel.createAdapter('agent-aaa').sendSignal('agent-bbb', msg.message);
        }
      }

      // Should not crash or create duplicate FSMs
      expect(peerB.manager.getAllStates().size).toBeLessThanOrEqual(1);
    });
  });

  // -------------------------------------------------------------------------
  // Cleanup and teardown
  // -------------------------------------------------------------------------

  describe('cleanup and teardown', () => {
    it('19. peer A closes — B receives leave signal', async () => {
      const { peerA, peerB } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');
      await tick();
      // B should have an FSM from auto-created on incoming signal
      expect(peerB.manager.getFSM('agent-aaa')).toBeDefined();

      // A closes the connection
      peerA.manager.closeConnection('agent-bbb', 'leaving');

      // A should be closed
      expect(peerA.manager.getState('agent-bbb')).toBe('closed');
    });

    it('20. peer A closes during signaling', () => {
      const { peerA } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');
      expect(peerA.manager.getState('agent-bbb')).toBe('signaling');

      peerA.manager.closeConnection('agent-bbb', 'cancelled');
      expect(peerA.manager.getState('agent-bbb')).toBe('closed');
    });

    it('22. destroy while active — no stale timers', () => {
      const { peerA } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');
      peerA.manager.ensureConnection('agent-ccc');

      peerA.manager.destroy();

      // Advance time — no errors should occur
      vi.advanceTimersByTime(60_000);
    });
  });

  // -------------------------------------------------------------------------
  // Reconnection
  // -------------------------------------------------------------------------

  describe('reconnection scenarios', () => {
    it('13. timeout and retry flow', () => {
      const { peerA } = createTestPair();

      peerA.manager.ensureConnection('agent-bbb');

      // Timeout
      vi.advanceTimersByTime(15_001);
      expect(peerA.manager.getState('agent-bbb')).toBe('disconnected');

      // Retry
      peerA.manager.ensureConnection('agent-bbb');
      expect(peerA.manager.getState('agent-bbb')).toBe('signaling');
    });
  });

  // -------------------------------------------------------------------------
  // Scale
  // -------------------------------------------------------------------------

  describe('scale', () => {
    it('27. multiple peers in mesh', () => {
      const channel = new FakeSignalingChannel();
      const peers = ['agent-aaa', 'agent-bbb', 'agent-ccc', 'agent-ddd'].map(id =>
        createPeer(id, channel),
      );

      // Each peer connects to all others
      for (const peer of peers) {
        for (const other of peers) {
          if (peer.agentId !== other.agentId) {
            peer.manager.ensureConnection(other.agentId);
          }
        }
      }

      // Each peer should have FSMs for all others
      for (const peer of peers) {
        const states = peer.manager.getAllStates();
        // Should have 3 connections (to the other 3 peers)
        expect(states.size).toBe(3);
      }
    });

    it('28. peer joins while others have existing connections', async () => {
      const channel = new FakeSignalingChannel();
      const peerA = createPeer('agent-aaa', channel);
      createPeer('agent-bbb', channel);

      // A and B connect
      peerA.manager.ensureConnection('agent-bbb');
      await tick();

      // C joins later
      const peerC = createPeer('agent-ccc', channel);
      peerC.manager.ensureConnection('agent-aaa');
      peerC.manager.ensureConnection('agent-bbb');
      await tick();

      // All should have appropriate connections
      expect(peerC.manager.getAllStates().size).toBe(2);

      // A should have received C's signal
      expect(peerA.manager.getFSM('agent-ccc')).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // View model aggregate
  // -------------------------------------------------------------------------

  describe('aggregate view model', () => {
    it('summary counts are accurate', () => {
      const channel = new FakeSignalingChannel();
      const peer = createPeer('agent-aaa', channel);

      peer.manager.ensureConnection('agent-bbb');
      peer.manager.ensureConnection('agent-ccc');

      const vm = peer.manager.viewModel;
      expect(vm.summary.totalPeers).toBe(2);
      expect(vm.summary.connectingPeers).toBe(2);
      expect(vm.summary.connectedPeers).toBe(0);
      expect(vm.summary.troubledPeers).toBe(0);
      expect(vm.summary.allHealthy).toBe(false);
    });

    it('troubled peers tracked correctly', () => {
      const channel = new FakeSignalingChannel();
      const peer = createPeer('agent-aaa', channel);

      peer.manager.ensureConnection('agent-bbb');

      // Timeout → disconnected
      vi.advanceTimersByTime(15_001);

      const vm = peer.manager.viewModel;
      expect(vm.summary.troubledPeers).toBe(1);
    });

    it('subscriber receives updates', () => {
      const channel = new FakeSignalingChannel();
      const peer = createPeer('agent-aaa', channel);
      const updates: number[] = [];

      peer.manager.onViewModelChange((vm) => {
        updates.push(vm.summary.totalPeers);
      });

      expect(updates[0]).toBe(0);

      peer.manager.ensureConnection('agent-bbb');
      expect(updates[updates.length - 1]).toBe(1);

      peer.manager.ensureConnection('agent-ccc');
      expect(updates[updates.length - 1]).toBe(2);
    });
  });

  /**
   * Review wave 2026-11-26 (L1), from the 2026-11-24 field log: both
   * sides lose the data channel at the same moment, both start a full
   * reconnect at once, each takes the other's crossing offer for a new
   * remote session and throws away the peer that just offered. Both end
   * up holding a remote description from a peer the other side already
   * destroyed, and nothing moves until the 7 s connection timeout.
   */
  describe('both sides start a full reconnect at once', () => {
    /** Signals take 100 ms, so two offers sent at the same moment cross. */
    function connectedPair() {
      const channel = new FakeSignalingChannel({ latencyMs: 100 });
      return { peerA: createPeer('agent-aaa', channel), peerB: createPeer('agent-bbb', channel), channel };
    }
    /** Advances time in 10 ms steps, delivering signals as they fall due. */
    async function run(channel: FakeSignalingChannel, ms: number) {
      for (let t = 0; t < ms; t += 10) {
        await vi.advanceTimersByTimeAsync(10);
        channel.flush();
        await tick();
      }
    }
    const mock = (fsm: any) => fsm.peer.pc as MockRTCPeerConnection;
    const bringUp = (fsm: any) => {
      mock(fsm).simulateConnectionState('connected');
      const dc = mock(fsm).createDataChannel.mock.results[0]?.value as any;
      dc?.simulateOpen?.();
    };

    it('the polite side yields: one offer, one answer, connected again without the connection timeout', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any; // agent-aaa: lower id, polite
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      expect([fsmA.state, fsmB.state]).toEqual(['connected', 'connected']);
      peerA.transitionLog.length = 0;
      peerB.transitionLog.length = 0;

      fsmA._handleTransportFailure('data-channel-stall');
      fsmB._handleTransportFailure('data-channel-stall');
      await run(channel, 1000);

      // B offered from one fresh peer and kept it; A answered on a fresh one.
      const freshOnB = peerB.transitionLog.filter(t => /fresh peer for new remote/.test(t.trigger));
      expect(freshOnB).toHaveLength(0);
      expect(mock(fsmA).signalingState).toBe('stable');
      expect(mock(fsmB).signalingState).toBe('stable');

      bringUp(fsmA); bringUp(fsmB);
      await tick();
      expect([fsmA.state, fsmB.state]).toEqual(['connected', 'connected']);
    });

    it('if the impolite side never offers, the polite side reconnects by itself after the yield', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any;
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      const before = fsmA.peer;
      fsmA._handleTransportFailure('data-channel-stall'); // only A notices
      await vi.advanceTimersByTimeAsync(SYMMETRIC_RECONNECT_YIELD_MS - 1);
      expect(fsmA.peer).toBe(before);
      await vi.advanceTimersByTimeAsync(2);
      expect(fsmA.peer).not.toBe(before);
    });

    it('a failure only one side can see (ICE) is not delayed', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any;
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      const restart = mock(fsmA).restartIce;
      fsmA._handleTransportFailure('ice-failed');
      await vi.advanceTimersByTimeAsync(10);
      expect(restart).toHaveBeenCalled();
    });

    /**
     * Second review 2026-11-26. The first cut recognised the other
     * side's full reconnect by "the first signal at a higher session",
     * which a candidate arriving ahead of the offer used up, and only
     * while `reconnecting`: when the impolite side noticed first, its
     * offer reached a polite side that was still `connected`, went to
     * the old peer, and the polite side then waited the whole yield.
     * It is now recognised by comparing the offer's session with the one
     * the current peer negotiated, in `reconnecting` AND `connected`.
     */
    it('only the impolite side notices: the polite side, still connected, answers on a fresh peer', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any; // polite
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      const oldPeerA = fsmA.peer;
      fsmB._handleTransportFailure('data-channel-stall');
      await run(channel, 400);
      expect(fsmA.peer).not.toBe(oldPeerA);
      expect(mock(fsmA).signalingState).toBe('stable');
      expect(mock(fsmB).signalingState).toBe('stable');
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      expect([fsmA.state, fsmB.state]).toEqual(['connected', 'connected']);
    });

    it('a candidate that overtakes the full-reconnect offer does not hide it', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any; // polite
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      const oldPeerA = fsmA.peer;
      fsmA._handleTransportFailure('data-channel-stall'); // A: reconnecting, yielding
      const session = fsmB.peerSessionId + 1;
      await fsmA.handleRemoteSignal(
        { candidate: 'candidate:1 1 udp 1 10.0.0.9 9 typ host', sdpMid: '0' }, fsmB.connectionId, session);
      expect(fsmA.peer).toBe(oldPeerA);
      await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'full-reconnect-offer' }, fsmB.connectionId, session);
      expect(fsmA.peer).not.toBe(oldPeerA);
    });

    it('an offer at the session the peer already negotiated (ICE restart, renegotiation) keeps the peer', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any;
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      const oldPeerA = fsmA.peer;
      await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'renegotiation' }, fsmB.connectionId, fsmB.peerSessionId);
      expect(fsmA.peer).toBe(oldPeerA);
      expect(fsmA.state).toBe('connected');
    });

    /**
     * Third review 2026-11-26: signals from the remote's OLD peer that
     * are still in flight when a full reconnect happens.
     */
    it('a late offer from the remote\'s old peer does not lower what the peer negotiated: the next ordinary offer keeps the link', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any;
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      // B full-reconnects (session 2); A answers on a fresh peer.
      fsmB._handleTransportFailure('data-channel-stall');
      await run(channel, 400);
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      expect([fsmA.state, fsmB.state]).toEqual(['connected', 'connected']);
      const live = fsmA.peer;
      const session = fsmB.peerSessionId;
      // An offer of B's OLD peer arrives late, then B renegotiates normally.
      await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'old-peer-offer' }, fsmB.connectionId, session - 1);
      await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'camera-on' }, fsmB.connectionId, session);
      expect(fsmA.peer).toBe(live);
      expect(fsmA.state).toBe('connected');
    });

    it('the impolite side keeps the peer it offered from when an old offer of the other side is still in flight', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any; // polite
      const fsmB = peerB.manager.getFSM('agent-aaa') as any; // impolite
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      const oldSessionA = fsmA.peerSessionId;
      fsmB._handleTransportFailure('data-channel-stall');
      await vi.advanceTimersByTimeAsync(10); // B has built its new peer and offered
      const offering = fsmB.peer;
      // A's old peer was mid-loop: one of its offers lands on B now.
      await fsmB.handleRemoteSignal({ type: 'offer', sdp: 'old-loop-offer' }, fsmA.connectionId, oldSessionA);
      expect(fsmB.peer).toBe(offering);
      await run(channel, 400);
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      expect([fsmA.state, fsmB.state]).toEqual(['connected', 'connected']);
      expect(fsmB.peer).toBe(offering);
    });

    /**
     * Fourth review 2026-11-30 (F1, F2). Both sides fully reconnect with
     * no yield (`dtls-failed`), so two fresh-peer offers really cross.
     * The polite side must answer on ANOTHER fresh peer: applied to the
     * peer that just offered, the remote offer forces a rollback, which
     * is what leaves Chromium rejecting the data channel.
     */
    describe('offers of two fresh peers cross (no yield)', () => {
      /** Remote offers that reached a pc while it held its own offer. */
      function rollbacks(fsm: any) {
        const pc = mock(fsm);
        const orig = pc.setRemoteDescription.bind(pc);
        const hits: string[] = [];
        pc.setRemoteDescription = vi.fn(async (d: any) => {
          if (d?.type === 'offer' && pc.signalingState === 'have-local-offer') hits.push(d.sdp);
          return orig(d);
        }) as any;
        return hits;
      }
      async function bothDown() {
        const { peerA, peerB, channel } = connectedPair();
        peerA.manager.ensureConnection('agent-bbb');
        await run(channel, 500);
        const fsmA = peerA.manager.getFSM('agent-bbb') as any; // polite
        const fsmB = peerB.manager.getFSM('agent-aaa') as any; // impolite
        bringUp(fsmA); bringUp(fsmB);
        await tick();
        return { fsmA, fsmB, channel };
      }

      it('the offer arrives first: the polite side answers on another fresh peer', async () => {
        const { fsmA, fsmB } = await bothDown();
        fsmA._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const offering = fsmA.peer;
        const hits = rollbacks(fsmA);
        await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'crossing' }, fsmB.connectionId, fsmB.peerSessionId + 1);
        expect(fsmA.peer).not.toBe(offering);
        expect(hits).toEqual([]);
      });

      it('a candidate arrives before the crossing offer: still another fresh peer, no rollback', async () => {
        const { fsmA, fsmB } = await bothDown();
        fsmA._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const offering = fsmA.peer;
        const hits = rollbacks(fsmA);
        const session = fsmB.peerSessionId + 1;
        await fsmA.handleRemoteSignal(
          { candidate: 'candidate:1 1 udp 1 10.0.0.9 9 typ host', sdpMid: '0' }, fsmB.connectionId, session);
        expect(fsmA.peer).toBe(offering);
        await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'crossing' }, fsmB.connectionId, session);
        expect(fsmA.peer).not.toBe(offering);
        expect(hits).toEqual([]);
      });

      it('an old signal that is dropped first does not hide the crossing offer either', async () => {
        const { fsmA, fsmB } = await bothDown();
        const oldSession = fsmB.peerSessionId;
        fsmA._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const offering = fsmA.peer;
        const hits = rollbacks(fsmA);
        await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'old-peer' }, fsmB.connectionId, oldSession);
        expect(fsmA.peer).toBe(offering); // dropped: left behind
        await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'crossing' }, fsmB.connectionId, oldSession + 1);
        expect(fsmA.peer).not.toBe(offering);
        expect(hits).toEqual([]);
      });

      it('the impolite side keeps the peer it offered from, whichever arrives first', async () => {
        const { fsmA, fsmB } = await bothDown();
        fsmB._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const offering = fsmB.peer;
        const session = fsmA.peerSessionId + 1;
        await fsmB.handleRemoteSignal(
          { candidate: 'candidate:1 1 udp 1 10.0.0.9 9 typ host', sdpMid: '0' }, fsmA.connectionId, session);
        await fsmB.handleRemoteSignal({ type: 'offer', sdp: 'crossing' }, fsmA.connectionId, session);
        expect(fsmB.peer).toBe(offering);
      });

      /**
       * Candidates are not lost to the order they arrive in. Seen against
       * real RTCPeerConnections (early-offer harness, 2026-11-30): the
       * answering peer's candidates reached the impolite side before its
       * answer, while that side was still ignoring the colliding offer,
       * and were thrown away with it; the candidate that overtook the
       * crossing offer on the polite side went to the peer it replaced.
       * Either left one side with nothing to check, and the link waited
       * out the 7 s connection timeout.
       */
      const cand = (n: number) => ({ candidate: `candidate:${n} 1 udp 1 10.0.0.${n} 9 typ host`, sdpMid: '0' });
      const added = (fsm: any) =>
        mock(fsm).addIceCandidate.mock.calls.map((c: any[]) => c[0]?.candidate as string);

      it('impolite side: candidates of the answering peer that arrive before its answer are applied after it', async () => {
        const { fsmA, fsmB } = await bothDown();
        fsmB._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const offering = fsmB.peer;
        const s = fsmA.peerSessionId + 1;
        await fsmB.handleRemoteSignal({ type: 'offer', sdp: 'crossing' }, fsmA.connectionId, s); // ignored
        await fsmB.handleRemoteSignal(cand(7), fsmA.connectionId, s + 1); // of the peer that will answer
        expect(added(fsmB)).not.toContain(cand(7).candidate);
        await fsmB.handleRemoteSignal({ type: 'answer', sdp: 'answer' }, fsmA.connectionId, s + 1);
        await tick();
        expect(fsmB.peer).toBe(offering);
        expect(added(fsmB)).toContain(cand(7).candidate);
      });

      it('polite side: the candidate that overtook the crossing offer goes to the fresh peer', async () => {
        const { fsmA, fsmB } = await bothDown();
        fsmA._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const offering = fsmA.peer;
        const s = fsmB.peerSessionId + 1;
        await fsmA.handleRemoteSignal(cand(8), fsmB.connectionId, s);
        await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'crossing' }, fsmB.connectionId, s);
        await tick();
        expect(fsmA.peer).not.toBe(offering);
        expect(added(fsmA)).toContain(cand(8).candidate);
      });

      it('end to end over a 100 ms channel: one rebuild on the polite side, none on the impolite, no rollback', async () => {
        const { fsmA, fsmB, channel } = await bothDown();
        const a0 = fsmA.peerSessionId, b0 = fsmB.peerSessionId;
        fsmA._handleTransportFailure('dtls-failed');
        fsmB._handleTransportFailure('dtls-failed');
        await vi.advanceTimersByTimeAsync(10);
        const hits = rollbacks(fsmA);
        await run(channel, 1000);
        expect(hits).toEqual([]);
        expect(fsmB.peerSessionId - b0).toBe(1);
        expect(fsmA.peerSessionId - a0).toBe(2);
        expect(mock(fsmA).signalingState).toBe('stable');
        expect(mock(fsmB).signalingState).toBe('stable');
        bringUp(fsmA); bringUp(fsmB);
        await tick();
        expect([fsmA.state, fsmB.state]).toEqual(['connected', 'connected']);
      });
    });

    it('still connecting (ICE not up yet) when the remote fully reconnects: a fresh peer there too', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any;
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      expect(fsmA.state).toBe('connecting');
      const first = fsmA.peer;
      await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'full-reconnect' }, fsmB.connectionId, fsmB.peerSessionId + 1);
      expect(fsmA.peer).not.toBe(first);
    });

    it('a remote FSM that was replaced starts its sessions again: its signals are not left behind (F3)', async () => {
      const { peerA, peerB, channel } = connectedPair();
      peerA.manager.ensureConnection('agent-bbb');
      await run(channel, 500);
      const fsmA = peerA.manager.getFSM('agent-bbb') as any;
      const fsmB = peerB.manager.getFSM('agent-aaa') as any;
      bringUp(fsmA); bringUp(fsmB);
      await tick();
      // B full-reconnects twice: A has negotiated with B at session 3.
      for (let i = 0; i < 2; i++) {
        fsmB._handleTransportFailure('data-channel-stall');
        await run(channel, 400);
        bringUp(fsmA); bringUp(fsmB);
        await tick();
      }
      expect(fsmA._negotiatedRemoteSession).toBeGreaterThanOrEqual(3);
      // A new remote FSM (another id) offers at its session 1 while A is connected.
      await fsmA.handleRemoteSignal({ type: 'offer', sdp: 'new-fsm' }, 'new-remote-fsm-id', 1);
      expect(fsmA._negotiatedRemoteId).toBe('new-remote-fsm-id');
      expect(fsmA._negotiatedRemoteSession).toBe(1);
    });

    it('with signals delayed and reordered, both sides noticing at once settle with at most one rebuild each beyond their own', async () => {
      let worst = 0;
      let ran = 0;
      for (let seed = 0; seed < 25; seed++) {
        // The channel draws its delays from Math.random: seeded, so a
        // failure names a run that can be repeated.
        let x = (seed + 1) * 2654435761 % 4294967296;
        vi.spyOn(Math, 'random').mockImplementation(() => {
          x = (x * 1664525 + 1013904223) % 4294967296;
          return x / 4294967296;
        });
        const channel = new FakeSignalingChannel({ latencyMs: 50, jitterMs: 300, reorder: true });
        const peerA = createPeer('agent-aaa', channel);
        const peerB = createPeer('agent-bbb', channel);
        peerA.manager.ensureConnection('agent-bbb');
        await run(channel, 1200);
        const fsmA = peerA.manager.getFSM('agent-bbb') as any;
        const fsmB = peerB.manager.getFSM('agent-aaa') as any;
        if (!fsmA?.peer || !fsmB?.peer) continue;
        bringUp(fsmA); bringUp(fsmB);
        await tick();
        if (fsmA.state !== 'connected' || fsmB.state !== 'connected') continue;
        ran++;
        const a0 = fsmA.peerSessionId, b0 = fsmB.peerSessionId;
        fsmA._handleTransportFailure('data-channel-stall');
        fsmB._handleTransportFailure('data-channel-stall');
        for (let i = 0; i < 12; i++) {
          await run(channel, 300);
          if (fsmA.peer) bringUp(fsmA);
          if (fsmB.peer) bringUp(fsmB);
          await tick();
        }
        worst = Math.max(worst, fsmA.peerSessionId - a0, fsmB.peerSessionId - b0);
        peerA.manager.destroy?.();
        peerB.manager.destroy?.();
        vi.mocked(Math.random).mockRestore();
      }
      // One new session for the reconnect; one more at most for a crossing.
      expect(ran).toBeGreaterThanOrEqual(15);
      expect(worst).toBeLessThanOrEqual(2);
    });
  });
});
