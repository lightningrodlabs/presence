import { describe, expect, it } from 'vitest';
import type { StoredTranscript } from '../store';
import { lastModifiedOf, searchTranscripts } from '../search';

function frame(speaker: string, seq: number, committedAtMs: number, text: string) {
  return { speaker, transcriber: speaker, seq, tStart: 0, tEnd: 1000, committedAtMs, text };
}

function transcript(id: string, frames: ReturnType<typeof frame>[], endedAt?: number): StoredTranscript {
  return { id, roomKey: 'r', roomName: 'Room', startedAt: 1000, endedAt, frames, labels: { alice: 'Budget Alice', bob: 'Bob' } };
}

const a = transcript('a', [
  frame('alice', 0, 10_000, 'the budget is the budget'),
  frame('bob', 0, 20_000, 'no budget talk please'),
  frame('alice', 1, 30_000, 'axb and a.b'),
]);
const b = transcript('b', [frame('bob', 0, 5_000, 'nothing here')]);

describe('searchTranscripts', () => {
  it('gives one match per occurrence, with the line, its time and its speaker', () => {
    const [hit] = searchTranscripts([a], 'budget', { maxMatches: 10 });
    expect(hit.transcript.id).toBe('a');
    expect(hit.total).toBe(3);
    expect(hit.matches.map((m) => [m.line, m.ts, m.label])).toEqual([
      [0, 10_000, 'Budget Alice'],
      [0, 10_000, 'Budget Alice'],
      [1, 20_000, 'Bob'],
    ]);
    expect(hit.matches[0]).toMatchObject({ before: 'the ', match: 'budget', after: ' is the budget' });
  });

  it('ignores case and keeps the text as written', () => {
    const [hit] = searchTranscripts([a], 'BUDGET', { maxMatches: 10 });
    expect(hit.matches[0].match).toBe('budget');
  });

  it('matches regex characters literally', () => {
    const [hit] = searchTranscripts([a], 'a.b', { maxMatches: 10 });
    expect(hit.total).toBe(1);
    expect(hit.matches[0].before).toBe('axb and ');
  });

  it('returns nothing for an empty or blank query', () => {
    expect(searchTranscripts([a], '', { maxMatches: 10 })).toEqual([]);
    expect(searchTranscripts([a], '   ', { maxMatches: 10 })).toEqual([]);
  });

  it('does not match speaker names', () => {
    expect(searchTranscripts([b], 'bob', { maxMatches: 10 })).toEqual([]);
  });

  it('caps the matches kept and counts them all', () => {
    const [hit] = searchTranscripts([a], 'budget', { maxMatches: 2 });
    expect(hit.matches).toHaveLength(2);
    expect(hit.total).toBe(3);
  });

  it('keeps the list order and leaves out transcripts without a match or frames', () => {
    const empty = transcript('e', []);
    const c = transcript('c', [frame('bob', 0, 1, 'budget again')]);
    expect(searchTranscripts([c, empty, b, a], 'budget', { maxMatches: 1 }).map((h) => h.transcript.id)).toEqual(['c', 'a']);
  });

  it('cuts long context around the match', () => {
    const long = transcript('l', [frame('bob', 0, 1, `${'x'.repeat(200)} budget ${'y'.repeat(200)}`)]);
    const [m] = searchTranscripts([long], 'budget', { maxMatches: 1 })[0].matches;
    expect(m.before.startsWith('…')).toBe(true);
    expect(m.after.endsWith('…')).toBe(true);
    expect(m.before.length).toBeLessThan(60);
  });
});

describe('lastModifiedOf', () => {
  it('is the end of the visit, else its newest frame', () => {
    expect(lastModifiedOf(transcript('x', [frame('bob', 0, 5, 'hi')], 99))).toBe(99);
    expect(lastModifiedOf(a)).toBe(30_000);
    expect(lastModifiedOf(transcript('e', []))).toBe(1000);
  });
});

describe('a line whose lowercase form has another length', () => {
  it('cuts the match at the right characters', () => {
    const t = transcript('i', [frame('alice', 0, 10_000, '\u0130\u0130\u0130\u0130 Budget here')]);
    const [r] = searchTranscripts([t], 'budget', { maxMatches: 5 });
    expect(r.matches[0]).toMatchObject({ before: '\u0130\u0130\u0130\u0130 ', match: 'Budget', after: ' here' });
  });
});
