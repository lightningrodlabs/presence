/**
 * A fake `HearthHost` for tests: a ManualClock, in-memory storage, a record
 * of every send, and `deliver` to push a received chunk. Kept out of
 * `hearth-host.ts` so it cannot reach the production bundle.
 */
import type { AgentPubKeyB64 } from '@holochain/client';
import { readable } from '@holochain-open-dev/stores';
import { ManualClock } from '../clock.testing.js';
import { FakeKeyValueStore } from '../store-deps.testing.js';
import type { ImageAttachment } from './hearth-attachment.js';
import type { HearthDictation } from './hearth-dictation.js';
import type { HearthHost } from './hearth-host.js';
import type { HearthImageStore } from './hearth-image-store.js';
import type { HearthChunk } from './hearth-payload.js';
import {
  hearthHistoryStorage,
  hearthRetentionDays,
  setHearthRetentionDays,
} from './hearth-storage.js';

export type FakeSend = { to: AgentPubKeyB64[]; chunk: HearthChunk; at: number };

export type FakeHearthHost = HearthHost & {
  clock: ManualClock;
  /** Every `send`, in order, with the clock time it was made at. */
  sent: FakeSend[];
  /** Log lines, in order. */
  logs: string[];
  /** The agents `roomAgents()` returns; tests may change it. */
  agents: AgentPubKeyB64[];
  /** The agents `isBlocked` answers true for; tests may change it. */
  blocked: Set<AgentPubKeyB64>;
  /** `nicknameOf` answers from this; tests may change it. */
  nicknames: Record<AgentPubKeyB64, string>;
  /** When true, `send` rejects. */
  failSends: boolean;
  /** The local store the history is kept in; pass it to a second host to restart. */
  kv: FakeKeyValueStore;
  /** Pushes a chunk to every `onChunk` listener, as if `from` sent it. */
  deliver(from: AgentPubKeyB64, chunk: unknown): void;
  listenerCount(): number;
  /** Called after each recorded send; `wirePair` uses it. */
  afterSend: Array<(s: FakeSend) => void>;
};

export type FakeHearthHostOverrides = {
  myPubKey?: AgentPubKeyB64;
  roomKey?: string;
  clock?: ManualClock;
  kv?: FakeKeyValueStore;
  agents?: AgentPubKeyB64[];
  dictation?: HearthDictation;
};

class MemoryImageStore implements HearthImageStore {
  private map = new Map<string, ImageAttachment>();
  async put(roomKey: string, created: number, image: ImageAttachment) {
    this.map.set(`${roomKey}#${created}`, image);
  }
  async get(roomKey: string, created: number) {
    return this.map.get(`${roomKey}#${created}`);
  }
  async keepOnly(roomKey: string, created: number[]) {
    for (const key of [...this.map.keys()]) {
      const [room, at] = key.split('#');
      if (room === roomKey && !created.includes(Number(at))) this.map.delete(key);
    }
  }
}

export function makeFakeHearthHost(overrides: FakeHearthHostOverrides = {}): FakeHearthHost {
  const clock = overrides.clock ?? new ManualClock(1_700_000_000_000);
  const kv = overrides.kv ?? new FakeKeyValueStore();
  const roomKey = overrides.roomKey ?? 'room-1';
  const listeners = new Set<(from: AgentPubKeyB64, chunk: unknown) => void>();
  const host: FakeHearthHost = {
    myPubKey: overrides.myPubKey ?? 'uhCAkme',
    clock,
    kv,
    sent: [],
    logs: [],
    agents: overrides.agents ?? [],
    blocked: new Set(),
    nicknames: {},
    failSends: false,
    myNickname: () => undefined,
    nicknameOf: agent => host.nicknames[agent],
    nicknameChanges: readable(0),
    ...(overrides.dictation ? { dictation: overrides.dictation } : {}),
    afterSend: [],
    send(to, chunk) {
      const record: FakeSend = { to: [...to], chunk, at: clock.now() };
      host.sent.push(record);
      for (const hook of host.afterSend) hook(record);
      return host.failSends ? Promise.reject(new Error('send failed')) : Promise.resolve();
    },
    onChunk(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isBlocked: agent => host.blocked.has(agent),
    roomAgents: () => [...host.agents],
    signalsMediaTargets: () => [],
    storage: hearthHistoryStorage(kv, new MemoryImageStore(), roomKey),
    retention: {
      get: () => hearthRetentionDays(kv),
      set: days => setHearthRetentionDays(kv, days),
    },
    log: line => {
      host.logs.push(line);
    },
    deliver(from, chunk) {
      for (const listener of [...listeners]) listener(from, chunk);
    },
    listenerCount: () => listeners.size,
  };
  return host;
}

/**
 * Delivers each side's sends to the other, with `from` set to the sender and
 * the chunk through a JSON round trip, as the wire does. Delivery is on a
 * microtask, because a real send is asynchronous; await a macrotask to settle.
 * With `delayMs`, delivery is that long later on the receiver's clock instead,
 * so it comes after the send has settled, as on a real network.
 */
export function wirePair(a: FakeHearthHost, b: FakeHearthHost, opts: { delayMs?: number } = {}): void {
  const forward = (from: FakeHearthHost, to: FakeHearthHost) => (s: FakeSend) => {
    if (!s.to.includes(to.myPubKey)) return;
    const wire = JSON.parse(JSON.stringify(s.chunk)) as unknown;
    if (opts.delayMs === undefined) queueMicrotask(() => to.deliver(from.myPubKey, wire));
    else to.clock.setTimeout(() => to.deliver(from.myPubKey, wire), opts.delayMs);
  };
  a.afterSend.push(forward(a, b));
  b.afterSend.push(forward(b, a));
}
