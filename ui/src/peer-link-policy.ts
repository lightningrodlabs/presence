/**
 * Phase 4 item 4 — pure decision logic for the per-peer audio-link
 * roll-up and the pair-wise `PeerLinkSnapshot` broadcast, extracted so
 * the two liveness meanings stay named and separately evidenced:
 *
 *   - **connected** (WebRTC): the transport reports ICE + DTLS up.
 *     Carried by `slot.connected`. No freshness window — the transport
 *     owns that claim and its recovery.
 *   - **reachable** (signals): a pong arrived recently. Carried by the
 *     `LastSeenBucket`. It is evidence about the Holochain signal path,
 *     nothing else.
 *
 * They are inputs to one decision here, but they are never compared or
 * substituted for each other, and the ordering below is the contract:
 *
 * **Observed media flow beats reachability evidence.** Before this
 * extraction, `audioLinkFor` returned 'absent' whenever the signals
 * bucket said gone/unknown — including for a peer with live WebRTC
 * audio. That let a 30s pong outage (a signals-path fact) veto
 * ICE + DTLS + flowing RTP (a WebRTC fact), contradicting the
 * function's own "active flow takes precedence over everything else"
 * comment. Declared behavior change: the two flow checks now run before
 * the reachability veto, so a peer you can actually hear is never
 * 'absent'. The veto still governs every no-flow state — negotiating,
 * muted, down all require the peer to be signals-reachable, because
 * without flow the pong path is the only evidence they exist at all.
 *
 * Constrains `StreamsStore.audioLinkFor` and `StreamsStore.peerLinkFor`.
 */

import type {
  AudioLinkState,
  LastSeenBucket,
  PeerLinkSnapshot,
} from './types';
import { STALE_CYCLES_REFRESH_THRESHOLD } from './transport/track-health-policy';
import type { LiveRxState } from './live-endpoint';

/** The `_openConnections` fields these decisions read. Deliberately narrow. */
export type LinkSlot = {
  /** True once the transport reports ICE + DTLS up (WebRTC `connected`). */
  connected: boolean;
  /** Remote audio track present on the connection. */
  audio: boolean;
  /** Remote video track present on the connection. */
  video: boolean;
  /** Our own answer from `decideRelayed` (`transport/track-health-policy.ts`). */
  relayed?: boolean;
  /** Our own end of the selected pair is a TURN relay candidate. */
  relayLocal?: boolean;
  /** This connection was built with force TURN (`decideRelayed.forced`). */
  relayForced?: boolean;
  videoMuted?: boolean;
};

/** The WebRTC negotiation stages that render as 'negotiating'. */
const NEGOTIATING_STATUSES = new Set([
  'AwaitingInit',
  'InitSent',
  'AcceptSent',
  'SdpExchange',
]);

export type AudioLinkInputs = {
  blocked: boolean;
  /**
   * The **signals-reachable** bucket (pong freshness, `lastSeenBucket`).
   * Only ever gates the no-flow states — never the flow arms above it.
   */
  reachableBucket: LastSeenBucket;
  slot: Pick<LinkSlot, 'connected' | 'audio'> | undefined;
  /** Consecutive track-health cycles with no inbound audio bytes. */
  audioStaleCycles: number;
  /** Last signals voice-frame arrival (voiceController.peerLastRecvMs). */
  lastVoiceMs: number | undefined;
  now: number;
  /** MEDIA_LIVE_WINDOW_MS — the one media-flowing window per predicate. */
  mediaLiveWindowMs: number;
  /** Peer's own broadcast micMuted intent. */
  peerMicMuted: boolean;
  /** Local WebRTC negotiation status type, if any. */
  statusType: string | undefined;
  /** `decideCarrier(...).carrier === 'live'` for this peer. */
  liveCarrier: boolean;
  /** Last iroh-live audio block from this peer (`PeerRecord.liveLastAudioMs`). */
  lastLiveAudioMs: number | undefined;
};

export function decideAudioLink(s: AudioLinkInputs): AudioLinkState {
  if (s.blocked) return 'blocked';

  // Active flow takes precedence over everything else — including the
  // reachability veto below. If audio is actually arriving, the link is
  // working regardless of any stale intent, status flag, or pong outage.
  // The cycle bound is track-health's: one threshold for "inbound audio is
  // cycle-stale", shared with decideTrackRefresh (a bare `2` here silently
  // duplicated it until the 2026-08 retro — working agreement 2).
  // The live carrier sends a block every second even for a muted peer, so
  // a fresh block says the link works. Same window as the signals arm.
  const liveAudioLive =
    s.liveCarrier &&
    s.lastLiveAudioMs !== undefined &&
    s.now - s.lastLiveAudioMs < s.mediaLiveWindowMs;
  // Read before the WebRTC arm, so a link `decideCarrier` gives to live
  // (live-first with a connected WebRTC slot) reads `live` too (M1).
  if (liveAudioLive) return 'live';

  const webrtcAudioLive =
    !!s.slot?.connected &&
    !!s.slot?.audio &&
    s.audioStaleCycles < STALE_CYCLES_REFRESH_THRESHOLD;
  if (webrtcAudioLive) return 'webrtc';

  const signalsLive =
    s.lastVoiceMs !== undefined && s.now - s.lastVoiceMs < s.mediaLiveWindowMs;
  if (signalsLive) return 'signals';

  // No flow: from here on, the peer's existence is evidenced only by the
  // signals path, so signals-reachability is the gate for every arm.
  if (s.reachableBucket === 'gone' || s.reachableBucket === 'unknown') {
    return 'absent';
  }

  // Peer intent comes BEFORE the negotiation check: a stale
  // ConnectionStatus stuck in InitSent/AcceptSent (e.g. left over from
  // before webrtc was globally disabled) would otherwise mask the fact
  // that the peer is intentionally muted. Muted is the more accurate
  // answer when both could apply.
  if (s.peerMicMuted) return 'muted';

  // Genuine in-progress negotiation (no flow, peer not muted).
  if (s.statusType !== undefined && NEGOTIATING_STATUSES.has(s.statusType)) {
    return 'negotiating';
  }

  // Reachable, not muted, no flow and not negotiating — broken.
  return 'down';
}

export type PeerLinkInputs = {
  audioLink: AudioLinkState;
  slot: LinkSlot | undefined;
  /** Filmstrip clip received within the media-flowing window. */
  filmstripLive: boolean;
  /** The signals-reachable bucket, passed through onto the wire. */
  lastSeen: LastSeenBucket;
  /** Our receive state of this peer's iroh-live broadcast
   *  (`liveRxReport`, live-link-policy.ts). Sent only when defined. */
  liveRx?: LiveRxState;
};

/**
 * The pair-wise snapshot broadcast in pong metadata ("how I see this
 * peer"). Field meanings, so wire readers don't re-conflate them:
 *
 *   - `carrier`: which carrier is linking the pair. The `webrtc` arms
 *     agree with the carrier-active authority (`decideCarrier`,
 *     `transport/carrier-coverage.ts`: a connected slot means WebRTC
 *     owns the link even before audio flows). 'none' means no live
 *     audio and no connected slot — deliberately NOT `decideCarrier`'s
 *     answer, because that function assigns responsibility for present
 *     peers, while this field reports observation for possibly-absent
 *     ones.
 *   - `audio: 'stale'`: the slot claims connected+audio but the flow
 *     checks failed — a WebRTC claim contradicted by observed bytes,
 *     surfaced instead of silently trusted.
 */
export function buildPeerLinkSnapshot(s: PeerLinkInputs): PeerLinkSnapshot {
  let carrier: PeerLinkSnapshot['carrier'];
  if (s.audioLink === 'webrtc') carrier = 'webrtc';
  else if (s.audioLink === 'signals') carrier = 'signals';
  else if (s.audioLink === 'live') carrier = 'live';
  else if (s.slot?.connected) carrier = 'webrtc';
  else carrier = 'none';

  let audio: PeerLinkSnapshot['audio'];
  if (s.audioLink === 'webrtc' || s.audioLink === 'signals' || s.audioLink === 'live') {
    audio = 'live';
  }
  else if (s.audioLink === 'muted') audio = 'muted';
  else if (s.slot?.connected && s.slot.audio) audio = 'stale';
  else audio = 'off';

  // Video is 'live' if WebRTC has an active video track OR a filmstrip
  // clip arrived within the media-flowing window (signals carrier
  // carrying low-bandwidth video).
  const video: PeerLinkSnapshot['video'] =
    s.slot?.video || s.filmstripLive
      ? 'live'
      : s.slot?.videoMuted
        ? 'muted'
        : 'off';

  const snap: PeerLinkSnapshot = {
    audioLink: s.audioLink,
    carrier,
    audio,
    video,
    lastSeen: s.lastSeen,
  };
  // Only a connected relayed slot's answer is broadcast; the fields are
  // absent otherwise, and absent on builds before they existed.
  if (s.slot?.connected && s.slot.relayed) {
    snap.relayed = true;
    snap.relayOwnEnd = s.slot.relayLocal === true;
    snap.forcedTurn = s.slot.relayForced === true;
  }
  if (s.liveRx !== undefined) snap.liveRx = s.liveRx;
  return snap;
}

/**
 * The carrier text in the details overlay's audio line, `' (webrtc)'` and
 * so on, empty for none. The overlay is the one place a carrier is named.
 * `livePath` is our own reading of the live link (`StreamsStore.livePathFor`);
 * it is only known for our own links, so an observer's report names the
 * carrier alone.
 */
export function describeAudioCarrier(
  carrier: PeerLinkSnapshot['carrier'] | undefined,
  livePath?: 'direct' | 'relay' | 'unknown',
): string {
  if (!carrier || carrier === 'none') return '';
  if (carrier !== 'live') return ` (${carrier})`;
  if (livePath === 'direct') return ' (iroh-live, direct)';
  if (livePath === 'relay') return ' (iroh-live, relayed)';
  return ' (iroh-live)';
}

/** What one end of a relayed pair contributes. */
export type RelayEnd =
  | 'relay-forced' // this end relays and its force-TURN switch is on
  | 'relay-needed' // this end relays with the switch off: no direct path
  | 'relay' // this end relays; the switch state is not known
  | 'direct'
  | 'unknown';

export type PairRelay =
  | { relayed: false }
  | { relayed: true; observerEnd: RelayEnd; observedEnd: RelayEnd };

type RelayReport = Pick<PeerLinkSnapshot, 'carrier' | 'relayed' | 'relayOwnEnd' | 'forcedTurn'>;

function ownEnd(r: RelayReport | undefined): RelayEnd {
  if (!r?.relayed || r.relayOwnEnd === undefined) return 'unknown';
  if (!r.relayOwnEnd) return 'direct';
  return r.forcedTurn === true
    ? 'relay-forced'
    : r.forcedTurn === false
      ? 'relay-needed'
      : 'relay';
}

/**
 * The two reports about one pair, oriented: `observer` is the observer's
 * report about the observed peer, `observed` the observed peer's report
 * about the observer. A report by us comes from our own slot (`ownLink`,
 * `StreamsStore.peerLinkFor`); a report by anyone else is their broadcast
 * `peerLinks` (`broadcastLinks`). The one place the overlay's orientation
 * is decided; room-view calls it at both tile kinds.
 */
export function relayReportsFor<R>(s: {
  observer: string;
  observed: string;
  me: string;
  ownLink: (about: string) => R;
  broadcastLinks: (of: string) => Record<string, R> | undefined;
}): { observer: R | undefined; observed: R | undefined } {
  const report = (from: string, about: string) =>
    from === s.me ? s.ownLink(about) : s.broadcastLinks(from)?.[about];
  return {
    observer: report(s.observer, s.observed),
    observed: report(s.observed, s.observer),
  };
}

/**
 * The relay state of the pair (observer, observed), from both sides'
 * reports (oriented by `relayReportsFor`). The pair counts only while it
 * is on WebRTC: the observer's report decides that when it exists (a far
 * end's broadcast can lag a closed link by a pong interval or more),
 * else the observed side's. Each side reports only its OWN
 * end, which it reads reliably (its local candidate type); a side that
 * reports its end as direct while relayed saw the relay at the far end
 * (`decideRelayed` counts a relay on either side), so the far end is a
 * relay even when the far side reported nothing. Either side's `relayed`
 * makes the pair relayed, so both overlays agree.
 */
export function decidePairRelay(s: {
  observer: RelayReport | undefined;
  observed: RelayReport | undefined;
}): PairRelay {
  const linkReport = s.observer ?? s.observed;
  if (linkReport?.carrier !== 'webrtc') return { relayed: false };
  if (!s.observer?.relayed && !s.observed?.relayed) return { relayed: false };
  let observerEnd = ownEnd(s.observer);
  let observedEnd = ownEnd(s.observed);
  if (observedEnd === 'unknown' && observerEnd === 'direct') observedEnd = 'relay';
  if (observerEnd === 'unknown' && observedEnd === 'direct') observerEnd = 'relay';
  return { relayed: true, observerEnd, observedEnd };
}

const RELAY_QUALIFIER: Record<RelayEnd, string | null> = {
  'relay-forced': ' (force TURN on)',
  'relay-needed': ' (no direct path)',
  relay: '',
  direct: null,
  unknown: null,
};

/**
 * Tooltip text for a pair's relay state; null when not relayed. `labels`
 * are possessives ("your", "Ana's") for the two ends.
 */
export function describePairRelay(
  pair: PairRelay,
  labels: { observer: string; observed: string },
): string | null {
  if (!pair.relayed) return null;
  const ends: string[] = [];
  for (const [end, label] of [
    [pair.observerEnd, labels.observer],
    [pair.observedEnd, labels.observed],
  ] as const) {
    const q = RELAY_QUALIFIER[end];
    if (q !== null) ends.push(`${label} TURN server${q}`);
  }
  return ends.length > 0
    ? `WebRTC relayed via ${ends.join(' and ')}`
    : 'WebRTC relayed via TURN';
}

/** An audio link an observer can actually hear over — any carrier. */
const AUDIBLE_LINKS: ReadonlySet<AudioLinkState> = new Set([
  'webrtc',
  'signals',
  'live',
]);

/** Can an observer hear over this link? The one read of the set above,
 *  also used for a received `PeerLinkSnapshot` (`StreamsStore.observersHearing`). */
export function isAudibleLink(link: AudioLinkState): boolean {
  return AUDIBLE_LINKS.has(link);
}

export type AudibleCountInputs = {
  /**
   * Present only when the observer is US (the self icon strip): our own
   * per-peer answers from `audioLinkFor`. Highest precedence.
   */
  selfLinks?: AudioLinkState[];
  /**
   * Present when the rendered observer broadcast per-peer link snapshots
   * (`peerLinks` in their pong metadata). Precedence over the status
   * fallback even when EMPTY — an empty broadcast is the observer saying
   * "I hear nobody", which must not be silently replaced by our guess.
   */
  observerLinks?: Array<Pick<PeerLinkSnapshot, 'audioLink'>>;
  /**
   * Last resort: the observer's raw ConnectionStatus type tags.
   */
  observerStatusTypes: string[];
};

export type AudibleCount = {
  count: number;
  basis: 'self-links' | 'observer-links' | 'connected-fallback';
};

/**
 * Count peers an observer can actually hear — AudioLink ∈
 * {webrtc, signals, live}. One rule for the icon strips' "(n)" counter;
 * room-view used to inline this as a three-arm IIFE.
 *
 * The fallback arm is DECLARED legacy semantics, kept as-is: counting
 * `status.type === 'Connected'` reserves the word for ICE + DTLS up
 * (the Phase 4 copy rule), so it undercounts signals-only audibility
 * and counts connected-but-silent links. It exists only for observers
 * that broadcast no `peerLinks` at all (pre-Phase-4 builds, or a
 * snapshot that predates the field); inventing audibility the observer
 * never claimed would be worse than the honest lower bound.
 */
export function countAudiblePeers(s: AudibleCountInputs): AudibleCount {
  if (s.selfLinks) {
    return {
      count: s.selfLinks.filter(l => AUDIBLE_LINKS.has(l)).length,
      basis: 'self-links',
    };
  }
  if (s.observerLinks) {
    return {
      count: s.observerLinks.filter(l => AUDIBLE_LINKS.has(l.audioLink))
        .length,
      basis: 'observer-links',
    };
  }
  return {
    count: s.observerStatusTypes.filter(t => t === 'Connected').length,
    basis: 'connected-fallback',
  };
}
