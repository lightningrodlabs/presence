// Copied from Moss `src/renderer/src/groups/elements/foyer-time.test.ts` at
// 3ae5522c. Changes: foyerTime -> hearthTime; `now` is a required argument.
import { describe, expect, it } from 'vitest';
import { hearthTime } from '../elements/hearth-time.js';

describe('hearthTime', () => {
  const now = new Date(2026, 11, 12, 9, 30).getTime();

  it('shows only the clock time for today', () => {
    expect(hearthTime(new Date(2026, 11, 12, 8, 5).getTime(), now, 'en-GB')).toMatch(/^0?8:05$/);
  });

  it('adds the weekday for another day', () => {
    const shown = hearthTime(new Date(2026, 11, 11, 18, 5).getTime(), now, 'en-GB');
    expect(shown).toContain('Fri');
    expect(shown).toContain('18:05');
  });

  it('adds the date when the weekday alone is ambiguous', () => {
    const shown = hearthTime(new Date(2026, 11, 5, 18, 5).getTime(), now, 'en-GB');
    expect(shown).toContain('5 Dec');
    expect(shown).toContain('18:05');
    expect(hearthTime(new Date(2026, 11, 6, 18, 5).getTime(), now, 'en-GB')).toContain('Sun');
  });
});
