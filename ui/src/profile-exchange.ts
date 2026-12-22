/**
 * ProfileExchange — peers tell each other their profile (name and avatar)
 * without a group profiles store. The pong carries `profileHash`
 * (`ownHash()`, stamped at both pong-meta build sites in
 * `streams-store.ts`); a peer that holds another hash, or none, asks
 * (`onPong`), and we answer the ask with our profile (`onData`). The
 * decisions are `decideProfileAsk`/`decideProfileAnswer`
 * (`peer-profile-policy.ts`); this class executes them.
 *
 * Both messages ride `ModuleData` with module id `profile`
 * (`room/modules/profile.ts` routes received chunks here). No new signal
 * type and no capability: an older build registers no such module and
 * ignores them.
 *
 * Rates: the ask has no timer; it is only sent when a pong arrives with a
 * hash we do not hold. Asks, answers and accepted profile writes are each
 * limited to one per peer per `PING_INTERVAL` on the store clock
 * (`PeerRecord.profileAskedAt` / `profileSentAt` / `profileStoredAt`,
 * session survivors that no leave wipes). The limit bounds what one
 * peer can make us send and reuses the ping clock; it is NOT liveness. A
 * lost message is repaired by a later pong, because the hash still
 * differs.
 *
 * The own profile, with our build added while we share diagnostics
 * (`ownBuild`), is passed through `parsePeerProfile` before it is hashed or
 * sent, so the pong's hash is the hash of exactly the profile an answer
 * sends, and a change of the switch changes the hash.
 */
import type { AgentPubKeyB64 } from '@holochain/client';
import type { Clock } from './clock';
import type { PeerRecord } from './peer-record';
import type { PeerProfiles } from './host/peer-profiles';
import type { BuildIdentity } from './build-identity';
import { PING_INTERVAL } from './presence-policy';
import {
  decideProfileAnswer,
  decideProfileAsk,
  decideProfileStore,
  isProfileHash,
  parsePeerProfile,
  parseProfileMessage,
  profileHash,
  type PeerProfileV1,
  type ProfileMessage,
} from './peer-profile-policy';

export const PROFILE_MODULE_ID = 'profile';

export type ProfileExchangeBindings = {
  clock: Clock;
  ownProfile: () => PeerProfileV1 | undefined;
  /** Our build, or undefined while we do not share diagnostics
   *  (`StreamsStore.diagnosticsShared`). Added to the own profile before
   *  it is hashed or sent. */
  ownBuild: () => BuildIdentity | undefined;
  peerProfiles: PeerProfiles;
  /** `sendModuleData(PROFILE_MODULE_ID, chunk, [peer])`. */
  send: (peer: AgentPubKeyB64, chunk: string) => Promise<void>;
  peerRecord: (peer: AgentPubKeyB64) => PeerRecord | undefined;
  ensurePeerRecord: (peer: AgentPubKeyB64) => PeerRecord;
};

export class ProfileExchange {
  constructor(private readonly bindings: ProfileExchangeBindings) {}

  /** The hash for the pong, or undefined with no own profile. */
  ownHash(): number | undefined {
    const own = this._own();
    return own ? profileHash(own) : undefined;
  }

  onPong(peer: AgentPubKeyB64, pongHash: number | undefined): void {
    const now = this.bindings.clock.now();
    const askedAt = this.bindings.peerRecord(peer)?.profileAskedAt;
    const decision = decideProfileAsk({
      pongHash: isProfileHash(pongHash) ? pongHash : undefined,
      heldHash: this.bindings.peerProfiles.get(peer)?.hash,
      lastAskedAgoMs: askedAt === undefined ? undefined : now - askedAt,
      minIntervalMs: PING_INTERVAL,
    });
    if (decision.action !== 'ask') return;
    this.bindings.ensurePeerRecord(peer).profileAskedAt = now;
    this._send(peer, { t: 'ask' });
  }

  onData(peer: AgentPubKeyB64, chunk: string): void {
    const msg = parseProfileMessage(chunk);
    if (!msg) return;
    switch (msg.t) {
      case 'ask': {
        const own = this._own();
        const now = this.bindings.clock.now();
        const sentAt = this.bindings.peerRecord(peer)?.profileSentAt;
        const decision = decideProfileAnswer({
          own,
          lastSentAgoMs: sentAt === undefined ? undefined : now - sentAt,
          minIntervalMs: PING_INTERVAL,
        });
        if (decision.action !== 'send' || !own) return;
        this.bindings.ensurePeerRecord(peer).profileSentAt = now;
        this._send(peer, { t: 'profile', h: profileHash(own), profile: own });
        return;
      }
      case 'profile': {
        const now = this.bindings.clock.now();
        const storedAt = this.bindings.peerRecord(peer)?.profileStoredAt;
        const decision = decideProfileStore({
          heldHash: this.bindings.peerProfiles.get(peer)?.hash,
          messageHash: msg.h,
          lastStoredAgoMs: storedAt === undefined ? undefined : now - storedAt,
          minIntervalMs: PING_INTERVAL,
        });
        if (decision.action !== 'store') return;
        this.bindings.ensurePeerRecord(peer).profileStoredAt = now;
        this.bindings.peerProfiles.set(peer, msg.profile, msg.h);
        return;
      }
      default: {
        const exhaustive: never = msg;
        return exhaustive;
      }
    }
  }

  private _own(): PeerProfileV1 | undefined {
    const own = this.bindings.ownProfile();
    if (!own) return undefined;
    const build = this.bindings.ownBuild();
    return parsePeerProfile(build ? { ...own, build } : { nickname: own.nickname, avatar: own.avatar });
  }

  /** Fire and forget: a failed send is repaired by the next pong. */
  private _send(peer: AgentPubKeyB64, msg: ProfileMessage): void {
    try {
      this.bindings.send(peer, JSON.stringify(msg)).catch(() => {});
    } catch {
      // A binding that throws synchronously is treated like a rejection.
    }
  }
}
