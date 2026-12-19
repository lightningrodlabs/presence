import { describe, expect, it } from 'vitest';
import { describePresentPerson, groupPeople } from '../people-list-policy';

describe('groupPeople', () => {
  it('lists a present peer as present, whatever its WebRTC state', () => {
    expect(groupPeople({ known: ['b', 'a'], present: ['b'], blocked: [] })).toEqual({
      present: ['b'],
      absent: ['a'],
      blocked: [],
    });
  });

  it('lists a peer present by media alone, though not yet known', () => {
    expect(groupPeople({ known: [], present: ['m'], blocked: [] }).present).toEqual(['m']);
  });

  it('puts a blocked agent in blocked only, present or not', () => {
    expect(groupPeople({ known: ['a', 'x'], present: ['x'], blocked: ['x'] })).toEqual({
      present: [],
      absent: ['a'],
      blocked: ['x'],
    });
  });

  it('leaves out an agent blocked in another room (the block list is per tab)', () => {
    expect(groupPeople({ known: ['a'], present: [], blocked: ['elsewhere'] })).toEqual({
      present: [],
      absent: ['a'],
      blocked: [],
    });
  });

  it('sorts each group by pubkey', () => {
    expect(groupPeople({ known: ['c', 'a', 'b'], present: ['c', 'a'], blocked: [] })).toEqual({
      present: ['a', 'c'],
      absent: ['b'],
      blocked: [],
    });
  });
});

describe('describePresentPerson', () => {
  it.each([
    ['webrtc', undefined, 'none', 'WebRTC'],
    ['signals', undefined, 'none', 'signals'],
    ['signals', 'connecting video…', 'x', 'signals · connecting video…'],
    ['webrtc', 'no audio — reconnecting…', 'x', 'WebRTC · no audio — reconnecting…'],
    // The tab has no Reconnect control.
    ['signals', "can't connect — try Reconnect", 'silent-act', "signals · can't connect"],
    ['signals', "can't connect", 'silent-act-no-control', "signals · can't connect"],
  ] as const)('carrier=%s line=%s reason=%s -> %s', (carrier, statusLine, reason, want) => {
    expect(describePresentPerson({ carrier, tile: { statusLine, reason } })).toBe(want);
  });
});
