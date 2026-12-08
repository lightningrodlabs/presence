import { describe, expect, it } from 'vitest';
import { PEER_PROFILES_MAX_ENTRIES, PeerProfiles } from '../host/peer-profiles';
import { FakeKeyValueStore } from '../store-deps.testing';
import type { PeerProfileV1 } from '../peer-profile-policy';

const SELF = 'uhCAkself';
const A = 'uhCAkAAAA';
const B = 'uhCAkBBBB';

describe('PeerProfiles', () => {
  it('set then get', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), SELF);
    cache.set(A, { nickname: 'Ana' }, 7);
    expect(cache.get(A)).toEqual({ profile: { nickname: 'Ana' }, hash: 7 });
    expect(cache.get(B)).toBeUndefined();
  });

  it('a subscriber fires on a new hash and not on an equal one', () => {
    const storage = new FakeKeyValueStore();
    let writes = 0;
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (k, v) => {
      writes++;
      setItem(k, v);
    };
    const cache = new PeerProfiles(storage, SELF);
    const seen: Array<PeerProfileV1 | undefined> = [];
    const unsub = cache.subscribe(A, p => seen.push(p));
    cache.set(A, { nickname: 'Ana' }, 7);
    expect(writes).toBe(1);
    cache.set(A, { nickname: 'Ana changed' }, 7);
    expect(writes).toBe(1);
    cache.set(A, { nickname: 'Ana 2' }, 8);
    expect(seen).toEqual([{ nickname: 'Ana' }, { nickname: 'Ana 2' }]);
    // Equal hash: no write, no notify, the held profile stays.
    expect(cache.get(A)?.profile).toEqual({ nickname: 'Ana 2' });
    unsub();
    cache.set(A, { nickname: 'Ana 3' }, 9);
    expect(seen).toHaveLength(2);
  });

  it('a subscriber of another agent is not told', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), SELF);
    const seen: unknown[] = [];
    cache.subscribe(B, p => seen.push(p));
    cache.set(A, { nickname: 'Ana' }, 7);
    expect(seen).toEqual([]);
  });

  it('a new instance over the same storage reads the old entries', () => {
    const storage = new FakeKeyValueStore();
    new PeerProfiles(storage, SELF).set(A, { nickname: 'Ana', avatar: 'data:image/png;base64,A' }, 7);
    const again = new PeerProfiles(storage, SELF);
    expect(again.get(A)).toEqual({ profile: { nickname: 'Ana', avatar: 'data:image/png;base64,A' }, hash: 7 });
  });

  it('entry 201 drops the oldest write', () => {
    const storage = new FakeKeyValueStore();
    const cache = new PeerProfiles(storage, SELF);
    const dropped: unknown[] = [];
    cache.subscribe('agent0', p => dropped.push(p));
    for (let i = 0; i < PEER_PROFILES_MAX_ENTRIES; i++) cache.set(`agent${i}`, { nickname: `n${i}` }, i);
    // Rewriting agent0 makes it the newest, so agent1 is now the oldest.
    cache.set('agent0', { nickname: 'n0 again' }, 1000);
    cache.set('agent200', { nickname: 'n200' }, 200);
    expect(cache.get('agent1')).toBeUndefined();
    expect(cache.get('agent0')?.hash).toBe(1000);
    expect(cache.get('agent200')?.hash).toBe(200);
    const reread = new PeerProfiles(storage, SELF);
    expect(reread.get('agent1')).toBeUndefined();
    expect(reread.get('agent2')?.hash).toBe(2);
    expect(reread.get('agent200')?.hash).toBe(200);
  });

  it('an eviction tells that agent\'s subscribers the profile is gone', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), SELF);
    const seen: Array<PeerProfileV1 | undefined> = [];
    cache.subscribe('agent0', p => seen.push(p));
    for (let i = 0; i <= PEER_PROFILES_MAX_ENTRIES; i++) cache.set(`agent${i}`, { nickname: `n${i}` }, i);
    expect(seen).toEqual([{ nickname: 'n0' }, undefined]);
  });

  it('a storage that throws on setItem does not throw out of set, and memory still holds the entry', () => {
    const storage = new FakeKeyValueStore();
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    const cache = new PeerProfiles(storage, SELF);
    expect(() => cache.set(A, { nickname: 'Ana' }, 7)).not.toThrow();
    expect(cache.get(A)?.hash).toBe(7);
  });

  it('a corrupt stored value is read as empty; an entry with a bad profile or hash is skipped', () => {
    const storage = new FakeKeyValueStore();
    storage.setItem('presencePeerProfiles', 'not json');
    expect(new PeerProfiles(storage, SELF).get(A)).toBeUndefined();
    storage.setItem(
      'presencePeerProfiles',
      JSON.stringify([
        [A, { nickname: '' }, 1],
        [B, { nickname: 'Bo' }, 1.5],
        ['C', { nickname: 'Cy', avatar: 'javascript:x' }, 3],
      ]),
    );
    const cache = new PeerProfiles(storage, SELF);
    expect(cache.get(A)).toBeUndefined();
    expect(cache.get(B)).toBeUndefined();
    expect(cache.get('C')).toEqual({ profile: { nickname: 'Cy' }, hash: 3 });
  });

  it('does not hold our own profile', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), SELF);
    cache.set(SELF, { nickname: 'me' }, 1);
    expect(cache.get(SELF)).toBeUndefined();
  });
});
