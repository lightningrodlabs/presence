import { describe, expect, it } from 'vitest';
import type { LiveSubscription, LiveSubscriptionStats } from '../host/live-media';
import { initialPeerRecord, resetPeerRecord, type PeerRecord } from '../peer-record';

describe('initialPeerRecord', () => {
  it('starts at epoch 0 with no session state', () => {
    const r = initialPeerRecord();
    expect(r.connectionEpoch).toBe(0);
    expect(r.pendingInits).toBeUndefined();
    expect(r.videoStream).toBeUndefined();
    expect(r.lastDisconnectTime).toBeUndefined();
  });
});

function fullRecord(): PeerRecord {
  return {
    iceDisconnectedAt: 1, lastBytesReceived: { audio: 2, video: 3 },
    staleCycles: { audio: 4, video: 5 }, reconcileAttemptCount: 6,
    refreshRequestsSent: 15,
    lastLossCounters: { received: 21, lost: 22 },
    qualityBucket: 'poor', webrtcExitReason: 'ice-failed',
    videoStream: { id: 'video' } as unknown as MediaStream, pendingInits: [{ connectionId: 'c', t0: 7 }],
    sdpTimeoutTimer: 8,
    sdpBackstop: { connectionId: 'c', armedAt: 17, lastPhaseAt: 18, lastPhase: 'connecting', rearms: 3, windowMs: 19 },
    analyser: { node: {} as AnalyserNode, buffer: new Uint8Array(1) },
    outageState: { startedAt: 9, emitted: true },
    screenShareStream: { id: 'screen' } as unknown as MediaStream, screenShareIceDisconnectedAt: 10,
    lastDisconnectTime: 11, lastReconcileTime: 12, signalsRttEwma: 13,
    lastPongEchoT0: 20,
    lastHeardMs: 23,
    audioSilentSince: 4_001, videoSilentSince: 4_002,
    deadTrackEscalations: 16,
    profileSentAt: 24,
    profileAskedAt: 25,
    profileStoredAt: 26,
    connectionEpoch: 14,
    liveSub: { id: 'sub' } as unknown as LiveSubscription,
    liveSubEndpointId: 'endpoint-1',
    liveHandleConnected: true,
    liveSubscribedAtMs: 29,
    liveRx: 'connected',
    livePeerRx: 'connected',
    liveLastAudioMs: 31, liveLastVideoMs: 32,
    liveConnectedSinceMs: 30,
    liveStaleCycles: 2,
    liveStats: { id: 'stats' } as unknown as LiveSubscriptionStats,
    mediaAttempt: 'live',
    mediaEnded: { webrtc: true, live: true },
  };
}

describe('resetPeerRecord', () => {
  // Each arm test asserts the FULL resulting record against fullRecord()
  // overridden only by the fields that arm wipes — so an arm that clears
  // (or fails to clear) a field outside its declared set fails the test.
  // `toEqual` treats `{k: undefined}` and a missing `k` as equal, which is
  // exactly the semantics resetPeerRecord's spread-and-undefine style relies on.
  it('media-close-full wipes the media session, keeps survivors, screen state, timer, outage, epoch', () => {
    expect(resetPeerRecord(fullRecord(), 'media-close-full')).toEqual({
      ...fullRecord(),
      iceDisconnectedAt: undefined, lastBytesReceived: undefined,
      staleCycles: undefined, reconcileAttemptCount: undefined,
      refreshRequestsSent: undefined, lastLossCounters: undefined,
      qualityBucket: undefined, webrtcExitReason: undefined,
      videoStream: undefined, pendingInits: undefined, analyser: undefined,
      // sdpTimeoutTimer, outageState, screen state, close survivors, and
      // connectionEpoch are inherited unchanged from fullRecord() below.
    });
  });
  it('media-stale-residue wipes only videoStream + pendingInits', () => {
    expect(resetPeerRecord(fullRecord(), 'media-stale-residue')).toEqual({
      ...fullRecord(), videoStream: undefined, pendingInits: undefined,
    });
  });
  it('media-leave-residue additionally wipes qualityBucket and the three close-survivors, never epoch', () => {
    expect(resetPeerRecord(fullRecord(), 'media-leave-residue')).toEqual({
      ...fullRecord(),
      videoStream: undefined, pendingInits: undefined,
      qualityBucket: undefined, lastDisconnectTime: undefined,
      lastReconcileTime: undefined, signalsRttEwma: undefined,
      lastPongEchoT0: undefined,
      lastHeardMs: undefined,
      audioSilentSince: undefined, videoSilentSince: undefined,
      deadTrackEscalations: undefined,
      liveRx: undefined, livePeerRx: undefined, mediaAttempt: undefined,
      mediaEnded: { webrtc: false, live: false },
      // profileSentAt, profileAskedAt and profileStoredAt survive the leave
      // (session survivors, like connectionEpoch; final review I1).
      // iceDisconnectedAt survives this row alone — the nested close row
      // (media-close-full, applied first by the executor) did the rest.
    });
  });
  it('screen-out-close wipes only screenShareIceDisconnectedAt', () => {
    expect(resetPeerRecord(fullRecord(), 'screen-out-close')).toEqual({
      ...fullRecord(), screenShareIceDisconnectedAt: undefined,
    });
  });
  it('screen-in-close wipes only screenShareStream', () => {
    expect(resetPeerRecord(fullRecord(), 'screen-in-close')).toEqual({
      ...fullRecord(), screenShareStream: undefined,
    });
  });
  const LIVE_CLEARED = {
    liveSub: undefined, liveSubEndpointId: undefined,
    liveHandleConnected: undefined, liveSubscribedAtMs: undefined,
    liveLastAudioMs: undefined, liveLastVideoMs: undefined,
    liveConnectedSinceMs: undefined,
    liveStaleCycles: 0, liveStats: undefined,
  };
  it('live-close wipes the live session and our receive state, keeps the peer report and the attempt', () => {
    expect(resetPeerRecord(fullRecord(), 'live-close')).toEqual({
      ...fullRecord(), ...LIVE_CLEARED, liveRx: undefined,
    });
  });
  it('live-fail wipes the live session and marks our receive state failed', () => {
    expect(resetPeerRecord(fullRecord(), 'live-fail')).toEqual({
      ...fullRecord(), ...LIVE_CLEARED, liveRx: 'failed',
    });
  });
  it('live-leave wipes everything live-close and media-leave-residue wipe', () => {
    expect(resetPeerRecord(fullRecord(), 'live-leave')).toEqual({
      ...fullRecord(), ...LIVE_CLEARED,
      liveRx: undefined, livePeerRx: undefined, mediaAttempt: undefined,
      mediaEnded: { webrtc: false, live: false },
      videoStream: undefined, pendingInits: undefined,
      qualityBucket: undefined, lastDisconnectTime: undefined,
      lastReconcileTime: undefined, signalsRttEwma: undefined,
      lastPongEchoT0: undefined, lastHeardMs: undefined,
      audioSilentSince: undefined, videoSilentSince: undefined,
      deadTrackEscalations: undefined,
    });
  });
  it.each(['media-leave-residue', 'live-leave'] as const)(
    '%s hands back a fresh mediaEnded object, not the input\'s', arm => {
      const input = fullRecord();
      const out = resetPeerRecord(input, arm);
      expect(out.mediaEnded).not.toBe(input.mediaEnded);
      expect(resetPeerRecord(fullRecord(), arm).mediaEnded).not.toBe(out.mediaEnded);
    });
  it('a new record starts with no live state', () => {
    const r = initialPeerRecord();
    expect(r.liveSub).toBeUndefined();
    expect(r.liveStaleCycles).toBe(0);
    expect(r.mediaEnded).toEqual({ webrtc: false, live: false });
    expect(initialPeerRecord().mediaEnded).not.toBe(r.mediaEnded);
  });
  it('does not mutate its input', () => {
    const input = fullRecord();
    resetPeerRecord(input, 'media-close-full');
    expect(input.videoStream).toBeDefined();
  });
  it('deadTrackEscalations survives the media close it triggers and dies only on leave', () => {
    const afterClose = resetPeerRecord(fullRecord(), 'media-close-full');
    expect(afterClose.deadTrackEscalations).toBe(16);
    expect(afterClose.refreshRequestsSent).toBeUndefined();
    const afterLeave = resetPeerRecord(afterClose, 'media-leave-residue');
    expect(afterLeave.deadTrackEscalations).toBeUndefined();
  });
  it('the tile pacing stamps survive a media close and die only on leave (spec decision 5)', () => {
    const afterClose = resetPeerRecord(fullRecord(), 'media-close-full');
    expect(afterClose.audioSilentSince).toBe(4_001);
    expect(afterClose.videoSilentSince).toBe(4_002);
    const afterStale = resetPeerRecord(afterClose, 'media-stale-residue');
    expect(afterStale.audioSilentSince).toBe(4_001);
    const afterLeave = resetPeerRecord(afterStale, 'media-leave-residue');
    expect(afterLeave.audioSilentSince).toBeUndefined();
    expect(afterLeave.videoSilentSince).toBeUndefined();
  });
});
