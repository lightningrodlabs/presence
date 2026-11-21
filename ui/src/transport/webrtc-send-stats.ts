/**
 * What we send over WebRTC, for display (2026-11-21): per person on their
 * tile's ↑ SND row, and summed on our own tile. Read from the same
 * per-peer `getStats()` poll as the receive stats
 * (`TrackHealthMonitor.checkTrackHealth`, `ui/src/track-health.ts`).
 *
 * Pure. Display only: nothing here is a liveness predicate or feeds a
 * decision.
 */

/** The subset of an RTCStats report read here; every field optional. */
export type SendStatsReportLike = {
  type?: string;
  kind?: string;
  mediaType?: string;
  /** outbound-rtp */
  bytesSent?: number;
  frameWidth?: number;
  frameHeight?: number;
  framesPerSecond?: number;
  qualityLimitationReason?: string;
  /** remote-inbound-rtp: 0..1 over the last RTCP report interval. */
  fractionLost?: number;
  /** remote-inbound-rtp: seconds. */
  jitter?: number;
};

/** A limit the encoder reports on our video. `other` and `none` are not shown. */
export type SendLimitation = 'cpu' | 'bandwidth';

export type WebrtcSendSample = {
  /** outbound-rtp bytesSent, audio plus video. */
  bytesSent: number;
  /** What our video encoder sends this person; null before the first frame. */
  video: { width: number; height: number; fps: number | null } | null;
  limitation: SendLimitation | null;
  /** How our media reaches them, from their receiver reports
   *  (remote-inbound-rtp): audio preferred, as on the receive side. */
  remoteLossPercent: number | null;
  remoteJitterMs: number | null;
};

export type WebrtcSendStats = WebrtcSendSample & {
  /** When this sample was taken (the store's clock). */
  atMs: number;
  /** Upload to this person since the previous sample; null on the first
   *  sample or after the counter went back. */
  kbps: number | null;
};

export type OwnWebrtcSend = {
  /** Our total WebRTC upload: one copy per person in a mesh. */
  kbps: number;
  peers: number;
  limitation: SendLimitation | null;
};

const kindOf = (r: SendStatsReportLike) => r.kind || r.mediaType;

export function summarizeWebrtcSend(reports: SendStatsReportLike[]): WebrtcSendSample {
  let bytesSent = 0;
  let video: WebrtcSendSample['video'] = null;
  let limitation: SendLimitation | null = null;
  const remote: Partial<Record<'audio' | 'video', SendStatsReportLike>> = {};
  for (const r of reports) {
    if (r.type === 'outbound-rtp') {
      bytesSent += r.bytesSent || 0;
      if (kindOf(r) === 'video') {
        if (r.frameWidth && r.frameHeight) {
          video = {
            width: r.frameWidth,
            height: r.frameHeight,
            fps: typeof r.framesPerSecond === 'number' ? Math.round(r.framesPerSecond) : null,
          };
        }
        if (r.qualityLimitationReason === 'cpu' || r.qualityLimitationReason === 'bandwidth') {
          limitation = r.qualityLimitationReason;
        }
      }
    } else if (r.type === 'remote-inbound-rtp') {
      const k = kindOf(r);
      if (k === 'audio' || k === 'video') remote[k] = r;
    }
  }
  const rr = remote.audio ?? remote.video;
  return {
    bytesSent,
    video,
    limitation,
    remoteLossPercent:
      typeof rr?.fractionLost === 'number' ? Math.round(rr.fractionLost * 1000) / 10 : null,
    remoteJitterMs: typeof rr?.jitter === 'number' ? Math.round(rr.jitter * 10_000) / 10 : null,
  };
}

export function nextWebrtcSendStats(
  prev: WebrtcSendStats | undefined,
  sample: WebrtcSendSample,
  atMs: number,
): WebrtcSendStats {
  const kbps =
    prev && sample.bytesSent >= prev.bytesSent && atMs > prev.atMs
      ? Math.round(((sample.bytesSent - prev.bytesSent) * 8) / (atMs - prev.atMs))
      : null;
  return { ...sample, atMs, kbps };
}

/**
 * Our own line. A cpu limit on any connection is ours (the machine).
 * Bandwidth is per link, so it counts as ours only when every video
 * sender reports it: then our uplink is the bottleneck.
 */
export function combineOwnWebrtcSend(list: readonly WebrtcSendStats[]): OwnWebrtcSend | null {
  const rated = list.filter(s => s.kbps !== null);
  if (rated.length === 0) return null;
  const videoSenders = rated.filter(s => s.video !== null);
  const limitation: SendLimitation | null = rated.some(s => s.limitation === 'cpu')
    ? 'cpu'
    : videoSenders.length > 0 && videoSenders.every(s => s.limitation === 'bandwidth')
      ? 'bandwidth'
      : null;
  return {
    kbps: rated.reduce((sum, s) => sum + (s.kbps ?? 0), 0),
    peers: rated.length,
    limitation,
  };
}
