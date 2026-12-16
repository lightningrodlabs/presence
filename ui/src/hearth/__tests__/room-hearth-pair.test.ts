import { describe, expect, it } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import { ManualClock } from '../../clock.testing.js';
import { makeFakeHearthHost, wirePair } from '../hearth-host.testing.js';
import { RoomHearth } from '../room-hearth.js';

const ANA = 'uhCAkana';
const BEN = 'uhCAkben';
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('two RoomHearths over wirePair', () => {
  it("after one ping round, A's text is in B's stream and A's acks list B", async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const hostA = makeFakeHearthHost({ myPubKey: ANA, clock, agents: [ANA, BEN] });
    const hostB = makeFakeHearthHost({ myPubKey: BEN, clock, agents: [ANA, BEN] });
    wirePair(hostA, hostB);
    const a = new RoomHearth(hostA);
    const b = new RoomHearth(hostB);
    a.start();
    b.start();
    await flush();
    expect(get(a.reachable)).toEqual([BEN]);
    expect(get(b.reachable)).toEqual([ANA]);

    await a.sendText('hello');
    await flush();

    const [received] = get(b.stream.messages);
    expect(received).toMatchObject({ text: 'hello', from: ANA });
    expect(get(a.stream.acks)[received.created]).toEqual([BEN]);
    expect(get(b.unread).count).toBe(1);

    a.stop();
    b.stop();
    expect(clock.pendingTimerCount).toBe(0);
  });
});
