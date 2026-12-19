import { describe, expect, it } from 'vitest';
import { describePresentPerson, groupPeople } from '../people-list-policy';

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
