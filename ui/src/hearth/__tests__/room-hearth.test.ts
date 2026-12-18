import { describe, expect, it } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import { makeFakeHearthHost, wirePair, type FakeHearthHost } from '../hearth-host.testing.js';
import { MAX_MESSAGE_CHARACTERS } from '../hearth-payload.js';
import { HEARTH_PING_INTERVAL_MS, HEARTH_REACHABLE_MS } from '../hearth-reach-policy.js';
import { RESEND_AFTER_MS } from '../hearth-unconfirmed.js';
import { RoomHearth } from '../room-hearth.js';

const ME = 'uhCAkme';
const ANA = 'uhCAkana';
const BEN = 'uhCAkben';
const CAT = 'uhCAkcat';

function setup(agents = [ME, ANA, BEN]) {
  const host = makeFakeHearthHost({ myPubKey: ME, agents });
  const hearth = new RoomHearth(host);
  hearth.start();
  return { host, hearth, clock: host.clock };
}

const sendsOf = (host: FakeHearthHost, t: string) => host.sent.filter(s => s.chunk.t === t);
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('RoomHearth', () => {
  it('stores a Msg from a peer and acks it to that peer only', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    host.deliver(ANA, { t: 'Msg', created: clock.now() - 10, text: 'hello' });

    expect(get(hearth.stream.messages)).toEqual([
      { created: clock.now() - 10, text: 'hello', from: ANA, received: clock.now() },
    ]);
    expect(sendsOf(host, 'Ack')).toEqual([
      { to: [ANA], chunk: { t: 'Ack', created: clock.now() - 10 }, at: clock.now() },
    ]);
  });

  it('acks a repeated Msg again and does not count it as unread twice', () => {
    const { host, hearth, clock } = setup();
    const msg = { t: 'Msg', created: clock.now(), text: 'hello' };
    host.deliver(ANA, msg);
    host.deliver(ANA, msg);
    expect(get(hearth.stream.messages)).toHaveLength(1);
    expect(sendsOf(host, 'Ack')).toHaveLength(2);
    expect(get(hearth.unread)).toEqual({ count: 1, mentioned: false });
  });

  it('records an Ack and does not resend the confirmed message', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    const created = (sendsOf(host, 'Msg')[0].chunk as { created: number }).created;
    clock.advance(RESEND_AFTER_MS);
    host.deliver(ANA, { t: 'Ack', created });
    expect(get(hearth.stream.acks)[created]).toEqual([ANA]);
    clock.advance(10 * RESEND_AFTER_MS);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    expect(sendsOf(host, 'Msg')).toHaveLength(1);
  });

  it('sends a Msg only to agents that sent us a chunk within HEARTH_REACHABLE_MS (Review Focus 3)', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('one');
    expect(sendsOf(host, 'Msg').map(s => s.to)).toEqual([[ANA]]);

    // BEN is a room agent: he gets pings, and never a Msg or a resend.
    clock.advance(60_000);
    expect(sendsOf(host, 'Ping').some(s => s.to.includes(BEN))).toBe(true);
    expect(sendsOf(host, 'Msg').some(s => s.to.includes(BEN))).toBe(false);

    // ANA last sent a chunk 60 s ago: nobody is reachable, nothing is sent.
    void hearth.sendText('two');
    expect(sendsOf(host, 'Msg')).toHaveLength(1);
    expect(get(hearth.stream.messages).map(m => m.text)).toEqual(['one', 'two']);
  });

  it('negative control: once BEN sends one Ping, he gets the Msg', () => {
    const { host, hearth, clock } = setup();
    host.deliver(BEN, { t: 'Ping', created: clock.now() });
    void hearth.sendText('one');
    expect(sendsOf(host, 'Msg').map(s => s.to)).toEqual([[BEN]]);
  });

  it('an agent stays reachable just under HEARTH_REACHABLE_MS, not at it', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    clock.advance(HEARTH_REACHABLE_MS - 1);
    expect(get(hearth.reachable)).toEqual([ANA]);
    clock.advance(1);
    void hearth.sendText('late');
    expect(sendsOf(host, 'Msg')).toHaveLength(0);
  });

  it('sends an unconfirmed message again after the peer is heard from and 5 s passed', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    clock.advance(1000);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    expect(sendsOf(host, 'Msg')).toHaveLength(1);
    clock.advance(RESEND_AFTER_MS - 1000);
    const msgs = sendsOf(host, 'Msg');
    expect(msgs).toHaveLength(2);
    expect(msgs[1]).toEqual({ ...msgs[0], at: msgs[0].at + RESEND_AFTER_MS });
  });

  it('pings every room agent but itself and the blocked at 0, 8 and 16 s', () => {
    const { host, clock } = setup([ME, ANA, BEN, CAT]);
    host.blocked.add(CAT);
    // The first ping ran at start, before CAT was blocked: count from the next round.
    const start = clock.now();
    clock.advance(2 * HEARTH_PING_INTERVAL_MS);
    const pings = sendsOf(host, 'Ping');
    expect(pings.map(p => p.at - start)).toEqual([0, HEARTH_PING_INTERVAL_MS, 2 * HEARTH_PING_INTERVAL_MS]);
    expect(pings[0].to).toEqual([ANA, BEN, CAT]);
    expect(pings[1].to).toEqual([ANA, BEN]);
    expect(pings[2].to).toEqual([ANA, BEN]);
  });

  it('gives an agent that becomes reachable one Ping at once', () => {
    const { host, clock } = setup([ME]);
    clock.advance(1000);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    expect(sendsOf(host, 'Ping').filter(p => p.to.includes(ANA))).toEqual([
      { to: [ANA], chunk: { t: 'Ping', created: clock.now() }, at: clock.now() },
    ]);
  });

  it('records a cut after a 30 s gap between beats', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Msg', created: clock.now(), text: 'before' });
    const stoppedAt = clock.now();
    hearth.stop();
    clock.advance(30_000);
    const again = new RoomHearth(
      makeFakeHearthHost({ myPubKey: ME, clock, kv: host.kv, agents: [ME, ANA] }),
    );
    expect(get(again.history.cuts)).toEqual([{ from: stoppedAt, to: stoppedAt + 30_000 }]);
    expect(get(again.stream.messages).map(m => m.text)).toEqual(['before']);
  });

  it('a chunk from a blocked agent changes nothing', () => {
    const { host, hearth, clock } = setup();
    host.blocked.add(ANA);
    const before = host.sent.length;
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    host.deliver(ANA, { t: 'Msg', created: clock.now(), text: 'hi' });
    expect(get(hearth.stream.messages)).toEqual([]);
    expect(get(hearth.reachable)).toEqual([]);
    expect(get(hearth.unread).count).toBe(0);
    expect(host.sent.length).toBe(before);
  });

  it('a malformed chunk counts for nothing', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Msg', created: 'yesterday', text: 'hi' });
    host.deliver(ANA, 'not an object');
    expect(get(hearth.reachable)).toEqual([]);
    expect(get(hearth.stream.messages)).toEqual([]);
    void clock;
  });

  it('counts unread while not visible, and 0 after markRead or while visible', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Msg', created: clock.now(), text: 'a' });
    host.deliver(BEN, { t: 'Msg', created: clock.now() + 1, text: 'b' });
    expect(get(hearth.unread)).toEqual({ count: 2, mentioned: false });
    hearth.markRead();
    expect(get(hearth.unread)).toEqual({ count: 0, mentioned: false });

    hearth.setVisible(true);
    host.deliver(ANA, { t: 'Msg', created: clock.now() + 2, text: 'c' });
    expect(get(hearth.unread).count).toBe(0);
    hearth.setVisible(false);
    host.deliver(ANA, { t: 'Msg', created: clock.now() + 3, text: 'd' });
    expect(get(hearth.unread).count).toBe(1);

    // Our own message is never unread.
    void hearth.sendText('mine');
    expect(get(hearth.unread).count).toBe(1);
  });

  it('after stop() the clock holds no timer and a delivered chunk changes nothing', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    clock.advance(1000);
    host.deliver(ANA, { t: 'Ping', created: clock.now() }); // arms the resend timer
    expect(clock.pendingTimerCount).toBeGreaterThan(1);

    hearth.stop();
    hearth.stop();
    expect(clock.pendingTimerCount).toBe(0);
    expect(host.listenerCount()).toBe(0);
    const sent = host.sent.length;
    host.deliver(ANA, { t: 'Msg', created: clock.now(), text: 'late' });
    clock.advance(60_000);
    expect(get(hearth.stream.messages).map(m => m.text)).toEqual(['hi']);
    expect(host.sent.length).toBe(sent);
  });

  it('two sendText calls in the same millisecond get different created', () => {
    const { hearth } = setup();
    void hearth.sendText('one');
    void hearth.sendText('two');
    const created = get(hearth.stream.messages).map(m => m.created);
    expect(new Set(created).size).toBe(2);
  });

  it('trims, refuses empty text, and cuts at MAX_MESSAGE_CHARACTERS', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('   ');
    expect(get(hearth.stream.messages)).toEqual([]);
    void hearth.sendText(`  ${'x'.repeat(MAX_MESSAGE_CHARACTERS + 10)}  `);
    const [m] = get(hearth.stream.messages);
    expect(m.text).toBe('x'.repeat(MAX_MESSAGE_CHARACTERS));
    expect(m.from).toBe(ME);
    expect(sendsOf(host, 'Msg')[0].chunk).toEqual({ t: 'Msg', created: m.created, text: m.text });
  });

  it('logs a rejected send with its target count only', async () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    host.failSends = true;
    await hearth.sendText('secret words');
    await flush();
    expect(host.logs).toEqual(['HearthSend failed targets=1']);
  });
  it('retention passes through to the host, and myPubKey is the host key', () => {
    const { host, hearth } = setup();
    expect(hearth.retention.get()).toBe(host.retention.get());
    hearth.retention.set(7);
    expect(host.retention.get()).toBe(7);
    expect(hearth.myPubKey).toBe(ME);
  });
});

describe('RoomHearth mentions', () => {
  it('marks unread as mentioned for a mention of me, not for a longer nickname', () => {
    const { host, hearth, clock } = setup();
    host.myNickname = () => 'Ann';
    host.deliver(ANA, { t: 'Msg', created: clock.now() - 2, text: 'hi @Anna' });
    expect(get(hearth.unread)).toEqual({ count: 1, mentioned: false });
    host.deliver(ANA, { t: 'Msg', created: clock.now() - 1, text: 'hi @ann!' });
    expect(get(hearth.unread)).toEqual({ count: 2, mentioned: true });
    hearth.markRead();
    expect(get(hearth.unread)).toEqual({ count: 0, mentioned: false });
  });

  it('with no nickname of mine nothing is a mention', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Msg', created: clock.now(), text: '@undefined @' });
    expect(get(hearth.unread).mentioned).toBe(false);
  });
});

describe('RoomHearth channel', () => {
  it('a message sent with a channel arrives with it, and a resend carries ch', async () => {
    const hostA = makeFakeHearthHost({ myPubKey: ANA, agents: [ANA, BEN] });
    const hostB = makeFakeHearthHost({ myPubKey: BEN, clock: hostA.clock, agents: [ANA, BEN] });
    wirePair(hostA, hostB);
    const a = new RoomHearth(hostA);
    const b = new RoomHearth(hostB);
    a.start();
    b.start();
    await flush();
    await a.sendText('hi', undefined, 'events');
    await flush();
    const got = get(b.stream.messages);
    expect(got.map(m => m.channel)).toEqual(['events']);
    const first = hostA.sent.filter(s => s.chunk.t === 'Msg');
    expect(first.length).toBeGreaterThan(0);
    expect((first[0].chunk as { ch?: string }).ch).toBe('events');
    a.stop();
    b.stop();
  });

  it('a resend of a channel message carries ch', () => {
    const { host, hearth, clock } = setup([ME, ANA]);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi', undefined, 'events');
    const before = sendsOf(host, 'Msg').length;
    clock.advance(RESEND_AFTER_MS + 1);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    clock.advance(RESEND_AFTER_MS * 2);
    const msgs = sendsOf(host, 'Msg');
    expect(msgs.length).toBeGreaterThan(before);
    for (const s of msgs) expect((s.chunk as { ch?: string }).ch).toBe('events');
  });

  it('no channel: no ch on the wire and no channel key on the message', () => {
    const { host, hearth, clock } = setup([ME, ANA]);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    expect('ch' in sendsOf(host, 'Msg')[0].chunk).toBe(false);
    expect('channel' in get(hearth.stream.messages)[0]).toBe(false);
  });

  it('a received ch becomes the message channel; an invalid ch is refused', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Msg', created: clock.now() - 2, text: 'a', ch: 'events' });
    host.deliver(ANA, { t: 'Msg', created: clock.now() - 1, text: 'b', ch: 'Bad' });
    expect(get(hearth.stream.messages).map(m => [m.text, m.channel])).toEqual([['a', 'events']]);
  });
});

