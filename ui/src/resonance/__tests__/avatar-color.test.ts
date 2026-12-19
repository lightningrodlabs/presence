import { describe, expect, it } from 'vitest';
import { AVATAR_TOKENS, avatarColor, initials } from '../avatar-color';

describe('avatarColor', () => {
  it('gives the same token for the same key', () => {
    expect(avatarColor('presence-0011')).toBe(avatarColor('presence-0011'));
  });

  it('uses all seven tokens over 100 keys', () => {
    const used = new Set(Array.from({ length: 100 }, (_, i) => avatarColor(`key-${i}`)));
    expect(AVATAR_TOKENS).toHaveLength(7);
    expect([...used].sort()).toEqual([...AVATAR_TOKENS].sort());
  });
});

describe('initials', () => {
  it.each([
    ['Ana Ruiz', 'AR'],
    ['cameron', 'C'],
    ['  Riverside  Co-op  ', 'RC'],
    ['Ana Maria Ruiz', 'AR'],
    ['', ''],
  ])('%j gives %j', (name, expected) => {
    expect(initials(name)).toBe(expected);
  });
});
