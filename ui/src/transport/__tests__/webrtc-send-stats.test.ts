import { describe, expect, it } from 'vitest';
import {
  combineOwnWebrtcSend,
  nextWebrtcSendStats,
  summarizeWebrtcSend,
  type WebrtcSendStats,
} from '../webrtc-send-stats';

describe('summarizeWebrtcSend', () => {
  it('sums outbound bytes over both kinds and reads the video encoder', () => {
    const s = summarizeWebrtcSend([
      { type: 'outbound-rtp', kind: 'audio', bytesSent: 1000 },
      {
        type: 'outbound-rtp',
        kind: 'video',
        bytesSent: 50_000,
        frameWidth: 1280,
        frameHeight: 720,
        framesPerSecond: 29.7,
        qualityLimitationReason: 'cpu',
      },
      { type: 'inbound-rtp', kind: 'audio', bytesSent: 999_999 },
    ]);
    expect(s.bytesSent).toBe(51_000);
    expect(s.video).toEqual({ width: 1280, height: 720, fps: 30 });
    expect(s.limitation).toBe('cpu');
  });

  it('a video sender with no frames yet, or no video sender, reports no video', () => {
    expect(summarizeWebrtcSend([{ type: 'outbound-rtp', kind: 'video', bytesSent: 0 }]).video).toBeNull();
    expect(summarizeWebrtcSend([{ type: 'outbound-rtp', kind: 'audio', bytesSent: 5 }]).video).toBeNull();
  });

  it('only cpu and bandwidth count as a limitation', () => {
    const lim = (r: string) =>
      summarizeWebrtcSend([{ type: 'outbound-rtp', kind: 'video', qualityLimitationReason: r }]).limitation;
    expect(lim('bandwidth')).toBe('bandwidth');
    expect(lim('none')).toBeNull();
    expect(lim('other')).toBeNull();
  });

  it('how our media reaches them comes from remote-inbound-rtp, audio preferred, fractionLost as a percent', () => {
    const s = summarizeWebrtcSend([
      { type: 'remote-inbound-rtp', kind: 'video', fractionLost: 0.5, jitter: 0.09 },
      { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0.0234, jitter: 0.0123 },
    ]);
    expect(s.remoteLossPercent).toBe(2.3);
    expect(s.remoteJitterMs).toBe(12.3);
    const videoOnly = summarizeWebrtcSend([
      { type: 'remote-inbound-rtp', kind: 'video', fractionLost: 0.5, jitter: 0.09 },
    ]);
    expect(videoOnly.remoteLossPercent).toBe(50);
    expect(videoOnly.remoteJitterMs).toBe(90);
  });

  it('with no remote report, those stay unknown', () => {
    const s = summarizeWebrtcSend([]);
    expect(s).toEqual({ bytesSent: 0, video: null, limitation: null, remoteLossPercent: null, remoteJitterMs: null });
  });
});

describe('nextWebrtcSendStats', () => {
  const sample = (bytesSent: number) => ({
    bytesSent,
    video: null,
    limitation: null,
    remoteLossPercent: null,
    remoteJitterMs: null,
  });

  it('the first poll has no rate', () => {
    expect(nextWebrtcSendStats(undefined, sample(1000), 0).kbps).toBeNull();
  });

  it('the rate is the byte delta over the poll gap, in kbps', () => {
    const first = nextWebrtcSendStats(undefined, sample(0), 0);
    // 250_000 bytes in 2000 ms = 1000 kbps.
    expect(nextWebrtcSendStats(first, sample(250_000), 2000).kbps).toBe(1000);
  });

  it('a counter that went back (a new connection) or no time passing gives no rate', () => {
    const first = nextWebrtcSendStats(undefined, sample(10_000), 0);
    expect(nextWebrtcSendStats(first, sample(5), 2000).kbps).toBeNull();
    expect(nextWebrtcSendStats(first, sample(20_000), 0).kbps).toBeNull();
  });
});

describe('combineOwnWebrtcSend', () => {
  const stats = (kbps: number | null, limitation: 'cpu' | 'bandwidth' | null, video = true): WebrtcSendStats => ({
    bytesSent: 0,
    atMs: 0,
    kbps,
    video: video ? { width: 640, height: 360, fps: 30 } : null,
    limitation,
    remoteLossPercent: null,
    remoteJitterMs: null,
  });

  it('nothing to report with no peer that has a rate yet', () => {
    expect(combineOwnWebrtcSend([])).toBeNull();
    expect(combineOwnWebrtcSend([stats(null, null)])).toBeNull();
  });

  it('sums the upload over the peers and counts them', () => {
    expect(combineOwnWebrtcSend([stats(500, null), stats(700, null), stats(null, null)])).toEqual({
      kbps: 1200,
      peers: 2,
      limitation: null,
    });
  });

  it('a cpu limit on any connection is ours', () => {
    expect(combineOwnWebrtcSend([stats(500, null), stats(500, 'cpu')])!.limitation).toBe('cpu');
  });

  it('bandwidth is ours only when every video sender reports it', () => {
    expect(combineOwnWebrtcSend([stats(500, 'bandwidth'), stats(500, null)])!.limitation).toBeNull();
    expect(combineOwnWebrtcSend([stats(500, 'bandwidth'), stats(500, 'bandwidth'), stats(50, null, false)])!.limitation)
      .toBe('bandwidth');
  });
});
