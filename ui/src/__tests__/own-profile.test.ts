import { describe, expect, it } from 'vitest';
import { writable } from '@holochain-open-dev/stores';
import type { AsyncStatus } from '@holochain-open-dev/stores';
import type { EntryRecord } from '@holochain-open-dev/utils';
import type { Profile } from '@holochain-open-dev/profiles';
import { followOwnProfile, shrinkAvatar } from '../host/own-profile';
import { ProfileExchange } from '../profile-exchange';
import { PeerProfiles } from '../host/peer-profiles';
import { FakeKeyValueStore } from '../store-deps.testing';
import { ManualClock } from '../clock.testing';
import { initialPeerRecord } from '../peer-record';
import { profileHash } from '../peer-profile-policy';

type Status = AsyncStatus<EntryRecord<Profile> | undefined>;
const FULL = 'data:image/png;base64,' + 'A'.repeat(100_000);
const SMALL = 'data:image/jpeg;base64,small';

const done = (nickname: string, avatar?: string): Status => ({
  status: 'complete',
  value: { entry: { nickname, fields: avatar ? { avatar } : {} } } as unknown as EntryRecord<Profile>,
});
const flush = () => new Promise(r => setTimeout(r, 0));

describe('shrinkAvatar', () => {
  it('returns undefined in node (no document)', async () => {
    expect(await shrinkAvatar(FULL)).toBeUndefined();
  });
});

describe('followOwnProfile', () => {
  it('node path: the default shrink gives the nickname with no avatar, never the full-size one', async () => {
    const store = writable<Status>(done('Ana', FULL));
    const own = followOwnProfile(store);
    expect(own()).toEqual({ nickname: 'Ana' });
    await flush();
    expect(own()).toEqual({ nickname: 'Ana' });
  });

  it('subscribes on its first call, not before', () => {
    let subscribes = 0;
    const store = writable<Status>(done('Ana'));
    const counted = { subscribe: (fn: (v: Status) => void) => (subscribes++, store.subscribe(fn)) };
    const own = followOwnProfile(counted);
    expect(subscribes).toBe(0);
    own();
    own();
    expect(subscribes).toBe(1);
  });

  it('adds the shrunk avatar once the shrink is done, and shrinks once per avatar change', async () => {
    const calls: string[] = [];
    const store = writable<Status>(done('Ana', FULL));
    const own = followOwnProfile(store, async src => (calls.push(src), SMALL));
    expect(own()).toEqual({ nickname: 'Ana' });
    await flush();
    expect(own()).toEqual({ nickname: 'Ana', avatar: SMALL });
    store.set(done('Ana renamed', FULL));
    await flush();
    expect(own()).toEqual({ nickname: 'Ana renamed', avatar: SMALL });
    expect(calls).toEqual([FULL]);
    store.set(done('Ana renamed', FULL + 'B'));
    expect(own()).toEqual({ nickname: 'Ana renamed' });
    await flush();
    expect(calls).toEqual([FULL, FULL + 'B']);
  });

  it('a shrink for an avatar that changed since is ignored', async () => {
    let resolveFirst!: (v: string) => void;
    const store = writable<Status>(done('Ana', 'data:image/png;base64,first'));
    const own = followOwnProfile(store, src =>
      src.endsWith('first') ? new Promise(r => (resolveFirst = r)) : Promise.resolve(SMALL)
    );
    own();
    await flush();
    store.set(done('Ana', 'data:image/png;base64,second'));
    await flush();
    resolveFirst('data:image/jpeg;base64,stale');
    await flush();
    expect(own()).toEqual({ nickname: 'Ana', avatar: SMALL });
  });

  it('loading or failed reads keep the last profile; no profile gives undefined', async () => {
    const store = writable<Status>({ status: 'pending' });
    const own = followOwnProfile(store, async () => SMALL);
    expect(own()).toBeUndefined();
    store.set(done('Ana'));
    expect(own()).toEqual({ nickname: 'Ana' });
    store.set({ status: 'error', error: new Error('x') });
    expect(own()).toEqual({ nickname: 'Ana' });
    store.set({ status: 'complete', value: undefined });
    expect(own()).toBeUndefined();
  });

  it('a shrink that throws leaves the nickname alone', async () => {
    const store = writable<Status>(done('Ana', FULL));
    const own = followOwnProfile(store, () => {
      throw new Error('no canvas');
    });
    own();
    await flush();
    expect(own()).toEqual({ nickname: 'Ana' });
  });

  it('the pong hash is the hash of exactly the shrunk profile an answer sends', async () => {
    const store = writable<Status>(done('Ana', FULL));
    const own = followOwnProfile(store, async () => SMALL);
    own();
    await flush();
    const sent: string[] = [];
    const record = initialPeerRecord();
    const exchange = new ProfileExchange({
      clock: new ManualClock(1_000_000),
      ownProfile: own,
      ownBuild: () => undefined,
      peerProfiles: new PeerProfiles(new FakeKeyValueStore(), 'self'),
      send: async (_p, chunk) => void sent.push(chunk),
      peerRecord: () => record,
      ensurePeerRecord: () => record,
    });
    exchange.onData('peer', JSON.stringify({ t: 'ask' }));
    const answer = JSON.parse(sent[0]);
    expect(answer.profile).toEqual({ nickname: 'Ana', avatar: SMALL });
    expect(answer.h).toBe(exchange.ownHash());
    expect(answer.h).toBe(profileHash({ nickname: 'Ana', avatar: SMALL }));
  });
});
