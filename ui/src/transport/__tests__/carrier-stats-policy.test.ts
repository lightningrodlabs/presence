import { describe, expect, it } from 'vitest';
import {
  decideFlowGlyph,
  decideMeterLevel,
  displayRtt,
  foldSignalsRtt,
  pendingPingAgeMs,
  PINGS_REMEMBERED,
  recordPingSent,
  statsForPeer,
  SIGNALS_LEVEL_HOLD_MS,
  SIGNALS_RTT_EWMA_ALPHA,
  SIGNALS_RTT_PLAUSIBLE_MAX_MS,
  liveFpsOver,
} from '../carrier-stats-policy';

const WEBRTC = { rttMs: 40, jitterMs: 5, lossPercent: 0.5 };
const SIGNALS = { rttMs: 900, jitterMs: 60, lossPercent: 4 };

describe('statsForPeer — carrier picked by the carrier-coverage authority', () => {
  const table = [
    {
      name: 'no slot → signals stats (no-attempt)',
      snap: { slot: undefined, webrtcStats: WEBRTC, signalsStats: SIGNALS },
      want: { carrier: 'signals', reason: 'no-attempt', ...SIGNALS },
    },
    {
      name: 'half-open slot → signals stats, NOT webrtc (the panel lie this replaces)',
      snap: {
        slot: { connected: false },
        webrtcStats: WEBRTC,
        signalsStats: SIGNALS,
      },
      want: { carrier: 'signals', reason: 'not-yet-connected', ...SIGNALS },
    },
    {
      name: 'connected slot → webrtc stats',
      snap: {
        slot: { connected: true },
        webrtcStats: WEBRTC,
        signalsStats: SIGNALS,
      },
      want: { carrier: 'webrtc', reason: 'webrtc-connected', ...WEBRTC },
    },
    {
      name: 'connected slot, no webrtc sample yet → webrtc carrier with null fields (never falls back to signals numbers)',
      snap: {
        slot: { connected: true },
        webrtcStats: undefined,
        signalsStats: SIGNALS,
      },
      want: {
        carrier: 'webrtc',
        reason: 'webrtc-connected',
        rttMs: null,
        jitterMs: null,
        lossPercent: null,
      },
    },
    {
      name: 'signals carrier, no sample → nulls',
      snap: { slot: undefined, webrtcStats: undefined, signalsStats: undefined },
      want: {
        carrier: 'signals',
        reason: 'no-attempt',
        rttMs: null,
        jitterMs: null,
        lossPercent: null,
      },
    },
    {
      name: 'partial signals sample → per-field nulls, no cross-carrier fill',
      snap: {
        slot: undefined,
        webrtcStats: WEBRTC,
        signalsStats: { rttMs: 120, jitterMs: null, lossPercent: null },
      },
      want: {
        carrier: 'signals',
        reason: 'no-attempt',
        rttMs: 120,
        jitterMs: null,
        lossPercent: null,
      },
    },
  ] as const;

  for (const row of table) {
    it(row.name, () => {
      expect(
        statsForPeer({ liveLink: undefined, preference: 'webrtc-first', ...row.snap } as any),
      ).toEqual(row.want);
    });
  }
});

describe('statsForPeer with a live link', () => {
  const live = { rx: 'connected', peerRx: 'connected' } as const;
  it('a connected live link names live and borrows no other carrier numbers', () => {
    expect(
      statsForPeer({
        slot: undefined,
        webrtcStats: WEBRTC,
        signalsStats: SIGNALS,
        liveLink: live,
        preference: 'webrtc-first',
      }),
    ).toEqual({
      carrier: 'live',
      reason: 'live-connected',
      rttMs: null,
      jitterMs: null,
      lossPercent: null,
    });
  });
  it('a connected live link reads the live round trip and computes no jitter', () => {
    expect(
      statsForPeer({
        slot: undefined,
        webrtcStats: WEBRTC,
        signalsStats: SIGNALS,
        liveLink: live,
        liveRttMs: 23,
        preference: 'webrtc-first',
      }),
    ).toEqual({
      carrier: 'live',
      reason: 'live-connected',
      rttMs: 23,
      jitterMs: null,
      lossPercent: null,
    });
  });
  it('the live round trip is rounded to the nearest millisecond', () => {
    const at = (liveRttMs: number) =>
      statsForPeer({
        slot: undefined,
        webrtcStats: WEBRTC,
        signalsStats: SIGNALS,
        liveLink: live,
        liveRttMs,
        preference: 'webrtc-first',
      }).rttMs;
    expect(at(0.577654)).toBe(1);
    expect(at(0.4)).toBe(0);
    expect(at(23.5)).toBe(24);
    expect(at(10.183)).toBe(10);
  });
  it('the live round trip is not read when another carrier is active', () => {
    expect(
      statsForPeer({
        slot: { connected: true },
        webrtcStats: WEBRTC,
        signalsStats: SIGNALS,
        liveLink: live,
        liveRttMs: 23,
        preference: 'webrtc-first',
      }),
    ).toMatchObject({ carrier: 'webrtc', ...WEBRTC });
  });
  it('both connected: the preference picks the carrier and its numbers', () => {
    const snap = {
      slot: { connected: true },
      webrtcStats: WEBRTC,
      signalsStats: SIGNALS,
      liveLink: live,
    };
    expect(statsForPeer({ ...snap, preference: 'webrtc-first' })).toMatchObject({
      carrier: 'webrtc',
      ...WEBRTC,
    });
    expect(statsForPeer({ ...snap, preference: 'live-first' }).carrier).toBe('live');
  });
});

describe('decideFlowGlyph — one flow predicate for both carrier arms (Round 3 item 5)', () => {
  const base = {
    carrier: 'signals' as const,
    now: 10_000,
    windowMs: 3000,
    encoderRunning: true,
    lastSentMs: 9_000,
    lastRecvMs: 9_000,
    webrtcConnected: false,
    webrtcAudioIn: false,
    linkMuted: false,
  };

  it('signals: fresh frames both ways → both', () => {
    expect(decideFlowGlyph(base)).toEqual({ flow: 'both', reason: 'signals-frames' });
  });

  it('signals: stamps outside the media-flowing window are not flow', () => {
    expect(
      decideFlowGlyph({ ...base, lastSentMs: 6_999, lastRecvMs: 6_999 }).flow,
    ).toBe('idle');
  });

  it('signals: tx additionally requires the encoder to be running', () => {
    expect(decideFlowGlyph({ ...base, encoderRunning: false }).flow).toBe('rx');
  });

  it('signals: rx-only and tx-only resolve to their single arrow', () => {
    expect(decideFlowGlyph({ ...base, lastSentMs: undefined }).flow).toBe('rx');
    expect(decideFlowGlyph({ ...base, lastRecvMs: undefined }).flow).toBe('tx');
  });

  it('webrtc: connected with a remote audio track → both', () => {
    expect(
      decideFlowGlyph({
        ...base,
        carrier: 'webrtc',
        webrtcConnected: true,
        webrtcAudioIn: true,
      }),
    ).toEqual({ flow: 'both', reason: 'webrtc-flowing' });
  });

  it('webrtc: connected without a remote track yet → tx only', () => {
    expect(
      decideFlowGlyph({ ...base, carrier: 'webrtc', webrtcConnected: true }).flow,
    ).toBe('tx');
  });

  it('webrtc: NOT connected shows no flow even with a leftover audio flag (the declared change — flow keys on connected, never on slot fields)', () => {
    expect(
      decideFlowGlyph({
        ...base,
        carrier: 'webrtc',
        webrtcConnected: false,
        webrtcAudioIn: true,
      }),
    ).toEqual({ flow: 'idle', reason: 'webrtc-not-flowing' });
  });

  it('muted wins over idle but never over actual flow', () => {
    expect(
      decideFlowGlyph({
        ...base,
        carrier: 'webrtc',
        linkMuted: true,
      }),
    ).toEqual({ flow: 'muted', reason: 'muted-overrides-idle' });
    expect(decideFlowGlyph({ ...base, linkMuted: true }).flow).toBe('both');
  });
});

describe('foldSignalsRtt — the pong-echo RTT fold (§9 item 4)', () => {
  const NOW = 1_000_000;

  const table = [
    {
      name: 'no echoed t0 (peer on older code) → no-sample',
      input: { pingT0: undefined, now: NOW, prevEwmaMs: 42, slot: undefined },
      want: { action: 'no-sample', reason: 'no-ping-echo' },
    },
    {
      name: 'a sample at the plausibility bound is dropped, carrying the raw value',
      input: {
        pingT0: NOW - SIGNALS_RTT_PLAUSIBLE_MAX_MS,
        now: NOW,
        prevEwmaMs: 42,
        slot: undefined,
      },
      want: {
        action: 'drop',
        reason: 'implausible',
        rawRttMs: SIGNALS_RTT_PLAUSIBLE_MAX_MS,
      },
    },
    {
      name: 'a negative sample (clock artifact) is dropped, not clamped',
      input: { pingT0: NOW + 5, now: NOW, prevEwmaMs: 42, slot: undefined },
      want: { action: 'drop', reason: 'implausible', rawRttMs: -5 },
    },
    {
      name: 'first sample seeds the EWMA with itself',
      input: { pingT0: NOW - 300, now: NOW, prevEwmaMs: undefined, slot: undefined },
      want: {
        action: 'fold',
        reason: 'signals-active',
        ewmaMs: 300,
        emitQualityCheck: true,
      },
    },
    {
      name: 'later samples fold at alpha (rounded)',
      input: { pingT0: NOW - 500, now: NOW, prevEwmaMs: 100, slot: undefined },
      want: {
        action: 'fold',
        reason: 'signals-active',
        ewmaMs: Math.round(
          SIGNALS_RTT_EWMA_ALPHA * 500 + (1 - SIGNALS_RTT_EWMA_ALPHA) * 100
        ),
        emitQualityCheck: true,
      },
    },
    {
      name: 'half-open slot is still the signals carrier → quality check emits',
      input: {
        pingT0: NOW - 100,
        now: NOW,
        prevEwmaMs: 100,
        slot: { connected: false },
      },
      want: {
        action: 'fold',
        reason: 'signals-active',
        ewmaMs: 100,
        emitQualityCheck: true,
      },
    },
    {
      name: 'webrtc connected → fold still lands (the map write) but the emit gate closes: the getStats poll owns bucket emission',
      input: {
        pingT0: NOW - 100,
        now: NOW,
        prevEwmaMs: 100,
        slot: { connected: true },
      },
      want: {
        action: 'fold',
        reason: 'webrtc-active',
        ewmaMs: 100,
        emitQualityCheck: false,
      },
    },
    {
      name: 'zero RTT is a valid sample, not a drop',
      input: { pingT0: NOW, now: NOW, prevEwmaMs: undefined, slot: undefined },
      want: {
        action: 'fold',
        reason: 'signals-active',
        ewmaMs: 0,
        emitQualityCheck: true,
      },
    },
  ] as const;

  for (const row of table) {
    it(row.name, () => {
      expect(
        foldSignalsRtt({ liveLink: undefined, preference: 'webrtc-first', ...row.input } as any),
      ).toEqual(row.want);
    });
  }

  it('the alpha smooths: a spike moves the EWMA by only alpha of its excess', () => {
    const spiked = foldSignalsRtt({
      liveLink: undefined,
      preference: 'webrtc-first',
      pingT0: NOW - 1100,
      now: NOW,
      prevEwmaMs: 100,
      slot: undefined,
    });
    expect(spiked.action).toBe('fold');
    if (spiked.action === 'fold') {
      expect(spiked.ewmaMs).toBe(400); // 100 + 0.3 * 1000
    }
  });
});

describe('decideMeterLevel — the tile meter reads the active carrier only, and a signals peak expires', () => {
  const NOW = 1_000_000;
  const FRESH = NOW - 20;
  const STALE = NOW - SIGNALS_LEVEL_HOLD_MS;

  const table: Array<[string, Omit<Parameters<typeof decideMeterLevel>[0], 'liveLink' | 'preference' | 'liveLevel' | 'lastLiveAudioMs'>, ReturnType<typeof decideMeterLevel>]> = [
    // The field report (2026-10-01): a muted peer on WebRTC is digital
    // silence (analyser 0); the meter must NOT fall through to the last
    // signals peak left over from before WebRTC took over.
    ['webrtc connected, analyser 0, stale signals peak left behind',
      { slot: { connected: true }, webrtcLevel: 0, signalsLevel: 0.8, lastVoiceMs: NOW - 60_000, now: NOW },
      { level: 0, reason: 'webrtc' }],
    ['webrtc connected, analyser 0, even a FRESH signals peak is not read',
      { slot: { connected: true }, webrtcLevel: 0, signalsLevel: 0.8, lastVoiceMs: FRESH, now: NOW },
      { level: 0, reason: 'webrtc' }],
    ['webrtc connected, analyser live',
      { slot: { connected: true }, webrtcLevel: 0.4, signalsLevel: 0.8, lastVoiceMs: FRESH, now: NOW },
      { level: 0.4, reason: 'webrtc' }],
    ['signals carrier (no slot), fresh frame → the peak',
      { slot: undefined, webrtcLevel: 0, signalsLevel: 0.6, lastVoiceMs: FRESH, now: NOW },
      { level: 0.6, reason: 'signals-fresh' }],
    ['signals carrier (slot not connected), fresh frame → the peak',
      { slot: { connected: false }, webrtcLevel: 0, signalsLevel: 0.6, lastVoiceMs: FRESH, now: NOW },
      { level: 0.6, reason: 'signals-fresh' }],
    ['signals carrier, frames stopped (mute, paused cadence, drop) → 0 at the hold boundary',
      { slot: undefined, webrtcLevel: 0, signalsLevel: 0.6, lastVoiceMs: STALE, now: NOW },
      { level: 0, reason: 'signals-stale' }],
    ['signals carrier, one ms inside the hold → still the peak',
      { slot: undefined, webrtcLevel: 0, signalsLevel: 0.6, lastVoiceMs: STALE + 1, now: NOW },
      { level: 0.6, reason: 'signals-fresh' }],
    ['signals carrier, no frame ever',
      { slot: undefined, webrtcLevel: 0, signalsLevel: undefined, lastVoiceMs: undefined, now: NOW },
      { level: 0, reason: 'no-signals-sample' }],
    ['signals carrier, a peak with no arrival stamp is not trusted',
      { slot: undefined, webrtcLevel: 0, signalsLevel: 0.6, lastVoiceMs: undefined, now: NOW },
      { level: 0, reason: 'no-signals-sample' }],
  ];

  it.each(table)('%s', (_name, input, expected) => {
    expect(
      decideMeterLevel({
        liveLink: undefined,
        preference: 'webrtc-first',
        liveLevel: undefined,
        lastLiveAudioMs: undefined,
        ...input,
      }),
    ).toEqual(expected);
  });
});

describe('pending pings (2026-11-23)', () => {
  it('remembers the pings sent, newest last, up to PINGS_REMEMBERED', () => {
    let sent: number[] = [];
    for (let i = 0; i < PINGS_REMEMBERED + 5; i++) sent = recordPingSent(sent, i * 2000);
    expect(sent).toHaveLength(PINGS_REMEMBERED);
    expect(sent[sent.length - 1]).toBe((PINGS_REMEMBERED + 4) * 2000);
  });

  it('the pending age is the age of the oldest ping sent after the last one the peer echoed', () => {
    const sent = [1000, 3000, 5000, 7000];
    expect(pendingPingAgeMs(sent, 3000, 7500)).toBe(2500);
    expect(pendingPingAgeMs(sent, 1000, 7500)).toBe(4500);
  });

  it('nothing is pending when the newest ping was echoed', () => {
    expect(pendingPingAgeMs([1000, 3000], 3000, 3200)).toBe(0);
  });

  it('a peer that never echoed a ping has no pending age: it may have just arrived', () => {
    expect(pendingPingAgeMs([1000, 3000], undefined, 9000)).toBeNull();
  });
});

describe('displayRtt', () => {
  it('shows the average while pongs keep arriving', () => {
    expect(displayRtt({ ewmaMs: 194, pendingAgeMs: 120 })).toEqual({ rttMs: 194, atLeast: false });
    expect(displayRtt({ ewmaMs: 194, pendingAgeMs: null })).toEqual({ rttMs: 194, atLeast: false });
  });

  it('a ping outstanding longer than the average is a lower bound on the round trip, and is shown as one', () => {
    expect(displayRtt({ ewmaMs: 194, pendingAgeMs: 4200 })).toEqual({ rttMs: 4200, atLeast: true });
  });

  it('with no average yet there is nothing to show', () => {
    expect(displayRtt({ ewmaMs: null, pendingAgeMs: 4200 })).toEqual({ rttMs: null, atLeast: false });
  });
});

describe('live carrier in the RTT fold and the meter', () => {
  const live = { rx: 'connected', peerRx: 'connected' } as const;
  it('foldSignalsRtt: a live carrier folds the sample and skips the quality check', () => {
    expect(
      foldSignalsRtt({
        pingT0: 1000 - 100,
        now: 1000,
        prevEwmaMs: undefined,
        slot: undefined,
        liveLink: live,
        preference: 'webrtc-first',
      }),
    ).toEqual({ action: 'fold', reason: 'live-active', ewmaMs: 100, emitQualityCheck: false });
  });
  describe('decideMeterLevel: a live carrier reads the live level only', () => {
    const base = {
      slot: undefined,
      liveLink: live,
      preference: 'webrtc-first' as const,
      webrtcLevel: 0.4,
      signalsLevel: 0.8,
      lastVoiceMs: 990,
      now: 1000,
    };
    it('a block inside the hold gives the live level', () => {
      expect(
        decideMeterLevel({ ...base, liveLevel: 0.3, lastLiveAudioMs: 1000 - SIGNALS_LEVEL_HOLD_MS + 1 }),
      ).toEqual({ level: 0.3, reason: 'live-fresh' });
    });
    it('a block at the hold boundary reads 0', () => {
      expect(
        decideMeterLevel({ ...base, liveLevel: 0.3, lastLiveAudioMs: 1000 - SIGNALS_LEVEL_HOLD_MS }),
      ).toEqual({ level: 0, reason: 'live-stale' });
    });
    it('no block ever reads 0 (stale), never the signals peak', () => {
      expect(
        decideMeterLevel({ ...base, liveLevel: undefined, lastLiveAudioMs: undefined }),
      ).toEqual({ level: 0, reason: 'live-stale' });
    });
    it('a level with no arrival stamp is not trusted', () => {
      expect(
        decideMeterLevel({ ...base, liveLevel: 0.3, lastLiveAudioMs: undefined }),
      ).toEqual({ level: 0, reason: 'live-stale' });
    });
  });
  it('decideFlowGlyph: a live carrier is idle with its own reason', () => {
    expect(
      decideFlowGlyph({
        carrier: 'live',
        now: 1000,
        windowMs: 3000,
        encoderRunning: true,
        lastSentMs: 999,
        lastRecvMs: 999,
        webrtcConnected: true,
        webrtcAudioIn: true,
        linkMuted: false,
      }),
    ).toEqual({ flow: 'idle', reason: 'live-no-flow-source' });
  });
});

describe('liveFpsOver: received video frames per second between two records', () => {
  const table = [
    { name: 'no earlier record (first of a handle)', prev: undefined, frames: 300, now: 10_000, want: null },
    { name: '300 frames in 10 s', prev: { frames: 0, at: 0 }, frames: 300, now: 10_000, want: 30 },
    { name: 'rounds to one decimal', prev: { frames: 0, at: 0 }, frames: 299, now: 10_000, want: 29.9 },
    { name: 'no frames: 0, not null', prev: { frames: 5, at: 0 }, frames: 5, now: 10_000, want: 0 },
    { name: 'count went down: a new subscription', prev: { frames: 300, at: 0 }, frames: 12, now: 10_000, want: null },
    { name: 'no time passed', prev: { frames: 0, at: 10_000 }, frames: 5, now: 10_000, want: null },
  ];
  for (const row of table) {
    it(row.name, () => {
      expect(liveFpsOver(row.prev, row.frames, row.now)).toBe(row.want);
    });
  }
});
