// Adapted from Moss `src/renderer/src/groups/foyer-history-storage.ts` at
// 3ae5522c. Changes: Hearth names; keyed by room key; ONE retention key for all
// rooms (Moss kept one per group); the store is a `KeyValueStore` of JSON
// strings, so reads parse defensively and an unparsable value is no history;
// `removeExpiredHearthHistories` takes a full `Storage` (it lists keys) and
// `now` is required.

import type { KeyValueStore } from '../store-deps.js';
import {
  DAY_MS,
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  type HearthHistoryStorage,
  type StoredHearth,
} from './hearth-history.js';
import type { HearthImageStore } from './hearth-image-store.js';

const HISTORY_PREFIX = 'hearthHistory#';
/** The last sign of life has its own key because it is written every few seconds. */
const ALIVE_PREFIX = 'hearthLastAlive#';
export const HEARTH_RETENTION_KEY = 'hearthRetentionDays';

function readJson(store: KeyValueStore, key: string): unknown {
  try {
    const raw = store.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function readNumber(store: KeyValueStore, key: string): number | undefined {
  const value = readJson(store, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isStoredHearth(v: unknown): v is StoredHearth {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  return Array.isArray(s.messages) && Array.isArray(s.acks) && Array.isArray(s.cuts);
}

export function hearthRetentionDays(store: KeyValueStore): number {
  const stored = readNumber(store, HEARTH_RETENTION_KEY);
  const days = Math.floor(stored || DEFAULT_RETENTION_DAYS);
  return Math.min(Math.max(days, 1), MAX_RETENTION_DAYS);
}

export function setHearthRetentionDays(store: KeyValueStore, days: number): void {
  store.setItem(HEARTH_RETENTION_KEY, JSON.stringify(days));
}

export function hearthHistoryStorage(
  store: KeyValueStore,
  images: HearthImageStore,
  roomKey: string,
): HearthHistoryStorage {
  const historyKey = `${HISTORY_PREFIX}${roomKey}`;
  const aliveKey = `${ALIVE_PREFIX}${roomKey}`;
  return {
    load: () => {
      const v = readJson(store, historyKey);
      return isStoredHearth(v) ? v : undefined;
    },
    save: (value) => store.setItem(historyKey, JSON.stringify(value)),
    loadLastAlive: () => readNumber(store, aliveKey),
    saveLastAlive: (value) => store.setItem(aliveKey, JSON.stringify(value)),
    retentionDays: () => hearthRetentionDays(store),
    images: {
      put: (created, image) => images.put(roomKey, created, image),
      get: (created) => images.get(roomKey, created),
      keepOnly: (created) => images.keepOnly(roomKey, created),
    },
  };
}

function removeHearthHistory(store: KeyValueStore, images: HearthImageStore, roomKey: string) {
  store.removeItem(`${HISTORY_PREFIX}${roomKey}`);
  store.removeItem(`${ALIVE_PREFIX}${roomKey}`);
  const failed = () => console.warn('Hearth: failed to remove the images of a room');
  // This runs on the join path: a store that throws at once must not stop it.
  try {
    images.keepOnly(roomKey, []).catch(failed);
  } catch {
    failed();
  }
}

/**
 * Removes the history of each room that was last alive too long ago to have an
 * unexpired message. This covers rooms nobody has opened for a while, which
 * have no running history that expires its own messages.
 */
export function removeExpiredHearthHistories(
  store: Storage,
  images: HearthImageStore,
  now: number,
): void {
  const keys: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(ALIVE_PREFIX)) keys.push(key);
  }
  const retentionMs = hearthRetentionDays(store) * DAY_MS;
  for (const key of keys) {
    const lastAlive = readNumber(store, key);
    if (lastAlive === undefined || now - lastAlive > retentionMs) {
      removeHearthHistory(store, images, key.slice(ALIVE_PREFIX.length));
    }
  }
}
