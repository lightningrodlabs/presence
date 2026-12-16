import { describe, it, expect } from 'vitest';
import {
  computeSignalsTargets,
  decideCarrier,
  decideLiveEligibility,
  decideLivePlayout,
  decideMediaAttempt,
  decideSignalsVoiceMute,
  decideWebrtcEligibility,
  liveConnected,
} from '../carrier-coverage';
import type {
  LiveLink,
  MediaAttempt,
  WebrtcEligibilityInputs,
  WebrtcSlot,
} from '../carrier-coverage';
import type {
  LiveEndpointV1,
  LiveRxState,
  MediaPreference,
} from '../../live-endpoint';

const LINK = (
  rx: LiveRxState | undefined,
  peerRx: LiveRxState | undefined,
): LiveLink => ({ rx, peerRx });

describe('decideCarrier — one carrier owns each present peer', () => {
  const table: Array<
    [
      string,
      {
        webrtcSlot: WebrtcSlot | undefined;
        liveLink: LiveLink | undefined;
        preference: MediaPreference;
      },
      ReturnType<typeof decideCarrier>,
    ]
  > = [
    [
      'no attempt at all',
      { webrtcSlot: undefined, liveLink: undefined, preference: 'webrtc-first' },
      { carrier: 'signals', reason: 'no-attempt' },
    ],
    [
      'negotiation started but not connected',
      { webrtcSlot: { connected: false }, liveLink: undefined, preference: 'webrtc-first' },
      { carrier: 'signals', reason: 'not-yet-connected' },
    ],
    [
      'WebRTC up (ICE + DTLS)',
      { webrtcSlot: { connected: true }, liveLink: undefined, preference: 'webrtc-first' },
      { carrier: 'webrtc', reason: 'webrtc-connected' },
    ],
    [
      'live up in both halves',
      { webrtcSlot: undefined, liveLink: LINK('connected', 'connected'), preference: 'webrtc-first' },
      { carrier: 'live', reason: 'live-connected' },
    ],
    [
      'both up, webrtc-first',
      { webrtcSlot: { connected: true }, liveLink: LINK('connected', 'connected'), preference: 'webrtc-first' },
      { carrier: 'webrtc', reason: 'webrtc-connected' },
    ],
    [
      'both up, live-first',
      { webrtcSlot: { connected: true }, liveLink: LINK('connected', 'connected'), preference: 'live-first' },
      { carrier: 'live', reason: 'live-connected' },
    ],
    [
      'live up in our half only (one-way audio guard)',
      { webrtcSlot: undefined, liveLink: LINK('connected', undefined), preference: 'live-first' },
      { carrier: 'signals', reason: 'not-yet-connected' },
    ],
    [
      'live up in the peer half only',
      { webrtcSlot: undefined, liveLink: LINK(undefined, 'connected'), preference: 'live-first' },
      { carrier: 'signals', reason: 'not-yet-connected' },
    ],
    [
      'live connecting, no webrtc',
      { webrtcSlot: undefined, liveLink: LINK('connecting', 'connecting'), preference: 'webrtc-first' },
      { carrier: 'signals', reason: 'not-yet-connected' },
    ],
    [
      'live half-up does not hide a connected webrtc slot',
      { webrtcSlot: { connected: true }, liveLink: LINK('connected', undefined), preference: 'live-first' },
      { carrier: 'webrtc', reason: 'webrtc-connected' },
    ],
  ];

  it.each(table)('%s', (_label, input, expected) => {
    expect(decideCarrier(input)).toEqual(expected);
  });
});

describe('decideLivePlayout: playout keys on our receive half only', () => {
  const up: WebrtcSlot = { connected: true };
  const down: WebrtcSlot = { connected: false };
  const table: Array<[LiveRxState | undefined, WebrtcSlot | undefined, unknown]> = [
    [undefined, undefined, { play: false, reason: 'rx-not-connected' }],
    ['connecting', undefined, { play: false, reason: 'rx-not-connected' }],
    ['failed', undefined, { play: false, reason: 'rx-not-connected' }],
    ['connected', undefined, { play: true, reason: 'live-rx-connected' }],
    ['connected', down, { play: true, reason: 'live-rx-connected' }],
    ['connected', up, { play: false, reason: 'webrtc-connected' }],
    ['connecting', up, { play: false, reason: 'rx-not-connected' }],
  ];
  it.each(table)('rx %s, slot %j', (rx, webrtcSlot, expected) => {
    expect(decideLivePlayout({ rx, webrtcSlot })).toEqual(expected);
  });
});

describe('decideSignalsVoiceMute: soft mute or live playout', () => {
  const table: Array<[boolean, boolean, unknown]> = [
    [false, false, { muted: false, reason: 'heard' }],
    [true, false, { muted: true, reason: 'soft-muted' }],
    [false, true, { muted: true, reason: 'live-playing' }],
    [true, true, { muted: true, reason: 'soft-muted' }],
  ];
  it.each(table)('soft muted %s, playing live %s', (softMuted, playingLive, expected) => {
    expect(decideSignalsVoiceMute({ softMuted, playingLive })).toEqual(expected);
  });
});

describe('liveConnected', () => {
  it.each([
    [undefined, false],
    [LINK(undefined, undefined), false],
    [LINK('connected', 'connecting'), false],
    [LINK('failed', 'connected'), false],
    [LINK('connected', 'connected'), true],
  ] as Array<[LiveLink | undefined, boolean]>)('%o', (link, want) => {
    expect(liveConnected(link)).toBe(want);
  });
});

describe('decideLiveEligibility — one row per reason, in the order of the union', () => {
  const ENDPOINT: LiveEndpointV1 = {
    v: 1,
    protocol: 'p1',
    endpointId: 'e',
    relayUrl: null,
    directAddrs: [],
  } as unknown as LiveEndpointV1;
  const ok = {
    hostHasSeam: true,
    sessionProtocol: 'p1' as string | undefined,
    conversationActive: true,
    mediaDisabled: false,
    peerEndpoint: ENDPOINT as LiveEndpointV1 | null,
  };

  it('all conjuncts holding is eligible', () => {
    expect(decideLiveEligibility(ok)).toEqual({ eligible: true, reason: 'eligible' });
  });

  const rows: Array<[Partial<typeof ok>, string]> = [
    [{ hostHasSeam: false }, 'no-host-seam'],
    [{ sessionProtocol: undefined }, 'no-session'],
    [{ conversationActive: false }, 'conversation-inactive'],
    [{ mediaDisabled: true }, 'media-disabled'],
    [{ peerEndpoint: null }, 'peer-no-endpoint'],
    [{ sessionProtocol: 'p2' }, 'protocol-mismatch'],
  ];
  it.each(rows)('%o -> %s', (flip, reason) => {
    expect(decideLiveEligibility({ ...ok, ...flip })).toEqual({ eligible: false, reason });
  });

  it('precedence follows the union when every conjunct fails', () => {
    const allBad = {
      hostHasSeam: false,
      sessionProtocol: undefined,
      conversationActive: false,
      mediaDisabled: true,
      peerEndpoint: null,
    };
    const order = [
      'no-host-seam',
      'no-session',
      'conversation-inactive',
      'media-disabled',
      'peer-no-endpoint',
    ];
    let cur: Record<string, unknown> = { ...allBad };
    const fixes: Array<Partial<typeof ok>> = [
      { hostHasSeam: true },
      { sessionProtocol: 'p1' },
      { conversationActive: true },
      { mediaDisabled: false },
      { peerEndpoint: { ...ENDPOINT, protocol: 'p2' } },
    ];
    order.forEach((reason, i) => {
      expect(decideLiveEligibility(cur as typeof ok).reason).toBe(reason);
      cur = { ...cur, ...fixes[i] };
    });
    expect(decideLiveEligibility(cur as typeof ok).reason).toBe('protocol-mismatch');
  });
});

describe('decideMediaAttempt', () => {
  type Row = [
    string,
    MediaPreference,
    MediaPreference | undefined,
    boolean,
    boolean,
    boolean,
    boolean,
    LiveRxState | undefined,
    MediaAttempt['attempt'],
    MediaAttempt['reason'],
    boolean,
  ];
  const w = 'webrtc-first' as const;
  const l = 'live-first' as const;
  const rows: Row[] = [
    ['w/w, nothing ended', w, w, true, true, false, false, undefined, 'webrtc', 'first', false],
    ['w/l, peer asks live', w, l, true, true, false, false, undefined, 'live', 'first', false],
    ['w/undefined', w, undefined, true, true, false, false, undefined, 'webrtc', 'first', false],
    ['w/w, webrtc ended', w, w, true, true, true, false, undefined, 'live', 'fallback', false],
    ['w/w, peer live connecting ends webrtc', w, w, true, true, false, false, 'connecting', 'live', 'fallback', false],
    ['w/w, peer live connected ends webrtc', w, w, true, true, false, false, 'connected', 'live', 'fallback', false],
    ['l/l, peer live failed', l, l, true, true, false, false, 'failed', 'webrtc', 'fallback', false],
    ['l/l, live ended, peer connected does not end webrtc', l, l, true, true, false, true, 'connected', 'webrtc', 'fallback', false],
    ['w/w, both ended', w, w, true, true, true, true, undefined, 'webrtc', 'all-ended-restart', true],
    ['l/l, webrtc ended, peer failed', l, l, true, true, true, false, 'failed', 'live', 'all-ended-restart', true],
    ['w/w, live ineligible, webrtc ended (restart webrtc)', w, w, true, false, true, false, undefined, 'webrtc', 'all-ended-restart', true],
    ['w/w, webrtc ineligible', w, w, false, true, false, false, undefined, 'live', 'first', false],
    ['w/w, none eligible', w, w, false, false, false, false, undefined, 'none', 'none-eligible', false],
    ['l/w, webrtc ineligible and live ended', l, w, false, true, false, true, undefined, 'live', 'all-ended-restart', true],
  ];
  it.each(rows)('%s', (_n, my, peer, we, le, ew, el, prx, attempt, reason, clear) => {
    expect(
      decideMediaAttempt({
        myPreference: my,
        peerPreference: peer,
        webrtcEligible: we,
        liveEligible: le,
        ended: { webrtc: ew, live: el },
        peerLiveRx: prx,
      }),
    ).toEqual({
      attempt,
      order: my === l || peer === l ? l : w,
      clearEnded: clear,
      reason,
    });
  });

  it('the order is live-first when only the peer asks for it', () => {
    expect(
      decideMediaAttempt({
        myPreference: w,
        peerPreference: l,
        webrtcEligible: true,
        liveEligible: true,
        ended: { webrtc: false, live: false },
        peerLiveRx: undefined,
      }).order,
    ).toBe('live-first');
  });
});

describe('computeSignalsTargets — the carrier-coverage invariant', () => {
  /**
   * The invariant, stated as a test: no present peer may be excluded from
   * the signals carrier unless WebRTC is actually connected for them.
   */
  it('leaves no present peer without a carrier', () => {
    const presentPeers = ['a', 'b', 'c', 'd'];
    const openConnections = {
      a: { connected: true },
      b: { connected: false },
      c: { connected: false },
      // d has no entry at all
    };

    const targets = computeSignalsTargets({ presentPeers, openConnections, liveLinks: {}, preference: 'webrtc-first' });

    for (const peer of presentPeers) {
      const covered =
        targets.has(peer) || openConnections[peer as 'a']?.connected === true;
      expect(covered, `${peer} has no carrier`).toBe(true);
    }
  });

  it('keeps sending signals through a negotiation (make-before-break)', () => {
    // This is the regression the old `!connections[pubkey]` test produced:
    // the entry is installed at signaling-start with connected: false, so
    // the peer dropped out of the signals carrier before WebRTC could
    // carry anything — a silence window on every attempt, reopened on
    // every retry (§3.1a).
    const targets = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: false } },
      liveLinks: {},
      preference: 'webrtc-first',
    });

    expect(targets.has('peer')).toBe(true);
  });

  it('stands down once WebRTC is connected', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: true } },
      liveLinks: {},
      preference: 'webrtc-first',
    });

    expect(targets.has('peer')).toBe(false);
  });

  it('resumes when a connected peer drops back to not-connected', () => {
    const before = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: true } },
      liveLinks: {},
      preference: 'webrtc-first',
    });
    const after = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: false } },
      liveLinks: {},
      preference: 'webrtc-first',
    });

    expect(before.has('peer')).toBe(false);
    expect(after.has('peer')).toBe(true);
  });

  it('carries a peer with a wedged connected:false entry', () => {
    // §3.1(c): the entry that outlives its RTCPeerConnection. Phase 1's
    // routing fixes clear it, but even if one survives, the peer keeps a
    // carrier rather than going permanently silent.
    const targets = computeSignalsTargets({
      presentPeers: ['ghost'],
      openConnections: { ghost: { connected: false } },
      liveLinks: {},
      preference: 'webrtc-first',
    });

    expect(targets.has('ghost')).toBe(true);
  });

  it('never targets a peer who is not present', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['a'],
      openConnections: { a: { connected: false }, gone: { connected: false } },
      liveLinks: {},
      preference: 'webrtc-first',
    });

    expect([...targets]).toEqual(['a']);
  });

  it('is empty when every present peer is on WebRTC', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['a', 'b'],
      openConnections: { a: { connected: true }, b: { connected: true } },
      liveLinks: {},
      preference: 'webrtc-first',
    });

    expect(targets.size).toBe(0);
  });
});

describe('computeSignalsTargets with live links', () => {
  it('a present peer with a connected live link is not a target', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: {},
      liveLinks: { peer: LINK('connected', 'connected') },
      preference: 'webrtc-first',
    });
    expect(targets.has('peer')).toBe(false);
  });

  it('a peer with our rx half only is still a target', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: {},
      liveLinks: { peer: LINK('connected', undefined) },
      preference: 'live-first',
    });
    expect(targets.has('peer')).toBe(true);
  });
});

describe('decideWebrtcEligibility — one predicate for both handshake ends (Round 3 item 2)', () => {
  const ROLES = ['initiator', 'acceptor'] as const;

  const eligibleBase = (role: (typeof ROLES)[number]): WebrtcEligibilityInputs => ({
    role,
    hostHasWebrtc: true,
    attempt: 'webrtc',
    conversationActive: true,
    peerWebrtcDisabled: false,
    webrtcGloballyDisabled: false,
    peerCapsKnown: true,
    peerHasSdpFsmCap: true,
  });

  // role × conjunct: flipping any single conjunct makes the peer
  // ineligible with that conjunct's reason, identically for both roles.
  // Inverting a conjunct inside the policy fails the corresponding row —
  // the reviewer's mutation check.
  //
  // `peerCapsKnown: true` on every other row is the regression guard for
  // the caps race (D2): a genuinely old peer (`peerHasSdpFsmCap: false`
  // with `peerCapsKnown: true`) must still resolve to
  // `peer-lacks-sdp-fsm-cap`, not the new caps-unknown reason.
  const conjunctRows: Array<
    [Partial<WebrtcEligibilityInputs>, string]
  > = [
    [{ hostHasWebrtc: false }, 'host-lacks-webrtc'],
    [{ attempt: 'live' }, 'attempting-other-carrier'],
    [{ attempt: 'none' }, 'attempting-other-carrier'],
    [{ conversationActive: false }, 'conversation-inactive'],
    [{ webrtcGloballyDisabled: true }, 'webrtc-globally-disabled'],
    [{ peerWebrtcDisabled: true }, 'peer-webrtc-disabled'],
    [{ peerCapsKnown: false }, 'peer-caps-unknown'],
    [{ peerHasSdpFsmCap: false }, 'peer-lacks-sdp-fsm-cap'],
  ];

  for (const role of ROLES) {
    it(`${role}: all conjuncts holding is eligible`, () => {
      expect(decideWebrtcEligibility(eligibleBase(role))).toEqual({
        eligible: true,
        reason: 'all-conjuncts-hold',
      });
    });

    it.each(conjunctRows)(
      `${role}: %o → ineligible (%s)`,
      (flip, reason) => {
        expect(decideWebrtcEligibility({ ...eligibleBase(role), ...flip })).toEqual({
          eligible: false,
          reason,
        });
      },
    );
  }

  it('is symmetric by decision: the acceptor requires conversationActive too (the declared behavior change)', () => {
    // Before the predicate, the acceptor omitted this conjunct — an
    // inactive-conversation node would answer an InitRequest and stand
    // up the very connection the module toggle exists to prevent.
    expect(
      decideWebrtcEligibility({
        ...eligibleBase('acceptor'),
        conversationActive: false,
      }).eligible,
    ).toBe(false);
  });

  it('answers identically for both roles on every single-conjunct flip', () => {
    for (const [flip] of conjunctRows) {
      expect(
        decideWebrtcEligibility({ ...eligibleBase('initiator'), ...flip }),
      ).toEqual(
        decideWebrtcEligibility({ ...eligibleBase('acceptor'), ...flip }),
      );
    }
  });

  it('reason precedence: conversation, then kill switch, then per-peer, then caps-known, then capability', () => {
    expect(
      decideWebrtcEligibility({
        role: 'initiator',
        hostHasWebrtc: true,
        attempt: 'webrtc',
        conversationActive: false,
        webrtcGloballyDisabled: true,
        peerWebrtcDisabled: true,
        peerCapsKnown: false,
        peerHasSdpFsmCap: false,
      }).reason,
    ).toBe('conversation-inactive');
    expect(
      decideWebrtcEligibility({
        role: 'initiator',
        hostHasWebrtc: true,
        attempt: 'webrtc',
        conversationActive: true,
        webrtcGloballyDisabled: true,
        peerWebrtcDisabled: true,
        peerCapsKnown: false,
        peerHasSdpFsmCap: false,
      }).reason,
    ).toBe('webrtc-globally-disabled');
    expect(
      decideWebrtcEligibility({
        role: 'initiator',
        hostHasWebrtc: true,
        attempt: 'webrtc',
        conversationActive: true,
        webrtcGloballyDisabled: false,
        peerWebrtcDisabled: true,
        peerCapsKnown: false,
        peerHasSdpFsmCap: false,
      }).reason,
    ).toBe('peer-webrtc-disabled');
    // Unknown caps (the D2 race) outranks a stale "lacks the capability"
    // reading: until the payload arrives we cannot tell a race from a
    // genuinely old build, so caps-unknown wins the precedence.
    expect(
      decideWebrtcEligibility({
        role: 'initiator',
        hostHasWebrtc: true,
        attempt: 'webrtc',
        conversationActive: true,
        webrtcGloballyDisabled: false,
        peerWebrtcDisabled: false,
        peerCapsKnown: false,
        peerHasSdpFsmCap: false,
      }).reason,
    ).toBe('peer-caps-unknown');
  });
});
