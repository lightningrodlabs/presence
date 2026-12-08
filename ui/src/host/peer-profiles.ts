/**
 * PeerProfiles — the profiles other peers told us (`ProfileExchange`,
 * `profile-exchange.ts`), each under the hash that came with it, kept in
 * `localStorage` so a peer's name shows on the next visit before their
 * first answer arrives. Read by the views through `peerProfilesStore`
 * (`peer-profiles-store.ts`).
 *
 * The stored list is in write order; `PEER_PROFILES_MAX_ENTRIES` bounds
 * `localStorage` use, oldest write dropped first. NOT liveness. Every
 * stored entry is validated again on read (`parsePeerProfile`), because
 * the storage is shared with whatever else runs in the origin. A storage
 * that refuses a write leaves the entry in memory only.
 */
import type { AgentPubKeyB64 } from '@holochain/client';
import { isProfileHash, parsePeerProfile, type PeerProfileV1 } from '../peer-profile-policy';

/** Most peers held. Bounds `localStorage` use; NOT liveness. */
export const PEER_PROFILES_MAX_ENTRIES = 200;

const STORAGE_KEY = 'presencePeerProfiles';

type Entry = { profile: PeerProfileV1; hash: number };
type Listener = (p: PeerProfileV1 | undefined) => void;

export class PeerProfiles {
  /** Insertion order is write order: the first key is the oldest write. */
  private readonly entries = new Map<AgentPubKeyB64, Entry>();
  private readonly listeners = new Map<AgentPubKeyB64, Set<Listener>>();

  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
    private readonly selfB64: AgentPubKeyB64
  ) {
    this.load();
  }

  get(agent: AgentPubKeyB64): Entry | undefined {
    return this.entries.get(agent);
  }

  /** No write and no notify when the hash is equal to the held one. Our
   *  own key is never held. */
  set(agent: AgentPubKeyB64, profile: PeerProfileV1, hash: number): void {
    if (agent === this.selfB64) return;
    if (this.entries.get(agent)?.hash === hash) return;
    this.entries.delete(agent);
    this.entries.set(agent, { profile, hash });
    const evicted: AgentPubKeyB64[] = [];
    while (this.entries.size > PEER_PROFILES_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value as AgentPubKeyB64;
      this.entries.delete(oldest);
      evicted.push(oldest);
    }
    this.save();
    this.notify(agent, profile);
    for (const gone of evicted) this.notify(gone, undefined);
  }

  /** Called with the new profile on each change of the held hash, and with
   *  `undefined` when the entry is dropped. Not called on subscribe. */
  subscribe(agent: AgentPubKeyB64, fn: Listener): () => void {
    let set = this.listeners.get(agent);
    if (!set) this.listeners.set(agent, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(agent);
    };
  }

  private notify(agent: AgentPubKeyB64, p: PeerProfileV1 | undefined): void {
    for (const fn of [...(this.listeners.get(agent) ?? [])]) fn(p);
  }

  private load(): void {
    let raw: unknown;
    try {
      raw = JSON.parse(this.storage.getItem(STORAGE_KEY) ?? '[]');
    } catch {
      return;
    }
    if (!Array.isArray(raw)) return;
    for (const item of raw.slice(-PEER_PROFILES_MAX_ENTRIES)) {
      if (!Array.isArray(item)) continue;
      const [agent, rawProfile, hash] = item;
      if (typeof agent !== 'string' || agent === this.selfB64) continue;
      const profile = parsePeerProfile(rawProfile);
      if (!profile || !isProfileHash(hash)) continue;
      this.entries.delete(agent);
      this.entries.set(agent, { profile, hash });
    }
  }

  private save(): void {
    const list = [...this.entries].map(([agent, e]) => [agent, e.profile, e.hash]);
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {
      // A full or refusing storage keeps the entry in memory only.
    }
  }
}
