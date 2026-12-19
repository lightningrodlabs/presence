import { describe, expect, it, vi } from 'vitest';
import { readable } from '@holochain-open-dev/stores';
import type { AgentPubKey } from '@holochain/client';
import { ManualClock } from '../../clock.testing';
import type { RoomClient } from '../../room/room-client';
import { FakeKeyValueStore } from '../../store-deps.testing';
import type { RoomSignal } from '../../types';
import type { ProfilesView } from '../../host/host';
import { get } from '@holochain-open-dev/stores';
import { startSpaceChannels, CHANNELS_MODULE_ID } from '../space-channels';

const key = (fill: number) => new Uint8Array(39).fill(fill) as AgentPubKey;
const A = key(1);
const B = key(2);

/** Two RoomClient fakes whose sendMessage delivers to the other's listeners. */
function pair() {
  const listeners = new Map<AgentPubKey, Set<(s: RoomSignal) => void>>([
    [A, new Set()],
    [B, new Set()],
  ]);
  const make = (me: AgentPubKey, other: AgentPubKey) =>
    ({
      client: { myPubKey: me },
      onSignal(l: (s: RoomSignal) => void) {
        listeners.get(me)!.add(l);
        return () => listeners.get(me)!.delete(l);
      },
      sendMessage: vi.fn(async (_to: AgentPubKey[], msg_type: string, payload: string) => {
        for (const l of [...listeners.get(other)!]) {
          l({ type: 'Message', from_agent: me, msg_type, payload } as RoomSignal);
        }
      }),
    }) as unknown as RoomClient;
  return { a: make(A, B), b: make(B, A), count: () => listeners.get(A)!.size + listeners.get(B)!.size };
}

const profiles = {
  myProfile: readable({ status: 'pending' }),
  profiles: { get: () => readable({ status: 'pending' }) },
} as unknown as ProfilesView;

function owner(roomClient: RoomClient, other: AgentPubKey, clock: ManualClock) {
  return startSpaceChannels({
    roomClient,
    spaceKey: 'space-1',
    profiles,
    allAgents: readable({ status: 'complete', value: [other] }) as never,
    local: new FakeKeyValueStore() as unknown as Storage,
    session: new FakeKeyValueStore() as unknown as Storage,
    idb: undefined,
    clock,
    log: () => {},
  });
}

describe('startSpaceChannels', () => {
  it('two owners exchange a message in channel events', async () => {
    const clock = new ManualClock(1000);
    const p = pair();
    const a = owner(p.a, B, clock);
    const b = owner(p.b, A, clock);
    // Each pings at start; let both see the other as reachable.
    await Promise.resolve();
    await a.hearth.sendText('hello', undefined, 'events');
    const seen = get(b.hearth.stream.messages);
    expect(seen.map(m => [m.text, m.channel])).toEqual([['hello', 'events']]);
    expect(CHANNELS_MODULE_ID).toBe('channels');
    a.stop();
    b.stop();
  });

  it('stop unsubscribes and clears the ping timer', () => {
    const clock = new ManualClock(0);
    const p = pair();
    const a = owner(p.a, B, clock);
    expect(p.count()).toBe(1);
    expect(clock.pendingTimerCount).toBeGreaterThan(0);
    a.stop();
    expect(p.count()).toBe(0);
    expect(clock.pendingTimerCount).toBe(0);
  });
});
