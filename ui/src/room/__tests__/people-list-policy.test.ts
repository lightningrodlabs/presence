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
    [true, undefined, 'WebRTC'],
    [false, undefined, 'signals'],
    [false, 'connecting video…', 'signals · connecting video…'],
    [true, 'no audio — reconnecting…', 'WebRTC · no audio — reconnecting…'],
  ])('connected=%s line=%s -> %s', (webrtcConnected, tileStatusLine, want) => {
    expect(describePresentPerson({ webrtcConnected, tileStatusLine })).toBe(want);
  });
});
