import { describe, expect, it, vi } from 'vitest';
import { decodeHashFromBase64, encodeHashToBase64, type AgentPubKey } from '@holochain/client';
import { ManualClock } from '../../clock.testing.js';
import type { RoomClient } from '../../room/room-client.js';
import { FakeKeyValueStore } from '../../store-deps.testing.js';
import type { RoomSignal } from '../../types.js';
import { hearthHostFor } from '../hearth-host.js';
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

function setup() {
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
    expect(host.roomKey).toBe('room-1');
    expect(host.roomAgents()).toEqual([encodeHashToBase64(ANA)]);
    expect(host.signalsMediaTargets()).toEqual([]);
    slots.signalsMediaTargets = () => [encodeHashToBase64(ANA)];
    expect(host.signalsMediaTargets()).toEqual([encodeHashToBase64(ANA)]);
    expect(host.retention.get()).toBe(1);
    host.retention.set(7);
    expect(host.retention.get()).toBe(7);
  });
});
