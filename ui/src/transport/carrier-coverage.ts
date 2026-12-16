/**
 * Phase 1 — pure decision logic for which carrier is responsible for a
 * present peer, and therefore which peers the signals carrier must keep
 * transmitting to.
 *
 * The invariant this enforces:
 *
 * > **For every peer that is present, at least one carrier must be actively
 * > transmitting.** No peer may be simultaneously excluded from
 * > `_signalsTargets` and not flowing on WebRTC. Handover is
 * > make-before-break.
 *
 * `_signalsTargets` was `activeAgents \ openConnections` — membership
 * required that *no entry exist* in `_openConnections`. But an entry is
 * installed the moment WebRTC signaling begins, with `connected: false`, so
 * a peer left the signals carrier at the **start** of a negotiation and did
 * not rejoin until the entry was deleted. Every negotiation opened a
 * silence window, each retry cycle reopened it, and a wedged entry closed
 * the carrier for that peer permanently
 * (MAINTAINABILITY_ASSESSMENT.md §3.1).
 *
 * Keying on `connected` — ICE + DTLS up, the only thing in the app that
 * asserts WebRTC can actually carry media — makes the handover
 * make-before-break in both directions: signals runs until WebRTC is up,
 * and resumes the moment it isn't. The counterpart guarantee, that
 * `connected` is cleared when the transport gives up, is what
 * `routeTransportPhase` and the ConnectionManager `failed` cleanup provide;
 * without those this predicate would still strand a peer.
 *
 * **Declared exception — the recovery window** (decided 2026-07-28, Phase
 * 1.5 item 5; MAINTAINABILITY_ASSESSMENT.md Phase 1 meta-review, residual
 * edge (a)). During `reconnecting`/`disconnected`, `routeTransportPhase`
 * returns `ignore`/`'transport-owns-recovery'`
 * (`media-event-policy.ts:routeTransportPhase`) and nothing flips the
 * slot's `connected` back to `false`, so a peer stays excluded from
 * `_signalsTargets` while no media flows — for up to the transport's
 * recovery window (the FSM's disconnected-grace plus full-reconnect
 * budget). This is accepted, not accidental: flipping `connected` on every
 * transient ICE blip would spin the signals carrier up and down on links
 * that recover in hundreds of milliseconds, and each spin-up is an audio
 * seam (`decideCarrierSwitch`'s dwell exists for the same reason). The
 * exception is bounded by the transport's recovery budget and ends in one
 * of exactly two ways: the transport reports `connected` (media resumed)
 * or `failed` (slot cleared, signals resumes). The residual risk stands
 * with it: clearing a wedged FSM slot depends entirely on the FSM emitting
 * `failed` — `ConnectionManager.fsm.destroy()` emits no transition, and
 * only the `adopt` route in `routeTransportPhase` covers the known
 * silent-replacement case. A dwell-then-flip (declare `connected: false`
 * after N ms of `disconnected`) was considered and rejected until a phase
 * owns wiring it to one clock — it would be the 22nd liveness source.
 *
 * Constrains `streams-store.ts:_signalsTargets`.
 */

import type { AgentPubKeyB64 } from '@holochain/client';
import type {
  LiveEndpointV1,
  LiveRxState,
  MediaPreference,
} from '../live-endpoint';

/** The `_openConnections` fields this decision reads. Deliberately narrow. */
export type WebrtcSlot = {
  /** True once the transport reports ICE + DTLS up for this peer. */
  connected: boolean;
};

/** One iroh-live link as the carrier decision reads it: our receive half and the peer's. */
export type LiveLink = {
  rx: LiveRxState | undefined;
  peerRx: LiveRxState | undefined;
};

/**
 * True only when BOTH halves are connected. Our `rx` alone would send the
 * peer's media to us while the peer cannot hear us: one-way audio, the
 * same defect the signals targets rule exists to prevent.
 */
export function liveConnected(link: LiveLink | undefined): boolean {
  return link?.rx === 'connected' && link.peerRx === 'connected';
}

export type CarrierDecision =
  /** iroh-live is carrying this peer. Signals stands down. */
  | { carrier: 'live'; reason: 'live-connected' }
  /** WebRTC is carrying this peer. The signals carrier must stand down. */
  | { carrier: 'webrtc'; reason: 'webrtc-connected' }
  /** Signals must carry this peer: no other carrier is up. */
  | { carrier: 'signals'; reason: 'no-attempt' | 'not-yet-connected' };

/**
 * Which carrier owns this peer right now, given the peer's
 * `_openConnections` entry, its live link, and our preference. The ONE
 * carrier decision. Replaces `carrierFor`.
 */
export function decideCarrier(s: {
  webrtcSlot: WebrtcSlot | undefined;
  liveLink: LiveLink | undefined;
  preference: MediaPreference;
}): CarrierDecision {
  const live = liveConnected(s.liveLink);
  const webrtc = !!s.webrtcSlot?.connected;
  if (live && webrtc) {
    return s.preference === 'live-first'
      ? { carrier: 'live', reason: 'live-connected' }
      : { carrier: 'webrtc', reason: 'webrtc-connected' };
  }
  if (live) return { carrier: 'live', reason: 'live-connected' };
  if (webrtc) return { carrier: 'webrtc', reason: 'webrtc-connected' };
  if (!s.webrtcSlot && !s.liveLink) {
    return { carrier: 'signals', reason: 'no-attempt' };
  }
  // Negotiating, reconnecting, wedged, or one half of a live link up. In
  // every case no other carrier is carrying audio, so signals has to.
  return { carrier: 'signals', reason: 'not-yet-connected' };
}

export type LivePlayoutDecision =
  /** We play this peer's live audio and paint its live video. */
  | { play: true; reason: 'live-rx-connected' }
  | { play: false; reason: 'rx-not-connected' | 'webrtc-connected' };

/**
 * Do we play this peer's live media? The ONE playout answer: live audio,
 * live frames, the WebRTC `<video>.muted` of the tile and the mute of the
 * peer's signals voice all read it. It keys on OUR receive half only, so
 * the first seat to receive plays at once instead of waiting for the
 * peer's report. With a connected WebRTC slot, WebRTC plays. The send
 * side keeps the both-halves rule of `decideCarrier`. Pinned in
 * `transport/__tests__/carrier-coverage.test.ts`.
 */
export function decideLivePlayout(s: {
  rx: LiveRxState | undefined;
  webrtcSlot: WebrtcSlot | undefined;
}): LivePlayoutDecision {
  if (s.rx !== 'connected') return { play: false, reason: 'rx-not-connected' };
  if (s.webrtcSlot?.connected) return { play: false, reason: 'webrtc-connected' };
  return { play: true, reason: 'live-rx-connected' };
}

export type SignalsVoiceMute =
  | { muted: true; reason: 'soft-muted' | 'live-playing' }
  | { muted: false; reason: 'heard' };

/**
 * Is this peer's signals voice muted on this device? Soft mute, or its
 * live audio is playing (`decideLivePlayout`), so the peer is never heard
 * on both carriers. The store writes the answer to
 * `VoiceCarrier.setPeerMuted` and is its only writer
 * (`StreamsStore._syncSignalsVoiceMute`).
 */
export function decideSignalsVoiceMute(s: {
  softMuted: boolean;
  playingLive: boolean;
}): SignalsVoiceMute {
  if (s.softMuted) return { muted: true, reason: 'soft-muted' };
  if (s.playingLive) return { muted: true, reason: 'live-playing' };
  return { muted: false, reason: 'heard' };
}

// ---------------------------------------------------------------------------
// iroh-live eligibility
// ---------------------------------------------------------------------------

export type LiveEligibilityInputs = {
  /** Does the host provide the iroh-live seam? */
  hostHasSeam: boolean;
  /** The protocol of our own live session; undefined while none is open. */
  sessionProtocol: string | undefined;
  /** Is our own conversation module active? */
  conversationActive: boolean;
  /** Is media turned off for this link (kill switch or per-peer disable)? */
  mediaDisabled: boolean;
  /** The peer's advertised endpoint, or null when it advertises none. */
  peerEndpoint: LiveEndpointV1 | null;
};

export type LiveEligibility =
  | { eligible: true; reason: 'eligible' }
  | {
      eligible: false;
      reason:
        | 'no-host-seam'
        | 'no-session'
        | 'conversation-inactive'
        | 'media-disabled'
        | 'peer-no-endpoint'
        | 'protocol-mismatch';
    };

/**
 * May we use iroh-live with this peer? Conjunct order fixes which reason
 * wins when several fail: it is the order of the union above.
 */
export function decideLiveEligibility(
  s: LiveEligibilityInputs,
): LiveEligibility {
  if (!s.hostHasSeam) return { eligible: false, reason: 'no-host-seam' };
  if (s.sessionProtocol === undefined) {
    return { eligible: false, reason: 'no-session' };
  }
  if (!s.conversationActive) {
    return { eligible: false, reason: 'conversation-inactive' };
  }
  if (s.mediaDisabled) return { eligible: false, reason: 'media-disabled' };
  if (s.peerEndpoint === null) {
    return { eligible: false, reason: 'peer-no-endpoint' };
  }
  if (s.peerEndpoint.protocol !== s.sessionProtocol) {
    return { eligible: false, reason: 'protocol-mismatch' };
  }
  return { eligible: true, reason: 'eligible' };
}

// ---------------------------------------------------------------------------
// Which media carrier to attempt next
// ---------------------------------------------------------------------------

export type MediaAttemptInputs = {
  myPreference: MediaPreference;
  /** The peer's advertised preference; undefined for a build that sends none. */
  peerPreference: MediaPreference | undefined;
  webrtcEligible: boolean;
  liveEligible: boolean;
  /** Which attempts already ended without carrying media. */
  ended: { webrtc: boolean; live: boolean };
  /** The peer's report of its own live receive half. */
  peerLiveRx: LiveRxState | undefined;
};

export type MediaAttempt = {
  attempt: 'webrtc' | 'live' | 'none';
  /** The order the two carriers were tried in. */
  order: MediaPreference;
  /** True when the caller must forget its ended marks before this attempt. */
  clearEnded: boolean;
  reason: 'first' | 'fallback' | 'all-ended-restart' | 'none-eligible';
};

/**
 * Which media carrier to attempt next. Either side asking for live-first
 * makes the order live-first. A carrier whose attempt ended is skipped for
 * the next eligible one, and when every eligible carrier ended the first
 * is tried again with the ended marks cleared. A peer that is already
 * receiving over live (or still connecting) ends our WebRTC attempt when
 * the order is webrtc-first: the peer chose live and we follow.
 */
export function decideMediaAttempt(s: MediaAttemptInputs): MediaAttempt {
  const order: MediaPreference =
    s.myPreference === 'live-first' || s.peerPreference === 'live-first'
      ? 'live-first'
      : 'webrtc-first';
  const ranked: Array<'webrtc' | 'live'> =
    order === 'live-first' ? ['live', 'webrtc'] : ['webrtc', 'live'];
  const candidates = ranked.filter(c =>
    c === 'live' ? s.liveEligible : s.webrtcEligible,
  );
  if (candidates.length === 0) {
    return { attempt: 'none', order, clearEnded: false, reason: 'none-eligible' };
  }
  const liveEnded = s.ended.live || s.peerLiveRx === 'failed';
  const webrtcEnded =
    s.ended.webrtc ||
    (order === 'webrtc-first' &&
      (s.peerLiveRx === 'connecting' || s.peerLiveRx === 'connected'));
  const open = candidates.filter(c => !(c === 'live' ? liveEnded : webrtcEnded));
  if (open.length === 0) {
    return {
      attempt: candidates[0],
      order,
      clearEnded: true,
      reason: 'all-ended-restart',
    };
  }
  return {
    attempt: open[0],
    order,
    clearEnded: false,
    reason: open[0] === candidates[0] ? 'first' : 'fallback',
  };
}

// ---------------------------------------------------------------------------
// WebRTC eligibility (Round 3 item 2)
// ---------------------------------------------------------------------------

export type WebrtcEligibilityInputs = {
  /**
   * Which end of the video handshake is asking. The answer is the SAME
   * for both roles — that symmetry is the decision this type surfaces
   * (see `decideWebrtcEligibility`) — but the axis is kept in the
   * signature so a future asymmetry has to be written as a visible
   * branch on `role` with its reason, not as a second call site quietly
   * omitting a conjunct.
   */
  role: 'initiator' | 'acceptor';
  /** Does the host provide WebRTC at all? False on a WebKit build without it. */
  hostHasWebrtc: boolean;
  /**
   * Which carrier `decideMediaAttempt` chose for this link. Only
   * `'webrtc'` may stand up a WebRTC connection; any other value gives
   * `attempting-other-carrier`.
   */
  attempt: 'webrtc' | 'live' | 'none';
  /** Is our own conversation module active (`_myModuleStates['conversation']`)? */
  conversationActive: boolean;
  /**
   * Has either side disabled WebRTC for this link (`webrtcDisabled(peer)`)?
   * A union: OUR OWN per-peer disable comes from
   * `localIntent.webrtc.disabledWith` (Task 4 — the one authority for
   * what we have declared), OR'd with the PEER's broadcast disable (their
   * global kill switch, or their own per-peer disable naming us) — an
   * observation about the peer that intent cannot carry, so it is read
   * from their conversation payload as before. Dropping the peer-
   * broadcast half here would let a peer who has disabled the link keep
   * receiving InitRequests from us every pong cycle, each silently
   * refused on their end — continuous one-sided churn (review finding,
   * the connection-thrash failure mode).
   */
  peerWebrtcDisabled: boolean;
  /** The `disableAllWebrtc` kill switch (`localIntent.webrtc.enabled`). */
  webrtcGloballyDisabled: boolean;
  /**
   * Has the peer's `conversation` module payload been received at all
   * (`_peerModuleStates[peer]?.['conversation'] !== undefined`)? False
   * right after a peer joins, before their first module-state push or
   * pong-carried module state arrives — distinct from `peerHasSdpFsmCap`,
   * which answers "capable" only once the payload is known. Conflating
   * the two was field incident D2: the first pong after a join has no
   * conversation payload yet, so treating unknown as incapable dropped
   * every join's first InitRequest as if the peer were a pre-caps build.
   */
  peerCapsKnown: boolean;
  /** Does the peer hold the `sdp-fsm` capability (`webrtcAvailableFor(peer)`)? */
  peerHasSdpFsmCap: boolean;
};

export type WebrtcEligibility =
  | { eligible: true; reason: 'all-conjuncts-hold' }
  | {
      eligible: false;
      reason:
        | 'host-lacks-webrtc'
        | 'attempting-other-carrier'
        | 'conversation-inactive'
        | 'webrtc-globally-disabled'
        | 'peer-webrtc-disabled'
        | 'peer-caps-unknown'
        | 'peer-lacks-sdp-fsm-cap';
    };

/**
 * May we stand up (or agree to stand up) a WebRTC video connection with
 * this peer? ONE predicate for both ends of the handshake.
 *
 * Before this existed the initiator (`handlePongUi`) required
 * `conversationActive && !peerWebrtcDisabled && !webrtcGloballyDisabled
 * && webrtcAvailableFor(peer)` while the acceptor (`handleInitRequest`),
 * 170 lines away, checked only the last three — with the conversation
 * module inactive locally we refused to initiate but would answer an
 * inbound InitRequest and stand up a full connection, with no comment
 * declaring whether that was intended.
 *
 * **Decision (2026-08-03, §8 item 2): the predicate is symmetric — the
 * acceptor requires `conversationActive` too.** Reason: the conversation
 * module being inactive means this node does not want conversation
 * media; answering an InitRequest anyway stands up exactly the
 * connection the module toggle exists to prevent, and no rationale for
 * the asymmetry was found in code, prose, or history. This is a declared
 * behavior change: a node with the conversation module inactive now
 * ignores inbound video InitRequests instead of answering them.
 *
 * Conjunct order fixes which reason wins when several fail; it mirrors
 * the old initiator order (conversation, kill switch, per-peer, then
 * capability) with `peerCapsKnown` inserted just before the capability
 * check itself — an unknown-caps peer is reported as unknown, not as
 * incapable, even when it also happens to fail the (not-yet-meaningful)
 * capability read.
 *
 * Constrains `media-links.ts:MediaLinks.drivePong` (initiator arm,
 * called from `streams-store.ts:handlePongUi`; store-decomposition round
 * three, Task 4) and `media-links.ts:MediaLinks.handleInitRequest`
 * (acceptor arm) — grep for these conjuncts should find no third
 * composition site.
 */
export function decideWebrtcEligibility(
  input: WebrtcEligibilityInputs,
): WebrtcEligibility {
  // The two carrier-choice checks sit first: they are facts about the
  // host and the attempt, not about the peer. With `hostHasWebrtc: true`
  // and `attempt: 'webrtc'` they never fire, so every other reason keeps
  // its precedence.
  if (!input.hostHasWebrtc) {
    return { eligible: false, reason: 'host-lacks-webrtc' };
  }
  if (input.attempt !== 'webrtc') {
    return { eligible: false, reason: 'attempting-other-carrier' };
  }
  if (!input.conversationActive) {
    return { eligible: false, reason: 'conversation-inactive' };
  }
  if (input.webrtcGloballyDisabled) {
    return { eligible: false, reason: 'webrtc-globally-disabled' };
  }
  if (input.peerWebrtcDisabled) {
    return { eligible: false, reason: 'peer-webrtc-disabled' };
  }
  if (!input.peerCapsKnown) {
    return { eligible: false, reason: 'peer-caps-unknown' };
  }
  if (!input.peerHasSdpFsmCap) {
    return { eligible: false, reason: 'peer-lacks-sdp-fsm-cap' };
  }
  return { eligible: true, reason: 'all-conjuncts-hold' };
}

export type SignalsTargetsInputs = {
  /**
   * The **present** set — `StreamsStore._presentPeers`, i.e. ping-fresh
   * OR media-flowing (`presence-policy.ts:computePresentPeers`). NOT
   * `_activeAgents` keys: the invariant above says "for every peer that
   * is present", and a peer whose pongs went stale while their signals
   * voice keeps arriving is present. Keying this on ping-freshness alone
   * was §3.1(b) — we kept hearing them, they stopped hearing us.
   */
  presentPeers: readonly AgentPubKeyB64[];
  /** `_openConnections`. Only `connected` is read. */
  openConnections: Readonly<Record<AgentPubKeyB64, WebrtcSlot>>;
  /** Live links by peer. Only a link with both halves connected carries media. */
  liveLinks: Readonly<Record<AgentPubKeyB64, LiveLink>>;
  preference: MediaPreference;
};

/**
 * The set of present peers the signals carrier must transmit to: the
 * complement of *another carrier actually carrying media*, not the
 * complement of *an attempt existing*.
 */
export function computeSignalsTargets(
  input: SignalsTargetsInputs,
): Set<AgentPubKeyB64> {
  const targets = new Set<AgentPubKeyB64>();
  for (const pubkey of input.presentPeers) {
    const decision = decideCarrier({
      webrtcSlot: input.openConnections[pubkey],
      liveLink: input.liveLinks[pubkey],
      preference: input.preference,
    });
    if (decision.carrier === 'signals') {
      targets.add(pubkey);
    }
  }
  return targets;
}
