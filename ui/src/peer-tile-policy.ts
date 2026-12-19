/**
 * peer-tile-policy — the ONE decision that turns a per-peer snapshot into
 * what the peer tile shows: what the user can hear, what they can see,
 * and whether to wait or act. Pure: snapshot in, tagged record out,
 * `reason` on every arm, table-pinned against the grid in
 * docs/superpowers/specs/2026-09-30-peer-tile-state-design.md
 * (`__tests__/peer-tile-policy.test.ts`).
 *
 * The carrier never appears in a status line (spec decision 2, pinned by
 * a negative grep in the test): WebRTC vs signals is connection-details
 * material. Flow beats everything (decision 3): while audio is arriving
 * the line is empty regardless of negotiation phase.
 *
 * Copy lives here and in `intent-diff-policy.ts` (`VIDEO_PACED_COPY`,
 * shared with the own-side camera badge) — `intent-diff-surfaces.test.ts`
 * pins that no render file re-embeds any of it.
 *
 * Replaces (spec decision 1): `describeLinkEstablishment` and
 * `StreamsStore.peerReconnecting`, room-view's inline
 * connecting-media literal, its `!conn.connected` avatar-hiding arm,
 * the amber signaling-held dot, and `_renderAudioLevelMeter`'s
 * meter-removed-when-muted arm.
 *
 * The held frame (docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md,
 * D7): the filmstrip background follows the frame the carrier holds
 * (`filmstripShownAgeMs`), not the arrival window. It replaced the
 * `filmstripLive` input (2026-12-03), under which a slow link's tile went
 * to the avatar between two clips.
 */
import type { AudioLinkState } from './types';
import { INTENT_DIFF_GRACE_MS, VIDEO_PACED_COPY } from './intent-diff-policy';

/**
 * How long nothing may flow before the tile suggests a manual Reconnect.
 * UI-feedback pacing, NOT liveness (working agreement 2): the link
 * authorities (`decideAudioLink`, the FSM, `computePresentPeers`) keep
 * their own clocks; this only decides when copy escalates from "wait"
 * to "act". Measured from `PeerRecord.audioSilentSince`, stamped on the
 * presence tick by `decideSilenceStamps`.
 */
export const LINK_STUCK_ACT_MS = 30_000;

/**
 * How old the filmstrip frame on a tile may be before the tile dims it
 * and says video is paused. A paint timer for the held-frame copy and
 * dim, NOT liveness: whether the frame stays at all is the carrier's
 * decision (`FilmstripHost.videoExpected`).
 */
export const FILMSTRIP_HELD_NOTICE_MS = 10_000;

export type PeerTileSlot = {
  connected: boolean;
  video: boolean;
  videoMuted?: boolean;
};

export type PeerTileInputs = {
  /** `decideWebrtcEligibility(...).eligible` for this peer. */
  webrtcExpected: boolean;
  /** A Reconnect control is rendered for this peer (the store computes
   *  `slot !== undefined && webrtcExpected`); the act copy names it only
   *  then (spec decision 4). */
  reconnectAvailable: boolean;
  /** `audioLinkFor(peer)` — the flow authority. */
  audioLink: AudioLinkState;
  /** The peer's broadcast `micMuted`. */
  peerMicMuted: boolean;
  /** The peer's broadcast `cameraOn`; undefined = payload absent or a
   *  build that predates the field (spec decision 7). */
  peerCameraOn: boolean | undefined;
  /** Our own receive-video switch (`LocalIntent.receiveVideo`). Off: the
   *  tile shows the avatar and waits for no video. */
  receiveVideo: boolean;
  /** The `_openConnections` slot, if any. */
  slot: PeerTileSlot | undefined;
  /** Age of the filmstrip frame the carrier holds for this peer; null = none. A paint input, NOT liveness. */
  filmstripShownAgeMs: number | null;
  audioSilentSince: number | undefined;
  videoSilentSince: number | undefined;
  /** `PeerRecord.qualityBucket`, concatenated segments like `type:quality:noise:latency`. */
  qualityBucket: string | undefined;
  now: number;
};

export type PeerTileState = {
  background: 'avatar' | 'video' | 'filmstrip';
  /** live = meter lit; silent = meter dark; muted = the muted glyph. */
  audio: 'live' | 'silent' | 'muted';
  quality: 'ok' | 'poor' | 'bad' | 'unknown';
  /** Exact user copy; at most one line. */
  statusLine: string | undefined;
  attention: 'none' | 'wait' | 'act';
  reason: string;
  /** The filmstrip frame on screen is old enough to dim (`FILMSTRIP_HELD_NOTICE_MS`). */
  videoHeld: boolean;
};

const VIDEO_DECLINED_COPY = 'video off by you';
const NO_AUDIO_COPY = 'no audio — reconnecting…';
const CANT_CONNECT_COPY = "can't connect — try Reconnect";
/** Also the people tab's line for a `silent-act` tile, because the tab has
 *  no Reconnect control (`describePresentPerson`, `room/people-list-policy.ts`). */
export const CANT_CONNECT_NO_CONTROL_COPY = "can't connect";
const CONNECTING_VIDEO_COPY = 'connecting video…';

function qualityOf(bucket: string | undefined): PeerTileState['quality'] {
  const seg = bucket?.split(':')[1];
  return seg === 'ok' || seg === 'poor' || seg === 'bad' ? seg : 'unknown';
}

/** Whether a peer's camera may be on: true unless the peer said it is off.
 *  `undefined` (no payload yet, or a build before `cameraOn`) is unknown
 *  and counts as may-be-on (spec decision 7's show rule). The ONE read of
 *  that rule: the tile's video and filmstrip arms below and the track-health
 *  poll's video expectation (`transport/track-health-policy.ts`). */
export function peerCameraMayBeOn(peerCameraOn: boolean | undefined): boolean {
  return peerCameraOn !== false;
}

/** A video track that can carry frames: the slot is `connected` (a track
 *  before DTLS carries nothing — the circle-tile oval fix's measured
 *  trigger), present, unmuted, and the peer has not said the camera is
 *  off (spec decision 7's show rule). */
export function webrtcVideoLive(
  slot: PeerTileSlot | undefined,
  peerCameraOn: boolean | undefined,
): boolean {
  return (
    !!slot?.connected && !!slot.video && !slot.videoMuted && peerCameraMayBeOn(peerCameraOn)
  );
}

/** The peer's camera as far as we expect video from it: with our own
 *  receive-video switch off, we expect none, whatever the peer says. The
 *  ONE read of that rule (tile, silence stamps, held frame, track health). */
export function expectedPeerCamera(
  peerCameraOn: boolean | undefined,
  receiveVideo: boolean,
): boolean | undefined {
  return receiveVideo ? peerCameraOn : false;
}

export function describePeerTile(inputs: PeerTileInputs): PeerTileState {
  const s = {
    ...inputs,
    peerCameraOn: expectedPeerCamera(inputs.peerCameraOn, inputs.receiveVideo),
  };
  const audioFlowing = s.audioLink === 'webrtc' || s.audioLink === 'signals';
  const background: PeerTileState['background'] = webrtcVideoLive(s.slot, s.peerCameraOn)
    ? 'video'
    : // An explicit cameraOn:false beats a frame the carrier still
      // holds: the payload arrives as a ModuleState push when the camera
      // goes off, so the avatar returns at once (2026-11-19 field report).
      s.filmstripShownAgeMs !== null && peerCameraMayBeOn(s.peerCameraOn)
      ? 'filmstrip'
      : 'avatar';
  const audio: PeerTileState['audio'] = s.peerMicMuted
    ? 'muted'
    : audioFlowing
      ? 'live'
      : 'silent';
  const quality = qualityOf(s.qualityBucket);
  const out = (
    statusLine: string | undefined,
    attention: PeerTileState['attention'],
    reason: string,
    videoHeld = false,
  ): PeerTileState => ({ background, audio, quality, statusLine, attention, reason, videoHeld });

  // Audio line: only for genuine silence — not flowing, not muted, and
  // the peer is evidenced by the signals path (absent/blocked/unknown
  // are not "reconnecting" states; the tile exists only via the present
  // predicate's carrier hold in those cases, and says nothing).
  if (!audioFlowing && !s.peerMicMuted) {
    switch (s.audioLink) {
      case 'absent':
        return out(undefined, 'none', 'absent');
      case 'blocked':
        return out(undefined, 'none', 'blocked');
      case 'unknown':
        return out(undefined, 'none', 'unknown');
      case 'negotiating':
      case 'down': {
        const silentFor =
          s.audioSilentSince === undefined ? 0 : s.now - s.audioSilentSince;
        if (silentFor >= LINK_STUCK_ACT_MS) {
          return s.reconnectAvailable
            ? out(CANT_CONNECT_COPY, 'act', 'silent-act')
            : out(CANT_CONNECT_NO_CONTROL_COPY, 'act', 'silent-act-no-control');
        }
        if (silentFor >= INTENT_DIFF_GRACE_MS) return out(NO_AUDIO_COPY, 'wait', 'silent-wait');
        return out(undefined, 'none', 'silent-under-grace');
      }
      case 'muted':
      case 'webrtc':
      case 'signals':
        // unreachable by the guard above; fall through to the video arms
        break;
      default: {
        const exhaustive: never = s.audioLink;
        void exhaustive;
      }
    }
  }

  if (!inputs.receiveVideo && inputs.peerCameraOn === true) {
    return out(VIDEO_DECLINED_COPY, 'none', 'video-declined');
  }

  // Video line (audio flowing or muted): a track that arrived muted, or a
  // camera the peer says is on whose frames are not arriving.
  if (
    s.slot?.connected &&
    s.slot.video &&
    s.slot.videoMuted &&
    peerCameraMayBeOn(s.peerCameraOn)
  ) {
    return out(CONNECTING_VIDEO_COPY, 'wait', 'video-track-muted');
  }
  // A filmstrip frame held past the notice time: clips stopped (a paced
  // slow link, a stall) and the carrier kept the last one on screen.
  if (
    background === 'filmstrip' &&
    s.filmstripShownAgeMs !== null &&
    s.filmstripShownAgeMs >= FILMSTRIP_HELD_NOTICE_MS
  ) {
    return out(VIDEO_PACED_COPY, 'none', 'video-held', true);
  }
  if (s.peerCameraOn === true && background === 'avatar') {
    const waitingFor =
      s.videoSilentSince === undefined ? 0 : s.now - s.videoSilentSince;
    if (waitingFor >= INTENT_DIFF_GRACE_MS) {
      if (s.webrtcExpected && s.slot?.connected) {
        return out(CONNECTING_VIDEO_COPY, 'wait', 'video-waiting-webrtc');
      }
      // Frames would come over signals; their cadence throttled them.
      return out(VIDEO_PACED_COPY, 'none', 'video-paced');
    }
  }

  return out(undefined, 'none', s.peerMicMuted ? 'muted' : 'audio-flowing');
}

export type SilenceStamps = {
  audioSilentSince: number | undefined;
  videoSilentSince: number | undefined;
};

/**
 * The per-tick stamping rule for the two `PeerRecord` pacing timestamps
 * (spec decision 5). Audio: set while the link is `negotiating`/`down`,
 * cleared on flow, on mute, and on absent/blocked/unknown — so an
 * unmute gets the full grace. Video: set only while the peer says the
 * camera is on and nothing is arriving — so a camera turned on after a
 * long off period gets the full grace too. A stamp is kept, never
 * refreshed, while its condition holds.
 */
export function decideSilenceStamps(s: {
  audioLink: AudioLinkState;
  peerCameraOn: boolean | undefined;
  videoFlowing: boolean;
  prev: SilenceStamps;
  now: number;
}): SilenceStamps {
  const audioSilent = s.audioLink === 'negotiating' || s.audioLink === 'down';
  const videoWaiting = s.peerCameraOn === true && !s.videoFlowing;
  return {
    audioSilentSince: audioSilent ? (s.prev.audioSilentSince ?? s.now) : undefined,
    videoSilentSince: videoWaiting ? (s.prev.videoSilentSince ?? s.now) : undefined,
  };
}
