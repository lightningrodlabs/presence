import { describe, expect, it } from 'vitest';
import { encodeHashToBase64, LazyHoloHashMap } from '@holochain/client';
import type { AgentPubKey } from '@holochain/client';
import { readable, sliceAndJoin, toPromise, type AsyncStatus } from '@holochain-open-dev/stores';
import type { EntryRecord } from '@holochain-open-dev/utils';
import type { Profile } from '@holochain-open-dev/profiles';
import { peerProfilesStore } from '../host/peer-profiles-store';
import { PeerProfiles } from '../host/peer-profiles';
import { FakeKeyValueStore } from '../store-deps.testing';
import type { ProfilesView } from '../host/host';
import type { PeerProfileV1 } from '../peer-profile-policy';

const me = new Uint8Array(39).fill(1) as AgentPubKey;
const A = new Uint8Array(39).fill(2) as AgentPubKey;
const B = new Uint8Array(39).fill(3) as AgentPubKey;
const meB64 = encodeHashToBase64(me);
const aB64 = encodeHashToBase64(A);
const bB64 = encodeHashToBase64(B);

function record(nickname: string, avatar?: string): EntryRecord<Profile> {
  return { entry: { nickname, fields: avatar ? { avatar } : {} } } as unknown as EntryRecord<Profile>;
}

/** A group store whose profiles are fixed: what `ProfilesStore` gives for
 *  agents whose profile is on the DHT, `undefined` for the rest. */
function fakeGroup(profiles: Record<string, EntryRecord<Profile> | undefined>): ProfilesView {
  const map = new LazyHoloHashMap((agent: AgentPubKey) =>
    readable<AsyncStatus<EntryRecord<Profile> | undefined>>({
      status: 'complete',
      value: profiles[encodeHashToBase64(agent)],
    }),
  );
  return {
    profiles: map,
    myProfile: map.get(me),
    agentsProfiles: (agents: AgentPubKey[]) => sliceAndJoin({ get: (a: AgentPubKey) => map.get(a)! }, agents),
    config: { avatarMode: 'identicon' },
    client: { getAgentProfile: async (agent: AgentPubKey) => profiles[encodeHashToBase64(agent)] },
  } as unknown as ProfilesView;
}

function latest<T>(store: { subscribe(fn: (v: T) => void): () => void }): { value: () => T; unsub: () => void } {
  let v!: T;
  const unsub = store.subscribe(x => (v = x));
  return { value: () => v, unsub };
}

const cached = (nickname: string, avatar?: string) => ({ entry: { nickname, fields: avatar ? { avatar } : {} } });

describe('peerProfilesStore', () => {
  it('with a group profile for A, profiles.get(A) yields the group\'s and ignores the cache', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    cache.set(aB64, { nickname: 'cached Ana' }, 1);
    const view = peerProfilesStore({ group: fakeGroup({ [aB64]: record('group Ana') }), cache, myPubKey: me, ownProfile: () => undefined });
    const r = await toPromise(view.profiles.get(A)!);
    expect(r?.entry).toEqual(cached('group Ana').entry);
  });

  it('with no group profile, it yields the cached one as { entry: { nickname, fields: { avatar } } }', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    cache.set(aB64, { nickname: 'Ana', avatar: 'data:image/png;base64,A' }, 1);
    const view = peerProfilesStore({ group: fakeGroup({}), cache, myPubKey: me, ownProfile: () => undefined });
    expect(await toPromise(view.profiles.get(A)!)).toEqual(cached('Ana', 'data:image/png;base64,A'));
  });

  it('with no group store at all, it yields the cached one', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    cache.set(aB64, { nickname: 'Ana' }, 1);
    const view = peerProfilesStore({ cache, myPubKey: me, ownProfile: () => undefined });
    expect(await toPromise(view.profiles.get(A)!)).toEqual(cached('Ana'));
    expect(await toPromise(view.profiles.get(B)!)).toBeUndefined();
  });

  it('every cache write after the first read reaches the subscriber (the library store, which this replaces, set a profile once)', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    const view = peerProfilesStore({ group: fakeGroup({}), cache, myPubKey: me, ownProfile: () => undefined });
    const sub = latest(view.profiles.get(A)!);
    expect(sub.value()).toEqual({ status: 'complete', value: undefined });
    cache.set(aB64, { nickname: 'Ana' }, 1);
    expect(sub.value()).toEqual({ status: 'complete', value: cached('Ana') });
    cache.set(aB64, { nickname: 'Ana 2' }, 2);
    expect(sub.value()).toEqual({ status: 'complete', value: cached('Ana 2') });
    sub.unsub();
  });

  it('a cached profile shows while the group store is still loading', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    cache.set(aB64, { nickname: 'Ana' }, 1);
    const pending = {
      ...fakeGroup({}),
      profiles: new LazyHoloHashMap(() => readable<AsyncStatus<EntryRecord<Profile> | undefined>>({ status: 'pending' })),
    } as unknown as ProfilesView;
    const view = peerProfilesStore({ group: pending, cache, myPubKey: me, ownProfile: () => undefined });
    const sub = latest(view.profiles.get(A)!);
    expect(sub.value()).toEqual({ status: 'complete', value: cached('Ana') });
    const subB = latest(view.profiles.get(B)!);
    expect(subB.value()).toEqual({ status: 'pending' });
    sub.unsub();
    subB.unsub();
  });

  it('client.getAgentProfile follows the same order', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    cache.set(aB64, { nickname: 'cached Ana' }, 1);
    cache.set(bB64, { nickname: 'cached Bo' }, 2);
    const view = peerProfilesStore({ group: fakeGroup({ [aB64]: record('group Ana') }), cache, myPubKey: me, ownProfile: () => undefined });
    expect((await view.client.getAgentProfile(A))?.entry).toEqual(cached('group Ana').entry);
    expect(await view.client.getAgentProfile(B)).toEqual(cached('cached Bo'));
    const noGroup = peerProfilesStore({ cache, myPubKey: me, ownProfile: () => undefined });
    expect(await noGroup.client.getAgentProfile(A)).toEqual(cached('cached Ana'));
    expect(await noGroup.client.getAgentProfile(new Uint8Array(39).fill(9) as AgentPubKey)).toBeUndefined();
  });

  it('agentsProfiles([A, B]) yields the same two entries profiles.get yields', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    cache.set(bB64, { nickname: 'cached Bo' }, 2);
    const view = peerProfilesStore({ group: fakeGroup({ [aB64]: record('group Ana') }), cache, myPubKey: me, ownProfile: () => undefined });
    const joined = await toPromise(view.agentsProfiles([A, B]));
    expect(joined.get(A)).toEqual(await toPromise(view.profiles.get(A)!));
    expect(joined.get(B)).toEqual(await toPromise(view.profiles.get(B)!));
    expect(joined.get(B)).toEqual(cached('cached Bo'));
  });

  it('config.avatarMode is the group store\'s, or avatar-optional with none', () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    expect(peerProfilesStore({ group: fakeGroup({}), cache, myPubKey: me, ownProfile: () => undefined }).config.avatarMode).toBe('identicon');
    expect(peerProfilesStore({ cache, myPubKey: me, ownProfile: () => undefined }).config.avatarMode).toBe('avatar-optional');
  });

  it('with no group store, myProfile and profiles.get(me) are the own profile', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    let own: PeerProfileV1 | undefined = { nickname: 'Me' };
    const view = peerProfilesStore({ cache, myPubKey: me, ownProfile: () => own });
    expect(await toPromise(view.myProfile)).toEqual(cached('Me'));
    expect(await toPromise(view.profiles.get(me)!)).toEqual(cached('Me'));
    expect(await view.client.getAgentProfile(me)).toEqual(cached('Me'));
    own = undefined;
    expect(await view.client.getAgentProfile(me)).toBeUndefined();
  });

  it('reads nothing before a subscribe: building the view does not call ownProfile', () => {
    let calls = 0;
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    const view = peerProfilesStore({ cache, myPubKey: me, ownProfile: () => (calls++, { nickname: 'Me' }) });
    view.profiles.get(me);
    expect(calls).toBe(0);
    const sub = latest(view.myProfile);
    expect(calls).toBe(1);
    expect(sub.value()).toEqual({ status: 'complete', value: cached('Me') });
    sub.unsub();
  });

  it('with a group store, myProfile is the group\'s', async () => {
    const cache = new PeerProfiles(new FakeKeyValueStore(), meB64);
    const view = peerProfilesStore({ group: fakeGroup({ [meB64]: record('group me') }), cache, myPubKey: me, ownProfile: () => ({ nickname: 'shrunk me' }) });
    expect((await toPromise(view.myProfile))?.entry).toEqual(cached('group me').entry);
  });
});
