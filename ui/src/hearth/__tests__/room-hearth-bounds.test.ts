// Final-review findings A1, A2, A6: what a peer can make us hold, store and send.
import { describe, expect, it, vi } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import { makeFakeHearthHost, wirePair } from '../hearth-host.testing.js';
import { webp } from './webp-helper.js';
import { MAX_STORED_MESSAGES } from '../hearth-history.js';
import { RESEND_AFTER_MS } from '../hearth-unconfirmed.js';
import { HISTORY_SAVE_COALESCE_MS, MAX_STREAM_MESSAGES, RoomHearth } from '../room-hearth.js';

const ME = 'uhCAkme';
const ANA = 'uhCAkana';
const BEN = 'uhCAkben';

function setup() {
  const host = makeFakeHearthHost({ myPubKey: ME, agents: [ME, ANA, BEN] });
  const save = vi.spyOn(host.storage, 'save');
  const hearth = new RoomHearth(host);
  hearth.start();
  return { host, hearth, clock: host.clock, save };
}

describe('A1: an Ack for a message that is not ours', () => {
  it('records nothing and saves nothing', () => {
    const { host, hearth, clock, save } = setup();
    for (let i = 0; i < 1000; i++) host.deliver(ANA, { t: 'Ack', created: clock.now() - i });
    // A peer's message is not ours to have confirmed either.
    host.deliver(BEN, { t: 'Msg', created: clock.now() - 5000, text: 'x' });
    clock.advance(HISTORY_SAVE_COALESCE_MS); // the save of BEN's message
    save.mockClear();
    host.deliver(ANA, { t: 'Ack', created: clock.now() - 5000 });
    clock.advance(HISTORY_SAVE_COALESCE_MS);
    expect(get(hearth.stream.acks)).toEqual({});
    expect(save).not.toHaveBeenCalled();
  });

  it('negative control: an Ack for our own message is recorded and saved once, a repeat not again', () => {
    const { host, hearth, clock, save } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    const [{ created }] = get(hearth.stream.messages);
    save.mockClear();
    host.deliver(ANA, { t: 'Ack', created });
    host.deliver(ANA, { t: 'Ack', created });
    clock.advance(HISTORY_SAVE_COALESCE_MS);
    expect(get(hearth.stream.acks)[created]).toEqual([ANA]);
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe('A2: the stream and the saves are bounded', () => {
  it('holds at most MAX_STREAM_MESSAGES, dropping the oldest received', () => {
    const { host, hearth, clock } = setup();
    expect(MAX_STREAM_MESSAGES).toBe(2 * MAX_STORED_MESSAGES);
    const total = MAX_STREAM_MESSAGES + 50;
    for (let i = 0; i < total; i++) {
      clock.advance(1);
      // Created in reverse, so "oldest received" and "oldest created" differ.
      host.deliver(ANA, { t: 'Msg', created: clock.now() - 2 * i, text: `m${i}` });
    }
    const texts = get(hearth.stream.messages).map(m => m.text);
    expect(texts).toHaveLength(MAX_STREAM_MESSAGES);
    expect(texts).not.toContain('m0');
    expect(texts).not.toContain('m49');
    expect(texts).toContain('m50');
    expect(texts).toContain(`m${total - 1}`);
  });

  it('coalesces the saves of many received messages into one, on the clock', () => {
    const { host, clock, save } = setup();
    save.mockClear();
    for (let i = 0; i < 100; i++) host.deliver(ANA, { t: 'Msg', created: clock.now() - i, text: 'x' });
    expect(save).not.toHaveBeenCalled();
    clock.advance(HISTORY_SAVE_COALESCE_MS - 1);
    expect(save).not.toHaveBeenCalled();
    clock.advance(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].messages).toHaveLength(100);
  });

  it('stop() writes a pending save', () => {
    const { host, hearth, clock, save } = setup();
    save.mockClear();
    host.deliver(ANA, { t: 'Msg', created: clock.now(), text: 'last' });
    hearth.stop();
    expect(save).toHaveBeenCalledTimes(1);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("a peer's future-dated messages do not push a later received message out of the stored history", () => {
    const { host, hearth, clock, save } = setup();
    for (let i = 0; i < MAX_STORED_MESSAGES; i++) {
      host.deliver(ANA, { t: 'Msg', created: clock.now() + 23 * 3_600_000 + i, text: 'flood' });
    }
    clock.advance(1);
    host.deliver(BEN, { t: 'Msg', created: clock.now(), text: 'real' });
    hearth.stop();
    const stored = save.mock.calls[save.mock.calls.length - 1][0].messages;
    expect(stored).toHaveLength(MAX_STORED_MESSAGES);
    expect(stored.map(m => m.text)).toContain('real');
  });
});

describe('A6: a resend goes to nobody blocked', () => {
  it('a peer blocked after the send gets no resend, also from the armed timer', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    clock.advance(1000);
    host.deliver(ANA, { t: 'Ping', created: clock.now() }); // arms the resend for t = 5 s
    host.blocked.add(ANA);
    clock.advance(RESEND_AFTER_MS);
    expect(host.sent.filter(s => s.chunk.t === 'Msg')).toHaveLength(1);
  });

  it('negative control: unblocked, the armed timer resends', () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    void hearth.sendText('hi');
    clock.advance(1000);
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    clock.advance(RESEND_AFTER_MS);
    expect(host.sent.filter(s => s.chunk.t === 'Msg')).toHaveLength(2);
  });
});

describe('A4: large Hearth traffic is in the Hearth log (sizes only)', () => {
  const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  it('a send of a message with an image logs one line with its size, and a plain message none', async () => {
    const { host, hearth, clock } = setup();
    host.deliver(ANA, { t: 'Ping', created: clock.now() });
    host.deliver(BEN, { t: 'Ping', created: clock.now() });
    await hearth.sendText('plain words');
    expect(host.logs).toEqual([]);
    const dataUrl = webp('VP8X', 4, 3);
    await hearth.sendText('secret caption', { kind: 'image', dataUrl, width: 4, height: 3 });
    expect(host.logs).toEqual([`HearthSend image targets=2 chars=${dataUrl.length}`]);
  });

  it('the sender logs a served transfer once its last chunk is sent, with ids and sizes only', async () => {
    const hostA = makeFakeHearthHost({ myPubKey: ANA, agents: [ANA, BEN] });
    const hostB = makeFakeHearthHost({ myPubKey: BEN, clock: hostA.clock, agents: [ANA, BEN] });
    wirePair(hostA, hostB);
    const a = new RoomHearth(hostA);
    const b = new RoomHearth(hostB);
    a.start();
    b.start();
    await flush();
    const size = 200_000;
    await a.offerFile(new File([new Uint8Array(size)], 'secret-name.bin'));
    await flush();
    const offer = get(b.stream.messages).find(m => m.attachment?.kind === 'file')!;
    b.download(offer.created);
    for (let i = 0; i < 20; i++) await flush();
    const served = hostA.logs.filter(l => l.startsWith('HearthFile served'));
    expect(served).toHaveLength(1);
    expect(served[0]).toMatch(new RegExp(`^HearthFile served id=[\\w-]+ size=${size}$`));
    expect(hostA.logs.join('\n')).not.toContain('secret');
    a.stop();
    b.stop();
  });
});
