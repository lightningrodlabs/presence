import { describe, it, expect } from 'vitest';
import {
  summarizeRtcStats,
  windowLossPercent,
  decideTrackRefresh,
  deadTrackRefreshBudget,
  decideRelayed,
  DEAD_TRACK_ESCALATION_BACKOFF_CAP,
  DEAD_TRACK_REFRESH_BUDGET,
  STALE_CYCLES_REFRESH_THRESHOLD,
} from '../track-health-policy';
import type {
  RtcStatsReportLike,
  TrackRefreshInputs,
} from '../track-health-policy';

// ---------------------------------------------------------------------------
// summarizeRtcStats
// ---------------------------------------------------------------------------

const audioInbound = (over: Partial<RtcStatsReportLike> = {}): RtcStatsReportLike => ({
  type: 'inbound-rtp',
  kind: 'audio',
  bytesReceived: 1000,
  jitter: 0.012,
  packetsReceived: 90,
  packetsLost: 10,
  ...over,
});

const videoInbound = (over: Partial<RtcStatsReportLike> = {}): RtcStatsReportLike => ({
  type: 'inbound-rtp',
  kind: 'video',
  bytesReceived: 50_000,
  jitter: 0.03,
  packetsReceived: 400,
  packetsLost: 100,
  ...over,
});

const audioOutbound = (over: Partial<RtcStatsReportLike> = {}): RtcStatsReportLike => ({
  type: 'outbound-rtp',
  kind: 'audio',
  bytesSent: 7000,
  ...over,
});

const videoOutbound = (over: Partial<RtcStatsReportLike> = {}): RtcStatsReportLike => ({
  type: 'outbound-rtp',
  kind: 'video',
  bytesSent: 90_000,
  ...over,
});

describe('summarizeRtcStats', () => {
  it('returns all-null / zero for an empty report set', () => {
    expect(summarizeRtcStats([])).toEqual({
      audioBytes: 0,
      videoBytes: 0,
      audioBytesSent: 0,
      videoBytesSent: 0,
      rttMs: null,
      jitterMs: null,
      lossPercent: null,
      lossCounters: null,
    });
  });

  it('prefers audio jitter/loss when both kinds have packets', () => {
    const s = summarizeRtcStats([audioInbound(), videoInbound()]);
    expect(s.audioBytes).toBe(1000);
    expect(s.videoBytes).toBe(50_000);
    // audio: 0.012s -> 12ms; 10 lost of 100 -> 10%
    expect(s.jitterMs).toBe(12);
    expect(s.lossPercent).toBe(10);
  });

  it('falls back to video jitter/loss when audio has no packets', () => {
    const s = summarizeRtcStats([
      audioInbound({ packetsReceived: 0, packetsLost: 0 }),
      videoInbound(),
    ]);
    // video: 0.03s -> 30ms; 100 lost of 500 -> 20%
    expect(s.jitterMs).toBe(30);
    expect(s.lossPercent).toBe(20);
  });

  it('accepts mediaType as the kind field (older browsers)', () => {
    const s = summarizeRtcStats([audioInbound({ kind: undefined, mediaType: 'audio' })]);
    expect(s.audioBytes).toBe(1000);
  });

  it('reads outbound-rtp bytesSent per kind (sender-side forensics)', () => {
    const s = summarizeRtcStats([audioOutbound(), videoOutbound()]);
    expect(s.audioBytesSent).toBe(7000);
    expect(s.videoBytesSent).toBe(90_000);
    // Outbound reports contribute nothing to the inbound-derived fields.
    expect(s.audioBytes).toBe(0);
    expect(s.videoBytes).toBe(0);
    expect(s.jitterMs).toBeNull();
    expect(s.lossPercent).toBeNull();
  });

  it('accepts mediaType in place of kind on outbound-rtp too', () => {
    const s = summarizeRtcStats([audioOutbound({ kind: undefined, mediaType: 'audio' })]);
    expect(s.audioBytesSent).toBe(7000);
  });

  it('prefers remote-inbound-rtp RTT over the candidate-pair fallback', () => {
    const s = summarizeRtcStats([
      { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.2 },
      { type: 'remote-inbound-rtp', roundTripTime: 0.05 },
    ]);
    expect(s.rttMs).toBe(50);
  });

  it('uses the candidate-pair RTT when remote-inbound-rtp is absent', () => {
    const s = summarizeRtcStats([
      { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.2 },
    ]);
    expect(s.rttMs).toBe(200);
  });

  it('ignores candidate pairs that have not succeeded', () => {
    const s = summarizeRtcStats([
      { type: 'candidate-pair', state: 'in-progress', currentRoundTripTime: 0.2 },
    ]);
    expect(s.rttMs).toBeNull();
  });

  it('a remote-inbound RTT of 0 is a measurement, not absence', () => {
    const s = summarizeRtcStats([
      { type: 'remote-inbound-rtp', roundTripTime: 0 },
      { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.2 },
    ]);
    // rttMs computes to 0, which is null-checked by `=== null`, not
    // truthiness — the candidate-pair fallback must NOT override it.
    expect(s.rttMs).toBe(0);
  });

  it('a jitter of 0 rounds to 0, not to null', () => {
    const s = summarizeRtcStats([audioInbound({ jitter: 0 })]);
    expect(s.jitterMs).toBe(0);
  });

  it('rounds jitter to 0.1ms and loss to 0.1%', () => {
    const s = summarizeRtcStats([
      audioInbound({ jitter: 0.01234, packetsReceived: 997, packetsLost: 3 }),
    ]);
    expect(s.jitterMs).toBe(12.3);
    expect(s.lossPercent).toBe(0.3);
  });
});

// ---------------------------------------------------------------------------
// decideTrackRefresh
// ---------------------------------------------------------------------------

const base: TrackRefreshInputs = {
  videoExpected: true,
  audioExpected: true,
  audioBytes: 2000,
  videoBytes: 60_000,
  lastBytes: { audio: 1000, video: 50_000 },
  staleCycles: { audio: 0, video: 0 },
  staleThresholdCycles: STALE_CYCLES_REFRESH_THRESHOLD,
  refreshRequestsSent: 0,
  refreshBudget: DEAD_TRACK_REFRESH_BUDGET,
  transportPhase: 'connected',
  iceDisconnected: false,
  peerCameraOn: undefined,
};

describe('decideTrackRefresh', () => {
  it('holds while the transport is reconnecting: counters held, not advanced', () => {
    expect(
      decideTrackRefresh({
        ...base,
        transportPhase: 'reconnecting',
        audioBytes: 1000,
        staleCycles: { audio: 1, video: 0 },
      })
    ).toEqual({
      action: 'none',
      nextStale: { audio: 1, video: 0 },
      reason: 'transport-recovering',
      resetRefreshBudget: false,
    });
  });

  it('never escalates while the transport is disconnected, even with a spent budget', () => {
    expect(
      decideTrackRefresh({
        ...base,
        transportPhase: 'disconnected',
        audioBytes: 1000,
        staleCycles: { audio: 2, video: 0 },
        refreshRequestsSent: DEAD_TRACK_REFRESH_BUDGET,
      }).action
    ).toBe('none');
  });

  it('holds while ICE is disconnected inside phase connected: counters held, not advanced', () => {
    expect(
      decideTrackRefresh({
        ...base,
        transportPhase: 'connected',
        iceDisconnected: true,
        audioBytes: 1000,
        staleCycles: { audio: 1, video: 0 },
      })
    ).toEqual({
      action: 'none',
      nextStale: { audio: 1, video: 0 },
      reason: 'transport-recovering',
      resetRefreshBudget: false,
    });
  });

  it('never escalates while ICE is disconnected, even with a spent budget', () => {
    expect(
      decideTrackRefresh({
        ...base,
        transportPhase: 'connected',
        iceDisconnected: true,
        audioBytes: 1000,
        staleCycles: { audio: 2, video: 0 },
        refreshRequestsSent: DEAD_TRACK_REFRESH_BUDGET,
      }).action
    ).toBe('none');
  });

  it('bytes advancing during recovery do not reset the budget', () => {
    const d = decideTrackRefresh({ ...base, transportPhase: 'reconnecting' });
    expect(d.action).toBe('none');
    expect(d.action === 'none' && d.resetRefreshBudget).toBe(false);
  });

  it('bytes advancing resets the counters and requests nothing', () => {
    expect(decideTrackRefresh(base)).toEqual({
      action: 'none',
      nextStale: { audio: 0, video: 0 },
      reason: 'flowing',
      resetRefreshBudget: true,
    });
  });

  it('frozen bytes increment the stale counter for that kind only', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 1000, // === lastBytes.audio
    });
    expect(d).toEqual({
      action: 'none',
      nextStale: { audio: 1, video: 0 },
      reason: 'flowing',
      resetRefreshBudget: false,
    });
  });

  it('requests a refresh once a counter reaches the threshold', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 1000,
      staleCycles: { audio: 1, video: 0 },
    });
    expect(d).toEqual({
      action: 'request-refresh',
      nextStale: { audio: 2, video: 0 },
      reason: 'stale-cycles-exceeded',
    });
  });

  it('a kind that is not expected does not advance its counter', () => {
    const d = decideTrackRefresh({
      ...base,
      videoExpected: false,
      videoBytes: 50_000, // frozen, but video is off
      audioBytes: 1000, // frozen
    });
    expect(d.nextStale).toEqual({ audio: 1, video: 0 });
  });

  it('a track that never started (bytes 0) is not a dead track', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 0,
      lastBytes: { audio: 0, video: 50_000 },
    });
    expect(d.nextStale.audio).toBe(0);
    expect(d.action).toBe('none');
  });

  it('a counter already over threshold still fires when its kind stopped being expected', () => {
    // Inherited from the inline code: the threshold check reads the
    // carried-over counters unconditionally.
    const d = decideTrackRefresh({
      ...base,
      videoExpected: false,
      staleCycles: { audio: 0, video: 2 },
    });
    expect(d.action).toBe('request-refresh');
  });

  it('a peer that said its camera is off does not advance the video counter', () => {
    const d = decideTrackRefresh({
      ...base,
      peerCameraOn: false,
      videoBytes: 50_000, // frozen: the keepalive canvas sends nothing
      staleCycles: { audio: 0, video: 1 },
    });
    expect(d).toEqual({
      action: 'none',
      nextStale: { audio: 0, video: 0 },
      reason: 'flowing',
      resetRefreshBudget: true,
    });
  });

  it('camera off clears a video counter already over threshold (no fire)', () => {
    const d = decideTrackRefresh({
      ...base,
      peerCameraOn: false,
      videoBytes: 50_000, // frozen
      staleCycles: { audio: 0, video: 2 },
      refreshRequestsSent: DEAD_TRACK_REFRESH_BUDGET,
    });
    expect(d.action).toBe('none');
    expect(d.nextStale.video).toBe(0);
  });

  it('camera off leaves the audio decision alone', () => {
    const d = decideTrackRefresh({
      ...base,
      peerCameraOn: false,
      audioBytes: 1000,
      staleCycles: { audio: 1, video: 0 },
    });
    expect(d.action).toBe('request-refresh');
  });

  it('cameraOn true or unknown keeps counting frozen video', () => {
    for (const peerCameraOn of [true, undefined]) {
      const d = decideTrackRefresh({
        ...base,
        peerCameraOn,
        videoBytes: 50_000,
        staleCycles: { audio: 0, video: 1 },
      });
      expect(d.action).toBe('request-refresh');
      expect(d.nextStale.video).toBe(2);
    }
  });

  it('does not mutate the caller-owned staleCycles object', () => {
    const staleCycles = { audio: 1, video: 0 };
    decideTrackRefresh({ ...base, audioBytes: 1000, staleCycles });
    expect(staleCycles).toEqual({ audio: 1, video: 0 });
  });

  it('escalates instead of requesting once the refresh budget is spent', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 1000,
      staleCycles: { audio: 1, video: 0 },
      refreshRequestsSent: DEAD_TRACK_REFRESH_BUDGET,
    });
    expect(d).toEqual({
      action: 'escalate',
      nextStale: { audio: 2, video: 0 },
      reason: 'refresh-budget-exhausted',
    });
  });

  it('still requests while the budget has room', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 1000,
      staleCycles: { audio: 1, video: 0 },
      refreshRequestsSent: DEAD_TRACK_REFRESH_BUDGET - 1,
    });
    expect(d.action).toBe('request-refresh');
  });

  it('a larger budget (prior escalations) delays escalation', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 1000,
      staleCycles: { audio: 1, video: 0 },
      refreshRequestsSent: DEAD_TRACK_REFRESH_BUDGET,
      refreshBudget: deadTrackRefreshBudget(1),
    });
    expect(d.action).toBe('request-refresh');
  });

  it('never-started kinds do not move counters or escalate (Review Focus 1)', () => {
    const d = decideTrackRefresh({
      ...base,
      audioBytes: 0,
      videoBytes: 0,
      lastBytes: { audio: 0, video: 0 },
      refreshRequestsSent: 99,
      refreshBudget: 1,
    });
    expect(d).toEqual({
      action: 'none',
      nextStale: { audio: 0, video: 0 },
      reason: 'flowing',
      resetRefreshBudget: true,
    });
  });

  it('a partially frozen link does not reset the budget', () => {
    const d = decideTrackRefresh({
      ...base,
      videoBytes: 50_000, // frozen
      staleCycles: { audio: 0, video: 0 },
    });
    expect(d).toEqual({
      action: 'none',
      nextStale: { audio: 0, video: 1 },
      reason: 'flowing',
      resetRefreshBudget: false,
    });
  });
});

describe('deadTrackRefreshBudget', () => {
  it.each([
    [-1, 3],
    [0, 3],
    [1, 6],
    [2, 12],
    [3, 24],
    [4, 24],
    [10, 24],
  ])('prior escalations %i → budget %i', (prior, budget) => {
    expect(deadTrackRefreshBudget(prior)).toBe(budget);
  });

  it('is derived from the two named constants', () => {
    expect(deadTrackRefreshBudget(0)).toBe(DEAD_TRACK_REFRESH_BUDGET);
    expect(deadTrackRefreshBudget(DEAD_TRACK_ESCALATION_BACKOFF_CAP + 5)).toBe(
      DEAD_TRACK_REFRESH_BUDGET << DEAD_TRACK_ESCALATION_BACKOFF_CAP
    );
  });
});

describe('loss between two polls (2026-11-23)', () => {
  it('summarizeRtcStats reports the counters behind its loss figure, audio preferred', () => {
    const s = summarizeRtcStats([
      { type: 'inbound-rtp', kind: 'audio', packetsReceived: 990, packetsLost: 10 },
      { type: 'inbound-rtp', kind: 'video', packetsReceived: 5000, packetsLost: 500 },
    ]);
    expect(s.lossCounters).toEqual({ received: 990, lost: 10 });
  });

  it('the first poll has only the totals since the connection began', () => {
    expect(windowLossPercent(undefined, { received: 990, lost: 10 })).toBe(1);
  });

  it('later polls measure only what happened since the previous poll', () => {
    // A call with 1% loss overall, and a burst of 20% in the last window.
    const prev = { received: 99_000, lost: 1000 };
    expect(windowLossPercent(prev, { received: 99_080, lost: 1020 })).toBe(20);
    // And a clean window after an early burst reads clean.
    expect(windowLossPercent(prev, { received: 99_100, lost: 1000 })).toBe(0);
  });

  it('a window with no packets (a muted peer) has no loss figure', () => {
    const c = { received: 500, lost: 5 };
    expect(windowLossPercent(c, c)).toBeNull();
    expect(windowLossPercent(undefined, { received: 0, lost: 0 })).toBeNull();
  });

  it('counters that went back belong to a new connection: start again from its totals', () => {
    expect(windowLossPercent({ received: 5000, lost: 50 }, { received: 90, lost: 10 })).toBe(10);
  });

  it('a lost count that went down (late duplicates) is no loss, not negative loss', () => {
    expect(windowLossPercent({ received: 1000, lost: 10 }, { received: 1100, lost: 8 })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// decideRelayed
// ---------------------------------------------------------------------------

describe('decideRelayed', () => {
  const cand = (id: string, candidateType: string) => ({
    id,
    type: 'local-candidate',
    candidateType,
  });
  const remoteCand = (id: string, candidateType: string) => ({
    id,
    type: 'remote-candidate',
    candidateType,
  });
  const pair = (id: string, local: string, remote: string, over = {}) => ({
    id,
    type: 'candidate-pair',
    localCandidateId: local,
    remoteCandidateId: remote,
    state: 'succeeded',
    ...over,
  });

  it('reads the transport selected pair even when its state is in-progress (Chromium consent check)', () => {
    const reports = [
      cand('L1', 'relay'),
      remoteCand('R1', 'srflx'),
      pair('P1', 'L1', 'R1', { state: 'in-progress' }),
      { id: 'T', type: 'transport', selectedCandidatePairId: 'P1' },
    ];
    expect(decideRelayed(reports)).toEqual({
      relayed: true,
      local: 'relay',
      remote: 'srflx',
      forced: true,
      basis: 'transport-selected',
    });
  });

  it('a relay candidate on the remote side counts as relayed', () => {
    const reports = [
      cand('L1', 'srflx'),
      remoteCand('R1', 'relay'),
      pair('P1', 'L1', 'R1'),
      { id: 'T', type: 'transport', selectedCandidatePairId: 'P1' },
    ];
    expect(decideRelayed(reports).relayed).toBe(true);
  });

  it('direct pair is not relayed, even when other pairs use a relay candidate', () => {
    const reports = [
      cand('L1', 'srflx'),
      cand('L2', 'relay'),
      remoteCand('R1', 'srflx'),
      pair('P1', 'L1', 'R1'),
      pair('P2', 'L2', 'R1', { state: 'failed' }),
      { id: 'T', type: 'transport', selectedCandidatePairId: 'P1' },
    ];
    expect(decideRelayed(reports)).toEqual({
      relayed: false,
      local: 'srflx',
      remote: 'srflx',
      forced: false,
      basis: 'transport-selected',
    });
  });

  it('falls back to the nominated succeeded pair without a transport report', () => {
    const reports = [
      cand('L1', 'relay'),
      remoteCand('R1', 'host'),
      pair('P1', 'L1', 'R1', { nominated: true }),
    ];
    expect(decideRelayed(reports)).toEqual({
      relayed: true,
      local: 'relay',
      remote: 'host',
      forced: true,
      basis: 'nominated',
    });
  });

  it('forced: a relayed pair is not forced when we also gathered host or srflx candidates', () => {
    const reports = [
      cand('L0', 'host'),
      cand('L1', 'relay'),
      remoteCand('R1', 'srflx'),
      pair('P1', 'L1', 'R1'),
      { id: 'T', type: 'transport', selectedCandidatePairId: 'P1' },
    ];
    expect(decideRelayed(reports)).toMatchObject({ relayed: true, local: 'relay', forced: false });
  });

  it('unknown when no pair is selected (keep the previous answer)', () => {
    const reports = [
      cand('L1', 'relay'),
      remoteCand('R1', 'host'),
      pair('P1', 'L1', 'R1', { state: 'in-progress' }),
    ];
    expect(decideRelayed(reports)).toEqual({
      relayed: null,
      basis: 'no-selected-pair',
    });
  });
});
