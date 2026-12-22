import { describe, expect, it } from 'vitest';
import { ManualClock } from '../clock.testing';
import { ProfileExchange } from '../profile-exchange';
import { PeerProfiles } from '../host/peer-profiles';
import { FakeKeyValueStore } from '../store-deps.testing';
import { initialPeerRecord, type PeerRecord } from '../peer-record';
import { PING_INTERVAL } from '../presence-policy';
import { parsePeerProfile, profileHash, type PeerProfileV1 } from '../peer-profile-policy';

const SELF = 'uhCAkself';
const A = 'uhCAkAAAA';

function setup(opts: { own?: PeerProfileV1 | undefined; sendRejects?: boolean } = {}) {
  const clock = new ManualClock(1_000_000);
  const storage = new FakeKeyValueStore();
  const writes = { count: 0 };
  const setItem = storage.setItem.bind(storage);
  storage.setItem = (k, v) => {
    writes.count++;
    setItem(k, v);
  };
  const cache = new PeerProfiles(storage, SELF);
  const records = new Map<string, PeerRecord>();
  const sent: Array<{ peer: string; chunk: string }> = [];
  let own: PeerProfileV1 | undefined = 'own' in opts ? opts.own : { nickname: 'Me', avatar: 'data:image/jpeg;base64,AA' };
  const exchange = new ProfileExchange({
    clock,
    ownProfile: () => own,
    ownBuild: () => undefined,
    peerProfiles: cache,
    send: async (peer, chunk) => {
      sent.push({ peer, chunk });
      if (opts.sendRejects) throw new Error('conductor refused');
    },
    peerRecord: peer => records.get(peer),
    ensurePeerRecord: peer => {
      let r = records.get(peer);
      if (!r) records.set(peer, (r = initialPeerRecord()));
      return r;
    },
  });
  return {
    writes,
    clock,
    cache,
    records,
    sent,
    exchange,
    setOwn: (p: PeerProfileV1 | undefined) => (own = p),
    msgs: () => sent.map(s => JSON.parse(s.chunk)),
  };
}

const ASK = JSON.stringify({ t: 'ask' });

describe('ProfileExchange.onPong', () => {
  it('an unknown hash sends one ask to that peer', () => {
    const { exchange, sent } = setup();
    exchange.onPong(A, 42);
    expect(sent).toEqual([{ peer: A, chunk: ASK }]);
  });

  it('the held hash sends nothing', () => {
    const { exchange, sent, cache } = setup();
    cache.set(A, { nickname: 'Ana' }, 42);
    exchange.onPong(A, 42);
    expect(sent).toEqual([]);
  });

  it('a hash that differs from the held one asks again', () => {
    const { exchange, sent, cache } = setup();
    cache.set(A, { nickname: 'Ana' }, 42);
    exchange.onPong(A, 43);
    expect(sent).toEqual([{ peer: A, chunk: ASK }]);
  });

  it('no hash sends nothing', () => {
    const { exchange, sent } = setup();
    exchange.onPong(A, undefined);
    expect(sent).toEqual([]);
  });

  it('a hash that is not a 32-bit unsigned integer is read as no hash', () => {
    const { exchange, sent } = setup();
    for (const bad of [1.5, -1, 2 ** 32, '42', null, {}]) exchange.onPong(A, bad as unknown as number);
    expect(sent).toEqual([]);
  });

  it('a rejected send does not throw out of onPong', async () => {
    const { exchange, sent } = setup({ sendRejects: true });
    expect(() => exchange.onPong(A, 42)).not.toThrow();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
  });

  // Hostile peer: a hash that changes on every pong. Asks stay at one per
  // peer per PING_INTERVAL, whatever the hashes (plan Review Focus).
  it('inside one interval, at most one ask per peer whatever the hashes', () => {
    const { exchange, sent, clock } = setup();
    for (let i = 0; i < 50; i++) {
      exchange.onPong(A, i);
      clock.advance(PING_INTERVAL / 50 - 1);
    }
    expect(sent).toHaveLength(1);
    exchange.onPong('uhCAkBBBB', 7);
    expect(sent.map(s => s.peer)).toEqual([A, 'uhCAkBBBB']);
  });

  it('after the interval, the next differing pong asks again', () => {
    const { exchange, sent, clock, records } = setup();
    exchange.onPong(A, 1);
    expect(records.get(A)?.profileAskedAt).toBe(clock.now());
    clock.advance(PING_INTERVAL - 1);
    exchange.onPong(A, 2);
    expect(sent).toHaveLength(1);
    clock.advance(1);
    exchange.onPong(A, 3);
    expect(sent).toHaveLength(2);
  });

  it('a lost answer is repaired on a later pong', () => {
    const { exchange, sent, clock, cache } = setup();
    exchange.onPong(A, 42); // the answer to this ask is lost
    clock.advance(PING_INTERVAL);
    exchange.onPong(A, 42);
    expect(sent).toHaveLength(2);
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 42, profile: { nickname: 'Ana' } }));
    clock.advance(PING_INTERVAL);
    exchange.onPong(A, 42);
    expect(sent).toHaveLength(2);
    expect(cache.get(A)?.hash).toBe(42);
  });
});

describe('ProfileExchange.ownHash', () => {
  it('is the hash of exactly the profile an ask answer sends', () => {
    const { exchange, msgs } = setup();
    const h = exchange.ownHash();
    exchange.onData(A, ASK);
    const [answer] = msgs();
    expect(answer.t).toBe('profile');
    expect(answer.h).toBe(h);
    expect(profileHash(answer.profile)).toBe(h);
  });

  it('holds for an own profile over the limits: both the hash and the answer are of the cut profile', () => {
    const { exchange, msgs } = setup({ own: { nickname: '  ' + 'n'.repeat(80), avatar: 'data:image/' + 'A'.repeat(10_000) } });
    const h = exchange.ownHash();
    exchange.onData(A, ASK);
    const [answer] = msgs();
    expect(answer.profile).toEqual({ nickname: 'n'.repeat(50) });
    expect(answer.h).toBe(h);
    expect(profileHash(answer.profile)).toBe(h);
    // The receiver's parse keeps exactly what was sent.
    expect(parsePeerProfile(answer.profile)).toEqual(answer.profile);
  });

  it('is undefined with no own profile, or one that does not parse', () => {
    expect(setup({ own: undefined }).exchange.ownHash()).toBeUndefined();
    expect(setup({ own: { nickname: '' } }).exchange.ownHash()).toBeUndefined();
  });
});

describe('ProfileExchange.onData', () => {
  it('ask sends the own profile with h = ownHash()', () => {
    const { exchange, sent, msgs } = setup();
    exchange.onData(A, ASK);
    expect(sent.map(s => s.peer)).toEqual([A]);
    expect(msgs()).toEqual([
      { t: 'profile', h: exchange.ownHash(), profile: { nickname: 'Me', avatar: 'data:image/jpeg;base64,AA' } },
    ]);
  });

  it('a second ask inside PING_INTERVAL sends nothing, and one after it sends again', () => {
    const { exchange, sent, clock, records } = setup();
    exchange.onData(A, ASK);
    expect(records.get(A)?.profileSentAt).toBe(clock.now());
    clock.advance(PING_INTERVAL - 1);
    exchange.onData(A, ASK);
    expect(sent).toHaveLength(1);
    clock.advance(1);
    exchange.onData(A, ASK);
    expect(sent).toHaveLength(2);
  });

  // Hostile peer: an ask on every tick (and faster). Answers stay at one
  // per peer per PING_INTERVAL.
  it('asks every 100 ms for 10 s give at most one answer per PING_INTERVAL', () => {
    const { exchange, sent, clock } = setup();
    for (let t = 0; t < 10_000; t += 100) {
      exchange.onData(A, ASK);
      clock.advance(100);
    }
    expect(sent.length).toBe(10_000 / PING_INTERVAL);
  });

  it('the answer limit is per peer', () => {
    const { exchange, sent } = setup();
    exchange.onData(A, ASK);
    exchange.onData('uhCAkBBBB', ASK);
    expect(sent.map(s => s.peer)).toEqual([A, 'uhCAkBBBB']);
  });

  it('an ask with no own profile sends nothing', () => {
    const { exchange, sent } = setup({ own: undefined });
    exchange.onData(A, ASK);
    expect(sent).toEqual([]);
  });

  it('profile writes the cache under the message\'s h', () => {
    const { exchange, cache } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 7, profile: { nickname: 'Ana' } }));
    expect(cache.get(A)).toEqual({ profile: { nickname: 'Ana' }, hash: 7 });
  });

  it('a profile message with a 1 MB avatar writes the nickname only, under the message\'s h', () => {
    const { exchange, cache } = setup();
    const avatar = 'data:image/png;base64,' + 'A'.repeat(1_000_000);
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 7, profile: { nickname: 'Ana', avatar } }));
    expect(cache.get(A)).toEqual({ profile: { nickname: 'Ana' }, hash: 7 });
  });

  // Hostile peer: unasked profiles with an alternating h. Each accepted one
  // rewrites the whole cache and re-renders the views, so accepts are
  // capped at one per peer per PING_INTERVAL.
  it('N alternating-h profiles from one peer inside one interval give one write and one notify', () => {
    const { exchange, cache, writes, clock } = setup();
    const notified: unknown[] = [];
    cache.subscribe(A, p => notified.push(p));
    for (let i = 0; i < 40; i++) {
      exchange.onData(A, JSON.stringify({ t: 'profile', h: i % 2, profile: { nickname: `n${i}` } }));
      clock.advance(PING_INTERVAL / 40 - 1);
    }
    expect(writes.count).toBe(1);
    expect(notified).toEqual([{ nickname: 'n0' }]);
  });

  it('after the interval, the next profile is accepted', () => {
    const { exchange, cache, writes, clock, records } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 1, profile: { nickname: 'one' } }));
    expect(records.get(A)?.profileStoredAt).toBe(clock.now());
    clock.advance(PING_INTERVAL - 1);
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 2, profile: { nickname: 'two' } }));
    expect(cache.get(A)?.hash).toBe(1);
    clock.advance(1);
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 2, profile: { nickname: 'two' } }));
    expect(cache.get(A)).toEqual({ profile: { nickname: 'two' }, hash: 2 });
    expect(writes.count).toBe(2);
  });

  it('a second peer is not affected by the first peer\'s limit', () => {
    const { exchange, cache } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 1, profile: { nickname: 'one' } }));
    exchange.onData('uhCAkBBBB', JSON.stringify({ t: 'profile', h: 5, profile: { nickname: 'Bo' } }));
    expect(cache.get('uhCAkBBBB')?.hash).toBe(5);
  });

  it('a dropped profile is repaired: the next pong with the newer hash asks again', () => {
    const { exchange, cache, sent, clock } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 1, profile: { nickname: 'one' } }));
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 2, profile: { nickname: 'two' } })); // dropped
    expect(cache.get(A)?.hash).toBe(1);
    clock.advance(PING_INTERVAL);
    exchange.onPong(A, 2);
    expect(sent.map(m => JSON.parse(m.chunk))).toEqual([{ t: 'ask' }]);
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 2, profile: { nickname: 'two' } }));
    expect(cache.get(A)?.hash).toBe(2);
  });

  it('a cut profile stored under its h is not asked for again', () => {
    const { exchange, sent } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 7, profile: { nickname: 'x'.repeat(80) } }));
    exchange.onPong(A, 7);
    expect(sent).toEqual([]);
  });

  it('a hostile nickname is stored as text', () => {
    const { exchange, cache } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 7, profile: { nickname: '<img src=x onerror=alert(1)>' } }));
    expect(cache.get(A)?.profile.nickname).toBe('<img src=x onerror=alert(1)>');
  });

  it('a profile with an avatar that is not data:image/ keeps the nickname only', () => {
    const { exchange, cache } = setup();
    exchange.onData(A, JSON.stringify({ t: 'profile', h: 7, profile: { nickname: 'Ana', avatar: 'javascript:alert(1)' } }));
    expect(cache.get(A)).toEqual({ profile: { nickname: 'Ana' }, hash: 7 });
  });

  it('a bad chunk does nothing and does not throw', () => {
    const { exchange, sent, cache } = setup();
    for (const chunk of ['', 'not json', '{"t":"profile","h":1.5,"profile":{"nickname":"A"}}', '{"t":"profile","h":1}', 'null', '[]']) {
      expect(() => exchange.onData(A, chunk)).not.toThrow();
    }
    expect(() => exchange.onData(A, 5 as unknown as string)).not.toThrow();
    expect(sent).toEqual([]);
    expect(cache.get(A)).toBeUndefined();
  });

  it('a rejected answer send does not throw out of onData', () => {
    const { exchange } = setup({ sendRejects: true });
    expect(() => exchange.onData(A, ASK)).not.toThrow();
  });
});
