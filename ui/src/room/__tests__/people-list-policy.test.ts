import { describe, expect, it } from 'vitest';
import {
  describeAbsentPerson,
  describePresentPerson,
  groupPeople,
  personBadges,
} from '../people-list-policy';

describe('groupPeople', () => {
  it('lists a present peer as present, whatever its WebRTC state', () => {
    expect(groupPeople({ self: 'me', known: ['b', 'a'], present: ['b'], blocked: [] })).toEqual({
      present: ['me', 'b'],
      absent: ['a'],
      blocked: [],
    });
  });

  it('lists a peer present by media alone, though not yet known', () => {
    expect(groupPeople({ self: 'me', known: [], present: ['m'], blocked: [] }).present).toEqual(['me', 'm']);
  });

  it('puts a blocked agent in blocked only, present or not', () => {
    expect(groupPeople({ self: 'me', known: ['a', 'x'], present: ['x'], blocked: ['x'] })).toEqual({
      present: ['me'],
      absent: ['a'],
      blocked: ['x'],
    });
  });

  it('leaves out an agent blocked in another room (the block list is per tab)', () => {
    expect(groupPeople({ self: 'me', known: ['a'], present: [], blocked: ['elsewhere'] })).toEqual({
      present: ['me'],
      absent: ['a'],
      blocked: [],
    });
  });

  it('lists this user first and only once, even if the inputs name them', () => {
    expect(groupPeople({ self: 'me', known: ['me', 'a'], present: ['me', 'a'], blocked: ['me'] })).toEqual({
      present: ['me', 'a'],
      absent: [],
      blocked: [],
    });
  });

  it('sorts each group by pubkey, after this user', () => {
    expect(groupPeople({ self: 'me', known: ['c', 'a', 'b'], present: ['c', 'a'], blocked: [] })).toEqual({
      present: ['me', 'a', 'c'],
      absent: ['b'],
      blocked: [],
    });
  });
});

describe('describePresentPerson', () => {
  it.each([
    ['webrtc', undefined, 'none', 'WebRTC'],
    ['signals', undefined, 'none', 'Signals'],
    ['signals', 'connecting video…', 'x', 'Signals · connecting video…'],
    ['webrtc', 'no audio — reconnecting…', 'x', 'WebRTC · no audio — reconnecting…'],
    // The tab has no Reconnect control.
    ['signals', "can't connect — try Reconnect", 'silent-act', "Signals · can't connect"],
    ['signals', "can't connect", 'silent-act-no-control', "Signals · can't connect"],
  ] as const)('carrier=%s line=%s reason=%s -> %s', (carrier, statusLine, reason, want) => {
    expect(describePresentPerson({ carrier, tile: { statusLine, reason } })).toBe(want);
  });
});

describe('personBadges', () => {
  const none = {
    micMuted: false,
    cameraOn: true,
    handRaised: false,
    sharingScreen: false,
    transcribing: false,
    mutedByYou: false,
  };
  it('shows nothing for a person with the mic and camera on and nothing else', () => {
    expect(personBadges(none)).toEqual([]);
  });
  it('shows nothing for an unknown camera state', () => {
    expect(personBadges({ ...none, cameraOn: undefined })).toEqual([]);
  });
  it('shows every badge, in order', () => {
    expect(
      personBadges({
        micMuted: true,
        cameraOn: false,
        handRaised: true,
        sharingScreen: true,
        transcribing: true,
        mutedByYou: true,
      })
    ).toEqual(['mic-muted', 'camera-off', 'hand-raised', 'sharing-screen', 'transcribing', 'muted-by-you']);
  });
});

describe('describeAbsentPerson', () => {
  it.each([
    [undefined, 'not in the room'],
    [1_000_000 - 59_999, 'last seen under a minute ago'],
    [1_000_000 - 60_000, 'last seen 1 min ago'],
    [1_000_000 - 59 * 60_000 - 59_999, 'last seen 59 min ago'],
    [1_000_000 - 60 * 60_000, 'last seen 1 h ago'],
    // A stamp after now (a clock step back) reads as just now.
    [1_000_000 + 5_000, 'last seen under a minute ago'],
  ])('lastSeen=%s -> %s', (lastSeen, want) => {
    expect(describeAbsentPerson(lastSeen, 1_000_000)).toBe(want);
  });
});
