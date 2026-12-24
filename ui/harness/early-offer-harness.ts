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
 *
 * `answererMedia` is the 2026-12-23 field defect: the starting side has
 * no media, so the answering side's tracks need an offer of its own,
 * sent right after its answer, and that offer arrives BEFORE the answer
 * (or never). The starting side ignores it as a collision; nothing
 * answered it, and the link read `connected` with no media.
 * `offerResend: false` is that mode's negative control.
 */
import { DEFAULT_CONFIG, PeerConnectionFSM, RTCPeer } from '@lightningrodlabs/webrtc-peer';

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

/** B's signals take this long in `slow-round-trip`: above the library's
 *  first resend wait (OFFER_RESEND_FIRST_MS, 2 s). */
const SLOW_LEG_MS = 2300;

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
  /** The failure both sides are given. `data-channel-stall` (default)
   *  makes the polite side yield, so fresh-peer offers do not cross;
   *  `dtls-failed` has no yield, so they do (fourth review 2026-11-30). */
  failureReason?: 'data-channel-stall' | 'dtls-failed';
  /**
   * Each signal is delivered after a random delay in this range, so
   * signals overtake each other, as they do in the app (third review
   * 2026-11-26: with no delay, crossing offers and signals of an old
   * peer still in flight never happen). Applied from the reconnect on.
   */
  signalDelayMs?: [number, number];
  /** Before breaking the link, have the polite side's OLD peer send one
   *  more offer, delivered `oldOfferDelayMs` later: an offer still in
   *  flight when the full reconnect happens. */
  oldOfferDelayMs?: number;
  /**
   * Only B (the answering side) has media; A connects with none. What
   * happens to B's first offer of its own: delivered after B's answer
   * (`in-order`), ahead of it (`offer-overtakes-answer`, the field
   * order), or never (`offer-lost`). `slow-round-trip`: everything is in
   * order, but B's signals take `SLOW_LEG_MS`, longer than the first
   * resend wait, so A's second copy of its first offer reaches B while
   * B's own offer is out (review of the first cut, 2026-12-23).
   */
  answererMedia?: 'in-order' | 'offer-overtakes-answer' | 'offer-lost' | 'slow-round-trip';
  /** false: B forgets which offer it answered, so a second copy of an
   *  offer is handled as a new one (the library before the repeat
   *  rule). Default true. */
  repeatRule?: boolean;
  /** true: A, the starting side, is the polite one (in the app the roles
   *  follow the agent keys, not who starts). Default false. */
  starterPolite?: boolean;
  /** With `answererMedia`: wait until both sides are connected on at
   *  least this peer session (2 = after one full reconnect). */
  untilPeerSession?: number;
  /** false: B's peers never resend an unanswered offer (the library
   *  before the fix). Default true. */
  offerResend?: boolean;
}): Promise<Result & { reconnectMs?: number; peersA?: number; peersB?: number; tracksOnA?: number; bSignaling?: string; mediaMs?: number; yields?: number; repeats?: number; tracksAfterFirstPeer?: number }> {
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
  let delaying = false;
  /** Delivers now, or after a random delay once `delaying` is on. The
   *  session id is read when the signal is SENT, as on the wire. */
  const deliver = (fn: () => void) => {
    const d = opts.signalDelayMs;
    if (!delaying || !d) return fn();
    setTimeout(fn, d[0] + Math.random() * (d[1] - d[0]));
  };
  const toB = (s: Signal) => {
    const session = a.peerSessionId;
    trail.push(`  A->B ${kind(s)} s=${session} Bstate=${b.state}`);
    deliver(() => {
      if (delaying) trail.push(`      B got ${kind(s)} s=${session} in ${b.state}`);
      void b.handleRemoteSignal(s, 'conn-a', session);
    });
  };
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
  // `answererMedia`: B's first answer and B's first offer of its own.
  let heldAnswer: (() => void) | null = null;
  let firstOfferSeen = false;
  const fromB = (s: Signal) => {
    if ('type' in s && s.type === 'offer') offersFromB++;
    const session = b.peerSessionId;
    trail.push(`  B->A ${kind(s)} s=${session} Astate=${a.state}`);
    const mode = opts.answererMedia;
    if (opts.repeatRule === false) {
      const peer = (b as never as { peer: { _answered: unknown } | null }).peer;
      if (peer) peer._answered = null;
    }
    if (mode === 'slow-round-trip') {
      setTimeout(() => void a.handleRemoteSignal(s, 'conn-b', session), SLOW_LEG_MS);
      return;
    }
    if (mode && mode !== 'in-order' && 'type' in s) {
      const send = () => void a.handleRemoteSignal(s, 'conn-b', session);
      if (s.type === 'answer' && !firstOfferSeen && mode === 'offer-overtakes-answer') {
        heldAnswer = send; // kept back until B's offer has been delivered
        return;
      }
      if (s.type === 'offer' && !firstOfferSeen) {
        firstOfferSeen = true;
        if (mode === 'offer-lost') { trail.push('      (lost)'); return; }
        send();
        // The answer arrives 5 ms behind the offer that overtook it.
        const answer = heldAnswer;
        heldAnswer = null;
        if (answer) setTimeout(answer, 5);
        return;
      }
    }
    deliver(() => {
      if (delaying) trail.push(`      A got ${kind(s)} s=${session} in ${a.state}`);
      void a.handleRemoteSignal(s, 'conn-b', session);
    });
  };

  // Host candidates are enough on one machine.
  const config = { ...DEFAULT_CONFIG, iceServers: [] };
  // What the library only logs (a failed setRemoteDescription, say) is
  // part of the result too, so a spec can tell a swallowed error from a
  // slow network.
  const warn = (...args: unknown[]) => errors.push('log: ' + args.map(String).join(' ').slice(0, 300));
  const logger = { debug: () => {}, info: () => {}, warn, error: warn };
  const note = (e: { data?: unknown }) => errors.push(String((e.data as Error)?.message ?? e.data));
  a = new PeerConnectionFSM({
    remoteAgent: 'b', connectionId: 'conn-a', polite: !!opts.starterPolite, onSignal: fromA, config, logger,
  });
  b = new PeerConnectionFSM({
    remoteAgent: 'a', connectionId: 'conn-b', polite: !opts.starterPolite, onSignal: fromB, config, logger,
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

  let tracksOnA = 0;
  // Tracks that arrived on A's first peer: one counted beyond these came
  // on a later peer.
  let tracksAtSession1 = 0;
  a.on('remote-track', () => { tracksOnA++; if (a.peerSessionId <= 1) tracksAtSession1 = tracksOnA; });
  const watch = (RTCPeer.prototype as never as { _watchUnansweredOffer: unknown })._watchUnansweredOffer;
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (opts.answererMedia) {
      if (opts.offerResend === false) {
        (RTCPeer.prototype as never as { _watchUnansweredOffer: unknown })._watchUnansweredOffer = () => {};
      }
      b.addLocalStream(mic);
      const t0 = performance.now();
      a.connect();
      const until = t0 + (opts.waitMs ?? 6000);
      const n = opts.untilPeerSession;
      const done = () => tracksOnA > 0 && b.transportSnapshot?.signaling === 'stable' &&
        (n === undefined || (a.peerSessionId >= n && b.peerSessionId >= n &&
          a.state === 'connected' && b.state === 'connected' && tracksOnA > tracksAtSession1));
      while (performance.now() < until && !done()) await new Promise(r => setTimeout(r, 25));
      const mediaMs = Math.round(performance.now() - t0);
      // Let a late duplicate answer land before the states are read.
      await new Promise(r => setTimeout(r, opts.answererMedia === 'slow-round-trip' ? SLOW_LEG_MS + 2500 : 300));
      const result = {
        ok: true, aState: a.state, bState: b.state,
        aDataChannel: a.transportSnapshot?.dataChannel ?? null,
        bDataChannel: b.transportSnapshot?.dataChannel ?? null,
        offersFromA, offersFromB, errors, tracksOnA, mediaMs,
        peersA: a.peerSessionId, peersB: b.peerSessionId, tracksAfterFirstPeer: tracksOnA - tracksAtSession1,
        yields: trail.filter(l => l.includes('Yielded to colliding offer')).length,
        repeats: trail.filter(l => l.includes('Answered a repeated offer again')).length,
        bSignaling: b.transportSnapshot?.signaling, trail,
      } as never;
      a.destroy();
      b.destroy();
      mic.getTracks().forEach(t => t.stop());
      return result;
    }
    // `addLocalStream` is what a later peer session re-adds the stream
    // from (`connect(stream)` alone attaches it to the first peer only).
    a.addLocalStream(mic);
    a.connect(mic);
    if (opts.holdEarlyOffer) await settled(a, b, opts.waitMs ?? 5000);
    else await new Promise(r => setTimeout(r, opts.waitMs ?? 1500));
    let reconnectMs: number | undefined;
    if (opts.thenFullReconnect) {
      const fail = (f: PeerConnectionFSM) =>
        (f as never as { _handleTransportFailure(r: string): void })._handleTransportFailure(opts.failureReason ?? 'data-channel-stall');
      delaying = true;
      if (opts.oldOfferDelayMs !== undefined) {
        // B (polite) renegotiates from its current peer: a real offer of
        // the peer that is about to be left behind.
        const pcB = (b as never as { peer: { pc: RTCPeerConnection } }).peer.pc;
        const oldSession = b.peerSessionId;
        const offer = await pcB.createOffer();
        setTimeout(
          () => void a.handleRemoteSignal({ type: 'offer', sdp: offer.sdp }, 'conn-b', oldSession),
          opts.oldOfferDelayMs,
        );
      }
      const t0 = performance.now();
      fail(a);
      if (opts.thenFullReconnect === 'both') fail(b);
      // Leave `connected` first, then wait to be back.
      await new Promise(r => setTimeout(r, 100));
      await settled(a, b, 6000);
      // Let late signals land, then look again: settled once is not settled.
      await new Promise(r => setTimeout(r, 800));
      await settled(a, b, 4000);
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
  } finally {
    (RTCPeer.prototype as never as { _watchUnansweredOffer: unknown })._watchUnansweredOffer = watch;
  }
}

(window as never as { runEarlyOffer: typeof run }).runEarlyOffer = run;
