// The one record a `RoomHearth` reaches the world through, and the one place
// it is built from the room's `RoomClient`. This is the only file under
// `ui/src/hearth/` that knows `RoomClient`; agents on the wire are bytes and
// become base64 strings here, at the boundary.

import { writable, type Readable } from '@holochain-open-dev/stores';
import {
  decodeHashFromBase64,
  encodeHashToBase64,
  type AgentPubKeyB64,
} from '@holochain/client';
import type { Clock } from '../clock.js';
import type { RoomClient } from '../room/room-client.js';
import { parseSignalPayload } from '../signal-payload.js';
import type { KeyValueStore } from '../store-deps.js';
import type { RoomSignal } from '../types.js';
import type { ProfilesView } from '../host/host.js';
import type { HearthDictation } from './hearth-dictation.js';
import type { HearthHistoryStorage } from './hearth-history.js';
import { IndexedDbHearthImageStore } from './hearth-image-store.js';
import { HEARTH_MODULE_ID, type HearthChunk } from './hearth-payload.js';
import {
  hearthHistoryStorage,
  hearthRetentionDays,
  setHearthRetentionDays,
} from './hearth-storage.js';

export interface HearthHost {
  myPubKey: AgentPubKeyB64;
  clock: Clock;
  /** Resolves when the local conductor took the request; delivery is best effort. */
  send(to: AgentPubKeyB64[], chunk: HearthChunk): Promise<void>;
  /** `chunk` is untrusted: the listener parses it. Returns the unsubscribe. */
  onChunk(listener: (from: AgentPubKeyB64, chunk: unknown) => void): () => void;
  isBlocked(agent: AgentPubKeyB64): boolean;
  roomAgents(): AgentPubKeyB64[];
  /** The peers our call media reaches over signals; empty with no call. */
  signalsMediaTargets(): AgentPubKeyB64[];
  storage: HearthHistoryStorage;
  retention: { get(): number; set(days: number): void };
  /** Our own nickname; undefined until our profile has loaded. Never logged. */
  myNickname(): string | undefined;
  /** An agent's nickname; undefined until its profile has loaded. Never logged. */
  nicknameOf(agent: AgentPubKeyB64): string | undefined;
  /** Ticks when a nickname arrives or changes, so a view reads them again. */
  nicknameChanges: Readable<number>;
  /** Dictation into the input; absent where the host has no local models. */
  dictation?: HearthDictation;
  /** Counts and states only: never message text, file names or nicknames. */
  log(line: string): void;
}

/**
 * The synchronous nickname reads of a `HearthHost`, over the profiles the
 * views read. The profile stores load on first subscribe and reset when the
 * last subscriber leaves, so a one-shot read can only see `pending`: this
 * holds one subscription to our own profile, and one to each agent's profile
 * the first time it is asked about, until `dispose`. A profile that has not
 * loaded (or has no nickname) gives undefined; `changes` ticks when a
 * nickname arrives or changes, so a view can read again.
 */
export function nicknameReaders(
  profiles: ProfilesView,
): Pick<HearthHost, 'myNickname' | 'nicknameOf' | 'nicknameChanges'> & { dispose(): void } {
  const nicknameIn = (status: unknown): string | undefined => {
    const s = status as { status?: string; value?: { entry?: { nickname?: unknown } } } | undefined;
    const nickname = s?.status === 'complete' ? s.value?.entry?.nickname : undefined;
    return typeof nickname === 'string' && nickname.trim() !== '' ? nickname : undefined;
  };
  const changes = writable(0);
  const known = new Map<string, string | undefined>();
  const unsubscribes: Array<() => void> = [];
  let disposed = false;
  let subscribing = false;

  /** Holds a subscription that keeps `known[key]` current. */
  const hold = (key: string, store: Readable<unknown>) => {
    known.set(key, undefined);
    subscribing = true;
    try {
      unsubscribes.push(
        store.subscribe(status => {
          const nickname = nicknameIn(status);
          if (known.get(key) === nickname) return;
          known.set(key, nickname);
          // Not for the value a subscribe hands over at once: the caller reads the cache.
          if (!subscribing) changes.update(n => n + 1);
        }),
      );
    } finally {
      subscribing = false;
    }
  };

  const ME = ' me';
  const ensureMe = () => {
    if (disposed || known.has(ME)) return;
    hold(ME, profiles.myProfile);
  };
  ensureMe();
  return {
    myNickname: () => {
      ensureMe();
      return known.get(ME);
    },
    nicknameOf: agent => {
      if (disposed) return undefined;
      if (!known.has(agent)) {
        try {
          hold(agent, profiles.profiles.get(decodeHashFromBase64(agent))!);
        } catch {
          known.set(agent, undefined);
        }
      }
      return known.get(agent);
    },
    nicknameChanges: { subscribe: changes.subscribe },
    dispose() {
      disposed = true;
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
    },
  };
}


/**
 * A string test on the payload's head, before any parse. `send` below and
 * `StreamsStore.sendModuleData` both write `moduleId` as the first key, so a
 * hearth payload has it within its first characters; the parse that follows
 * still checks the id exactly.
 */
function namesModule(payload: unknown, moduleId: string): boolean {
  return (
    typeof payload === 'string' &&
    payload.slice(0, 32).includes(`"moduleId":${JSON.stringify(moduleId)}`)
  );
}

/** Filled by `room-container.ts` while a call is open. */
export type HearthHostSlots = { signalsMediaTargets: () => AgentPubKeyB64[] };

/** The session-storage key the call's block list is kept under (`StreamsStore.blockAgent`). */
const BLOCKED_AGENTS_KEY = 'blockedAgents';

function readBlocked(session: KeyValueStore): AgentPubKeyB64[] {
  try {
    const raw = session.getItem(BLOCKED_AGENTS_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : [];
  } catch {
    return [];
  }
}

export function hearthHostFor(input: {
  roomClient: RoomClient;
  roomAgents: () => AgentPubKeyB64[];
  roomKey: string;
  clock: Clock;
  local: Storage;
  session: KeyValueStore;
  idb: IDBFactory | undefined;
  myNickname: HearthHost['myNickname'];
  nicknameOf: HearthHost['nicknameOf'];
  nicknameChanges: HearthHost['nicknameChanges'];
  dictation?: HearthDictation;
  /** The wire module id this host sends and receives; default `hearth`. */
  moduleId?: string;
  log: (line: string) => void;
}): { host: HearthHost; slots: HearthHostSlots; dispose(): void } {
  const { roomClient, roomKey, local, session } = input;
  const moduleId = input.moduleId ?? HEARTH_MODULE_ID;
  const slots: HearthHostSlots = { signalsMediaTargets: () => [] };
  const unsubscribes = new Set<() => void>();

  const host: HearthHost = {
    myPubKey: encodeHashToBase64(roomClient.client.myPubKey),
    clock: input.clock,
    send: (to, chunk) =>
      roomClient.sendMessage(
        to.map(agent => decodeHashFromBase64(agent)),
        'ModuleData',
        JSON.stringify({ moduleId, chunk }),
      ),
    onChunk(listener) {
      const unsubscribe = roomClient.onSignal((signal: RoomSignal) => {
        if (signal.type !== 'Message' || signal.msg_type !== 'ModuleData') return;
        // Every ModuleData of the room passes here, voice batches and clips
        // too: only one that names the hearth module is parsed.
        if (!namesModule(signal.payload, moduleId)) return;
        const parsed = parseSignalPayload<{ moduleId?: unknown; chunk?: unknown }>(signal.payload);
        if (!parsed.ok || parsed.value.moduleId !== moduleId) return;
        listener(encodeHashToBase64(signal.from_agent), parsed.value.chunk);
      });
      const remove = () => {
        unsubscribes.delete(remove);
        unsubscribe();
      };
      unsubscribes.add(remove);
      return remove;
    },
    isBlocked: agent => readBlocked(session).includes(agent),
    roomAgents: input.roomAgents,
    signalsMediaTargets: () => slots.signalsMediaTargets(),
    storage: hearthHistoryStorage(local, new IndexedDbHearthImageStore(input.idb), roomKey),
    retention: {
      get: () => hearthRetentionDays(local),
      set: days => setHearthRetentionDays(local, days),
    },
    myNickname: input.myNickname,
    nicknameOf: input.nicknameOf,
    nicknameChanges: input.nicknameChanges,
    ...(input.dictation ? { dictation: input.dictation } : {}),
    log: input.log,
  };

  return {
    host,
    slots,
    dispose() {
      for (const remove of [...unsubscribes]) remove();
    },
  };
}
