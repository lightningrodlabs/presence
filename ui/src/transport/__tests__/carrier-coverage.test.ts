import { describe, it, expect } from 'vitest';
import {
  carrierFor,
  computeScreenSignalsTargets,
  computeSignalsTargets,
  decideWebrtcEligibility,
} from '../carrier-coverage';
import { CAP_SCREEN_FILMSTRIP } from '../wire-contract';
import type {
  WebrtcEligibilityInputs,
  WebrtcSlot,
} from '../carrier-coverage';

describe('carrierFor — one carrier owns each present peer', () => {
  const table: Array<[string, WebrtcSlot | undefined, ReturnType<typeof carrierFor>]> = [
    [
      'no WebRTC attempt at all',
      undefined,
      { carrier: 'signals', reason: 'no-webrtc-attempt' },
    ],
    [
      'negotiation started but not connected',
      { connected: false },
      { carrier: 'signals', reason: 'webrtc-not-yet-connected' },
    ],
    [
      'WebRTC up (ICE + DTLS)',
      { connected: true },
      { carrier: 'webrtc', reason: 'webrtc-connected' },
    ],
  ];

  it.each(table)('%s', (_label, slot, expected) => {
    expect(carrierFor(slot)).toEqual(expected);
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

    const targets = computeSignalsTargets({ presentPeers, openConnections });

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
    });

    expect(targets.has('peer')).toBe(true);
  });

  it('stands down once WebRTC is connected', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: true } },
    });

    expect(targets.has('peer')).toBe(false);
  });

  it('resumes when a connected peer drops back to not-connected', () => {
    const before = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: true } },
    });
    const after = computeSignalsTargets({
      presentPeers: ['peer'],
      openConnections: { peer: { connected: false } },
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
    });

    expect(targets.has('ghost')).toBe(true);
  });

  it('never targets a peer who is not present', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['a'],
      openConnections: { a: { connected: false }, gone: { connected: false } },
    });

    expect([...targets]).toEqual(['a']);
  });

  it('is empty when every present peer is on WebRTC', () => {
    const targets = computeSignalsTargets({
      presentPeers: ['a', 'b'],
      openConnections: { a: { connected: true }, b: { connected: true } },
    });

    expect(targets.size).toBe(0);
  });
});

describe('computeScreenSignalsTargets — screen share over signals (spec D5/D6)', () => {
  const capable = (): ReadonlySet<string> => new Set([CAP_SCREEN_FILMSTRIP]);
  const table: Array<
    [string, Parameters<typeof computeScreenSignalsTargets>[0], string[]]
  > = [
    [
      'a present capable peer with no screen slot is a target',
      { presentPeers: ['a'], screenOutgoingConnections: {}, peerCaps: capable },
      ['a'],
    ],
    [
      'a connected outgoing screen slot means WebRTC carries the share',
      {
        presentPeers: ['a'],
        screenOutgoingConnections: { a: { connected: true } },
        peerCaps: capable,
      },
      [],
    ],
    [
      'a screen slot that is not connected yet leaves the peer on signals',
      {
        presentPeers: ['a'],
        screenOutgoingConnections: { a: { connected: false } },
        peerCaps: capable,
      },
      ['a'],
    ],
    [
      'a present peer without the capability is not a target',
      {
        presentPeers: ['a'],
        screenOutgoingConnections: {},
        peerCaps: () => new Set<string>(),
      },
      [],
    ],
    [
      'a capable peer that is not present is not a target',
      { presentPeers: [], screenOutgoingConnections: {}, peerCaps: capable },
      [],
    ],
    [
      'empty inputs give an empty set',
      {
        presentPeers: [],
        screenOutgoingConnections: {},
        peerCaps: () => new Set<string>(),
      },
      [],
    ],
  ];
  it.each(table)('%s', (_name, input, expected) => {
    expect([...computeScreenSignalsTargets(input)]).toEqual(expected);
  });
});

describe('decideWebrtcEligibility — one predicate for both handshake ends (Round 3 item 2)', () => {
  const ROLES = ['initiator', 'acceptor'] as const;

  const eligibleBase = (role: (typeof ROLES)[number]): WebrtcEligibilityInputs => ({
    role,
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
        conversationActive: true,
        webrtcGloballyDisabled: false,
        peerWebrtcDisabled: false,
        peerCapsKnown: false,
        peerHasSdpFsmCap: false,
      }).reason,
    ).toBe('peer-caps-unknown');
  });

  // The join race (2026-12-20 five-seat call): the acceptor often has no
  // conversation payload for the initiator when its first InitRequest
  // arrives. The request carries the initiator's caps, and they stand in
  // for the payload only while the payload is unknown.
  describe('caps carried in the InitRequest (payload not yet received)', () => {
    const unknownPayload: WebrtcEligibilityInputs = {
      role: 'acceptor',
      conversationActive: true,
      peerWebrtcDisabled: false,
      webrtcGloballyDisabled: false,
      peerCapsKnown: false,
      peerHasSdpFsmCap: false,
    };

    it('request declares sdp-fsm → eligible', () => {
      expect(
        decideWebrtcEligibility({ ...unknownPayload, initRequestSdpFsmCap: true }),
      ).toEqual({ eligible: true, reason: 'all-conjuncts-hold' });
    });

    it('request declares caps without sdp-fsm → lacks the capability, not unknown', () => {
      expect(
        decideWebrtcEligibility({ ...unknownPayload, initRequestSdpFsmCap: false }),
      ).toEqual({ eligible: false, reason: 'peer-lacks-sdp-fsm-cap' });
    });

    it('control: request declares nothing → still caps-unknown', () => {
      expect(
        decideWebrtcEligibility({ ...unknownPayload, initRequestSdpFsmCap: undefined }),
      ).toEqual({ eligible: false, reason: 'peer-caps-unknown' });
    });

    it('a known payload outranks the request in both directions', () => {
      expect(
        decideWebrtcEligibility({
          ...unknownPayload,
          peerCapsKnown: true,
          peerHasSdpFsmCap: false,
          initRequestSdpFsmCap: true,
        }),
      ).toEqual({ eligible: false, reason: 'peer-lacks-sdp-fsm-cap' });
      expect(
        decideWebrtcEligibility({
          ...unknownPayload,
          peerCapsKnown: true,
          peerHasSdpFsmCap: true,
          initRequestSdpFsmCap: false,
        }),
      ).toEqual({ eligible: true, reason: 'all-conjuncts-hold' });
    });

    it('an initiator has no request: the field is ignored there', () => {
      expect(
        decideWebrtcEligibility({
          ...unknownPayload,
          role: 'initiator',
          initRequestSdpFsmCap: true,
        }),
      ).toEqual({ eligible: false, reason: 'peer-caps-unknown' });
    });

    it('the earlier conjuncts still win over the request', () => {
      for (const [flip, reason] of conjunctRows.slice(0, 3)) {
        expect(
          decideWebrtcEligibility({
            ...unknownPayload,
            initRequestSdpFsmCap: true,
            ...flip,
          }),
        ).toEqual({ eligible: false, reason });
      }
    });
  });
});
