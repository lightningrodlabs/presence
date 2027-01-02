import { describe, it, expect, vi } from 'vitest';
import {
  RTCPeer,
  shouldTrickleCandidate,
  NEGOTIATION_LOOP_MAX_OFFERS,
  NEGOTIATION_LOOP_WINDOW_MS,
  OFFER_RESEND_FIRST_MS,
  OFFER_RESEND_MAX_MS,
  offerResendDelayMs,
  sdpOrigin,
  originKey,
  isStaleRemoteOffer,
  isAnswerToAnotherOffer,
} from '../rtc-peer';
import type { ConnectionConfig } from '../types';
import {
  MockRTCPeerConnection,
  MockRTCDataChannel,
  createMockTrack,
  createMockStream,
} from './test-helpers';

const DEFAULT_CONFIG: ConnectionConfig = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  trickleICE: true,
  connectionTimeoutMs: 7000,
  sdpExchangeTimeoutMs: 15000,
  dtlsStallTimeoutMs: 5000,
  dataChannelStallTimeoutMs: 4000,
  maxDataChannelRecreateAttempts: 3,
  iceDisconnectedGraceMs: 15000,
  role: 'mesh',
};

function createPeer(options: {
  awaitRemoteOffer?: boolean;
  offerResend?: () => boolean;
  now?: () => number;
  polite?: boolean;
  onSignal?: (data: any) => void;
  trickleICE?: boolean;
  config?: Partial<ConnectionConfig>;
} = {}) {
  const onSignal = options.onSignal ?? vi.fn();
  let mockPc: MockRTCPeerConnection;

  const peer = new RTCPeer({
    polite: options.polite ?? true,
    awaitRemoteOffer: options.awaitRemoteOffer,
    offerResend: options.offerResend,
    now: options.now,
    config: { ...DEFAULT_CONFIG, ...options.config },
    trickleICE: options.trickleICE,
    onSignal,
    createPeerConnection: (config: RTCConfiguration) => {
      mockPc = new MockRTCPeerConnection(config);
      return mockPc as unknown as RTCPeerConnection;
    },
  });

  return { peer, get mockPc() { return mockPc!; }, onSignal };
}

describe('RTCPeer', () => {
  describe('construction', () => {
    it('creates an RTCPeerConnection with provided ICE servers', () => {
      const { mockPc } = createPeer();
      expect(mockPc.configuration).toEqual({
        iceServers: DEFAULT_CONFIG.iceServers,
      });
    });

    it('creates a data channel labeled "data"', () => {
      const { mockPc } = createPeer();
      expect(mockPc.createDataChannel).toHaveBeenCalledWith('data', { ordered: true });
    });

    it('starts with destroyed = false', () => {
      const { peer } = createPeer();
      expect(peer.destroyed).toBe(false);
    });
  });

  describe('ICE config', () => {
    it('passes STUN-only config', () => {
      const { mockPc } = createPeer();
      expect(mockPc.configuration.iceServers).toEqual([
        { urls: 'stun:stun.l.google.com:19302' },
      ]);
    });

    it('passes STUN+TURN config', () => {
      const config: ConnectionConfig = {
        ...DEFAULT_CONFIG,
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' },
        ],
      };

      let capturedConfig: RTCConfiguration | undefined;
      new RTCPeer({
        polite: true,
        config,
        onSignal: vi.fn(),
        createPeerConnection: (cfg) => {
          capturedConfig = cfg;
          return new MockRTCPeerConnection(cfg) as unknown as RTCPeerConnection;
        },
      });

      expect(capturedConfig!.iceServers).toHaveLength(2);
      expect(capturedConfig!.iceServers![1]).toEqual({
        urls: 'turn:turn.example.com:3478',
        username: 'user',
        credential: 'pass',
      });
    });

    it('passes iceCandidatePoolSize through to the RTCConfiguration when set', () => {
      const { mockPc } = createPeer({ config: { iceCandidatePoolSize: 2 } });
      expect(mockPc.configuration.iceCandidatePoolSize).toBe(2);
    });

    it('omits iceCandidatePoolSize from the RTCConfiguration when unset', () => {
      // The default test config does not set it; the key must be absent rather
      // than `undefined` so the browser applies its own default.
      const { mockPc } = createPeer();
      expect('iceCandidatePoolSize' in mockPc.configuration).toBe(false);
    });

    it('passes iceTransportPolicy through for forced-relay test builds', () => {
      const { mockPc } = createPeer({ config: { iceTransportPolicy: 'relay' } });
      expect(mockPc.configuration.iceTransportPolicy).toBe('relay');
    });
  });

  describe('Perfect Negotiation — offer/answer flow', () => {
    it('creates and sends an offer on negotiationneeded', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal });

      // Trigger negotiationneeded
      mockPc.addTrack(createMockTrack('audio'));
      // Wait for async
      await vi.waitFor(() => expect(onSignal).toHaveBeenCalled());

      expect(mockPc.setLocalDescription).toHaveBeenCalled();
      expect(onSignal).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'offer' }),
      );
    });

    it('handles a remote offer and sends an answer', async () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: true, onSignal });

      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer-sdp' });

      expect(mockPc.setRemoteDescription).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'offer', sdp: 'remote-offer-sdp' }),
      );
      expect(mockPc.setLocalDescription).toHaveBeenCalled();
      // Answer should be sent via onSignal
      expect(onSignal).toHaveBeenCalled();
    });

    it('handles a remote answer', async () => {
      const { peer, mockPc } = createPeer();

      await peer.handleSignal({ type: 'answer', sdp: 'remote-answer-sdp' });

      expect(mockPc.setRemoteDescription).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'answer', sdp: 'remote-answer-sdp' }),
      );
    });
  });

  describe('Perfect Negotiation — glare handling', () => {
    it('impolite peer ignores colliding offer', async () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: false, onSignal });

      // Simulate that we're in the middle of making an offer
      // by having signalingState be have-local-offer
      mockPc.signalingState = 'have-local-offer';

      await peer.handleSignal({ type: 'offer', sdp: 'colliding-offer' });

      // Should NOT have set remote description (ignored the offer)
      expect(mockPc.setRemoteDescription).not.toHaveBeenCalled();
    });

    it('polite peer yields to colliding offer', async () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: true, onSignal });

      // Simulate that we have a local offer
      mockPc.signalingState = 'have-local-offer';

      await peer.handleSignal({ type: 'offer', sdp: 'colliding-offer' });

      // Polite peer should accept the offer (implicit rollback)
      expect(mockPc.setRemoteDescription).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'offer', sdp: 'colliding-offer' }),
      );
      // And send an answer
      expect(mockPc.setLocalDescription).toHaveBeenCalled();
    });
  });

  describe('ICE candidate handling', () => {
    it('forwards local ICE candidates via onSignal', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal });

      const candidate = { candidate: 'candidate:123', sdpMid: '0', sdpMLineIndex: 0 };
      mockPc.simulateIceCandidate(candidate);

      expect(onSignal).toHaveBeenCalledWith(
        expect.objectContaining({ candidate: 'candidate:123' }),
      );
    });

    it('signals end-of-candidates when gathering completes (trickle)', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: true });

      // null candidate = gathering complete (per spec)
      mockPc.simulateIceCandidate(null);

      // An empty-string candidate is the end-of-candidates indication
      expect(onSignal).toHaveBeenCalledWith(
        expect.objectContaining({ candidate: '' }),
      );
    });

    it('does not signal end-of-candidates in non-trickle mode', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: false });

      mockPc.simulateIceCandidate(null);

      // Non-trickle bundles all candidates in the SDP — no separate marker
      expect(onSignal).not.toHaveBeenCalledWith(
        expect.objectContaining({ candidate: '' }),
      );
    });

    it('applies a received end-of-candidates marker', async () => {
      const { peer, mockPc } = createPeer({ polite: false });

      // Establish remote description so candidates apply immediately
      await peer.handleSignal({ type: 'answer', sdp: 'remote-answer' });

      await peer.handleSignal({ candidate: '' });

      expect(mockPc.addIceCandidate).toHaveBeenCalledWith(
        expect.objectContaining({ candidate: '' }),
      );
    });

    it('queues remote ICE candidates until remote description is set', async () => {
      // Use an impolite peer so there's no collision/rollback when we send an answer
      const { peer, mockPc } = createPeer({ polite: false });

      // Send candidate before remote description
      const candidate = { candidate: 'candidate:456', sdpMid: '0', sdpMLineIndex: 0 };
      await peer.handleSignal(candidate);

      // Should NOT have called addIceCandidate yet (no remote description)
      expect(mockPc.addIceCandidate).not.toHaveBeenCalled();

      // Now set remote description with an answer (no collision for impolite peer)
      await peer.handleSignal({ type: 'answer', sdp: 'remote-answer' });

      expect(mockPc.addIceCandidate).toHaveBeenCalledWith(
        expect.objectContaining({ candidate: 'candidate:456' }),
      );
    });

    it('clears pending candidates on collision rollback (polite peer)', async () => {
      const { peer, mockPc } = createPeer({ polite: true });

      // Queue a candidate (no remote description yet)
      await peer.handleSignal({ candidate: 'candidate:stale', sdpMid: '0', sdpMLineIndex: 0 });
      expect(mockPc.addIceCandidate).not.toHaveBeenCalled();

      // Receive an offer — polite peer rolls back, clearing stale candidates
      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer' });

      // The stale candidate should NOT have been applied
      expect(mockPc.addIceCandidate).not.toHaveBeenCalledWith(
        expect.objectContaining({ candidate: 'candidate:stale' }),
      );
    });
  });

  describe('track management', () => {
    it('addTrack adds a track to the peer connection', () => {
      const { peer, mockPc } = createPeer();
      const track = createMockTrack('video');
      const stream = createMockStream();

      peer.addTrack(track, stream);

      expect(mockPc.addTrack).toHaveBeenCalledWith(track, stream);
    });

    it('addTrack throws if peer is destroyed', () => {
      const { peer } = createPeer();
      peer.destroy();

      expect(() => peer.addTrack(createMockTrack('audio'), createMockStream()))
        .toThrow('RTCPeer is destroyed');
    });

    it('removeTrack removes a track sender', () => {
      const { peer, mockPc } = createPeer();
      const track = createMockTrack('audio');
      const stream = createMockStream();
      const sender = peer.addTrack(track, stream);

      peer.removeTrack(sender);

      expect(mockPc.removeTrack).toHaveBeenCalledWith(sender);
    });

    it('getSenders returns current senders', () => {
      const { peer, mockPc } = createPeer();
      peer.getSenders();
      expect(mockPc.getSenders).toHaveBeenCalled();
    });
  });

  describe('stats collection', () => {
    it('getStats delegates to RTCPeerConnection', async () => {
      const { peer, mockPc } = createPeer();
      await peer.getStats();
      expect(mockPc.getStats).toHaveBeenCalled();
    });
  });

  describe('ICE restart', () => {
    it('restartIce delegates to RTCPeerConnection', () => {
      const { peer, mockPc } = createPeer();
      peer.restartIce();
      expect(mockPc.restartIce).toHaveBeenCalled();
    });

    it('restartIce is a no-op when destroyed', () => {
      const { peer, mockPc } = createPeer();
      peer.destroy();
      peer.restartIce();
      // restartIce was called once during setup (negotiationneeded fires it indirectly)
      // but not after destroy
      expect(mockPc.restartIce).not.toHaveBeenCalled();
    });

    it('dedupes a repeated candidate before restart (one delivery)', () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: true });
      onSignal.mockClear();

      const candidate = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.131 50124 typ host generation 0', sdpMid: '0', sdpMLineIndex: 0 };
      mockPc.simulateIceCandidate(candidate);
      mockPc.simulateIceCandidate(candidate);

      const deliveries = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.candidate === candidate.candidate,
      );
      expect(deliveries).toHaveLength(1);
    });

    it('re-delivers a byte-identical candidate re-emitted after restartIce (new candidate generation, same pc)', () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ onSignal, trickleICE: true });
      onSignal.mockClear();

      const candidate = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.131 50124 typ host generation 0', sdpMid: '0', sdpMLineIndex: 0 };
      mockPc.simulateIceCandidate(candidate);

      peer.restartIce();

      // ICE restart re-gathers on the same pc; ufrag lives in separate SDP
      // lines, so the candidate attribute string itself can come back
      // byte-identical. It must still be delivered.
      mockPc.simulateIceCandidate(candidate);

      const deliveries = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.candidate === candidate.candidate,
      );
      expect(deliveries).toHaveLength(2);
    });
  });

  describe('data channel', () => {
    it('send delivers data when channel is open', () => {
      const { peer, mockPc } = createPeer();

      // Get the data channel that was created
      const dc = mockPc.createDataChannel.mock.results[0]?.value;
      if (dc && dc.simulateOpen) {
        dc.simulateOpen();
      }

      peer.send('hello');

      // Verify send was called on the data channel
      if (dc) {
        expect(dc.send).toHaveBeenCalledWith('hello');
      }
    });

    it('send is silently ignored when destroyed', () => {
      const { peer } = createPeer();
      peer.destroy();
      // Should not throw
      peer.send('hello');
    });

    it('buffers sends while the channel is not open and flushes them in order on open', () => {
      const { peer, mockPc } = createPeer();
      const dc = mockPc.createDataChannel.mock.results[0]!.value as MockRTCDataChannel;

      // Channel starts in 'connecting' — these must be buffered, not dropped.
      peer.send('a');
      peer.send('b');
      expect(dc.send).not.toHaveBeenCalled();

      dc.simulateOpen();

      // Flushed in FIFO order before any post-open sends.
      expect(dc.send.mock.calls.map(c => c[0])).toEqual(['a', 'b']);

      // After open, sends pass straight through.
      peer.send('c');
      expect(dc.send.mock.calls.map(c => c[0])).toEqual(['a', 'b', 'c']);
    });

    it('flushes buffered sends onto the recreated channel after an in-place recreate', () => {
      const { peer, mockPc } = createPeer();
      const original = mockPc.createDataChannel.mock.results[0]!.value as MockRTCDataChannel;
      original.simulateOpen();
      peer.send('before');
      expect(original.send).toHaveBeenCalledWith('before');

      // Recreate in place (DCEP-open-lost recovery). The new channel is closed
      // until it opens; sends in the gap must land on it, not the dead one.
      peer.recreateDataChannel();
      const replacement = mockPc.createDataChannel.mock.results[1]!.value as MockRTCDataChannel;
      peer.send('during-recovery');
      expect(replacement.send).not.toHaveBeenCalled();

      replacement.simulateOpen();
      expect(replacement.send).toHaveBeenCalledWith('during-recovery');
    });

    it('bounds the send buffer, discarding oldest messages on overflow', () => {
      const { peer, mockPc } = createPeer();
      const dc = mockPc.createDataChannel.mock.results[0]!.value as MockRTCDataChannel;

      // Buffer cap is 64. Enqueue 70 while closed; oldest 6 are dropped.
      for (let i = 0; i < 70; i++) peer.send(`m${i}`);
      dc.simulateOpen();

      const flushed = dc.send.mock.calls.map(c => c[0]);
      expect(flushed).toHaveLength(64);
      expect(flushed[0]).toBe('m6');   // m0..m5 discarded
      expect(flushed[63]).toBe('m69');
    });
  });

  describe('event forwarding', () => {
    it('emits ice-state-change on ICE connection state change', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      peer.on('ice-state-change', handler);

      mockPc.simulateIceConnectionState('checking');

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ice-state-change', data: 'checking' }),
      );
    });

    it('emits connect when connection state becomes connected', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      peer.on('connect', handler);

      mockPc.simulateConnectionState('connected');

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'connect' }),
      );
    });

    it('emits close when connection state becomes failed', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      peer.on('close', handler);

      mockPc.simulateConnectionState('failed');

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'close', data: 'failed' }),
      );
    });

    it('emits track on remote track', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      peer.on('track', handler);

      const track = createMockTrack('video');
      mockPc.simulateTrack(track);

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'track',
          data: expect.objectContaining({ track }),
        }),
      );
    });

    it('does not emit events after destroy', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      peer.on('ice-state-change', handler);

      peer.destroy();
      mockPc.simulateIceConnectionState('failed');

      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('transport snapshot', () => {
    it('returns current transport states', () => {
      const { peer, mockPc } = createPeer();

      mockPc.simulateIceConnectionState('connected');

      const snapshot = peer.transportSnapshot;
      expect(snapshot.ice).toBe('connected');
      expect(snapshot.signaling).toBe('stable');
      expect(snapshot.gathering).toBe('new');
    });
  });

  describe('destroy', () => {
    it('closes the peer connection', () => {
      const { peer, mockPc } = createPeer();
      peer.destroy();

      expect(mockPc.close).toHaveBeenCalled();
      expect(peer.destroyed).toBe(true);
    });

    it('is idempotent', () => {
      const { peer, mockPc } = createPeer();
      peer.destroy();
      peer.destroy();

      expect(mockPc.close).toHaveBeenCalledTimes(1);
    });

    it('clears event handlers', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      peer.on('connect', handler);

      peer.destroy();
      // Try to trigger event — handler should have been cleared
      mockPc.simulateConnectionState('connected');
      expect(handler).not.toHaveBeenCalled();
    });

    it('handleSignal is a no-op after destroy', async () => {
      const { peer, mockPc } = createPeer();
      peer.destroy();

      await peer.handleSignal({ type: 'offer', sdp: 'test' });
      expect(mockPc.setRemoteDescription).not.toHaveBeenCalled();
    });
  });

  describe('event subscription', () => {
    it('returns an unsubscribe function', () => {
      const { peer, mockPc } = createPeer();
      const handler = vi.fn();
      const unsub = peer.on('ice-state-change', handler);

      mockPc.simulateIceConnectionState('checking');
      expect(handler).toHaveBeenCalledTimes(1);

      unsub();
      mockPc.simulateIceConnectionState('connected');
      expect(handler).toHaveBeenCalledTimes(1); // not called again
    });
  });

  describe('trickle ICE mode (default)', () => {
    it('sends ICE candidates immediately via onSignal', () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: true });

      const candidate = { candidate: 'candidate:1 udp 123 192.168.1.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
      mockPc.simulateIceCandidate(candidate);

      expect(onSignal).toHaveBeenCalledWith(candidate);
    });

    it('sends offer immediately without waiting for gathering', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: true });

      // Trigger negotiationneeded (fires from data channel creation)
      await vi.waitFor(() => expect(onSignal).toHaveBeenCalled());

      // Offer sent before gathering completes
      expect(onSignal).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'offer' }),
      );
      // Gathering state is still 'new' — offer was sent without waiting
      expect(mockPc.iceGatheringState).toBe('new');
    });
  });

  describe('non-trickle ICE mode', () => {
    it('does not send individual ICE candidates', () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: false });

      // Clear any signals from construction (data channel negotiation)
      onSignal.mockClear();

      const candidate = { candidate: 'candidate:1 udp 123 192.168.1.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
      mockPc.simulateIceCandidate(candidate);

      // Individual candidate should NOT be sent
      const candidateCalls = onSignal.mock.calls.filter(
        (call: any[]) => call[0] && 'candidate' in call[0] && call[0].candidate !== undefined
      );
      expect(candidateCalls).toHaveLength(0);
    });

    it('waits for gathering complete before sending offer', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: false });

      // Wait for negotiationneeded to be enqueued from data channel creation
      await new Promise(r => setTimeout(r, 10));

      // At this point, setLocalDescription was called but the offer should
      // not have been sent yet (gathering hasn't completed)
      const offerCalls = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'offer'
      );
      expect(offerCalls).toHaveLength(0);

      // Simulate gathering complete via null candidate (per WebRTC spec)
      mockPc.simulateIceCandidate(null);

      // Now the offer should be sent
      await vi.waitFor(() => {
        const offers = onSignal.mock.calls.filter(
          (call: any[]) => call[0]?.type === 'offer'
        );
        expect(offers).toHaveLength(1);
      });
    });

    it('sends offer when gathering completes via icegatheringstatechange', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: false });

      await new Promise(r => setTimeout(r, 10));

      // No offer yet
      const offersBefore = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'offer'
      );
      expect(offersBefore).toHaveLength(0);

      // Simulate gathering complete via state change event (fallback path)
      mockPc.simulateIceGatheringState('complete');

      await vi.waitFor(() => {
        const offers = onSignal.mock.calls.filter(
          (call: any[]) => call[0]?.type === 'offer'
        );
        expect(offers).toHaveLength(1);
      });
    });

    it('waits for gathering before sending answer to remote offer', async () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: true, onSignal, trickleICE: false });

      // Clear signals from construction
      onSignal.mockClear();

      // Handle remote offer — this triggers answer creation
      const handlePromise = peer.handleSignal({ type: 'offer', sdp: 'remote-offer-sdp' });

      // Give the task queue a tick to process
      await new Promise(r => setTimeout(r, 10));

      // Answer should NOT be sent yet (gathering not complete)
      const answersBefore = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'answer'
      );
      expect(answersBefore).toHaveLength(0);

      // Complete gathering
      mockPc.simulateIceCandidate(null);

      await handlePromise;

      // Now the answer should have been sent
      const answersAfter = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'answer'
      );
      expect(answersAfter).toHaveLength(1);
    });

    it('sends immediately if gathering is already complete', async () => {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ onSignal, trickleICE: false });

      // Pre-set gathering to complete before negotiation fires
      mockPc.iceGatheringState = 'complete';

      // Wait for the data channel negotiationneeded to process
      await vi.waitFor(() => {
        const offers = onSignal.mock.calls.filter(
          (call: any[]) => call[0]?.type === 'offer'
        );
        expect(offers).toHaveLength(1);
      });
    });

    it('unblocks gathering wait on destroy', async () => {
      const onSignal = vi.fn();
      const { peer } = createPeer({ onSignal, trickleICE: false });

      await new Promise(r => setTimeout(r, 10));

      // Destroy while waiting for gathering — should not hang
      peer.destroy();

      // No offer should have been sent (gathering never completed)
      const offers = onSignal.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'offer'
      );
      expect(offers).toHaveLength(0);
    });

    it('still accepts incoming trickled candidates from remote peer', async () => {
      const { peer, mockPc } = createPeer({ trickleICE: false });

      // Even in non-trickle mode locally, remote peer may trickle candidates.
      // We should still accept and process them.

      // Complete gathering immediately so handleSignal for offer doesn't hang
      // waiting for local gathering before sending answer
      mockPc.iceGatheringState = 'complete';

      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer' });

      const remoteCandidate = { candidate: 'candidate:1 udp 456 10.0.0.1 6000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
      await peer.handleSignal(remoteCandidate);

      expect(mockPc.addIceCandidate).toHaveBeenCalledWith(remoteCandidate);
    });
  });

  /**
   * Phase 1.5 item 4 (Phase 0 addendum) — the duplicate-answer
   * InvalidStateError guard finally gets tests that can fail.
   *
   * The guard (`rtc-peer.ts:_handleRemoteDescription` catch arm) is the fix
   * for the #1 documented production failure: Holochain delivering the same
   * answer twice, or crossed `ensureConnection` calls, applying an answer
   * after the exchange already reached `stable`. It had zero coverage
   * because `MockRTCPeerConnection` could not throw — and would have
   * survived being inverted. `strictSignalingStateValidation` is the mock
   * mode that closes that; the first test below is the negative control
   * proving the mock can reproduce the failure at all.
   */
  describe('duplicate-answer InvalidStateError guard', () => {
    function createStrictPeer(polite = false) {
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      let mockPc: MockRTCPeerConnection;
      const peer = new RTCPeer({
        polite,
        config: DEFAULT_CONFIG,
        onSignal: vi.fn(),
        logger,
        createPeerConnection: (config: RTCConfiguration) => {
          mockPc = new MockRTCPeerConnection(config);
          mockPc.strictSignalingStateValidation = true;
          return mockPc as unknown as RTCPeerConnection;
        },
      });
      return { peer, get mockPc() { return mockPc!; }, logger };
    }

    it('NEGATIVE CONTROL: the strict mock rejects an answer applied in stable', async () => {
      // If this test fails, the mock has lost the ability to reproduce the
      // production failure, and every other test in this describe is
      // asserting against air.
      const { mockPc } = createStrictPeer();
      expect(mockPc.signalingState).toBe('stable');
      await expect(
        mockPc.setRemoteDescription({ type: 'answer', sdp: 'dup' }),
      ).rejects.toMatchObject({ name: 'InvalidStateError' });
    });

    it('the permissive default still applies the same answer silently — the gap the mode exists to close', async () => {
      const { mockPc } = createPeer();
      expect(mockPc.strictSignalingStateValidation).toBe(false);
      await expect(
        mockPc.setRemoteDescription({ type: 'answer', sdp: 'dup' }),
      ).resolves.toBeUndefined();
    });

    it('swallows a duplicate answer arriving in stable: no error event, no queue error, peer stays usable', async () => {
      const { peer, mockPc, logger } = createStrictPeer();
      const errors: unknown[] = [];
      peer.on('error', e => errors.push(e));

      // Reach stable-after-exchange: we hold a local offer, the answer lands.
      mockPc.signalingState = 'have-local-offer';
      await peer.handleSignal({ type: 'answer', sdp: 'answer-1' });
      expect(mockPc.signalingState).toBe('stable');

      // Holochain delivers the same answer again.
      await peer.handleSignal({ type: 'answer', sdp: 'answer-1' });

      expect(errors).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
      expect(mockPc.signalingState).toBe('stable');

      // Still functional: a later remote offer is applied and auto-answered
      // (the answer path returns the mock to stable).
      await peer.handleSignal({ type: 'offer', sdp: 'renegotiation' });
      expect(mockPc.remoteDescription?.sdp).toBe('renegotiation');
    });

    it('RETHROW ARM: an answer in any non-stable wrong state is NOT swallowed', async () => {
      // Inverting the guard (swallowing everything) makes this test fail.
      // A stray answer while we hold the remote offer is a real protocol
      // violation, not benign duplication — it must surface, and it lands
      // in the task-queue error log.
      const { peer, mockPc, logger } = createStrictPeer();
      mockPc.signalingState = 'have-remote-offer';

      // handleSignal settles even though the task throws (the queue's
      // finally-resolve); the error itself lands in the task-queue log.
      await peer.handleSignal({ type: 'answer', sdp: 'stray' });

      expect(logger.error).toHaveBeenCalledWith(
        'RTCPeer task queue error:',
        expect.objectContaining({ name: 'InvalidStateError' }),
      );
    });
  });
});

describe('shouldTrickleCandidate', () => {
  const sent = new Set<string>();
  it('drops active-TCP discard-port candidates', () => {
    const c = { candidate: 'candidate:2 1 tcp 1518214911 192.168.1.131 9 typ host tcptype active generation 0', sdpMid: '0' };
    expect(shouldTrickleCandidate(c, sent)).toEqual({ send: false, reason: 'tcp-active' });
  });
  it('sends UDP host/srflx candidates', () => {
    const c = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.131 50124 typ host generation 0', sdpMid: '0' };
    expect(shouldTrickleCandidate(c, sent)).toEqual({ send: true });
  });
  it('drops an exact repeat (same sdpMid + candidate string)', () => {
    const c = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.131 50124 typ host generation 0', sdpMid: '0' };
    const seen = new Set([`0|${c.candidate}`]);
    expect(shouldTrickleCandidate(c, seen)).toEqual({ send: false, reason: 'duplicate' });
  });
  it('never filters the end-of-candidates marker', () => {
    expect(shouldTrickleCandidate({ candidate: '' }, sent)).toEqual({ send: true });
  });

  /**
   * The 2026-11-24 field defect: a trickle candidate overtook its offer
   * (the signal channel does not keep order), the answering side built
   * its peer on the candidate, and its constructor's data channel made
   * it send an offer of its own. Rolling that offer back leaves Chromium
   * with a stale data-channel mid, so its answer rejects the offerer's
   * data channel ("Rejected data channel transport with mid=1"), and
   * both sides then re-offer without end. Reproduced against Chromium
   * 156 with two bare RTCPeerConnections.
   */
  describe('a peer built in answer to a remote signal makes no offer before the remote offer', () => {
    const tick = () => new Promise(r => setTimeout(r, 10));

    it('holds its negotiationneeded offer, and a candidate that came first is kept for the offer', async () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
      await peer.handleSignal({ candidate: 'candidate:1 1 udp 1 10.0.0.1 1 typ host', sdpMid: '0' });
      await tick();
      expect(onSignal).not.toHaveBeenCalled();
      expect(mockPc.signalingState).toBe('stable');

      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer' });
      const sent = onSignal.mock.calls.map(c => c[0].type);
      expect(sent).toEqual(['answer']);
      expect(mockPc.addIceCandidate).toHaveBeenCalledTimes(1);
    });

    it('offers normally once a remote description has been applied', async () => {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer' });
      onSignal.mockClear();
      mockPc.addTrack(createMockTrack('audio'));
      await vi.waitFor(() =>
        expect(onSignal).toHaveBeenCalledWith(expect.objectContaining({ type: 'offer' })));
    });

    it('a remote answer that could not be applied does not end the wait (review L3)', async () => {
      // A late answer from an earlier connection reaches a peer built in
      // answer to a remote signal: the browser rejects it (wrong state),
      // the peer swallows that, and it must still wait for the real offer.
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
      mockPc.strictSignalingStateValidation = true;
      await peer.handleSignal({ type: 'answer', sdp: 'stale-answer' });
      mockPc.addTrack(createMockTrack('audio'));
      await tick();
      expect(onSignal.mock.calls.filter(c => c[0].type === 'offer')).toHaveLength(0);
      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer' });
      expect(onSignal.mock.calls.map(c => c[0].type)).toEqual(['answer']);
    });

    it('negative control: without the option the same peer offers at once', async () => {
      const onSignal = vi.fn();
      createPeer({ onSignal });
      await vi.waitFor(() =>
        expect(onSignal).toHaveBeenCalledWith(expect.objectContaining({ type: 'offer' })));
    });
  });

  describe('a negotiation that keeps re-offering is stopped', () => {
    const settle = () => new Promise(r => setTimeout(r, 5));

    it('stops offering after the budget and reports a negotiation loop once', async () => {
      let now = 1000;
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ onSignal, now: () => now });
      const loops: unknown[] = [];
      peer.on('negotiation-loop', e => loops.push(e.data));
      await settle(); // the constructor's own offer
      for (let i = 0; i < NEGOTIATION_LOOP_MAX_OFFERS + 4; i++) {
        (mockPc as any)._setSignalingState('stable');
        mockPc.addTrack(createMockTrack('audio'));
        await settle();
        now += 10;
      }
      const offers = onSignal.mock.calls.filter(c => c[0].type === 'offer').length;
      expect(offers).toBe(NEGOTIATION_LOOP_MAX_OFFERS);
      expect(loops).toHaveLength(1);
    });

    it('offers spread over more than the window never trip it', async () => {
      let now = 1000;
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ onSignal, now: () => now });
      const loops: unknown[] = [];
      peer.on('negotiation-loop', e => loops.push(e.data));
      await settle();
      const step = Math.ceil(NEGOTIATION_LOOP_WINDOW_MS / (NEGOTIATION_LOOP_MAX_OFFERS - 1)) + 1;
      for (let i = 0; i < NEGOTIATION_LOOP_MAX_OFFERS * 3; i++) {
        now += step;
        (mockPc as any)._setSignalingState('stable');
        mockPc.addTrack(createMockTrack('audio'));
        await settle();
      }
      expect(loops).toHaveLength(0);
      expect(onSignal.mock.calls.filter(c => c[0].type === 'offer').length).toBe(NEGOTIATION_LOOP_MAX_OFFERS * 3 + 1);
    });
  });
});

/**
 * Field log 2026-12-23 (a Moss seat and a macOS stand-alone seat, the
 * carrier toggled seven times). The starting side had no local media, so
 * its offer carried the data channel only, and the answering side's
 * tracks could only travel in an offer of its own, sent right after its
 * answer. On the seventh link that offer reached the starting side 5 ms
 * BEFORE the answer (direct signals keep no order). The starting side,
 * still waiting for its answer, took it for a collision and, being the
 * impolite side, ignored it. Nothing ever answered that offer: the
 * answering side stayed in `have-local-offer`, its tracks were never
 * negotiated, and the link read `connected` with no media.
 *
 * A lost offer leaves the same state, and both seats logged
 * `send_direct_signal` timeouts through the whole session.
 */
describe('an offer that gets no answer', () => {
  type Wire = { deliver: (m: any) => void; held: any[]; mode: 'hold' | 'auto' };

  /** `starter` (impolite) connects to `answerer` (polite, built on the
   *  remote offer). What each sends is held until the test delivers it,
   *  or delivered at once in `auto` mode. */
  function pair() {
    const toStarter: Wire = { deliver: () => {}, held: [], mode: 'hold' };
    const toAnswerer: Wire = { deliver: () => {}, held: [], mode: 'hold' };
    const send = (wire: Wire) => (m: any) => {
      if (!('type' in m)) return; // descriptions only; the mock gathers nothing
      if (wire.mode === 'auto') wire.deliver(m);
      else wire.held.push(m);
    };
    const starter = createPeer({ polite: false, onSignal: send(toAnswerer) });
    const answerer = createPeer({ polite: true, awaitRemoteOffer: true, onSignal: send(toStarter) });
    toStarter.deliver = m => { void starter.peer.handleSignal(m); };
    toAnswerer.deliver = m => { void answerer.peer.handleSignal(m); };
    return { starter, answerer, toStarter, toAnswerer };
  }

  /** Up to the point of the field log: the starter's offer is answered,
   *  and the answerer has made the offer that carries its tracks. Returns
   *  the answerer's two messages, in the order it sent them. */
  async function untilAnswererOffers(p: ReturnType<typeof pair>) {
    await vi.advanceTimersByTimeAsync(5); // the starter's constructor offer
    expect(p.toAnswerer.held.map(m => m.type)).toEqual(['offer']);
    await p.answerer.peer.handleSignal(p.toAnswerer.held.shift());
    // The answerer's tracks did not fit the answer (the starter's offer
    // had no media sections), so they need an offer of its own.
    p.answerer.peer.addTrack(createMockTrack('audio'), createMockStream());
    await vi.advanceTimersByTimeAsync(5);
    expect(p.toStarter.held.map(m => m.type)).toEqual(['answer', 'offer']);
    expect(p.answerer.mockPc.signalingState).toBe('have-local-offer');
    const [answer, offer] = p.toStarter.held.splice(0);
    return { answer, offer };
  }

  function expectNegotiated(p: ReturnType<typeof pair>, offer: any) {
    expect(p.answerer.mockPc.signalingState).toBe('stable');
    expect(p.starter.mockPc.signalingState).toBe('stable');
    // The starter took the answerer's offer: that is what carries the tracks.
    expect(p.starter.mockPc.remoteDescription).toMatchObject({ type: 'offer' });
    expect(p.starter.mockPc.setRemoteDescription).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'offer', sdp: offer.sdp }),
    );
  }

  it('is negotiated after all when it arrived ahead of the answer and was ignored', async () => {
    vi.useFakeTimers();
    try {
      const p = pair();
      const { answer, offer } = await untilAnswererOffers(p);
      // The field order: the offer first, then the answer.
      await p.starter.peer.handleSignal(offer);
      expect(p.starter.mockPc.setRemoteDescription).not.toHaveBeenCalled(); // ignored: collision
      await p.starter.peer.handleSignal(answer);
      expect(p.starter.mockPc.signalingState).toBe('stable');
      expect(p.answerer.mockPc.signalingState).toBe('have-local-offer');

      p.toStarter.mode = 'auto';
      p.toAnswerer.mode = 'auto';
      await vi.advanceTimersByTimeAsync(30_000);
      expectNegotiated(p, offer);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is negotiated after all when it was lost on the way', async () => {
    vi.useFakeTimers();
    try {
      const p = pair();
      const { answer, offer } = await untilAnswererOffers(p);
      await p.starter.peer.handleSignal(answer); // the offer never arrives
      expect(p.starter.mockPc.signalingState).toBe('stable');

      p.toStarter.mode = 'auto';
      p.toAnswerer.mode = 'auto';
      await vi.advanceTimersByTimeAsync(30_000);
      expectNegotiated(p, offer);
    } finally {
      vi.useRealTimers();
    }
  });

  const offersIn = (calls: any[][]) => calls.filter(c => c[0].type === 'offer').map(c => c[0]);

  it('the wait doubles from the first to the cap', () => {
    expect([0, 1, 2, 3, 4, 9].map(offerResendDelayMs)).toEqual([
      OFFER_RESEND_FIRST_MS, 2 * OFFER_RESEND_FIRST_MS, 4 * OFFER_RESEND_FIRST_MS,
      OFFER_RESEND_MAX_MS, OFFER_RESEND_MAX_MS, OFFER_RESEND_MAX_MS,
    ]);
    expect(OFFER_RESEND_FIRST_MS * 8).toBe(OFFER_RESEND_MAX_MS);
  });

  it('is sent again, the same description, at the doubling waits, and reports each resend', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: false, onSignal });
      const resent: unknown[] = [];
      peer.on('signal', e => { if (e.data?.resent) resent.push(e.data.resends); });
      await vi.advanceTimersByTimeAsync(5);
      const first = offersIn(onSignal.mock.calls);
      expect(first).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS - 10);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2 * OFFER_RESEND_FIRST_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(3);
      // Far past the cap: one resend per OFFER_RESEND_MAX_MS, never faster.
      const before = offersIn(onSignal.mock.calls).length;
      await vi.advanceTimersByTimeAsync(10 * OFFER_RESEND_MAX_MS);
      const after = offersIn(onSignal.mock.calls);
      expect(after.length - before).toBeGreaterThanOrEqual(9);
      expect(after.length - before).toBeLessThanOrEqual(10);
      // The same description every time: no new offer was made, no rollback.
      expect(new Set(after.map(o => o.sdp)).size).toBe(1);
      expect(mockPc.createOffer).toHaveBeenCalledTimes(1);
      expect(mockPc.setLocalDescription).toHaveBeenCalledTimes(1);
      expect(resent.slice(0, 3)).toEqual([1, 2, 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is still sent again after gathering changed the text of the local description', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      const sent = offersIn(onSignal.mock.calls)[0].sdp;
      mockPc.simulateIceCandidate({ candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host', sdpMid: '0' });
      expect(mockPc.localDescription!.sdp).not.toBe(sent); // the negative control of the mock
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      const offers = offersIn(onSignal.mock.calls);
      expect(offers).toHaveLength(2);
      // What goes out again is the description as it is now, candidates included.
      expect(offers[1].sdp).toBe(mockPc.localDescription!.sdp);
    } finally {
      vi.useRealTimers();
    }
  });

  it('control: an offer that was answered is never sent again', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      await peer.handleSignal({ type: 'answer', sdp: 'answer-sdp' });
      expect(mockPc.signalingState).toBe('stable');
      expect(vi.getTimerCount()).toBe(0); // the answer disarms it
      await vi.advanceTimersByTimeAsync(10 * OFFER_RESEND_MAX_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not sent again once the polite side rolled it back for the remote offer', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: true, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      expect(mockPc.signalingState).toBe('have-local-offer');
      await peer.handleSignal({ type: 'offer', sdp: 'remote-offer-sdp' }); // collision: we yield and answer
      expect(mockPc.signalingState).toBe('stable');
      await vi.advanceTimersByTimeAsync(10 * OFFER_RESEND_MAX_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not sent again after the peer was destroyed', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { peer } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      expect(vi.getTimerCount()).toBe(1); // the armed resend
      peer.destroy();
      expect(vi.getTimerCount()).toBe(0); // disarmed at once, not left to fire
      await vi.advanceTimersByTimeAsync(10 * OFFER_RESEND_MAX_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a resend and the late original both arriving end stable on both sides (the second answer is the swallowed stale one)', async () => {
    vi.useFakeTimers();
    try {
      const p = pair();
      // A browser refuses an answer in `stable`; the permissive mock would hide it.
      p.answerer.mockPc.strictSignalingStateValidation = true;
      const errors: unknown[] = [];
      p.answerer.peer.on('error', e => errors.push(e.data));
      const { answer, offer } = await untilAnswererOffers(p);
      await p.starter.peer.handleSignal(answer);
      p.toStarter.mode = 'auto';
      p.toAnswerer.mode = 'auto';
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS + 5); // the resend is answered
      expect(p.answerer.mockPc.signalingState).toBe('stable');
      await p.starter.peer.handleSignal(offer); // the original, late
      await vi.advanceTimersByTimeAsync(5);
      expectNegotiated(p, offer);
      // The starter answered twice; the answerer applied one and swallowed one.
      const answers = p.answerer.mockPc.setRemoteDescription.mock.calls.filter(c => c[0].type === 'answer');
      expect(answers).toHaveLength(2);
      expect(errors).toEqual([]);
      await vi.advanceTimersByTimeAsync(10 * OFFER_RESEND_MAX_MS);
      expect(p.toStarter.held).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a newer offer of ours replaces the watched one: the old timer sends nothing', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS - 500);
      (mockPc as any)._setSignalingState('stable');
      mockPc.addTrack(createMockTrack('audio')); // a second offer, 500 ms before the first one's resend
      await vi.advanceTimersByTimeAsync(5);
      const made = offersIn(onSignal.mock.calls);
      expect(made).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(600); // past the first offer's resend time
      expect(offersIn(onSignal.mock.calls)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      const all = offersIn(onSignal.mock.calls);
      expect(all).toHaveLength(3);
      expect(all[2].sdp).toBe(made[1].sdp); // the newer offer is what is resent
    } finally {
      vi.useRealTimers();
    }
  });

  it('an answer being applied when the resend comes due wins: nothing is resent', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { peer, mockPc } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      // A browser takes time to apply a description.
      const apply = mockPc.setRemoteDescription.getMockImplementation()!;
      mockPc.setRemoteDescription.mockImplementation(async (d: any) => {
        await new Promise(r => setTimeout(r, 50));
        return apply(d);
      });
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS - 20 - 5);
      void peer.handleSignal({ type: 'answer', sdp: 'answer-sdp' }); // lands at +30 ms, past the due time
      await vi.advanceTimersByTimeAsync(200);
      expect(mockPc.signalingState).toBe('stable');
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a resend that came due while a newer offer was being made leaves the newer watch alone', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS - 20 - 5);
      // The second offer takes 50 ms to make, across the first one's due time.
      const make = mockPc.setLocalDescription.getMockImplementation()!;
      mockPc.setLocalDescription.mockImplementationOnce(async (d: any) => {
        await new Promise(r => setTimeout(r, 50));
        return make(d);
      });
      (mockPc as any)._setSignalingState('stable');
      mockPc.addTrack(createMockTrack('audio'));
      await vi.advanceTimersByTimeAsync(100);
      const made = offersIn(onSignal.mock.calls);
      expect(made).toHaveLength(2); // the old offer was not resent
      expect(vi.getTimerCount()).toBe(1); // and the newer offer is still watched
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      const all = offersIn(onSignal.mock.calls);
      expect(all).toHaveLength(3);
      expect(all[2].sdp).toBe(made[1].sdp);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no offer of ours out when the resend comes due: nothing is sent and the watch ends', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ polite: false, onSignal });
      await vi.advanceTimersByTimeAsync(5);
      (mockPc as any)._setSignalingState('stable'); // left without a description of the remote's being applied
      await vi.advanceTimersByTimeAsync(4 * OFFER_RESEND_MAX_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a negotiation that left no offer out arms no watch', async () => {
    vi.useFakeTimers();
    try {
      const { mockPc } = createPeer({ polite: false });
      await vi.advanceTimersByTimeAsync(5);
      (mockPc as any)._setSignalingState('stable');
      vi.clearAllTimers();
      mockPc.setLocalDescription.mockImplementationOnce(async () => {}); // the browser made nothing
      mockPc.addTrack(createMockTrack('audio'));
      await vi.advanceTimersByTimeAsync(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an offer whose send threw is still watched, and sent again; the failure is reported once', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const sent: any[] = [];
      const onSignal = vi.fn((d: any) => {
        if (d.type === 'offer' && fail) { fail = false; throw new Error('channel down'); }
        sent.push(d);
      });
      const { peer } = createPeer({ polite: false, onSignal });
      const errors: string[] = [];
      peer.on('error', e => errors.push((e.data as Error).message));
      await vi.advanceTimersByTimeAsync(5);
      expect(offersIn(sent.map(d => [d]))).toHaveLength(0);
      expect(errors).toEqual(['channel down']);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      expect(offersIn(sent.map(d => [d]))).toHaveLength(1);
      expect(errors).toEqual(['channel down']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a resend whose send threw is reported, not counted as sent, and the watch goes on', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const sent: any[] = [];
      const onSignal = vi.fn((d: any) => {
        if (d.type !== 'offer') return;
        if (++calls === 2) throw new Error('down at the resend');
        sent.push(d);
      });
      const { peer } = createPeer({ polite: false, onSignal });
      const errors: string[] = [];
      const notes: any[] = [];
      peer.on('error', e => errors.push((e.data as Error).message));
      peer.on('signal', e => notes.push(e.data));
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      expect(sent).toHaveLength(1); // the resend threw
      expect(errors).toEqual(['down at the resend']);
      expect(notes.filter(n => n.resent)).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);
      // The throw lengthens the wait too: nothing after the first wait.
      await vi.advanceTimersByTimeAsync(2 * OFFER_RESEND_FIRST_MS - 100);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(sent).toHaveLength(2);
      expect(notes.filter(n => n.resent)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a host switch that throws counts as no, is reported once, and the watch goes on', async () => {
    vi.useFakeTimers();
    try {
      let broken = true;
      const onSignal = vi.fn();
      const { peer } = createPeer({
        polite: false, onSignal,
        offerResend: () => { if (broken) throw new Error('host bug'); return true; },
      });
      const errors: string[] = [];
      peer.on('error', e => errors.push((e.data as Error).message));
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(10 * OFFER_RESEND_FIRST_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
      expect(errors).toEqual(['host bug']); // once, not at every ask
      broken = false;
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('non-trickle: nothing is resent before the first send, which waits for gathering', async () => {
    vi.useFakeTimers();
    try {
      const onSignal = vi.fn();
      const { mockPc } = createPeer({ polite: false, onSignal, trickleICE: false });
      await vi.advanceTimersByTimeAsync(4 * OFFER_RESEND_MAX_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(0);
      mockPc.simulateIceGatheringState('complete');
      mockPc.simulateIceCandidate(null);
      await vi.advanceTimersByTimeAsync(5);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the host can switch the resend off per remote, and on again later', async () => {
    vi.useFakeTimers();
    try {
      let allowed = false;
      const onSignal = vi.fn();
      createPeer({ polite: false, onSignal, offerResend: () => allowed });
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(4 * OFFER_RESEND_MAX_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(1);
      allowed = true; // the remote's capability arrived
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS);
      expect(offersIn(onSignal.mock.calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Review of the first cut (2026-12-23). Signals in order, but slower
   * than the first resend wait: the starter's second copy of its first
   * offer reaches the answerer after the answerer made the offer for its
   * tracks. Without the repeat rule the answerer (polite) took the copy
   * for a collision and rolled that offer back, after the starter had
   * applied it.
   */
  it('a second copy that crossed its own answer gets the same answer again and rolls nothing back', async () => {
    vi.useFakeTimers();
    try {
      const p = pair();
      p.starter.mockPc.strictSignalingStateValidation = true;
      p.answerer.mockPc.strictSignalingStateValidation = true;
      const notes: any[] = [];
      p.answerer.peer.on('signal', e => notes.push(e.data));
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(OFFER_RESEND_FIRST_MS); // the answer is slow: the starter resends
      expect(p.toAnswerer.held.map(m => m.type)).toEqual(['offer', 'offer']);
      const [offer1, offer1Again] = p.toAnswerer.held.splice(0);

      await p.answerer.peer.handleSignal(offer1);
      p.answerer.peer.addTrack(createMockTrack('audio'), createMockStream());
      await vi.advanceTimersByTimeAsync(5);
      const [answer1, offerB] = p.toStarter.held.splice(0);
      expect([answer1.type, offerB.type]).toEqual(['answer', 'offer']);

      await p.starter.peer.handleSignal(answer1);
      await p.starter.peer.handleSignal(offerB); // applied and answered by the starter
      const [answerB] = p.toAnswerer.held.splice(0);
      expect(answerB.type).toBe('answer');

      // The second copy arrives while the answerer still waits for answerB.
      await p.answerer.peer.handleSignal(offer1Again);
      expect(p.answerer.mockPc.signalingState).toBe('have-local-offer'); // not rolled back
      expect(p.answerer.mockPc.setRemoteDescription).toHaveBeenCalledTimes(1);
      expect(notes).toContainEqual({ repeat: true, sdpType: 'offer' });
      expect(notes.some(n => n.collision)).toBe(false);
      // It gets the answer it already got, for the offer it names.
      const [again] = p.toStarter.held.splice(0);
      expect(again).toMatchObject({ type: 'answer', sdp: answer1.sdp, re: answer1.re });

      await p.answerer.peer.handleSignal(answerB);
      await p.starter.peer.handleSignal(again); // stale in `stable`: swallowed
      expect(p.answerer.mockPc.signalingState).toBe('stable');
      expect(p.starter.mockPc.signalingState).toBe('stable');
      expect(p.starter.mockPc.remoteDescription).toMatchObject({ type: 'offer', sdp: offerB.sdp });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('descriptions are ordered by their origin line', () => {
  const sdp = (id: string, version: number, body = 'x') =>
    `v=0\r\no=- ${id} ${version} IN IP4 127.0.0.1\r\ns=-\r\n${body}`;
  const settle = () => new Promise(r => setTimeout(r, 5));

  it('sdpOrigin reads the session id and version, or nothing', () => {
    expect(sdpOrigin(sdp('5683494127378099583', 2))).toEqual({ id: '5683494127378099583', version: 2 });
    expect(sdpOrigin('v=0\no=mozilla...THIS_IS_SDPARTA-99.0 77 0 IN IP4 0.0.0.0\n')).toEqual({ id: '77', version: 0 });
    // The copy with gathered candidates keeps its origin.
    expect(sdpOrigin(sdp('9', 3) + '\r\na=candidate:1 1 udp 1 192.0.2.1 5 typ host')).toEqual({ id: '9', version: 3 });
    for (const none of [undefined, null, '', 'mock-offer-sdp', 'o=- abc notanumber IN IP4 x', 'a=o=- 1 2 IN']) {
      expect(sdpOrigin(none as any)).toBeNull();
    }
    expect(originKey({ id: '9', version: 3 })).toBe('9 3');
  });

  it('isStaleRemoteOffer: only a lower version of the same remote connection', () => {
    const o = (id: string, version: number) => ({ id, version });
    expect(isStaleRemoteOffer(o('a', 4), o('a', 3))).toBe(true);
    expect(isStaleRemoteOffer(o('a', 4), o('a', 4))).toBe(false); // the same offer again: answer it again
    expect(isStaleRemoteOffer(o('a', 4), o('a', 5))).toBe(false);
    expect(isStaleRemoteOffer(o('a', 4), o('b', 1))).toBe(false); // another remote connection
    expect(isStaleRemoteOffer(null, o('a', 1))).toBe(false);
    expect(isStaleRemoteOffer(o('a', 4), null)).toBe(false);
  });

  it('isAnswerToAnotherOffer: only when the answer says so and our offer is known', () => {
    const pending = { id: 'a', version: 5 };
    expect(isAnswerToAnotherOffer('a 4', pending)).toBe(true);
    expect(isAnswerToAnotherOffer('a 5', pending)).toBe(false);
    expect(isAnswerToAnotherOffer(undefined, pending)).toBe(false); // an older sender
    expect(isAnswerToAnotherOffer(5, pending)).toBe(false);
    expect(isAnswerToAnotherOffer('a 4', null)).toBe(false);
  });

  it('an answer names the offer it answers, and the browser is never handed that member', async () => {
    const onSignal = vi.fn();
    const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2), re: 'ignored on an offer' } as any);
    const answer = onSignal.mock.calls.map(c => c[0]).find(d => d.type === 'answer');
    expect(answer.re).toBe('77 2');
    expect(Object.keys(mockPc.setRemoteDescription.mock.calls[0][0]).sort()).toEqual(['sdp', 'type']);
    // An offer with no origin line is answered without one.
    const other = createPeer({ awaitRemoteOffer: true });
    await other.peer.handleSignal({ type: 'offer', sdp: 'no-origin' });
    const plain = (other.onSignal as any).mock.calls.map((c: any[]) => c[0]).find((d: any) => d.type === 'answer');
    expect('re' in plain).toBe(false);
  });

  it('an old offer is dropped: not applied, not answered', async () => {
    const onSignal = vi.fn();
    const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
    const notes: any[] = [];
    peer.on('signal', e => notes.push(e.data));
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 4, 'newer') });
    const answersBefore = onSignal.mock.calls.filter(c => c[0].type === 'answer').length;
    expect(answersBefore).toBe(2);

    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 3, 'old, never seen') });
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(2);
    expect(mockPc.remoteDescription!.sdp).toBe(sdp('77', 4, 'newer'));
    expect(onSignal.mock.calls.filter(c => c[0].type === 'answer')).toHaveLength(answersBefore);
    expect(notes).toContainEqual({ stale: true, sdpType: 'offer', version: 3, applied: 4 });

    // Controls: a higher version, another remote connection, and no origin are all applied.
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 5) });
    await peer.handleSignal({ type: 'offer', sdp: sdp('88', 1) });
    await peer.handleSignal({ type: 'offer', sdp: 'no-origin' });
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(5);
  });

  it('a remote answer counts too: an offer the remote made before it is old', async () => {
    const onSignal = vi.fn();
    const { peer, mockPc } = createPeer({ polite: false, onSignal });
    await settle(); // our constructor offer
    const ours = sdpOrigin(mockPc.localDescription!.sdp)!;
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 6), re: originKey(ours) } as any);
    expect(mockPc.signalingState).toBe('stable');
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 5) }); // rolled back on the remote before it answered
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(1);
  });

  it('an old offer does not make the polite side roll back the offer it has out', async () => {
    const onSignal = vi.fn();
    const { peer, mockPc } = createPeer({ polite: true, awaitRemoteOffer: true, onSignal });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 3) });
    mockPc.addTrack(createMockTrack('audio')); // our own offer goes out
    await settle();
    expect(mockPc.signalingState).toBe('have-local-offer');
    const ourOffer = mockPc.localDescription!.sdp;
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) }); // a late copy of the first
    expect(mockPc.signalingState).toBe('have-local-offer');
    expect(mockPc.localDescription!.sdp).toBe(ourOffer);
    // Negative control of the test: a NEW offer in the same state is a real collision, and we yield.
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 4) });
    expect(mockPc.remoteDescription!.sdp).toBe(sdp('77', 4));
    expect(mockPc.signalingState).toBe('stable');
  });

  it('an answer to another offer than the one we wait on is dropped; the right one and an untagged one are applied', async () => {
    vi.useFakeTimers();
    try {
      for (const [re, applied] of [['other', false], ['right', true], ['none', true]] as const) {
        const onSignal = vi.fn();
        const { peer, mockPc } = createPeer({ polite: false, onSignal });
        const notes: any[] = [];
        peer.on('signal', e => notes.push(e.data));
        await vi.advanceTimersByTimeAsync(5);
        const ours = sdpOrigin(mockPc.localDescription!.sdp)!;
        const tag = re === 'other' ? originKey({ ...ours, version: ours.version - 1 })
          : re === 'right' ? originKey(ours) : undefined;
        await peer.handleSignal({ type: 'answer', sdp: sdp('77', 2), ...(tag ? { re: tag } : {}) } as any);
        expect(mockPc.signalingState, re).toBe(applied ? 'stable' : 'have-local-offer');
        expect(mockPc.setRemoteDescription, re).toHaveBeenCalledTimes(applied ? 1 : 0);
        expect(notes.some(n => n.stale && n.sdpType === 'answer'), re).toBe(!applied);
        // A dropped answer leaves the resend armed: the offer is still unanswered.
        expect(vi.getTimerCount(), re).toBe(applied ? 0 : 1);
        peer.destroy();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('an applied answer of a lower version does not lower what counts as old', async () => {
    const { peer, mockPc } = createPeer({ polite: true, awaitRemoteOffer: true });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 5) });
    mockPc.addTrack(createMockTrack('audio'));
    await settle();
    expect(mockPc.signalingState).toBe('have-local-offer');
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 3) }); // untagged, from an older sender: applied
    expect(mockPc.signalingState).toBe('stable');
    const before = mockPc.setRemoteDescription.mock.calls.length;
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 4) });
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(before);
  });

  it('a second copy of an answer in `stable` is swallowed as before, with no note', async () => {
    const { peer, mockPc } = createPeer({ polite: false });
    mockPc.strictSignalingStateValidation = true;
    const notes: any[] = [];
    peer.on('signal', e => notes.push(e.data));
    await settle();
    const ours = originKey(sdpOrigin(mockPc.localDescription!.sdp)!);
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 2), re: ours } as any);
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 2), re: ours } as any);
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 1), re: 'x 0' } as any);
    expect(mockPc.signalingState).toBe('stable');
    expect(notes.filter(n => n.stale)).toEqual([]);
  });

  it('the repeated answer is the one the browser holds now, when that is still the same answer', async () => {
    const onSignal = vi.fn();
    const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    const first = onSignal.mock.calls.map(c => c[0]).find(d => d.type === 'answer');
    // Candidates gathered since: same origin, more text.
    const grown = first.sdp + '\r\na=candidate:1 1 udp 1 192.0.2.1 5 typ host';
    (mockPc as any).currentLocalDescription = { type: 'answer', sdp: grown };
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    // A later description of ours is current: the answer as it was sent.
    const v = sdpOrigin(first.sdp)!;
    (mockPc as any).currentLocalDescription = {
      type: 'answer', sdp: first.sdp.replace(`${v.id} ${v.version}`, `${v.id} ${v.version + 2}`) + 'other',
    };
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    const answers = onSignal.mock.calls.map(c => c[0]).filter(d => d.type === 'answer');
    expect(answers.map(a => a.sdp)).toEqual([first.sdp, grown, first.sdp]);
    expect(answers.every(a => a.re === '77 2')).toBe(true);
  });

  it('an offer of the answered version from another remote connection is a new offer', async () => {
    const { peer, mockPc } = createPeer({ awaitRemoteOffer: true });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    await peer.handleSignal({ type: 'offer', sdp: sdp('88', 2) });
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(2);
    expect(mockPc.remoteDescription!.sdp).toBe(sdp('88', 2));
  });

  it('a description the browser refused does not count as applied', async () => {
    const { peer, mockPc } = createPeer({ polite: false });
    mockPc.strictSignalingStateValidation = true;
    await settle();
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 2) });
    await peer.handleSignal({ type: 'answer', sdp: sdp('77', 9) }); // in `stable`: refused, swallowed
    const before = mockPc.setRemoteDescription.mock.calls.length;
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 5) }); // not old: 9 was never applied
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(before + 1);
    expect(mockPc.remoteDescription!.sdp).toBe(sdp('77', 5));
  });

  it('the repeat rule in `stable`: the offer answered last gets the same answer, and is not applied again', async () => {
    const onSignal = vi.fn();
    const { peer, mockPc } = createPeer({ awaitRemoteOffer: true, onSignal });
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) });
    const first = onSignal.mock.calls.map(c => c[0]).filter(d => d.type === 'answer');
    await peer.handleSignal({ type: 'offer', sdp: sdp('77', 2) + '\r\na=candidate:1 1 udp 1 192.0.2.1 5 typ host' });
    const answers = onSignal.mock.calls.map(c => c[0]).filter(d => d.type === 'answer');
    expect(answers).toHaveLength(2);
    expect(answers[1]).toEqual(first[0]);
    expect(mockPc.setRemoteDescription).toHaveBeenCalledTimes(1);
    expect(mockPc.createAnswer).toHaveBeenCalledTimes(1);
  });
});
