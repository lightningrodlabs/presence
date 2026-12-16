// Copied from Moss `src/renderer/src/groups/foyer-history-storage.test.ts` and
// `foyer-image-store.test.ts` at 3ae5522c. Changes: Hearth names; retention is
// one key for all rooms (Moss kept one per group); the store holds JSON
// strings, so unparsable values are tested; the image store takes its
// IDBFactory as an argument. Added: retention clamps for 0, 31 and 'x'.
import { describe, expect, it, vi } from 'vitest';
import { FakeKeyValueStore } from '../../store-deps.testing.js';
import { DAY_MS } from '../hearth-history.js';
import {
  HEARTH_RETENTION_KEY,
  hearthHistoryStorage,
  hearthRetentionDays,
  removeExpiredHearthHistories,
  setHearthRetentionDays,
} from '../hearth-storage.js';
import { IndexedDbHearthImageStore } from '../hearth-image-store.js';

/** A `Storage` that can list its keys, over the same map the fake store uses. */
class ListableStorage extends FakeKeyValueStore {
  private keysList = new Set<string>();
  override setItem(key: string, value: string) {
    this.keysList.add(key);
    super.setItem(key, value);
  }
  override removeItem(key: string) {
    this.keysList.delete(key);
    super.removeItem(key);
  }
  get length() {
    return this.keysList.size;
  }
  key(i: number) {
    return [...this.keysList][i] ?? null;
  }
}
const storage = () => new ListableStorage() as unknown as Storage;

const imageStore = () => ({
  put: vi.fn(async () => {}),
  get: vi.fn(async () => undefined),
  keepOnly: vi.fn(async () => {}),
});

describe('hearthRetentionDays', () => {
  it('is one day until the user picks another number', () => {
    const store = storage();
    expect(hearthRetentionDays(store)).toBe(1);
    setHearthRetentionDays(store, 7);
    expect(hearthRetentionDays(store)).toBe(7);
    expect(hearthHistoryStorage(store, imageStore(), 'a').retentionDays()).toBe(7);
    expect(store.getItem(HEARTH_RETENTION_KEY)).toBe('7');
  });

  it('stays between 1 and 30 days', () => {
    const store = storage();
    const stored = (days: unknown) => {
      store.setItem(HEARTH_RETENTION_KEY, JSON.stringify(days));
      return hearthRetentionDays(store);
    };
    expect([0, 31, 'x', 2.5, null].map(stored)).toEqual([1, 30, 1, 2, 1]);
    store.setItem(HEARTH_RETENTION_KEY, '{not json');
    expect(hearthRetentionDays(store)).toBe(1);
    setHearthRetentionDays(store, 100);
    expect(hearthRetentionDays(store)).toBe(30);
  });
});

describe('hearthHistoryStorage', () => {
  it('round-trips history and the last sign of life, per room', () => {
    const store = storage();
    const empty = { messages: [], acks: [], cuts: [] };
    const a = hearthHistoryStorage(store, imageStore(), 'a');
    const b = hearthHistoryStorage(store, imageStore(), 'b');
    a.save(empty);
    a.saveLastAlive(5);
    expect(a.load()).toEqual(empty);
    expect(a.loadLastAlive()).toBe(5);
    expect(b.load()).toBeUndefined();
    expect(b.loadLastAlive()).toBeUndefined();
    expect(store.getItem('hearthHistory#a')).not.toBeNull();
    expect(store.getItem('hearthLastAlive#a')).toBe('5');
  });

  it('treats unparsable or misshapen stored values as no history', () => {
    const store = storage();
    const a = hearthHistoryStorage(store, imageStore(), 'a');
    store.setItem('hearthHistory#a', '{broken');
    store.setItem('hearthLastAlive#a', 'soon');
    expect(a.load()).toBeUndefined();
    expect(a.loadLastAlive()).toBeUndefined();
    store.setItem('hearthHistory#a', JSON.stringify({ messages: 'x' }));
    expect(a.load()).toBeUndefined();
  });

  it('passes the room key to the image store', async () => {
    const images = imageStore();
    const a = hearthHistoryStorage(storage(), images, 'a');
    await a.images.keepOnly([1]);
    expect(images.keepOnly).toHaveBeenCalledWith('a', [1]);
  });
});

describe('removeExpiredHearthHistories', () => {
  it('removes only the histories that cannot hold an unexpired message', () => {
    const now = 1_700_000_000_000;
    const store = storage();
    const images = imageStore();
    const empty = { messages: [], acks: [], cuts: [] };
    const old = hearthHistoryStorage(store, images, 'old');
    old.save(empty);
    old.saveLastAlive(now - DAY_MS - 1);
    const recent = hearthHistoryStorage(store, images, 'recent');
    recent.save(empty);
    recent.saveLastAlive(now - 1000);

    removeExpiredHearthHistories(store, images, now);

    expect(old.load()).toBeUndefined();
    expect(old.loadLastAlive()).toBeUndefined();
    expect(recent.load()).toEqual(empty);
    expect(images.keepOnly.mock.calls).toEqual([['old', []]]);
  });

  it('keeps a history for as long as the retention is set to', () => {
    const now = 1_700_000_000_000;
    const store = storage();
    const history = hearthHistoryStorage(store, imageStore(), 'a');
    setHearthRetentionDays(store, 3);
    history.saveLastAlive(now - 2 * DAY_MS);
    removeExpiredHearthHistories(store, imageStore(), now);
    expect(history.loadLastAlive()).toBeDefined();
    removeExpiredHearthHistories(store, imageStore(), now + DAY_MS + 1);
    expect(history.loadLastAlive()).toBeUndefined();
  });

  it('an image store that throws at once does not stop the removal of the other rooms (final review A11)', () => {
    const now = 1_700_000_000_000;
    const store = storage();
    const images = imageStore();
    images.keepOnly.mockImplementation(() => {
      throw new Error('no database');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const room of ['a', 'b']) hearthHistoryStorage(store, images, room).saveLastAlive(now - 2 * DAY_MS);
    expect(() => removeExpiredHearthHistories(store, images, now)).not.toThrow();
    expect(store.getItem('hearthLastAlive#a')).toBeNull();
    expect(store.getItem('hearthLastAlive#b')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('removes a history whose last sign of life cannot be read', () => {
    const store = storage();
    const images = imageStore();
    store.setItem('hearthLastAlive#x', 'garbage');
    store.setItem('hearthHistory#x', '{}');
    removeExpiredHearthHistories(store, images, 1_700_000_000_000);
    expect(store.getItem('hearthLastAlive#x')).toBeNull();
    expect(store.getItem('hearthHistory#x')).toBeNull();
  });
});

describe('IndexedDbHearthImageStore', () => {
  it('opens one database for all its calls', () => {
    const open = vi.fn<[], object>(() => ({}));
    const store = new IndexedDbHearthImageStore({ open } as unknown as IDBFactory);
    expect(open).not.toHaveBeenCalled();
    void store.get('a', 1);
    void store.put('a', 2, { kind: 'image', dataUrl: 'data:,', width: 1, height: 1 });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]).toEqual(['presence-hearth', 1]);
  });

  it('rejects every call when there is no factory (negative control: the history must survive this)', async () => {
    const store = new IndexedDbHearthImageStore(undefined);
    const image = { kind: 'image' as const, dataUrl: 'data:,', width: 1, height: 1 };
    await expect(store.put('a', 1, image)).rejects.toThrow();
    await expect(store.get('a', 1)).rejects.toThrow();
    await expect(store.keepOnly('a', [])).rejects.toThrow();
  });
});
