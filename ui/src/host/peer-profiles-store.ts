/**
 * peerProfilesStore — the `ProfilesView` the views read (`profilesViewContext`),
 * over two sources: the group's profiles store when the host has one (Moss),
 * and the profiles peers told us (`PeerProfiles`). For each agent the
 * group's profile wins when it has one; otherwise the cached one shows.
 * With no group store (the stand-alone app), our own profile is
 * `ownProfile()`, followed through `onOwnProfileChange`.
 *
 * A cached profile is presented in the library's record shape,
 * `{ entry: { nickname, fields: { avatar } } }`, which is all the views
 * read of an `EntryRecord<Profile>`.
 *
 * Unlike the library's `ProfilesStore.profiles` map, which sets a peer's
 * profile once and never again, each readable here follows the cache:
 * a profile a peer sends after the first read reaches the subscriber.
 */
import { encodeHashToBase64, LazyHoloHashMap } from '@holochain/client';
import type { AgentPubKey } from '@holochain/client';
import {
  derived,
  readable,
  sliceAndJoin,
  type AsyncReadable,
  type AsyncStatus,
} from '@holochain-open-dev/stores';
import type { EntryRecord } from '@holochain-open-dev/utils';
import type { Profile } from '@holochain-open-dev/profiles';
import type { ProfilesView } from './host';
import type { PeerProfiles } from './peer-profiles';
import type { PeerProfileV1 } from '../peer-profile-policy';

type ProfileRecord = EntryRecord<Profile>;

function asRecord(p: PeerProfileV1 | undefined): ProfileRecord | undefined {
  if (!p) return undefined;
  return {
    entry: { nickname: p.nickname, fields: p.avatar ? { avatar: p.avatar } : {} },
  } as unknown as ProfileRecord;
}

export function peerProfilesStore(args: {
  group?: ProfilesView;
  cache: PeerProfiles;
  myPubKey: AgentPubKey;
  ownProfile: () => PeerProfileV1 | undefined;
  /** Called by the host after each change of `ownProfile()`. Without it,
   *  our own readable reads `ownProfile()` at subscribe time only (Moss:
   *  the group store's own profile wins over it anyway). */
  onOwnProfileChange?: (fn: () => void) => () => void;
}): ProfilesView {
  const { group, cache, ownProfile, onOwnProfileChange } = args;
  const myB64 = encodeHashToBase64(args.myPubKey);

  /** What we hold for `agentB64` outside the group store. */
  const localProfile = (agentB64: string): PeerProfileV1 | undefined =>
    agentB64 === myB64 ? ownProfile() : cache.get(agentB64)?.profile;

  const localReadable = (agentB64: string): AsyncReadable<ProfileRecord | undefined> =>
    // The start function sets the value before the first subscriber is
    // called, so the placeholder is never seen. Nothing is read before a
    // subscribe: `ownProfile()` may subscribe to a host store.
    readable<AsyncStatus<ProfileRecord | undefined>>(
      { status: 'pending' },
      set => {
        set({ status: 'complete', value: asRecord(localProfile(agentB64)) });
        if (agentB64 === myB64) {
          return onOwnProfileChange?.(() =>
            set({ status: 'complete', value: asRecord(ownProfile()) })
          );
        }
        return cache.subscribe(agentB64, p =>
          set({ status: 'complete', value: asRecord(p) })
        );
      }
    );

  const profiles = new LazyHoloHashMap((agent: AgentPubKey) => {
    const agentB64 = encodeHashToBase64(agent);
    const local = localReadable(agentB64);
    if (!group) return local;
    return derived(
      [group.profiles.get(agent), local] as [
        AsyncReadable<ProfileRecord | undefined>,
        AsyncReadable<ProfileRecord | undefined>,
      ],
      ([fromGroup, fromLocal]): AsyncStatus<ProfileRecord | undefined> => {
        if (fromGroup.status === 'complete' && fromGroup.value) return fromGroup;
        if (fromLocal.status === 'complete' && fromLocal.value) return fromLocal;
        return fromGroup;
      }
    );
  });

  return {
    profiles,
    myProfile: profiles.get(args.myPubKey)!,
    // As the library builds it: `sliceAndJoin` over `profiles`. The
    // adapter only states that `get` always yields (the map is lazy).
    agentsProfiles: (agents: AgentPubKey[]) =>
      sliceAndJoin({ get: (agent: AgentPubKey) => profiles.get(agent)! }, agents),
    config: { avatarMode: group?.config.avatarMode ?? 'avatar-optional' },
    client: {
      async getAgentProfile(agent: AgentPubKey) {
        const fromGroup = group ? await group.client.getAgentProfile(agent) : undefined;
        return fromGroup ?? asRecord(localProfile(encodeHashToBase64(agent)));
      },
    },
  };
}
