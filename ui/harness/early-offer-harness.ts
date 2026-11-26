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

async function run(opts: { candidateFirst: boolean; holdEarlyOffer: boolean; waitMs?: number }): Promise<Result> {
  const errors: string[] = [];
  let offersFromA = 0;
  let offersFromB = 0;
  let a: PeerConnectionFSM;
  let b: PeerConnectionFSM;

  // A's signals to B: when `candidateFirst`, the offer is kept back until
  // the first candidate has been delivered.
  let heldOffer: Signal | null = null;
  let candidateDelivered = false;
  const toB = (s: Signal) => void b.handleRemoteSignal(s, 'conn-a', a.peerSessionId);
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

  if (!opts.holdEarlyOffer) {
    // Negative control: build B's peers the way they were built before
    // the fix, with no wait for the remote offer.
    const orig = (b as never as { _newPeerSession: (h?: boolean) => void })._newPeerSession.bind(b);
    (b as never as { _newPeerSession: (h?: boolean) => void })._newPeerSession = () => orig(false);
  }

  try {
    const ctx = new AudioContext();
    const dst = ctx.createMediaStreamDestination();
    a.connect(dst.stream);
    await new Promise(r => setTimeout(r, opts.waitMs ?? 3000));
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
    };
    a.destroy();
    b.destroy();
    await ctx.close();
    return result;
  } catch (e) {
    return {
      ok: false, error: String(e), aState: '', bState: '', aDataChannel: null, bDataChannel: null,
      offersFromA, offersFromB, errors,
    };
  }
}

(window as never as { runEarlyOffer: typeof run }).runEarlyOffer = run;
