/**
 * The speaker view's layout input (spec 2026-12-19, section 3): which tile
 * the room shows maximized, kept apart from the hand-maximized tile so that
 * un-maximizing returns to the speaker.
 */
import { describe, it, expect } from 'vitest';
import { decideLayoutMaximized, selfTilePlacement } from '../room/layout';

const A = 'uhCAkA';
const B = 'uhCAkB';
const P = 'uhCAkP';
const base = {
  hand: undefined,
  handIsShare: false,
  speakerViewOn: false,
  compact: false,
  speaker: undefined,
  visibleShareCount: 0,
  firstTile: undefined,
};

describe('decideLayoutMaximized', () => {
  it.each([
    ['a hand-maximized tile, speaker view off', { hand: B }, { id: B, source: 'hand' }],
    ['a hand-maximized tile wins over the speaker', { hand: B, speakerViewOn: true, speaker: A }, { id: B, source: 'hand' }],
    ['a hand-maximized share wins with a share visible', { hand: B, speakerViewOn: true, speaker: A, visibleShareCount: 1 }, { id: B, source: 'hand' }],
    ['a hand-maximized tile wins in the compact frame', { hand: B, compact: true, speaker: A, firstTile: P }, { id: B, source: 'hand' }],
    ['speaker view on, no share, a speaker', { speakerViewOn: true, speaker: A }, { id: A, source: 'speaker' }],
    ['speaker view on, a visible share: stands down', { speakerViewOn: true, speaker: A, visibleShareCount: 1 }, { id: undefined, source: 'none' }],
    ['speaker view on, nobody has spoken: the grid', { speakerViewOn: true }, { id: undefined, source: 'none' }],
    ['speaker view on, nobody has spoken, a first tile: still the grid', { speakerViewOn: true, firstTile: P }, { id: undefined, source: 'none' }],
    ['speaker view off, a speaker: the grid', { speaker: A }, { id: undefined, source: 'none' }],
    ['a hand-maximized share is ignored in the compact frame: the speaker', { hand: 'share-wal-x', handIsShare: true, compact: true, speaker: A }, { id: A, source: 'speaker' }],
    ['a hand-maximized share is ignored in the compact frame: the fallback', { hand: 'share-wal-x', handIsShare: true, compact: true, firstTile: P }, { id: P, source: 'compact-fallback' }],
    ['control: a hand-maximized share wins outside the compact frame', { hand: 'share-wal-x', handIsShare: true, speakerViewOn: true, speaker: A }, { id: 'share-wal-x', source: 'hand' }],
    ['compact, a speaker, speaker view off', { compact: true, speaker: A }, { id: A, source: 'speaker' }],
    ['compact, a speaker, a visible share: the speaker stays', { compact: true, speaker: A, visibleShareCount: 1 }, { id: A, source: 'speaker' }],
    ['compact, no speaker: the first tile', { compact: true, firstTile: P }, { id: P, source: 'compact-fallback' }],
    ['compact, no speaker, alone: the own tile', { compact: true }, { id: 'my-own-stream', source: 'compact-fallback' }],
  ] as const)('%s', (_name, input, want) => {
    expect(decideLayoutMaximized({ ...base, ...input })).toEqual(want);
  });
});

describe('selfTilePlacement with the speaker view active', () => {
  it.each([
    ['full size becomes a thumbnail', { selfView: 'grid', otherTileCount: 2, speakerViewActive: true }, 'thumbnail'],
    ['a thumbnail stays a thumbnail', { selfView: 'thumbnail', otherTileCount: 2, speakerViewActive: true }, 'thumbnail'],
    ['hidden stays hidden', { selfView: 'hidden', otherTileCount: 2, speakerViewActive: true }, 'hidden'],
    ['control: full size without the speaker view stays in the grid', { selfView: 'grid', otherTileCount: 2, speakerViewActive: false }, 'grid'],
  ] as const)('%s', (_name, input, want) => {
    expect(selfTilePlacement(input)).toBe(want);
  });
});
