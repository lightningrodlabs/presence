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
  rtcAudio: null,
  bytes: { txBytes: 1000, rxBytes: 2000 },
};

const signalsFull: PeerStatsRecord = {
  ...base,
  audioRx: {
    ep: 5, framesPrimary: 4980, framesRecovered: 12, framesMissing: 8, framesReordered: 30, framesStale: 3,
    lostMissingMs: 160, lostLateMs: 0, lostBurstMs: 60, silenceMs: 340,
    lateMaxMs: 420, bufMaxMs: 140, holdMaxMs: 90, late: { p50: 30, p90: 110, p99: 380 }, gaps: 2,
    pktMs: '20,40', decoded: '960@48000x1,1920@48000x1',
  },
  audioTx: { ep: 77, framesSent: 5000, framesHeld: 36, queueMaxMs: 1700 },
  videoRx: { fps: 5.8, kbps: 210, transitMs: 230, lateClips: 14, bufferDepth: 2 },
  videoTx: { unackedBytes: 12_000, windowBytes: 64_000, acking: true, allowedBps: 812_345, ceilingBps: 900_000, phase: 'search' },
};

/** A signals record with both screen parts, as long as they get: what a
 *  peer's record carries while a screen goes over signals both ways. */
const signalsWithScreen: PeerStatsRecord = {
  ...signalsFull,
  screenRx: { fps: 4.5, kbps: 1234.5, transitMs: 12345, lateClips: 1234, bufferDepth: 12 },
  screenTx: { unackedBytes: 1_234_567, windowBytes: 1_234_567, acking: false, allowedBps: 12_345_678, ceilingBps: 12_345_678, phase: 'search' },
};

/** A WebRTC record as long as it gets: what we send, the audio part with
 *  every field at its widest, and the longest byte counts. */
const webrtcFull: PeerStatsRecord = {
  ...base,
  carrier: 'webrtc',
  rttMs: 1234,
  jitterMs: 123.4,
  lossPercent: 12.3,
  rtc: {
    kbps: 12345,
    video: { width: 1920, height: 1080, fps: 30 },
    limitation: 'bandwidth',
    remoteLossPercent: 12.3,
    remoteJitterMs: 123.4,
    received: { received: 12_345_678, lost: 123_456 },
  },
  rtcAudio: {
    concealPct: 100, concealMaxPct: 100, silentPct: 100, jbMs: 12345,
    rxLevelDb: -127, txLevelDb: -127, txLevelMinDb: -127,
    samples: 1_234_567_890, concealed: 1_234_567_890,
  },
  bytes: { txBytes: 123_456_789, rxBytes: 123_456_789 },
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

  it('a record with both screen parts formats srx and stx after vtx', () => {
    expect(
      formatPeerStats({
        ...signalsFull,
        screenRx: { fps: 1, kbps: 180, transitMs: 400, lateClips: 0, bufferDepth: 1 },
        screenTx: { unackedBytes: 12_000, windowBytes: 40_000, acking: true, allowedBps: 250_000, ceilingBps: null, phase: 'search' },
      }),
    ).toContain(
      ' | vtx unacked=12000/64000 allow=812345 ceil=900000 ph=search | srx fps=1 kbps=180 transit=400 late=0 buf=1 | stx unacked=12000/40000 allow=250000 ceil=- ph=search | bytes',
    );
  });

  it('a record without screen parts has no srx or stx text', () => {
    const text = formatPeerStats(signalsFull);
    expect(text).not.toContain('srx');
    expect(text).not.toContain('stx');
  });

  it('a peer whose tile <video> the view read carries an el part before the bytes (macOS audio drop, 2026-12-23)', () => {
    expect(
      formatPeerStats({ ...base, playback: { paused: true, readyState: 1, hasSource: true } }),
    ).toBe('carrier=signals rtt=194 jit=31 miss=0.5 | el paused=1 ready=1 src=1 | bytes tx=1000 rx=2000');
    expect(
      formatPeerStats({ ...base, playback: { paused: false, readyState: 4, hasSource: false } }),
    ).toContain(' | el paused=0 ready=4 src=0 | bytes');
  });

  it('no el part without a mounted element (control)', () => {
    expect(formatPeerStats({ ...base, playback: null })).not.toContain(' el ');
    expect(formatPeerStats(base)).not.toContain(' el ');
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

describe('the WebRTC audio part (webrtc-audio-stats.ts)', () => {
  it('rtca follows rtc: concealment window/max, silent concealment, buffer delay, both levels, cumulative samples', () => {
    expect(
      formatPeerStats({
        ...base,
        carrier: 'webrtc',
        rtc: { kbps: 900, video: null, limitation: null, remoteLossPercent: 0, remoteJitterMs: 2, received: { received: 9_000, lost: 3 } },
        rtcAudio: {
          concealPct: 1.2, concealMaxPct: 8.5, silentPct: 0.3, jbMs: 62,
          rxLevelDb: -38, txLevelDb: -31, txLevelMinDb: -Infinity,
          samples: 4_800_000, concealed: 57_600,
        },
      }),
    ).toBe(
      'carrier=webrtc rtt=194 jit=31 loss=0.5 | rtc kbps=900 rloss=0 rjit=2 rxpk=9000/3' +
      ' | rtca conc=1.2/8.5 sil=0.3 jb=62 rlvl=-38 tlvl=-31/-inf smp=4800000/57600 | bytes tx=1000 rx=2000',
    );
  });

  it('fields a browser does not report read -, never 0', () => {
    expect(
      formatPeerStats({
        ...base,
        carrier: 'webrtc',
        rtcAudio: {
          concealPct: null, concealMaxPct: null, silentPct: null, jbMs: null,
          rxLevelDb: null, txLevelDb: null, txLevelMinDb: null, samples: null, concealed: null,
        },
      }),
    ).toContain('| rtca conc=-/- sil=- jb=- rlvl=- tlvl=-/- smp=-/- |');
  });

  it('no audio stats: no rtca part', () => {
    expect(formatPeerStats({ ...base, carrier: 'webrtc' })).not.toContain('rtca');
  });
});

describe('the conductor\'s connections in the seat record (network-stats.ts)', () => {
  it('its connections, how many are direct, its own relay host', () => {
    const t = new SignalsTraffic();
    expect(
      formatSeatStats({
        traffic: t.totals(), cadence: 'full', framesPaused: 0, video: null, loopLag: null, voiceSend: null, rtc: null,
        net: { connections: 3, direct: 2, homeRelay: 'relay-a.example', ageMs: 900 },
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
        voiceSend: { gap: { p50: 60, p90: 62, p99: 180 }, await: { p50: 2, p90: 3, p99: 40 }, pktMs: '20' },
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
  function make(
    peers: string[],
    screen = false,
    records: { peer?: (peer: string) => PeerStatsRecord; voiceSend?: SeatStatsRecord['voiceSend'] } = {},
  ) {
    let now = 1_000_000;
    const events: Array<{ agent: string; event: string; detail?: string; timestamp: number }> = [];
    const custom: string[] = [];
    const peerRecord = vi.fn(records.peer ?? ((_peer: string) => base));
    const log = new CarrierStatsLog({
      now: () => now,
      myPubKeyB64: () => 'me',
      peers: () => peers,
      screenOverSignals: () => screen,
      peerRecord,
      seatRecord: () => ({ traffic: new SignalsTraffic().totals(), cadence: 'full', framesPaused: 0, video: null, loopLag: null, voiceSend: records.voiceSend ?? null, rtc: null, net: null }),
      logger: {
        logAgentEvent: e => { events.push(e); },
        logCustomMessage: m => { custom.push(m); },
      },
    });
    return { log, events, custom, peerRecord, advance: (ms: number) => { now += ms; } };
  }

  it('logs the voice shape (packet lengths, decoded blocks) when it changes, not in each record', () => {
    const shapes = [
      { pktMs: '20', decoded: '960@48000x1' },
      { pktMs: '20', decoded: '960@48000x1' },
      { pktMs: '20,40', decoded: '960@48000x1,1920@48000x1' },
      { pktMs: null, decoded: null },
    ];
    let i = 0;
    const { log, events, custom, advance } = make(['uhCAkPeerA_long'], false, {
      peer: () => ({ ...signalsFull, audioRx: { ...signalsFull.audioRx!, ...shapes[i] } }),
      voiceSend: { gap: null, await: null, pktMs: '20' },
    });
    log.tick();
    for (i = 0; i < shapes.length; i++) {
      advance(CARRIER_STATS_LOG_INTERVAL_MS);
      log.tick();
    }
    expect(custom).toEqual([
      'VoiceShape [uhCAkPee] pkt=20 dec=960@48000x1',
      'VoiceShape encoded pkt=20',
      'VoiceShape [uhCAkPee] pkt=20,40 dec=960@48000x1,1920@48000x1',
    ]);
    expect(events.every(e => !e.detail?.includes('pkt='))).toBe(true);
  });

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
    }
  });

  it('a WebRTC record with the audio part is no longer than the signals record the budget counts', () => {
    expect(formatPeerStats(webrtcFull).length).toBeLessThan(formatPeerStats(signalsFull).length);
    expect(
      formatPeerStats({ ...webrtcFull, screenRx: signalsWithScreen.screenRx, screenTx: signalsWithScreen.screenTx }).length,
    ).toBeLessThan(formatPeerStats(signalsWithScreen).length);
  });

  it('while a screen goes over signals each peer counts as two, so the budget holds with both screen parts', () => {
    expect(carrierStatsLogIntervalMs(2, true)).toBe(CARRIER_STATS_LOG_INTERVAL_MS);
    expect(carrierStatsLogIntervalMs(3, true)).toBe(2 * CARRIER_STATS_LOG_INTERVAL_MS);
    expect(carrierStatsLogIntervalMs(0, true)).toBe(CARRIER_STATS_LOG_INTERVAL_MS);
    // The same budget rule as above, with both screen parts on every peer.
    for (let peers = 1; peers <= 16; peers++) {
      const perInterval = peers * (formatPeerStats(signalsWithScreen).length + 120) + 500;
      const intervals = DIAGNOSTIC_WINDOW_MS / carrierStatsLogIntervalMs(peers, true);
      expect(perInterval * intervals, `${peers} peers`).toBeLessThan(DIAGNOSTIC_PAYLOAD_BUDGET_CHARS * 0.75);
    }
  });

  it('negative control: with both screen parts and the camera-only interval, a room breaks the budget', () => {
    const over = [];
    for (let peers = 1; peers <= 16; peers++) {
      const perInterval = peers * (formatPeerStats(signalsWithScreen).length + 120) + 500;
      const intervals = DIAGNOSTIC_WINDOW_MS / carrierStatsLogIntervalMs(peers);
      if (perInterval * intervals >= DIAGNOSTIC_PAYLOAD_BUDGET_CHARS * 0.75) over.push(peers);
    }
    expect(over.length).toBeGreaterThan(0);
  });

  it('a room of three with a screen over signals waits the two-interval wait', () => {
    const { log, events, advance } = make(['a', 'b', 'c'], true);
    log.tick();
    advance(CARRIER_STATS_LOG_INTERVAL_MS);
    log.tick();
    expect(events).toHaveLength(0);
    advance(CARRIER_STATS_LOG_INTERVAL_MS);
    log.tick();
    expect(events).toHaveLength(4);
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
