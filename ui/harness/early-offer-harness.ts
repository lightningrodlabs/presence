/**
 * Two production `PeerConnectionFSM`s over real RTCPeerConnections, with
 * a signal relay that can deliver the offerer's first trickle candidate
 * BEFORE its offer (review wave 2026-11-26). That ordering is the
 * 2026-11-24 field defect: the answering side built its peer on the
 * candidate, offered its constructor's data channel, rolled that offer
 * back when the real one came, and Chromium then rejected the offerer's
 * data channel ("Rejected data channel transport with mid=…"); both
 * sides re-offered without end.
 *
 * `holdEarlyOffer: false` builds the answering FSM's peers with the
 * guard off: the negative control that the harness can reproduce the
 * defect at all.
 */
import { DEFAULT_CONFIG, PeerConnectionFSM } from '@lightningrodlabs/webrtc-peer';

type Signal = RTCSessionDescriptionInit | RTCIceCandidateInit;
type Result = {
  ok: boolean;
  error?: string;
  aState: string;
  bState: string;
  aDataChannel: string | null;
  bDataChannel: string | null;
  offersFromA: number;
  offersFromB: number;
  errors: string[];
};

/** Polls until both sides are connected with open data channels, or `ms` passed. */
async function settled(a: PeerConnectionFSM, b: PeerConnectionFSM, ms: number): Promise<void> {
  const until = performance.now() + ms;
  const up = (f: PeerConnectionFSM) => f.state === 'connected' && f.transportSnapshot?.dataChannel === 'open';
  while (performance.now() < until && !(up(a) && up(b))) await new Promise(r => setTimeout(r, 50));
}

async function run(opts: {
  candidateFirst: boolean;
  holdEarlyOffer: boolean;
  waitMs?: number;
  /**
   * After the link is up, break it the way a data-channel stall does and
   * let the library recover (second review 2026-11-26: the full-reconnect
   * paths, a new RTCPeerConnection meeting the other side's old one, are
   * exactly where the unit mocks are unfaithful). `impolite`: only the
   * impolite side notices, so the polite side is still `connected` when
   * the offer arrives. `both`: both notice in the same task.
   */
  thenFullReconnect?: 'impolite' | 'both';
}): Promise<Result & { reconnectMs?: number; peersA?: number; peersB?: number }> {
  const errors: string[] = [];
  const trail: string[] = [];
  let offersFromA = 0;
  let offersFromB = 0;
  let a: PeerConnectionFSM;
  let b: PeerConnectionFSM;

  // A's signals to B: when `candidateFirst`, the offer is kept back until
  // the first candidate has been delivered.
  let heldOffer: Signal | null = null;
  let candidateDelivered = false;
  const kind = (s: Signal) => ('type' in s ? String(s.type) : 'cand');
  const toB = (s: Signal) => { trail.push(`  A->B ${kind(s)} s=${a.peerSessionId} Bstate=${b.state}`); void b.handleRemoteSignal(s, 'conn-a', a.peerSessionId); };
  const fromA = (s: Signal) => {
    const isOffer = 'type' in s && s.type === 'offer';
    if (isOffer) offersFromA++;
    if (opts.candidateFirst && isOffer && !candidateDelivered) {
      heldOffer = s;
      return;
    }
    toB(s);
    if (opts.candidateFirst && !isOffer && !candidateDelivered && 'candidate' in s) {
      candidateDelivered = true;
      const offer = heldOffer;
      heldOffer = null;
      // The offer arrives 30 ms behind the candidate that overtook it.
      if (offer) setTimeout(() => toB(offer), 30);
    }
  };
  const fromB = (s: Signal) => {
    if ('type' in s && s.type === 'offer') offersFromB++;
    trail.push(`  B->A ${kind(s)} s=${b.peerSessionId} Astate=${a.state}`);
    void a.handleRemoteSignal(s, 'conn-b', b.peerSessionId);
  };

  // Host candidates are enough on one machine.
  const config = { ...DEFAULT_CONFIG, iceServers: [] };
  const note = (e: { data?: unknown }) => errors.push(String((e.data as Error)?.message ?? e.data));
  a = new PeerConnectionFSM({
    remoteAgent: 'b', connectionId: 'conn-a', polite: false, onSignal: fromA, config,
  });
  b = new PeerConnectionFSM({
    remoteAgent: 'a', connectionId: 'conn-b', polite: true, onSignal: fromB, config,
  });
  a.on('error', note);
  b.on('error', note);
  (a as never as { _onTransition?: unknown })._onTransition = (e: { fromState: string; toState: string; trigger: string }) => trail.push(`A ${e.fromState}>${e.toState}: ${e.trigger}`);
  (b as never as { _onTransition?: unknown })._onTransition = (e: { fromState: string; toState: string; trigger: string }) => trail.push(`B ${e.fromState}>${e.toState}: ${e.trigger}`);

  if (!opts.holdEarlyOffer) {
    // Negative control: build B's peers the way they were built before
    // the fix, with no wait for the remote offer.
    const orig = (b as never as { _newPeerSession: (h?: boolean) => void })._newPeerSession.bind(b);
    (b as never as { _newPeerSession: (h?: boolean) => void })._newPeerSession = () => orig(false);
  }

  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    // `addLocalStream` is what a later peer session re-adds the stream
    // from (`connect(stream)` alone attaches it to the first peer only).
    a.addLocalStream(mic);
    a.connect(mic);
    if (opts.holdEarlyOffer) await settled(a, b, opts.waitMs ?? 5000);
    else await new Promise(r => setTimeout(r, opts.waitMs ?? 1500));
    let reconnectMs: number | undefined;
    if (opts.thenFullReconnect) {
      const fail = (f: PeerConnectionFSM) =>
        (f as never as { _handleTransportFailure(r: string): void })._handleTransportFailure('data-channel-stall');
      const t0 = performance.now();
      fail(a);
      if (opts.thenFullReconnect === 'both') fail(b);
      // Leave `connected` first, then wait to be back.
      await new Promise(r => setTimeout(r, 100));
      await settled(a, b, 6000);
      reconnectMs = Math.round(performance.now() - t0);
    }
    const snapA = a.transportSnapshot;
    const snapB = b.transportSnapshot;
    const result: Result = {
      ok: true,
      aState: a.state,
      bState: b.state,
      aDataChannel: snapA?.dataChannel ?? null,
      bDataChannel: snapB?.dataChannel ?? null,
      offersFromA,
      offersFromB,
      errors,
      reconnectMs,
      peersA: a.peerSessionId,
      peersB: b.peerSessionId,
      trail,
    } as never;
    a.destroy();
    b.destroy();
    mic.getTracks().forEach(t => t.stop());
    return result;
  } catch (e) {
    return {
      ok: false, error: String(e), aState: '', bState: '', aDataChannel: null, bDataChannel: null,
      offersFromA, offersFromB, errors,
    };
  }
}

(window as never as { runEarlyOffer: typeof run }).runEarlyOffer = run;
