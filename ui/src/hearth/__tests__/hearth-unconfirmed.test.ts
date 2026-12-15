// Copied from Moss `src/renderer/src/groups/foyer-unconfirmed.test.ts` at
// 3ae5522c. Changes: Hearth names, agents are base64 strings, the fake timers
// are a ManualClock passed in. Every assertion is kept; the stream id is gone.
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../clock.testing.js';
import { RESEND_AFTER_MS, UnconfirmedMessages } from '../hearth-unconfirmed.js';

const BEN = 'uhCAkben';
const CAT = 'uhCAkcat';

describe('UnconfirmedMessages', () => {
  function setup() {
    const clock = new ManualClock(1_000_000);
    const sent: string[] = [];
    const unconfirmed = new UnconfirmedMessages(clock, (peer, created) => {
      if (created === 99) return undefined; // no longer in the stream
      sent.push(`${created}>${peer}`);
      return Promise.resolve();
    });
    const track = (created: number, peer = BEN) => unconfirmed.sent(peer, created);
    return { clock, sent, unconfirmed, track };
  }

  it('sends a lost message again when the peer is heard from', () => {
    const { clock, sent, unconfirmed, track } = setup();
    track(1);
    track(2, CAT);
    clock.advance(RESEND_AFTER_MS);
    expect(sent).toEqual([]);
    unconfirmed.heardFrom(BEN);
    clock.advance(0);
    expect(sent).toEqual([`1>${BEN}`]);
  });

  it('gives a message time to be confirmed, then sends it without another signal', () => {
    const { clock, sent, unconfirmed, track } = setup();
    track(1);
    clock.advance(1000);
    unconfirmed.heardFrom(BEN);
    clock.advance(RESEND_AFTER_MS - 1001);
    expect(sent).toEqual([]);
    clock.advance(1);
    expect(sent).toEqual([`1>${BEN}`]);
  });

  it('never sends a confirmed message again', () => {
    const { clock, sent, unconfirmed, track } = setup();
    track(1);
    unconfirmed.heardFrom(BEN);
    unconfirmed.confirmed(BEN, 1);
    clock.advance(10 * RESEND_AFTER_MS);
    unconfirmed.heardFrom(BEN);
    clock.advance(10 * RESEND_AFTER_MS);
    expect(sent).toEqual([]);
  });

  it('waits longer after each attempt, however often the peer calls', () => {
    const { clock, sent, unconfirmed, track } = setup();
    track(1);
    for (let second = 0; second < 60; second++) {
      for (let i = 0; i < 20; i++) unconfirmed.heardFrom(BEN);
      clock.advance(1000);
    }
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.length).toBeLessThanOrEqual(4);
  });

  it('forgets a message that has expired, and stops when asked', () => {
    const { clock, sent, unconfirmed, track } = setup();
    track(99);
    track(1);
    clock.advance(1000);
    unconfirmed.heardFrom(BEN);
    unconfirmed.stop();
    clock.advance(10 * RESEND_AFTER_MS);
    expect(sent).toEqual([]);
  });

  it('negative control: without stop, the same setup does send', () => {
    const { clock, sent, unconfirmed, track } = setup();
    track(99);
    track(1);
    clock.advance(1000);
    unconfirmed.heardFrom(BEN);
    clock.advance(10 * RESEND_AFTER_MS);
    expect(sent).toEqual([`1>${BEN}`]);
  });
});
