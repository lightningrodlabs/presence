/**
 * Pure decisions for the live link: who we publish to, whether to hold a
 * subscription, how a subscription's state changes our record, and whether
 * a connected link has gone quiet. Table-pinned in
 * `__tests__/live-link-policy.test.ts`. No ambient clock: `now` is an input.
 */
import type { LiveEndpointV1, LiveRxState } from './live-endpoint';
import type { LiveState } from './host/live-media';
import { STALE_CYCLES_REFRESH_THRESHOLD } from './transport/track-health-policy';

/** The size the live session publishes. A media setting, not liveness. */
export const LIVE_VIDEO = { width: 640, height: 360, fps: 15 } as const;
/** The height a tile asks a subscription for. A media setting, not liveness. */
export const LIVE_VIEW_MAX_HEIGHT = 360;

/** Endpoint ids of the present peers on our protocol: sorted, no duplicates. */
export function computeLiveAudience(s: {
  presentPeers: string[];
  endpointOf: (peer: string) => LiveEndpointV1 | null;
  sessionProtocol: string;
}): string[] {
  const ids = new Set<string>();
  for (const peer of s.presentPeers) {
    const e = s.endpointOf(peer);
    if (e && e.protocol === s.sessionProtocol) ids.add(e.endpointId);
  }
  return [...ids].sort();
}

export type LiveSubAction =
  | { action: 'subscribe'; reason: 'attempt-live' }
  | { action: 'resubscribe'; reason: 'endpoint-changed' }
  | { action: 'close'; reason: 'attempt-moved' | 'no-endpoint' | 'no-session' }
  | { action: 'hold'; reason: 'subscribed' | 'not-attempting' | 'failed-awaiting-attempt' };

export function decideLiveSubscription(s: {
  sessionOpen: boolean;
  attempt: 'webrtc' | 'live' | 'none';
  peerEndpointId: string | undefined;
  subEndpointId: string | undefined;
  rx: LiveRxState | undefined;
}): LiveSubAction {
  const hasHandle = s.subEndpointId !== undefined;
  if (!s.sessionOpen) {
    return hasHandle
      ? { action: 'close', reason: 'no-session' }
      : { action: 'hold', reason: 'not-attempting' };
  }
  if (s.attempt !== 'live') {
    return hasHandle
      ? { action: 'close', reason: 'attempt-moved' }
      : { action: 'hold', reason: 'not-attempting' };
  }
  if (s.peerEndpointId === undefined) {
    return hasHandle
      ? { action: 'close', reason: 'no-endpoint' }
      : { action: 'hold', reason: 'not-attempting' };
  }
  if (hasHandle) {
    return s.subEndpointId === s.peerEndpointId
      ? { action: 'hold', reason: 'subscribed' }
      : { action: 'resubscribe', reason: 'endpoint-changed' };
  }
  // A failed subscription is not retried here: the attempt moves on the
  // same tick, because `mediaEnded.live` is set.
  if (s.rx === 'failed') return { action: 'hold', reason: 'failed-awaiting-attempt' };
  return { action: 'subscribe', reason: 'attempt-live' };
}

export type LiveSubEvent =
  | { action: 'set-rx'; rx: 'connecting' | 'connected' }
  | { action: 'fail'; reason: string }
  | { action: 'ignore'; reason: 'closed-by-us' };

export function foldLiveSubState(state: LiveState): LiveSubEvent {
  switch (state.state) {
    case 'connecting':
      return { action: 'set-rx', rx: 'connecting' };
    case 'connected':
      return { action: 'set-rx', rx: 'connected' };
    case 'failed':
      return { action: 'fail', reason: state.reason };
    case 'closed':
      // Only our own close() produces it.
      return { action: 'ignore', reason: 'closed-by-us' };
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export type LiveRxDecision =
  | { rx: 'connecting'; reason: 'awaiting-handle' | 'awaiting-audio' }
  | { rx: 'connected'; reason: 'audio-arrived' };

/**
 * Our receive half from the handle's own state and its first audio block.
 * A handle reports `connected` on the catalog alone, before any media.
 * Counting it as connected then sent the peer off signals into silence
 * (final review I4). So the half is `connected` only once an audio block
 * arrived on the current handle. Until then it is `connecting`.
 */
export function decideLiveRx(s: { handleConnected: boolean; audioArrived: boolean }): LiveRxDecision {
  if (!s.handleConnected) return { rx: 'connecting', reason: 'awaiting-handle' };
  if (!s.audioArrived) return { rx: 'connecting', reason: 'awaiting-audio' };
  return { rx: 'connected', reason: 'audio-arrived' };
}

export type LiveFrozen =
  | { action: 'ok'; staleCycles: 0; reason: 'flowing' | 'not-connected' }
  | { action: 'count'; staleCycles: number; reason: 'audio-stale' | 'connect-stale' }
  | { action: 'teardown'; reason: 'audio-frozen' | 'connect-timeout' };

/**
 * Whether a live link stopped delivering, or never started. Runs on the
 * track-health poll. The caller passes `MEDIA_LIVE_WINDOW_MS` as
 * `windowMs`, and a stale poll counts toward
 * `STALE_CYCLES_REFRESH_THRESHOLD`. Audio is the link's heartbeat: the
 * sender pushes audio on every link that attempts live (`LiveCapture`,
 * live-capture.ts). So a connected half is stale when no audio block
 * arrived within the window, whatever the peer's payload says.
 * A `connecting` half is measured with the SAME window and count from the
 * subscribe time (final review I3), so a half that never connects ends as
 * `connect-timeout`. No window of its own.
 */
export function decideLiveFrozen(s: {
  rx: LiveRxState | undefined;
  subscribedAtMs: number | undefined;
  connectedSinceMs: number | undefined;
  lastAudioMs: number | undefined;
  staleCycles: number;
  now: number;
  windowMs: number;
}): LiveFrozen {
  let from: number | undefined;
  let kind: 'audio' | 'connect';
  if (s.rx === 'connected') {
    from = s.lastAudioMs ?? s.connectedSinceMs;
    kind = 'audio';
  } else if (s.rx === 'connecting') {
    from = s.subscribedAtMs;
    kind = 'connect';
  } else {
    return { action: 'ok', staleCycles: 0, reason: 'not-connected' };
  }
  if (from === undefined || s.now - from <= s.windowMs) {
    return { action: 'ok', staleCycles: 0, reason: 'flowing' };
  }
  const count = s.staleCycles + 1;
  if (count >= STALE_CYCLES_REFRESH_THRESHOLD) {
    return { action: 'teardown', reason: kind === 'audio' ? 'audio-frozen' : 'connect-timeout' };
  }
  return { action: 'count', staleCycles: count, reason: kind === 'audio' ? 'audio-stale' : 'connect-stale' };
}

/**
 * The custom log line that explains a live link: our attempt, our
 * receive half and the peer's report of its half (final review I5).
 * `LiveLinks` logs it once per change of the three, per peer. `-` is none.
 */
export function formatLiveLinkLine(s: {
  peer: string;
  attempt: 'webrtc' | 'live' | 'none' | undefined;
  rx: LiveRxState | undefined;
  peerRx: LiveRxState | undefined;
}): string {
  return `LiveLink peer=${s.peer.slice(0, 8)} att=${s.attempt ?? '-'} rx=${s.rx ?? '-'} prx=${s.peerRx ?? '-'}`;
}

/** The one place the wire report of our subscription state is built. */
export function liveRxReport(s: { rx: LiveRxState | undefined }): LiveRxState | undefined {
  return s.rx;
}
