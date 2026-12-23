import type { KeyValueStore } from '../store-deps';
import { isChannelId } from '../hearth/hearth-payload';

/** Channels this user created or saw, and read marks, kept per space on this device. */
export function channelStorage(store: KeyValueStore, spaceKey: string) {
  const createdKey = `presence:channels:${spaceKey}`;
  const readKey = `presence:channelRead:${spaceKey}`;
  const parse = (key: string): unknown => {
    try {
      const raw = store.getItem(key);
      return raw === null ? undefined : JSON.parse(raw);
    } catch {
      return undefined;
    }
  };
  const created = (): string[] => {
    const v = parse(createdKey);
    return Array.isArray(v) ? v.filter((x): x is string => isChannelId(x)) : [];
  };
  const lastRead = (): Record<string, number> => {
    const v = parse(readKey);
    const out: Record<string, number> = {};
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k, n] of Object.entries(v)) {
        if (isChannelId(k) && typeof n === 'number' && Number.isFinite(n) && n >= 0) out[k] = n;
      }
    }
    return out;
  };
  return {
    created,
    addCreated(id: string): void {
      if (!isChannelId(id)) return;
      const list = created();
      if (list.includes(id)) return;
      store.setItem(createdKey, JSON.stringify([...list, id]));
    },
    lastRead,
    /** True when it wrote a newer mark. */
    markRead(id: string, createdAt: number): boolean {
      if (!isChannelId(id) || !Number.isFinite(createdAt)) return false;
      const marks = lastRead();
      if ((marks[id] ?? -1) >= createdAt) return false;
      marks[id] = createdAt;
      store.setItem(readKey, JSON.stringify(marks));
      return true;
    },
  };
}

export type ChannelStorage = ReturnType<typeof channelStorage>;
