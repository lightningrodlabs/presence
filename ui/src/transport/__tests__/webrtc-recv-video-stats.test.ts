import { describe, it, expect } from 'vitest';
import { summarizeRecvVideo, nextRecvVideoStats } from '../webrtc-recv-video-stats';

const video = (o: Record<string, number>) => ({ type: 'inbound-rtp', kind: 'video', ...o });

describe('summarizeRecvVideo', () => {
  it('reads the video inbound-rtp report and ignores audio and outbound', () => {
    const s = summarizeRecvVideo([
      { type: 'inbound-rtp', kind: 'audio', bytesReceived: 999 },
      { type: 'outbound-rtp', kind: 'video', bytesSent: 5 } as any,
      video({ bytesReceived: 1000, packetsReceived: 90, packetsLost: 10, jitter: 0.0123, frameWidth: 1280, frameHeight: 720, framesPerSecond: 4.6 }),
    ]);
    expect(s).toEqual({
      bytesReceived: 1000, counters: { received: 90, lost: 10 },
      width: 1280, height: 720, fps: 5, jitterMs: 12.3,
    });
  });
  it('is null without a video inbound-rtp report', () => {
    expect(summarizeRecvVideo([{ type: 'inbound-rtp', kind: 'audio', bytesReceived: 1 }])).toBeNull();
  });
  it('reads mediaType when kind is absent, and leaves unknown frame fields null', () => {
    const s = summarizeRecvVideo([{ type: 'inbound-rtp', mediaType: 'video', bytesReceived: 3 }]);
    expect(s).toMatchObject({ width: null, height: null, fps: null, jitterMs: null });
  });
});

describe('nextRecvVideoStats', () => {
  const sample = (bytes: number, received: number, lost: number) => summarizeRecvVideo([
    video({ bytesReceived: bytes, packetsReceived: received, packetsLost: lost }),
  ])!;
  it('has no rate on the first sample, and the totals as its loss', () => {
    const s = nextRecvVideoStats(undefined, sample(1000, 90, 10), 1000);
    expect(s.kbps).toBeNull();
    expect(s.lossPercent).toBe(10);
  });
  it('rates and loss cover the window between two samples', () => {
    const a = nextRecvVideoStats(undefined, sample(0, 90, 10), 1000);
    const b = nextRecvVideoStats(a, sample(250_000, 190, 10), 3000);
    expect(b.kbps).toBe(1000);
    expect(b.lossPercent).toBe(0);
  });
  it('starts over when the counters went back (a new connection)', () => {
    const a = nextRecvVideoStats(undefined, sample(500_000, 900, 0), 1000);
    const b = nextRecvVideoStats(a, sample(1000, 9, 1), 3000);
    expect(b.kbps).toBeNull();
    expect(b.lossPercent).toBe(10);
  });
});
