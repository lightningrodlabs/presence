import { describe, expect, it, vi } from 'vitest';
import { decodeHashFromBase64, encodeHashToBase64, type AgentPubKey } from '@holochain/client';
import { ManualClock } from '../../clock.testing.js';
import type { RoomClient } from '../../room/room-client.js';
import { FakeKeyValueStore } from '../../store-deps.testing.js';
import type { RoomSignal } from '../../types.js';
import { get, lazyLoad, readable } from '@holochain-open-dev/stores';
import type { ProfilesView } from '../../host/host.js';
import { hearthHostFor, nicknameReaders } from '../hearth-host.js';
import { HEARTH_MODULE_ID, type HearthChunk } from '../hearth-payload.js';

const key = (fill: number) => new Uint8Array(39).fill(fill) as AgentPubKey;
const ME = key(1);
const ANA = key(2);

function stubRoomClient() {
  const listeners = new Set<(s: RoomSignal) => void>();
  const sendMessage = vi.fn(async () => {});
  const stub = {
    client: { myPubKey: ME },
    onSignal(listener: (s: RoomSignal) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sendMessage,
  };
  return {
    roomClient: stub as unknown as RoomClient,
    sendMessage,
    listenerCount: () => listeners.size,
    emit: (s: RoomSignal) => {
      for (const l of [...listeners]) l(s);
    },
  };
}

function setup(moduleId?: string) {
  const stub = stubRoomClient();
  const local = new FakeKeyValueStore() as unknown as Storage;
  const session = new FakeKeyValueStore();
  const built = hearthHostFor({
    roomClient: stub.roomClient,
    roomAgents: () => [encodeHashToBase64(ANA)],
    roomKey: 'room-1',
    clock: new ManualClock(0),
    local,
    session,
    idb: undefined,
    myNickname: () => 'Me',
    nicknameOf: agent => (agent === encodeHashToBase64(ANA) ? 'Ana' : undefined),
    nicknameChanges: readable(0),
    ...(moduleId ? { moduleId } : {}),
    log: () => {},
  });
  const received: Array<[string, unknown]> = [];
  built.host.onChunk((from, chunk) => received.push([from, chunk]));
  return { ...stub, ...built, session, local, received };
}

const moduleData = (payload: string): RoomSignal => ({
  type: 'Message',
  from_agent: ANA,
  msg_type: 'ModuleData',
  payload,
});

describe('hearthHostFor with another module id', () => {
  it('passes on a channels payload and drops a hearth payload', () => {
    const { emit, received } = setup('channels');
    const chunk = { t: 'Ping', created: 5 };
    emit(moduleData(JSON.stringify({ moduleId: 'hearth', chunk })));
    expect(received).toEqual([]);
    emit(moduleData(JSON.stringify({ moduleId: 'channels', chunk })));
    expect(received).toEqual([[encodeHashToBase64(ANA), chunk]]);
  });

  it('a default host drops a channels payload, and a channels host sends under its id', async () => {
    const def = setup();
    def.emit(moduleData(JSON.stringify({ moduleId: 'channels', chunk: { t: 'Ping', created: 5 } })));
    expect(def.received).toEqual([]);
    const ch = setup('channels');
    await ch.host.send([encodeHashToBase64(ANA)], { t: 'Ping', created: 5 });
    expect(ch.sendMessage.mock.calls[0]).toEqual([
      expect.anything(),
      'ModuleData',
      expect.stringContaining('"moduleId":"channels"'),
    ]);
  });
});

describe('hearthHostFor', () => {
  it('passes on a hearth ModuleData chunk with the sender as base64', () => {
    const { emit, received } = setup();
    const chunk = { t: 'Ping', created: 5 };
    emit(moduleData(JSON.stringify({ moduleId: HEARTH_MODULE_ID, chunk })));
    expect(received).toEqual([[encodeHashToBase64(ANA), chunk]]);
  });

  it('does not pass on a ModuleData with another module id', () => {
    const { emit, received } = setup();
    emit(moduleData(JSON.stringify({ moduleId: 'voice', chunk: { t: 'Ping', created: 5 } })));
    expect(received).toEqual([]);
  });

  it('does not JSON-parse a ModuleData of another module (final review A4)', () => {
    const { emit, received } = setup();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      emit(moduleData(JSON.stringify({ moduleId: 'voice', data: { seq: 1, frames: ['AAAA'] } })));
      emit(moduleData(JSON.stringify({ moduleId: 'video-filmstrip', data: { n: 1 } })));
      expect(parse).not.toHaveBeenCalled();
      // Negative control: a hearth payload is parsed.
      emit(moduleData(JSON.stringify({ moduleId: HEARTH_MODULE_ID, chunk: { t: 'Ping', created: 5 } })));
      expect(parse).toHaveBeenCalledTimes(1);
      expect(received).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('does not pass on another msg_type', () => {
    const { emit, received } = setup();
    emit({
      type: 'Message',
      from_agent: ANA,
      msg_type: 'ModuleState',
      payload: JSON.stringify({ moduleId: HEARTH_MODULE_ID, chunk: { t: 'Ping', created: 5 } }),
    });
    expect(received).toEqual([]);
  });

  it('does not pass on a malformed payload', () => {
    const { emit, received } = setup();
    emit(moduleData('{not json'));
    emit(moduleData('[1,2]'));
    emit(moduleData('null'));
    expect(received).toEqual([]);
  });

  it("send calls sendMessage with 'ModuleData' and the JSON of { moduleId: 'hearth', chunk }", async () => {
    const { host, sendMessage } = setup();
    const chunk: HearthChunk = { t: 'Msg', created: 7, text: 'hi' };
    await host.send([encodeHashToBase64(ANA)], chunk);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      [decodeHashFromBase64(encodeHashToBase64(ANA))],
      'ModuleData',
      JSON.stringify({ moduleId: 'hearth', chunk }),
    );
  });

  it('dispose unsubscribes', () => {
    const { dispose, emit, received, listenerCount } = setup();
    expect(listenerCount()).toBe(1);
    dispose();
    expect(listenerCount()).toBe(0);
    emit(moduleData(JSON.stringify({ moduleId: HEARTH_MODULE_ID, chunk: { t: 'Ping', created: 5 } })));
    expect(received).toEqual([]);
  });

  it('isBlocked reads the stored block list on each call', () => {
    const { host, session } = setup();
    const ana = encodeHashToBase64(ANA);
    expect(host.isBlocked(ana)).toBe(false);
    session.setItem('blockedAgents', JSON.stringify([ana]));
    expect(host.isBlocked(ana)).toBe(true);
    session.setItem('blockedAgents', '{broken');
    expect(host.isBlocked(ana)).toBe(false);
  });

  it('carries the identity, the room agents, the media slot and the retention', () => {
    const { host, slots } = setup();
    expect(host.myPubKey).toBe(encodeHashToBase64(ME));
    expect(host.roomAgents()).toEqual([encodeHashToBase64(ANA)]);
    expect(host.signalsMediaTargets()).toEqual([]);
    slots.signalsMediaTargets = () => [encodeHashToBase64(ANA)];
    expect(host.signalsMediaTargets()).toEqual([encodeHashToBase64(ANA)]);
    expect(host.retention.get()).toBe(1);
    host.retention.set(7);
    expect(host.retention.get()).toBe(7);
  });
});

describe('hearthHostFor nicknames', () => {
  it('hands on the two nickname readers it was given', () => {
    const { host } = setup();
    expect(host.myNickname()).toBe('Me');
    expect(host.nicknameOf(encodeHashToBase64(ANA))).toBe('Ana');
    expect(host.nicknameOf('uhCAkother')).toBeUndefined();
  });
});

describe('nicknameReaders', () => {
  /** Loads on first subscribe, resets to pending when the last subscriber leaves, as the library's stores do. */
  const lazyProfile = (nickname: string | undefined) => {
    let subscribers = 0;
    const store = lazyLoad<unknown>(async () =>
      nickname === undefined ? undefined : { entry: { nickname } },
    );
    return {
      get subscribers() {
        return subscribers;
      },
      subscribe(run: (v: unknown) => void) {
        subscribers++;
        const unsubscribe = store.subscribe(run);
        return () => {
          subscribers--;
          unsubscribe();
        };
      },
    };
  };
  const view = (answers: Record<string, ReturnType<typeof lazyProfile>>) =>
    ({
      myProfile: answers.me,
      profiles: { get: (agent: AgentPubKey) => answers[encodeHashToBase64(agent)] },
    }) as unknown as ProfilesView;
  const settle = () => new Promise<void>(r => setTimeout(r, 0));

  it('reads the nickname of a lazily loaded profile with no other subscriber', async () => {
    const ana = encodeHashToBase64(ANA);
    const r = nicknameReaders(view({ me: lazyProfile('Me'), [ana]: lazyProfile('Ana') }));
    expect(r.nicknameOf(ana)).toBeUndefined();
    await settle();
    expect(r.myNickname()).toBe('Me');
    expect(r.nicknameOf(ana)).toBe('Ana');
    r.dispose();
  });

  it('negative control: a one-shot get() of the same store sees only pending', async () => {
    const store = lazyProfile('Me');
    expect((get(store as never) as { status: string }).status).toBe('pending');
    await settle();
    expect(store.subscribers).toBe(0);
  });

  it('ticks nicknameChanges when a nickname arrives, not for a value read at once', async () => {
    const ana = encodeHashToBase64(ANA);
    const r = nicknameReaders(view({ me: lazyProfile('Me'), [ana]: lazyProfile('Ana') }));
    const ticks: number[] = [];
    r.nicknameChanges.subscribe(n => ticks.push(n));
    const before = ticks.length;
    r.nicknameOf(ana);
    expect(ticks.length).toBe(before);
    await settle();
    expect(ticks.length).toBeGreaterThan(before);
    r.dispose();
  });

  it('gives undefined for a profile that is missing or blank', async () => {
    const ana = encodeHashToBase64(ANA);
    const r = nicknameReaders(view({ me: lazyProfile(undefined), [ana]: lazyProfile('  ') }));
    r.nicknameOf(ana);
    await settle();
    expect(r.myNickname()).toBeUndefined();
    expect(r.nicknameOf(ana)).toBeUndefined();
    r.dispose();
  });

  it('dispose releases every subscription it took', async () => {
    const ana = encodeHashToBase64(ANA);
    const me = lazyProfile('Me');
    const anaP = lazyProfile('Ana');
    const r = nicknameReaders(view({ me, [ana]: anaP }));
    r.nicknameOf(ana);
    expect(me.subscribers).toBe(1);
    expect(anaP.subscribers).toBe(1);
    r.dispose();
    expect(me.subscribers).toBe(0);
    expect(anaP.subscribers).toBe(0);
    expect(r.nicknameOf(ana)).toBeUndefined();
  });
});
