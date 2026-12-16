import { describe, expect, it } from 'vitest';
import {
  decideAudioLink,
  buildPeerLinkSnapshot,
  countAudiblePeers,
  describeAudioCarrier,
  isAudibleLink,
  decidePairRelay,
  describePairRelay,
  relayReportsFor,
} from '../peer-link-policy';
import type { AudioLinkInputs } from '../peer-link-policy';
import type { PeerLinkSnapshot } from '../types';

const NOW = 100_000;
const WINDOW = 3_000;

/** A reachable, unmuted, idle peer — rows override what they test. */
function base(overrides: Partial<AudioLinkInputs> = {}): AudioLinkInputs {
  return {
    blocked: false,
    reachableBucket: 'fresh',
    slot: undefined,
    audioStaleCycles: 0,
    lastVoiceMs: undefined,
    now: NOW,
    mediaLiveWindowMs: WINDOW,
    peerMicMuted: false,
    statusType: undefined,
    liveCarrier: false,
    lastLiveAudioMs: undefined,
    ...overrides,
  };
}

describe('decideAudioLink — flow beats reachability, reachability gates the rest', () => {
  const table: Array<{ name: string; input: AudioLinkInputs; want: string }> = [
    {
      name: 'blocked wins over everything',
      input: base({
        blocked: true,
        slot: { connected: true, audio: true },
      }),
      want: 'blocked',
    },
    {
      name: 'webrtc audio flowing → webrtc',
      input: base({ slot: { connected: true, audio: true } }),
      want: 'webrtc',
    },
    {
      name:
        'THE REORDER: webrtc audio flowing while signals bucket is gone → webrtc, not absent ' +
        '(a 30s pong outage must not veto ICE+DTLS+flowing RTP)',
      input: base({
        reachableBucket: 'gone',
        slot: { connected: true, audio: true },
      }),
      want: 'webrtc',
    },
    {
      name: 'signals voice frames flowing while bucket is gone → signals (frames ARE reachability evidence)',
      input: base({ reachableBucket: 'gone', lastVoiceMs: NOW - 1_000 }),
      want: 'signals',
    },
    {
      name: 'webrtc connected but audio bytes stale ≥2 cycles → falls through to signals check',
      input: base({
        slot: { connected: true, audio: true },
        audioStaleCycles: 2,
        lastVoiceMs: NOW - 1_000,
      }),
      want: 'signals',
    },
    {
      name: 'signals frames outside the media-flowing window do not count',
      input: base({ lastVoiceMs: NOW - WINDOW }),
      want: 'down',
    },
    {
      name: 'no flow + bucket gone → absent',
      input: base({ reachableBucket: 'gone' }),
      want: 'absent',
    },
    {
      name: 'no flow + bucket unknown → absent',
      input: base({ reachableBucket: 'unknown' }),
      want: 'absent',
    },
    {
      name: 'no flow + bucket gone beats muted (without flow, pongs are the only existence evidence)',
      input: base({ reachableBucket: 'gone', peerMicMuted: true }),
      want: 'absent',
    },
    {
      name: 'reachable + peer muted → muted, even mid-negotiation (intent beats stale status)',
      input: base({ peerMicMuted: true, statusType: 'InitSent' }),
      want: 'muted',
    },
    {
      name: 'reachable + negotiating status → negotiating',
      input: base({ statusType: 'SdpExchange' }),
      want: 'negotiating',
    },
    {
      name: 'reachable + Disconnected status → down (only the four in-flight stages negotiate)',
      input: base({ statusType: 'Disconnected' }),
      want: 'down',
    },
    {
      name: 'reachable, no flow, no status → down',
      input: base(),
      want: 'down',
    },
  ];

  for (const row of table) {
    it(row.name, () => {
      expect(decideAudioLink(row.input)).toBe(row.want);
    });
  }
});

describe('decideAudioLink — the iroh-live arm', () => {
  it('live carrier with audio inside the window → live', () => {
    expect(decideAudioLink(base({ liveCarrier: true, lastLiveAudioMs: NOW - 1_000 }))).toBe('live');
  });

  it('live audio flows while the signals bucket is gone → live (flow beats reachability)', () => {
    expect(
      decideAudioLink(base({ reachableBucket: 'gone', liveCarrier: true, lastLiveAudioMs: NOW - 1_000 })),
    ).toBe('live');
  });

  it('live carrier with audio older than the window → not live', () => {
    expect(decideAudioLink(base({ liveCarrier: true, lastLiveAudioMs: NOW - WINDOW }))).toBe('down');
  });

  it('live carrier with no audio yet → not live', () => {
    expect(decideAudioLink(base({ liveCarrier: true, lastLiveAudioMs: undefined }))).toBe('down');
  });

  it('M1: live carrier (live-first) with a connected WebRTC slot carrying audio → live, as decideCarrier says', () => {
    expect(
      decideAudioLink(base({
        liveCarrier: true, lastLiveAudioMs: NOW - 1_000,
        slot: { connected: true, audio: true },
      })),
    ).toBe('live');
  });

  it('negative control: fresh live audio while another carrier owns the link → not live', () => {
    expect(decideAudioLink(base({ liveCarrier: false, lastLiveAudioMs: NOW - 100 }))).toBe('down');
  });

  it('webrtc audio flowing keeps the webrtc answer when decideCarrier gives the link to WebRTC', () => {
    expect(
      decideAudioLink(
        base({ liveCarrier: false, lastLiveAudioMs: NOW - 100, slot: { connected: true, audio: true } }),
      ),
    ).toBe('webrtc');
  });

  it('a blocked peer is blocked', () => {
    expect(decideAudioLink(base({ blocked: true, liveCarrier: true, lastLiveAudioMs: NOW - 100 }))).toBe('blocked');
  });

  it('snapshot: audioLink live → carrier live, audio live', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'live',
      slot: undefined,
      filmstripLive: false,
      lastSeen: 'fresh',
    });
    expect(snap).toMatchObject({ audioLink: 'live', carrier: 'live', audio: 'live' });
  });

  it('snapshot: live wins over a connected slot (what you hear wins)', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'live',
      slot: { connected: true, audio: false, video: false },
      filmstripLive: false,
      lastSeen: 'fresh',
    });
    expect(snap.carrier).toBe('live');
  });

  it('a peer whose snapshot says live counts as hearing us, like webrtc', () => {
    expect(
      countAudiblePeers({
        observerLinks: [{ audioLink: 'live' }, { audioLink: 'webrtc' }, { audioLink: 'down' }],
        observerStatusTypes: [],
      }),
    ).toEqual({ count: 2, basis: 'observer-links' });
    expect(
      countAudiblePeers({ selfLinks: ['live', 'absent'], observerStatusTypes: [] }).count,
    ).toBe(1);
  });

  it('a pair whose carrier is live is not reported as a relayed WebRTC pair', () => {
    const live = { carrier: 'live' as const, relayed: true, relayOwnEnd: true, forcedTurn: false };
    expect(decidePairRelay({ observer: live, observed: undefined })).toEqual({ relayed: false });
    expect(decidePairRelay({ observer: undefined, observed: live })).toEqual({ relayed: false });
  });
});

describe('isAudibleLink', () => {
  it.each([
    ['webrtc', true], ['signals', true], ['live', true],
    ['muted', false], ['down', false], ['absent', false],
    ['negotiating', false], ['blocked', false], ['unknown', false],
  ] as const)('%s', (link, want) => {
    expect(isAudibleLink(link)).toBe(want);
  });
});

describe('describeAudioCarrier — the overlay names the carrier', () => {
  it.each([
    [undefined, undefined, ''],
    ['none', undefined, ''],
    ['webrtc', undefined, ' (webrtc)'],
    ['signals', undefined, ' (signals)'],
    ['live', 'direct', ' (iroh-live, direct)'],
    ['live', 'relay', ' (iroh-live, relayed)'],
    ['live', 'unknown', ' (iroh-live)'],
    ['live', undefined, ' (iroh-live)'],
    ['webrtc', 'direct', ' (webrtc)'],
  ] as const)('%s / %s', (carrier, path, want) => {
    expect(describeAudioCarrier(carrier, path)).toBe(want);
  });
});

describe('buildPeerLinkSnapshot — wire fields keep their carrier-tagged meanings', () => {
  it('audioLink webrtc → carrier webrtc, audio live', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'webrtc',
      slot: { connected: true, audio: true, video: false },
      filmstripLive: false,
      lastSeen: 'fresh',
    });
    expect(snap).toMatchObject({ carrier: 'webrtc', audio: 'live', video: 'off' });
  });

  it('audioLink signals → carrier signals even alongside a connected slot (what you hear wins)', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'signals',
      slot: { connected: true, audio: false, video: false },
      filmstripLive: false,
      lastSeen: 'fresh',
    });
    expect(snap).toMatchObject({ carrier: 'signals', audio: 'live' });
  });

  it('no flow but connected slot → carrier webrtc (agrees with decideCarrier: a connected slot owns the link)', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'down',
      slot: { connected: true, audio: false, video: false },
      filmstripLive: false,
      lastSeen: 'fresh',
    });
    expect(snap).toMatchObject({ carrier: 'webrtc', audio: 'off' });
  });

  it('slot claims connected+audio but flow checks failed → audio stale (claim contradicted by bytes)',
    () => {
      const snap = buildPeerLinkSnapshot({
        audioLink: 'down',
        slot: { connected: true, audio: true, video: false },
        filmstripLive: false,
        lastSeen: 'fresh',
      });
      expect(snap).toMatchObject({ carrier: 'webrtc', audio: 'stale' });
    });

  it('nothing at all → carrier none, audio off', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'absent',
      slot: undefined,
      filmstripLive: false,
      lastSeen: 'gone',
    });
    expect(snap).toMatchObject({
      carrier: 'none',
      audio: 'off',
      video: 'off',
      lastSeen: 'gone',
    });
  });

  it('muted audioLink → audio muted', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'muted',
      slot: undefined,
      filmstripLive: false,
      lastSeen: 'fresh',
    });
    expect(snap).toMatchObject({ carrier: 'none', audio: 'muted' });
  });

  it('video live via webrtc track OR filmstrip window; muted only from the slot flag', () => {
    expect(
      buildPeerLinkSnapshot({
        audioLink: 'down',
        slot: { connected: true, audio: false, video: true },
        filmstripLive: false,
        lastSeen: 'fresh',
      }).video,
    ).toBe('live');
    expect(
      buildPeerLinkSnapshot({
        audioLink: 'signals',
        slot: undefined,
        filmstripLive: true,
        lastSeen: 'fresh',
      }).video,
    ).toBe('live');
    expect(
      buildPeerLinkSnapshot({
        audioLink: 'down',
        slot: { connected: true, audio: false, video: false, videoMuted: true },
        filmstripLive: false,
        lastSeen: 'fresh',
      }).video,
    ).toBe('muted');
  });

  it.each(['connecting', 'connected', 'failed'] as const)(
    'carries our live receive state %s',
    liveRx => {
      const snap = buildPeerLinkSnapshot({
        audioLink: 'down',
        slot: undefined,
        filmstripLive: false,
        lastSeen: 'fresh',
        liveRx,
      });
      expect(snap.liveRx).toBe(liveRx);
    },
  );

  it('has no liveRx field without a receive state', () => {
    const snap = buildPeerLinkSnapshot({
      audioLink: 'down',
      slot: undefined,
      filmstripLive: false,
      lastSeen: 'fresh',
      liveRx: undefined,
    });
    expect('liveRx' in snap).toBe(false);
  });
});

describe('countAudiblePeers — one rule for the icon-strip audible counter', () => {
  const links = (...ls: string[]) => ls as any[];

  it('self basis: counts webrtc and signals links only', () => {
    expect(
      countAudiblePeers({
        selfLinks: links('webrtc', 'signals', 'muted', 'down', 'absent', 'negotiating', 'blocked'),
        observerStatusTypes: [],
      }),
    ).toEqual({ count: 2, basis: 'self-links' });
  });

  it('observer basis: counts the broadcast peerLinks, same audibility rule', () => {
    expect(
      countAudiblePeers({
        observerLinks: [
          { audioLink: 'webrtc' },
          { audioLink: 'muted' },
          { audioLink: 'signals' },
        ],
        observerStatusTypes: ['Connected', 'Connected', 'Connected'],
      }),
    ).toEqual({ count: 2, basis: 'observer-links' });
  });

  it('an EMPTY broadcast still wins over the fallback — "I hear nobody" is data, not absence', () => {
    expect(
      countAudiblePeers({
        observerLinks: [],
        observerStatusTypes: ['Connected', 'Connected'],
      }),
    ).toEqual({ count: 0, basis: 'observer-links' });
  });

  it('selfLinks beats observerLinks when both are present', () => {
    expect(
      countAudiblePeers({
        selfLinks: links('webrtc'),
        observerLinks: [{ audioLink: 'muted' as any }],
        observerStatusTypes: [],
      }),
    ).toEqual({ count: 1, basis: 'self-links' });
  });

  it("fallback counts only 'Connected' (ICE+DTLS, the Phase 4 copy rule) — declared legacy lower bound", () => {
    expect(
      countAudiblePeers({
        observerStatusTypes: ['Connected', 'InitSent', 'SdpExchange', 'Disconnected', 'Connected'],
      }),
    ).toEqual({ count: 2, basis: 'connected-fallback' });
  });
});

describe('relay: each side reports its own end, the pair joins both reports', () => {
  const slot = (over = {}) => ({ connected: true, audio: true, video: false, ...over });
  const snapOf = (over: Partial<Parameters<typeof buildPeerLinkSnapshot>[0]> = {}) =>
    buildPeerLinkSnapshot({
      audioLink: 'webrtc',
      slot: slot(),
      filmstripLive: false,
      lastSeen: 'fresh',
      ...over,
    });

  it('a connected relayed slot broadcasts its own end and its force-TURN switch', () => {
    const snap = snapOf({ slot: slot({ relayed: true, relayLocal: true, relayForced: true }) });
    expect(snap).toMatchObject({ relayed: true, relayOwnEnd: true, forcedTurn: true });
  });

  it('a relayed link seen only through the remote candidate reports its own end as direct', () => {
    const snap = snapOf({ slot: slot({ relayed: true, relayLocal: false, relayForced: false }) });
    expect(snap).toMatchObject({ relayed: true, relayOwnEnd: false, forcedTurn: false });
  });

  it('nothing is broadcast for a link that is not relayed or not connected', () => {
    for (const s of [
      slot({ relayed: false, relayForced: true }),
      slot({ connected: false, relayed: true, relayLocal: true, relayForced: true }),
    ]) {
      const snap = snapOf({ slot: s });
      expect(snap.relayed).toBeUndefined();
      expect(snap.relayOwnEnd).toBeUndefined();
      expect(snap.forcedTurn).toBeUndefined();
    }
  });

  it.each([
    ['neither side relayed', undefined, undefined, { relayed: false }],
    ['observer forced its own relay; observed silent',
      { carrier: 'webrtc', relayed: true, relayOwnEnd: true, forcedTurn: true }, undefined,
      { relayed: true, observerEnd: 'relay-forced', observedEnd: 'unknown' }],
    ['observer saw a relay only at the far end: the far end is the relay',
      { carrier: 'webrtc', relayed: true, relayOwnEnd: false, forcedTurn: false }, undefined,
      { relayed: true, observerEnd: 'direct', observedEnd: 'relay' }],
    ['far end reports its relay was needed',
      { carrier: 'webrtc', relayed: true, relayOwnEnd: false, forcedTurn: false },
      { carrier: 'webrtc', relayed: true, relayOwnEnd: true, forcedTurn: false },
      { relayed: true, observerEnd: 'direct', observedEnd: 'relay-needed' }],
    ['both ends relay',
      { carrier: 'webrtc', relayed: true, relayOwnEnd: true, forcedTurn: true },
      { carrier: 'webrtc', relayed: true, relayOwnEnd: true, forcedTurn: false },
      { relayed: true, observerEnd: 'relay-forced', observedEnd: 'relay-needed' }],
    ['an earlier build reports relayed with no end',
      { carrier: 'webrtc', relayed: true }, undefined,
      { relayed: true, observerEnd: 'unknown', observedEnd: 'unknown' }],
    ['the observer no longer has a WebRTC link: not relayed, whatever the far end last said',
      { carrier: 'signals' },
      { carrier: 'webrtc', relayed: true, relayOwnEnd: true, forcedTurn: true },
      { relayed: false }],
    ['an observer on an earlier build (no report): the far end\'s carrier decides',
      undefined,
      { carrier: 'webrtc', relayed: true, relayOwnEnd: true, forcedTurn: false },
      { relayed: true, observerEnd: 'unknown', observedEnd: 'relay-needed' }],
    ['neither side reported: not relayed',
      undefined, undefined, { relayed: false }],
  ] as const)('%s', (_name, observer, observed, want) => {
    expect(decidePairRelay({ observer, observed })).toEqual(want);
  });

  it.each([
    [{ relayed: false }, null],
    [{ relayed: true, observerEnd: 'relay-forced', observedEnd: 'direct' },
      "WebRTC relayed via your TURN server (force TURN on)"],
    [{ relayed: true, observerEnd: 'direct', observedEnd: 'relay-needed' },
      "WebRTC relayed via Ana's TURN server (no direct path)"],
    [{ relayed: true, observerEnd: 'relay', observedEnd: 'unknown' },
      "WebRTC relayed via your TURN server"],
    [{ relayed: true, observerEnd: 'relay-forced', observedEnd: 'relay-needed' },
      "WebRTC relayed via your TURN server (force TURN on) and Ana's TURN server (no direct path)"],
    [{ relayed: true, observerEnd: 'unknown', observedEnd: 'unknown' },
      'WebRTC relayed via TURN'],
  ] as const)('describePairRelay %#', (pair, want) => {
    expect(describePairRelay(pair, { observer: 'your', observed: "Ana's" })).toBe(want);
  });
});

describe('relayReportsFor: which report is which side of the pair', () => {
  // Each report records (reporter -> about) so a swap shows in the result.
  const report = (from: string, about: string) =>
    ({ carrier: 'webrtc', relayed: true, from, about }) as unknown as PeerLinkSnapshot;
  const ownLink = (about: string) => report('me', about);
  const broadcastLinks = (of: string) => ({
    me: report(of, 'me'),
    ana: report(of, 'ana'),
    bo: report(of, 'bo'),
  });
  const tag = (r: unknown) => r && `${(r as any).from}->${(r as any).about}`;

  it.each([
    ['own tile, avatar ana', 'me', 'ana', 'me->ana', 'ana->me'],
    ["ana's tile, avatar me", 'ana', 'me', 'ana->me', 'me->ana'],
    ["ana's tile, avatar bo", 'ana', 'bo', 'ana->bo', 'bo->ana'],
  ])('%s', (_name, observer, observed, wantObserver, wantObserved) => {
    const r = relayReportsFor({ observer, observed, me: 'me', ownLink, broadcastLinks });
    expect(tag(r.observer)).toBe(wantObserver);
    expect(tag(r.observed)).toBe(wantObserved);
  });
});
