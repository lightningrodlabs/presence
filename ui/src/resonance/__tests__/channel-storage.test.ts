import { describe, expect, it } from 'vitest';
import { channelStorage } from '../channel-storage';

function fake() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe('channelStorage', () => {
  it('round-trips created channels, without duplicates', () => {
    const s = fake();
    const c = channelStorage(s, 'space1');
    c.addCreated('a'); c.addCreated('b'); c.addCreated('a');
    expect(channelStorage(s, 'space1').created()).toEqual(['a', 'b']);
  });
  it('round-trips read marks', () => {
    const s = fake();
    channelStorage(s, 'space1').markRead('a', 7);
    expect(channelStorage(s, 'space1').lastRead()).toEqual({ a: 7 });
  });
  it('a smaller created does not lower a mark', () => {
    const c = channelStorage(fake(), 'k');
    c.markRead('a', 9); c.markRead('a', 3);
    expect(c.lastRead()).toEqual({ a: 9 });
  });
  it('keeps spaces apart', () => {
    const s = fake();
    channelStorage(s, 'one').addCreated('a');
    expect(channelStorage(s, 'two').created()).toEqual([]);
  });
  it('ignores invalid stored ids and malformed data', () => {
    const s = fake();
    s.setItem('presence:channels:k', JSON.stringify(['ok', 'Bad Id', 5]));
    s.setItem('presence:channelRead:k', JSON.stringify({ ok: 4, 'Bad Id': 2, x: 'no', y: -1 }));
    const c = channelStorage(s, 'k');
    expect(c.created()).toEqual(['ok']);
    expect(c.lastRead()).toEqual({ ok: 4 });
    s.setItem('presence:channels:k', '{nope');
    expect(c.created()).toEqual([]);
  });
  it('ignores invalid ids on write', () => {
    const c = channelStorage(fake(), 'k');
    c.addCreated('Bad Id'); c.markRead('Bad Id', 1);
    expect(c.created()).toEqual([]);
    expect(c.lastRead()).toEqual({});
  });
  it('markRead says whether it wrote', () => {
    const c = channelStorage(fake(), 'k');
    expect(c.markRead('a', 5)).toBe(true);
    expect(c.markRead('a', 5)).toBe(false);
    expect(c.markRead('a', 2)).toBe(false);
    expect(c.markRead('a', 6)).toBe(true);
    expect(c.markRead('Bad Id', 1)).toBe(false);
  });
});
