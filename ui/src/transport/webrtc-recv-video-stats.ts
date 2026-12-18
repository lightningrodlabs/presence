/**
 * What a WebRTC screen link delivers to us, for display (2026-12-17): the
 * "webrtc ↓ screen" row of a share frame's stats panel. Read from a
 * `getStats()` poll of the incoming screen link
 * (`ScreenShareLinks.pollIncomingStats`, `ui/src/screen-share-links.ts`).
 *
 * Pure. Display only: nothing here is a liveness predicate or feeds a
 * decision.
 */
import { windowLossPercent } from './track-health-policy';
import type { LossCounters } from './track-health-policy';

/** The subset of an RTCStats report read here; every field optional. */
export type RecvVideoReportLike = {
  type?: string;
  kind?: string;
  mediaType?: string;
  bytesReceived?: number;
  packetsReceived?: number;
  packetsLost?: number;
  /** seconds */
  jitter?: number;
  frameWidth?: number;
  frameHeight?: number;
  framesPerSecond?: number;
};

export type RecvVideoSample = {
  bytesReceived: number;
  counters: LossCounters;
  width: number | null;
  height: number | null;
  fps: number | null;
  jitterMs: number | null;
};

export type RecvVideoStats = RecvVideoSample & {
  /** When this sample was taken (the store's clock). */
  atMs: number;
  /** Since the previous sample; null on the first sample or after the
   *  counters went back (a new connection). */
  kbps: number | null;
  /** Loss between the two samples (`windowLossPercent`). */
  lossPercent: number | null;
};

/** The video inbound-rtp report, or null when the link has none yet. */
export function summarizeRecvVideo(reports: RecvVideoReportLike[]): RecvVideoSample | null {
  const r = reports.find(
    x => x.type === 'inbound-rtp' && (x.kind || x.mediaType) === 'video',
  );
  if (!r) return null;
  return {
    bytesReceived: r.bytesReceived || 0,
    counters: { received: r.packetsReceived || 0, lost: r.packetsLost || 0 },
    width: r.frameWidth || null,
    height: r.frameHeight || null,
    fps: typeof r.framesPerSecond === 'number' ? Math.round(r.framesPerSecond) : null,
    jitterMs: typeof r.jitter === 'number' ? Math.round(r.jitter * 10_000) / 10 : null,
  };
}

export function nextRecvVideoStats(
  prev: RecvVideoStats | undefined,
  sample: RecvVideoSample,
  atMs: number,
): RecvVideoStats {
  const continued = prev !== undefined && sample.bytesReceived >= prev.bytesReceived && atMs > prev.atMs;
  return {
    ...sample,
    atMs,
    kbps: continued ? Math.round(((sample.bytesReceived - prev!.bytesReceived) * 8) / (atMs - prev!.atMs)) : null,
    lossPercent: windowLossPercent(continued ? prev!.counters : undefined, sample.counters),
  };
}
