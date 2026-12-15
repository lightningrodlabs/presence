// Adapted from Moss `src/renderer/src/groups/foyer-image-store.ts` at 3ae5522c.
// Changes: Hearth names; keyed by room key, not group DNA hash; database
// `presence-hearth`; the IDBFactory is a constructor argument (as in
// `room/transcripts/store.ts`), so a missing factory gives a store whose calls
// reject instead of a ReferenceError at import time; no module singleton.

import type { ImageAttachment } from './hearth-attachment.js';

/**
 * Images of stored messages, by room and by the time the message was created.
 * They have their own store because localStorage holds only a few megabytes
 * for everything the app keeps there.
 */
export interface HearthImageStore {
  put(roomKey: string, created: number, image: ImageAttachment): Promise<void>;
  get(roomKey: string, created: number): Promise<ImageAttachment | undefined>;
  /**
   * Creates the database if needed. That is slower than writing an image, so
   * without this, a reload right after the first image arrives loses it.
   */
  prepare(): void;
  /** Removes every image of the room that is not in the list. */
  keepOnly(roomKey: string, created: number[]): Promise<void>;
}

const DB_NAME = 'presence-hearth';
const IMAGES = 'images';

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export class IndexedDbHearthImageStore implements HearthImageStore {
  private db: Promise<IDBDatabase> | undefined;

  /** Without a factory (no IndexedDB in this browser) every call rejects. */
  constructor(private readonly factory: IDBFactory | undefined) {}

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      if (!this.factory) return Promise.reject(new Error('indexedDB is not available'));
      const request = this.factory.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(IMAGES);
      const opened = settled(request);
      this.db = opened;
      // A failed open can succeed later, for example after space is freed.
      opened.catch(() => {
        if (this.db === opened) this.db = undefined;
      });
    }
    return this.db;
  }

  private async images(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.open()).transaction(IMAGES, mode).objectStore(IMAGES);
  }

  prepare(): void {
    this.open().catch(() => {
      // Counts and states only: the history works without the image store.
      console.warn('Hearth: cannot open the image store');
    });
  }

  async put(roomKey: string, created: number, image: ImageAttachment): Promise<void> {
    await settled((await this.images('readwrite')).put(image, [roomKey, created]));
  }

  async get(roomKey: string, created: number): Promise<ImageAttachment | undefined> {
    return settled<ImageAttachment | undefined>(
      (await this.images('readonly')).get([roomKey, created]),
    );
  }

  async keepOnly(roomKey: string, created: number[]): Promise<void> {
    const store = await this.images('readwrite');
    const keep = new Set(created);
    const keys = await settled(
      store.getAllKeys(IDBKeyRange.bound([roomKey, -Infinity], [roomKey, Infinity])),
    );
    for (const key of keys) {
      if (!keep.has((key as [string, number])[1])) store.delete(key);
    }
  }
}
