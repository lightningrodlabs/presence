import { describe, expect, it } from 'vitest';
import type { HearthMessage } from '../../hearth/hearth-stream';
import { channelIdFromName, MAX_CHANNELS, summarizeChannels } from '../channel-policy';

const me = 'uhCAkme';
const peer = 'uhCAkpeer';
const msg = (created: number, channel?: string, from = peer): HearthMessage => ({
  created, text: 't' + created, channel, from, received: created,
});
const base = { messages: [] as HearthMessage[], created: [] as string[], lastRead: {}, myPubKey: me };

describe('summarizeChannels', () => {
  it('empty input gives general', () => {
    expect(summarizeChannels(base)).toEqual([{ id: 'general', unread: 0 }]);
  });
  it('a message without channel counts in general', () => {
    const m = msg(5);
    expect(summarizeChannels({ ...base, messages: [m] })).toEqual([{ id: 'general', last: m, unread: 1 }]);
  });
  it('own messages are not unread', () => {
    const m = msg(5, 'a', me);
    expect(summarizeChannels({ ...base, messages: [m] })[1]).toEqual({ id: 'a', last: m, unread: 0 });
  });
  it('unread counts only above the read mark', () => {
    const r = summarizeChannels({ ...base, messages: [msg(1, 'a'), msg(2, 'a'), msg(3, 'a')], lastRead: { a: 2 } });
    expect(r.find((c) => c.id === 'a')!.unread).toBe(1);
  });
  it('orders general, then newest, then empty channels by name', () => {
    const r = summarizeChannels({
      ...base,
      messages: [msg(1, 'old'), msg(9, 'new')],
      created: ['zed', 'alpha'],
    });
    expect(r.map((c) => c.id)).toEqual(['general', 'new', 'old', 'alpha', 'zed']);
  });
  it('skips invalid ids', () => {
    expect(summarizeChannels({ ...base, messages: [msg(1, 'Bad Id')], created: ['x y'] }).map((c) => c.id)).toEqual(['general']);
  });
  it('caps at MAX_CHANNELS keeping the newest', () => {
    const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1, 'c' + i));
    const r = summarizeChannels({ ...base, messages });
    expect(r).toHaveLength(MAX_CHANNELS);
    expect(r[0].id).toBe('general');
    expect(r[1].id).toBe('c59');
    expect(r.map((c) => c.id)).not.toContain('c0');
    expect(r.map((c) => c.id)).toContain('c11');
  });
});

describe('channelIdFromName', () => {
  it('normalizes', () => {
    expect(channelIdFromName('Off topic!')).toBe('off-topic');
    expect(channelIdFromName('a_b c')).toBe('a-b-c');
  });
  it('refuses empty results', () => {
    expect(channelIdFromName('!!!')).toBeUndefined();
    expect(channelIdFromName('-x')).toBeUndefined();
  });
  it('cuts to 40', () => {
    expect(channelIdFromName('a'.repeat(60))).toBe('a'.repeat(40));
  });
});
