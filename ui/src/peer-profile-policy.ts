/**
 * Peer profile exchange: the profile one peer tells another, its hash, the
 * two messages that carry it, and the two decisions about sending them.
 * Pure: no clock, no storage, no wire. `ProfileExchange`
 * (`profile-exchange.ts`) executes these decisions.
 *
 * The pong carries `profileHash` (`PongMetaDataV1.profileHash`) and nothing
 * else about the profile. A peer that holds another hash, or none, sends
 * `{ t: 'ask' }` on the `profile` module; the sender answers with
 * `{ t: 'profile', h, profile }`. The receiver stores the profile under the
 * `h` that came with it and never computes the hash again, so a receiver
 * that cut a long profile to the limits below does not ask forever.
 *
 * `PROFILE_NICKNAME_MAX_CHARS` and `PROFILE_AVATAR_MAX_CHARS` bound one
 * message and the stored cache (`host/peer-profiles.ts`). They are NOT
 * liveness.
 *
 * An avatar is a `data:image/` URL another agent chose, of any image type,
 * `data:image/svg+xml` included. It is safe only as an `<img src>`, where
 * an SVG runs no script. Never render it another way (inline markup,
 * `innerHTML`, `<object>`, `<iframe>`, a CSS `url()` in a style attribute
 * built from it, or a navigation).
 */

import { buildIdentityKey, parseBuildIdentity, type BuildIdentity } from './build-identity';

/**
 * `build` is the sender's build (`build-identity.ts`), present only while
 * the sender shares diagnostics (`diagnostic-sharing.ts`). It rides the
 * profile so that it costs the pong nothing: the hash covers it, so a peer
 * asks again after an upgrade or a change of the switch. A build of 0.17.6 or
 * earlier sends no `build` and drops one it receives (`parsePeerProfile`
 * there reads `nickname` and `avatar` only).
 */
export type PeerProfileV1 = { nickname: string; avatar?: string; build?: BuildIdentity };

/** Longest nickname kept, in code points. Bounds a message and the cache;
 *  NOT liveness. */
export const PROFILE_NICKNAME_MAX_CHARS = 50;
/** Longest avatar kept, in string length (a `data:image/` URL is ASCII).
 *  Longer avatars are dropped, not cut. Bounds a message and the cache;
 *  NOT liveness. */
export const PROFILE_AVATAR_MAX_CHARS = 4096;

const AVATAR_PREFIX = 'data:image/';
const HASH_MAX = 0xffffffff;

function ownField(raw: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(raw, key)
    ? (raw as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Validate a profile from the wire or from storage. Reads only the own
 * properties `nickname`, `avatar` and `build` (`parseBuildIdentity`; a bad build is dropped, the rest kept) and builds a fresh object, so any
 * other key (`__proto__`, `constructor`, …) is ignored. The nickname is
 * trimmed and cut to `PROFILE_NICKNAME_MAX_CHARS`; an empty one rejects the
 * profile. The avatar is kept only if it is a `data:image/` URL of at most
 * `PROFILE_AVATAR_MAX_CHARS`; otherwise it is dropped and the nickname kept.
 * Markup in the nickname stays as text: the views render it through Lit,
 * which escapes it.
 */
export function parsePeerProfile(raw: unknown): PeerProfileV1 | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const nicknameRaw = ownField(raw, 'nickname');
  if (typeof nicknameRaw !== 'string') return undefined;
  const nickname = Array.from(nicknameRaw.trim())
    .slice(0, PROFILE_NICKNAME_MAX_CHARS)
    .join('');
  if (nickname.length === 0) return undefined;
  const profile: PeerProfileV1 = { nickname };
  const avatarRaw = ownField(raw, 'avatar');
  if (
    typeof avatarRaw === 'string' &&
    avatarRaw.startsWith(AVATAR_PREFIX) &&
    avatarRaw.length <= PROFILE_AVATAR_MAX_CHARS
  ) {
    profile.avatar = avatarRaw;
  }
  const build = parseBuildIdentity(ownField(raw, 'build'));
  if (build) profile.build = build;
  return profile;
}

const textEncoder = new TextEncoder();

/** FNV-1a, 32 bit, over `nickname + '\0' + (avatar ?? '')`, followed by
 *  `'\0' + buildIdentityKey(build)` when the profile has a build. Unsigned.
 *  Hashes the UTF-8 bytes of that string. A profile with no build hashes as
 *  it did before builds were added. */
export function profileHash(p: PeerProfileV1): number {
  const text =
    p.nickname + '\0' + (p.avatar ?? '') + (p.build ? '\0' + buildIdentityKey(p.build) : '');
  const bytes = textEncoder.encode(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Whether `h` is a value `profileHash` can return. */
export function isProfileHash(h: unknown): h is number {
  return typeof h === 'number' && Number.isInteger(h) && h >= 0 && h <= HASH_MAX;
}

export type ProfileMessage =
  | { t: 'ask' }
  | { t: 'profile'; h: number; profile: PeerProfileV1 };

/** Parse a `profile` module chunk. Anything that is not one of the two
 *  shapes, or whose profile does not pass `parsePeerProfile`, or whose
 *  `h` is not a 32-bit unsigned integer, gives `undefined`. */
export function parseProfileMessage(chunk: string): ProfileMessage | undefined {
  if (typeof chunk !== 'string') return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(chunk);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const t = ownField(raw, 't');
  if (t === 'ask') return { t: 'ask' };
  if (t !== 'profile') return undefined;
  const h = ownField(raw, 'h');
  if (!isProfileHash(h)) return undefined;
  const profile = parsePeerProfile(ownField(raw, 'profile'));
  if (!profile) return undefined;
  return { t: 'profile', h, profile };
}

/**
 * Whether a pong's profile hash calls for an ask. No timer: an ask is only
 * ever sent when a pong arrives with a hash we do not hold. At most one ask
 * per peer per `minIntervalMs` (`PING_INTERVAL` at the call site): this
 * bounds what one peer can make us send, reuses the ping clock, and is NOT
 * liveness. A negative `lastAskedAgoMs` (our clock stepped back) does not
 * hold. A lost answer is repaired by a later pong, since the hash still
 * differs.
 */
export function decideProfileAsk(s: {
  pongHash: number | undefined;
  heldHash: number | undefined;
  lastAskedAgoMs: number | undefined;
  minIntervalMs: number;
}):
  | { action: 'ask'; reason: 'none-held' | 'hash-differs' }
  | { action: 'hold'; reason: 'no-hash-in-pong' | 'held-is-current' | 'asked-this-interval' } {
  if (s.pongHash === undefined) return { action: 'hold', reason: 'no-hash-in-pong' };
  if (s.heldHash === s.pongHash) return { action: 'hold', reason: 'held-is-current' };
  if (
    s.lastAskedAgoMs !== undefined &&
    s.lastAskedAgoMs >= 0 &&
    s.lastAskedAgoMs < s.minIntervalMs
  ) {
    return { action: 'hold', reason: 'asked-this-interval' };
  }
  if (s.heldHash === undefined) return { action: 'ask', reason: 'none-held' };
  return { action: 'ask', reason: 'hash-differs' };
}

/**
 * Whether to store a received profile. Answers arrive unasked too, so this
 * caps them: at most one accepted write per peer per `minIntervalMs`
 * (`PING_INTERVAL` at the call site). It bounds what one peer can make us
 * write (a full `localStorage` rewrite and a view notify per accept),
 * reuses the ping clock, and is NOT liveness. A dropped profile needs no
 * repair of its own: the next pong's hash still differs, so we ask again.
 * A negative `lastStoredAgoMs` (our clock stepped back) does not hold.
 */
export function decideProfileStore(s: {
  heldHash: number | undefined;
  messageHash: number;
  lastStoredAgoMs: number | undefined;
  minIntervalMs: number;
}): { action: 'store' } | { action: 'hold'; reason: 'held-is-current' | 'stored-this-interval' } {
  if (s.heldHash === s.messageHash) return { action: 'hold', reason: 'held-is-current' };
  if (
    s.lastStoredAgoMs !== undefined &&
    s.lastStoredAgoMs >= 0 &&
    s.lastStoredAgoMs < s.minIntervalMs
  ) {
    return { action: 'hold', reason: 'stored-this-interval' };
  }
  return { action: 'store' };
}

/**
 * Whether to answer an ask. At most one answer per peer per
 * `minIntervalMs` (`PING_INTERVAL` at the call site): this bounds what one
 * peer can make us send, and is NOT liveness. A negative `lastSentAgoMs`
 * (our clock stepped back) does not hold.
 */
export function decideProfileAnswer(s: {
  own: PeerProfileV1 | undefined;
  lastSentAgoMs: number | undefined;
  minIntervalMs: number;
}):
  | { action: 'send' }
  | { action: 'hold'; reason: 'no-own-profile' | 'sent-this-interval' } {
  if (!s.own) return { action: 'hold', reason: 'no-own-profile' };
  if (
    s.lastSentAgoMs !== undefined &&
    s.lastSentAgoMs >= 0 &&
    s.lastSentAgoMs < s.minIntervalMs
  ) {
    return { action: 'hold', reason: 'sent-this-interval' };
  }
  return { action: 'send' };
}
