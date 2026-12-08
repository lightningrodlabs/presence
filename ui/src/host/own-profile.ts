/**
 * Our own profile as peers should see it, for the profile exchange
 * (`profile-exchange.ts`), from a host's profiles store (Moss: the group's
 * `myProfile`). The avatar is shrunk once per change to a small JPEG
 * (`shrinkAvatar`), so it fits `PROFILE_AVATAR_MAX_CHARS`; until the shrink
 * is done, and wherever it cannot run, the profile is the nickname alone.
 * The full-size avatar is never returned: the receiver's `parsePeerProfile`
 * would drop it, and the pong hash must match what an answer sends.
 *
 * `shrinkAvatar` needs a browser (an `Image` and a 2D canvas) and is NOT
 * covered by the node suite; with no `document` it returns `undefined`,
 * which the node suite does cover (`own-profile.test.ts`). An image that
 * never loads leaves the profile without an avatar.
 */
import type { Readable } from '@holochain-open-dev/stores';
import type { AsyncStatus } from '@holochain-open-dev/stores';
import type { EntryRecord } from '@holochain-open-dev/utils';
import type { Profile } from '@holochain-open-dev/profiles';
import { PROFILE_AVATAR_MAX_CHARS, type PeerProfileV1 } from '../peer-profile-policy';

/** Side of the shrunk avatar, in pixels. A size, not a threshold. */
export const OWN_AVATAR_SIDE_PX = 64;
const JPEG_QUALITIES = [0.8, 0.6, 0.4];

/** Shrink an image URL to a square `OWN_AVATAR_SIDE_PX` JPEG data URL of at
 *  most `PROFILE_AVATAR_MAX_CHARS`. `undefined` with no browser, on any
 *  failure, or when no quality fits. Browser-only. */
export async function shrinkAvatar(src: string): Promise<string | undefined> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined;
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('avatar did not load'));
      img.src = src;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    if (!side) return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = OWN_AVATAR_SIDE_PX;
    canvas.height = OWN_AVATAR_SIDE_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(
      img,
      (img.naturalWidth - side) / 2,
      (img.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      OWN_AVATAR_SIDE_PX,
      OWN_AVATAR_SIDE_PX
    );
    for (const q of JPEG_QUALITIES) {
      const url = canvas.toDataURL('image/jpeg', q);
      if (url.startsWith('data:image/') && url.length <= PROFILE_AVATAR_MAX_CHARS) return url;
    }
  } catch {
    // Any failure: no avatar.
  }
  return undefined;
}

/**
 * A sync reader of our own profile over `myProfile`. Subscribes on its
 * first call, not before (a host may build it before the profiles client
 * can answer), and never releases the subscription: the host that owns it
 * lives as long as the page. A loading or failed read keeps the last
 * profile.
 */
export function followOwnProfile(
  myProfile: Readable<AsyncStatus<EntryRecord<Profile> | undefined>>,
  shrink: (src: string) => Promise<string | undefined> = shrinkAvatar
): () => PeerProfileV1 | undefined {
  let subscribed = false;
  let nickname: string | undefined;
  let avatarSrc: string | undefined;
  let shrunk: string | undefined;

  const apply = (status: AsyncStatus<EntryRecord<Profile> | undefined>) => {
    if (status.status !== 'complete') return;
    const entry = status.value?.entry;
    nickname = entry?.nickname;
    const src = entry?.fields?.avatar || undefined;
    if (src === avatarSrc) return;
    avatarSrc = src;
    shrunk = undefined;
    if (!src) return;
    Promise.resolve()
      .then(() => shrink(src))
      .then(
        result => {
          if (avatarSrc === src) shrunk = result;
        },
        () => {}
      );
  };

  return () => {
    if (!subscribed) {
      subscribed = true;
      myProfile.subscribe(apply);
    }
    if (nickname === undefined) return undefined;
    return shrunk ? { nickname, avatar: shrunk } : { nickname };
  };
}
