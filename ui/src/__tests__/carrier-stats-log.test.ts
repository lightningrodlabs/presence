import { describe, expect, it, vi } from 'vitest';
import {
  CARRIER_STATS_LOG_INTERVAL_MS,
  CarrierStatsLog,
  carrierStatsLogIntervalMs,
  formatPeerStats,
  formatSeatStats,
  type PeerStatsRecord,
  type SeatStatsRecord,
} from '../carrier-stats-log';
import { SignalsTraffic } from '../signals-traffic';
import { DIAGNOSTIC_WINDOW_MS } from '../logging';
import { DIAGNOSTIC_PAYLOAD_BUDGET_CHARS } from '../diagnostic-snapshot-policy';

const base: PeerStatsRecord = {
  carrier: 'signals',
  rttMs: 194,
  rttAtLeast: false,
  jitterMs: 31,
  lossPercent: 0.5,
  audioRx: null,
  audioTx: null,
  videoRx: null,
  videoTx: null,
  rtc: null,
  live: null,
  bytes: { txBytes: 1000, rxBytes: 2000 },
};

const signalsFull: PeerStatsRecord = {
  ...base,
  audioRx: {
    ep: 5, framesPrimary: 4980, framesRecovered: 12, framesMissing: 8, framesReordered: 30, framesStale: 3,
    lostMissingMs: 160, lostLateMs: 0, lostBurstMs: 60, silenceMs: 340,
    lateMaxMs: 420, bufMaxMs: 140, holdMaxMs: 90, late: { p50: 30, p90: 110, p99: 380 }, gaps: 2,
  },
  audioTx: { ep: 77, framesSent: 5000, framesHeld: 36, queueMaxMs: 1700 },
  videoRx: { fps: 5.8, kbps: 210, transitMs: 230, lateClips: 14, bufferDepth: 2 },
  videoTx: { unackedBytes: 12_000, windowBytes: 64_000, acking: true, allowedBps: 812_345, ceilingBps: 900_000, phase: 'search' },
};

describe('formatPeerStats', () => {
  it('a signals peer: the link, then each direction of audio and video, then the bytes', () => {
    expect(formatPeerStats(signalsFull)).toBe(
      'carrier=signals rtt=194 jit=31 miss=0.5' +
      ' | arx ep=5 prim=4980 red=12 missing=8 reord=30 stale=3 lostMs=missing:160,late:0,burst:60 silenceMs=340 lateMax=420 late=30/110/380 bufMax=140 holdMax=90 gaps=2' +
      ' | atx ep=77 sent=5000 held=36 queueMax=1700' +
      ' | vrx fps=5.8 kbps=210 transit=230 late=14 buf=2' +
      ' | vtx unacked=12000/64000 allow=812345 ceil=900000 ph=search' +
      ' | bytes tx=1000 rx=2000',
    );
  });

  it('a round trip that is an unanswered ping\'s age is marked +', () => {
    expect(formatPeerStats({ ...base, rttMs: 4200, rttAtLeast: true })).toContain('rtt=4200+ ');
  });

  it('sections with nothing to say are left out, and unknowns read -', () => {
    expect(formatPeerStats({ ...base, rttMs: null, jitterMs: null, lossPercent: null })).toBe(
      'carrier=signals rtt=- jit=- miss=- | bytes tx=1000 rx=2000',
    );
  });

  it('a video target that has not acknowledged yet says so', () => {
    expect(
      formatPeerStats({ ...base, videoTx: { unackedBytes: 9000, windowBytes: 4000, acking: false, allowedBps: 96_000, ceilingBps: null, phase: 'search' } }),
    ).toContain('| vtx unacked=9000/4000 allow=96000 ceil=- ph=search noack');
  });

  // The window is a product of a rate and a time, so it is no whole
  // number. Printed raw it read `552000.0000000001` and took the record
  // past the size the budget test below counts on.
  it('the window is printed as whole bytes', () => {
    expect(
      formatPeerStats({ ...base, videoTx: { unackedBytes: 9000, windowBytes: 551_999.9999999999, acking: true, allowedBps: 1_920_000.4, ceilingBps: 1_800_000.6, phase: 'search' } }),
    ).toContain('| vtx unacked=9000/552000 allow=1920000 ceil=1800001 ph=search');
  });

  it('a WebRTC peer: loss, not miss, and what we send them', () => {
    expect(
      formatPeerStats({
        ...base,
        carrier: 'webrtc',
        rttMs: 45,
        jitterMs: 3,
        lossPercent: 0.2,
        rtc: {
          kbps: 1000,
          video: { width: 640, height: 360, fps: 30 },
          limitation: 'cpu',
          remoteLossPercent: 1,
          remoteJitterMs: 4,
          received: { received: 50_000, lost: 120 },
        },
      }),
    ).toBe(
      'carrier=webrtc rtt=45 jit=3 loss=0.2 | rtc kbps=1000 vid=640x360@30 rloss=1 rjit=4 lim=cpu rxpk=50000/120 | bytes tx=1000 rx=2000',
    );
  });

  it('a WebRTC peer with audio only and no rate yet', () => {
    expect(
      formatPeerStats({
        ...base,
        carrier: 'webrtc',
        rtc: { kbps: null, video: null, limitation: null, remoteLossPercent: null, remoteJitterMs: null, received: null },
      }),
    ).toContain('| rtc kbps=- rloss=- rjit=- |');
  });
});

const liveRecord: PeerStatsRecord = {
  ...base,
  carrier: 'live',
  rttMs: null,
  jitterMs: null,
  lossPercent: null,
  live: {
    path: 'direct', rendition: '720p', decoder: 'openh264', fps: 29.8, delayMs: 120,
    videoFrames: 300, videoDropped: 2, videoFailed: 0, audioBlocks: 1000, audioDropped: 1, peerRx: 'connected',
  },
};

// Widest realistic values: 9-digit counters, long names, every field present.
const liveWorstCase: PeerStatsRecord = {
  ...liveRecord,
  live: {
    path: 'unknown', rendition: '1080p-high-bitrate', decoder: 'openh264-software', fps: 59.9, delayMs: 99999,
    videoFrames: 999_999_999, videoDropped: 999_999_999, videoFailed: 999_999_999,
    audioBlocks: 999_999_999, audioDropped: 999_999_999, peerRx: 'connecting',
  },
};

describe('the live part of a peer record', () => {
  it('the worst-case live record is longer than the one the budget test used before', () => {
    expect(formatPeerStats(liveWorstCase).length).toBeGreaterThan(formatPeerStats(liveRecord).length + 40);
  });

  it('prints the live part and neither miss= nor loss=', () => {
    expect(formatPeerStats(liveRecord)).toBe(
      'carrier=live rtt=- jit=-' +
      ' | live path=direct rend=720p dec=openh264 fps=29.8 delay=120 vf=300/2/0 ab=1000/1 prx=connected' +
      ' | bytes tx=1000 rx=2000',
    );
    expect(formatPeerStats(liveRecord)).not.toMatch(/miss=|loss=/);
  });

  it('unknowns read -', () => {
    const r = formatPeerStats({
      ...liveRecord,
      live: { ...liveRecord.live!, path: 'unknown', rendition: null, decoder: null, fps: null, delayMs: null, peerRx: null },
    });
    expect(r).toContain('| live path=unknown rend=- dec=- fps=- delay=- vf=300/2/0 ab=1000/1 prx=-');
  });

  it('final review I5: with no stats yet, vf and ab read -, not zeros', () => {
    const r = formatPeerStats({
      ...liveRecord,
      live: {
        ...liveRecord.live!, path: 'unknown', rendition: null, decoder: null, fps: null, delayMs: null,
        videoFrames: null, videoDropped: null, videoFailed: null, audioBlocks: null, audioDropped: null,
      },
    });
    expect(r).toContain('| live path=unknown rend=- dec=- fps=- delay=- vf=- ab=- prx=connected');
  });

  it('a record whose carrier is not live prints no live part, even with a live field set', () => {
    expect(formatPeerStats({ ...base, live: null })).not.toContain('live');
  });

  it('every other carrier keeps its loss label', () => {
    expect(formatPeerStats({ ...base, carrier: 'none' })).toContain('miss=0.5');
    expect(formatPeerStats({ ...base, carrier: 'webrtc' })).toContain('loss=0.5');
  });

  it('the seat\'s live part', () => {
    const seat = { traffic: new SignalsTraffic().totals(), cadence: 'full', framesPaused: 0, video: null, loopLag: null, voiceSend: null, rtc: null, net: null };
    expect(
      formatSeatStats({ ...seat, live: { enc: 'openh264', srcFps: 30, videoPushed: 900, audioPushed: 3000, pushErrors: 1, skipped: 4 } }),
    ).toContain(' | live enc=openh264 src=30 vp=900 ap=3000 err=1 skip=4');
    expect(
      formatSeatStats({ ...seat, live: { enc: null, srcFps: null, videoPushed: 0, audioPushed: 0, pushErrors: 0, skipped: 0 } }),
    ).toContain(' | live enc=- src=- vp=0 ap=0 err=0 skip=0');
    expect(formatSeatStats({ ...seat, live: null })).not.toContain('live');
  });
});

describe('the conductor\'s connections in the seat record (network-stats.ts)', () => {
  it('its connections, how many are direct, its own relay host', () => {
    const t = new SignalsTraffic();
    expect(
      formatSeatStats({
        traffic: t.totals(), cadence: 'full', framesPaused: 0, video: null, loopLag: null, voiceSend: null, rtc: null,
        net: { connections: 3, direct: 2, homeRelay: 'relay-a.example', ageMs: 900 }, live: null,
      }),
    ).toMatch(/ \| net conns=3 direct=2 home=relay-a\.example age=900$/);
  });
});

describe('formatSeatStats', () => {
  const traffic = () => {
    const t = new SignalsTraffic();
    t.recordSent('voice', 100, ['a', 'b']);
    t.recordSent('pong', 4000, ['a']);
    t.recordReceived('video', 70_000, 'a');
    return t.totals();
  };
  const seat: SeatStatsRecord = {
    traffic: traffic(),
    cadence: 'full',
    framesPaused: 0,
    video: null,
    loopLag: null,
    voiceSend: null,
    rtc: null,
    live: null,
    net: null,
  };

  it('what went on and came off the signals carrier by kind, and the cadence', () => {
    expect(formatSeatStats(seat)).toBe(
      'tx voice=1/200 pong=1/4000 | rx video=1/70000 | cadence=full paused=0',
    );
  });

  it('with the camera sending: the rate policy\'s state and what it did', () => {
    expect(
      formatSeatStats({
        ...seat,
        cadence: 'voice-only',
        framesPaused: 12,
        video: {
          mode: 'auto', fps: 6, side: 192, capacityBps: 264_000, perSendMs: 3,
          encodedClipsPerSec: 5.9, maxGapMs: 36, clipsSent: 120, dropped: 2, heldBack: 5, paced: 7,
        },
      }),
    ).toBe(
      'tx voice=1/200 pong=1/4000 | rx video=1/70000 | cadence=voice-only paused=12' +
      ' | vid mode=auto fps=6 side=192 capBps=264000 perSendMs=3 enc=5.9 maxGap=36 sent=120 dropped=2 held=5 paced=7',
    );
  });

  it('the page and the sender: timer lag, and the spread of our voice sends', () => {
    expect(
      formatSeatStats({
        ...seat,
        loopLag: { p50: 1, p90: 12, p99: 140, max: 310 },
        voiceSend: { gap: { p50: 60, p90: 62, p99: 180 }, await: { p50: 2, p90: 3, p99: 40 } },
      }),
    ).toBe(
      'tx voice=1/200 pong=1/4000 | rx video=1/70000 | cadence=full paused=0' +
      ' | lag=1/12/140/310 | vsend gap=60/62/180 await=2/3/40',
    );
  });

  it('a send window with one send has no gap yet', () => {
    expect(formatSeatStats({ ...seat, voiceSend: { gap: null, await: null } })).toContain('vsend gap=- await=-');
  });

  it('with WebRTC peers: our total upload to them', () => {
    expect(formatSeatStats({ ...seat, rtc: { kbps: 1500, peers: 2, limitation: 'cpu' } })).toMatch(
      / \| rtc kbps=1500 peers=2 lim=cpu$/,
    );
  });
});

describe('CarrierStatsLog', () => {
  function make(peers: string[]) {
    let now = 1_000_000;
    const events: Array<{ agent: string; event: string; detail?: string; timestamp: number }> = [];
    const peerRecord = vi.fn((_peer: string) => base);
    const log = new CarrierStatsLog({
      now: () => now,
      myPubKeyB64: () => 'me',
      peers: () => peers,
      peerRecord,
      seatRecord: () => ({ traffic: new SignalsTraffic().totals(), cadence: 'full', framesPaused: 0, video: null, loopLag: null, voiceSend: null, rtc: null, live: null, net: null }),
      logger: { logAgentEvent: e => { events.push(e); } },
    });
    return { log, events, peerRecord, advance: (ms: number) => { now += ms; } };
  }

  it('logs one CarrierStats event per peer and one SignalsTraffic event for the seat, each interval', () => {
    const { log, events, advance } = make(['a', 'b']);
    log.tick(); // the first tick only starts the first window
    expect(events).toHaveLength(0);
    advance(CARRIER_STATS_LOG_INTERVAL_MS);
    log.tick();
    expect(events.map(e => `${e.event}:${e.agent}`)).toEqual([
      'CarrierStats:a',
      'CarrierStats:b',
      'SignalsTraffic:me',
    ]);
    expect(events[0].detail).toBe(formatPeerStats(base));
    expect(events[0].timestamp).toBe(1_000_000 + CARRIER_STATS_LOG_INTERVAL_MS);
  });

  it('ticks inside an interval log nothing and read nothing: the window peaks are taken once', () => {
    const { log, events, peerRecord, advance } = make(['a']);
    log.tick();
    advance(CARRIER_STATS_LOG_INTERVAL_MS - 1);
    log.tick();
    expect(events).toHaveLength(0);
    expect(peerRecord).not.toHaveBeenCalled();
    advance(1);
    log.tick();
    expect(events).toHaveLength(2);
    advance(2000);
    log.tick();
    expect(events).toHaveLength(2);
  });

  it('tells the owner once per pass, after the seat record', () => {
    const order: string[] = [];
    let now = 1_000_000;
    const log = new CarrierStatsLog({
      now: () => now,
      myPubKeyB64: () => 'me',
      peers: () => ['a', 'b'],
      peerRecord: () => { order.push('peer'); return base; },
      seatRecord: () => { order.push('seat'); return { traffic: new SignalsTraffic().totals(), cadence: 'full', framesPaused: 0, video: null, loopLag: null, voiceSend: null, rtc: null, live: null, net: null }; },
      passEnded: () => order.push('end'),
      logger: { logAgentEvent: () => {} },
    });
    log.tick();
    now += CARRIER_STATS_LOG_INTERVAL_MS;
    log.tick();
    expect(order).toEqual(['peer', 'peer', 'seat', 'end']);
  });

  it('with nobody else in the room the seat record still goes out', () => {
    const { log, events, advance } = make([]);
    log.tick();
    advance(CARRIER_STATS_LOG_INTERVAL_MS);
    log.tick();
    expect(events.map(e => e.event)).toEqual(['SignalsTraffic']);
  });

  it('the interval grows with the room, so every room size stays inside the diagnostic budget', () => {
    expect(carrierStatsLogIntervalMs(1)).toBe(CARRIER_STATS_LOG_INTERVAL_MS);
    expect(carrierStatsLogIntervalMs(4)).toBe(CARRIER_STATS_LOG_INTERVAL_MS);
    expect(carrierStatsLogIntervalMs(5)).toBe(2 * CARRIER_STATS_LOG_INTERVAL_MS);
    expect(carrierStatsLogIntervalMs(0)).toBe(CARRIER_STATS_LOG_INTERVAL_MS);
    // One full signals record per peer and one seat record per interval,
    // over the whole export window. 120 and 500 are the JSON wrapper of an
    // event and a generous seat record. `signalsFull` carries the longest
    // phase name.
    for (let peers = 1; peers <= 16; peers++) {
      const perInterval = peers * (formatPeerStats(signalsFull).length + 120) + 500;
      const intervals = DIAGNOSTIC_WINDOW_MS / carrierStatsLogIntervalMs(peers);
      expect(perInterval * intervals, `${peers} peers`).toBeLessThan(DIAGNOSTIC_PAYLOAD_BUDGET_CHARS * 0.75);
      // The same room with every peer on live.
      const liveLen = formatPeerStats(liveWorstCase).length;
      const liveTotal = (peers * (liveLen + 120) + 500) * intervals;
      expect(liveTotal, `${peers} peers on live`).toBeLessThan(DIAGNOSTIC_PAYLOAD_BUDGET_CHARS * 0.75);
    }
  });

  it('a bigger room waits its longer interval', () => {
    const { log, events, advance } = make(['a', 'b', 'c', 'd', 'e']);
    log.tick();
    advance(CARRIER_STATS_LOG_INTERVAL_MS);
    log.tick();
    expect(events).toHaveLength(0);
    advance(CARRIER_STATS_LOG_INTERVAL_MS);
    log.tick();
    expect(events).toHaveLength(6);
  });
});

describe('the per-second console lines are gone', () => {
  it('voice and filmstrip print no periodic stats line: the export carries them', async () => {
    const { readFileSync } = await import('node:fs');
    const periodic = /console\.log\(\s*`\[(voice tx\]|filmstrip rx|filmstrip tx\] clips)/;
    for (const f of ['src/room/modules/voice.ts', 'src/room/modules/video-filmstrip.ts']) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(periodic);
    }
    expect(readFileSync('src/logging.ts', 'utf8')).not.toContain("console.log('writing log to localStorage.')");
  });
});
