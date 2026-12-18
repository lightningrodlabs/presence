import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import { parseHearthChunk, type HearthChunk } from '../hearth-payload.js';
import { makeFakeHearthHost, wirePair, type FakeHearthHost } from '../hearth-host.testing.js';
import { RoomHearth } from '../room-hearth.js';
import { webp } from './webp-helper.js';

/**
 * `fixtures/hearth-wire.json` declares one example of each Hearth chunk shape.
 * The parser is held to it below, and so is the sender: the chunks real
 * `RoomHearth`s send (through the fake host's `sent` record) must have the
 * fixture's key sets, in both directions, attachments included. A field the
 * sender adds or renames, or one the parser forgets, makes them differ.
 */
const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../fixtures/hearth-wire.json', import.meta.url)), 'utf8'),
) as Record<string, Record<string, unknown>>;

/** The key paths of a chunk: its own keys, and its attachment's as `attachment.<key>`. */
function keyPaths(chunk: object): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(chunk)) {
    out.push(k);
    if (k === 'attachment' && typeof v === 'object' && v !== null) {
      for (const a of Object.keys(v)) out.push(`attachment.${a}`);
    }
  }
  return out.sort();
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** One sent chunk of each fixture shape, made by the real senders. */
async function sentShapes(): Promise<Record<string, HearthChunk>> {
  const ANA = 'uhCAkana';
  const BEN = 'uhCAkben';
  const hostA = makeFakeHearthHost({ myPubKey: ANA, agents: [ANA, BEN] });
  const hostB = makeFakeHearthHost({ myPubKey: BEN, clock: hostA.clock, agents: [ANA, BEN] });
  wirePair(hostA, hostB);
  const a = new RoomHearth(hostA);
  const b = new RoomHearth(hostB);
  a.start();
  b.start();
  await flush();
  await a.sendText('hello');
  await a.sendText('in a channel', undefined, 'events');
  await a.sendText('look', { kind: 'image', dataUrl: webp('VP8X', 4, 3), width: 4, height: 3 });
  await a.offerFile(new File([new Uint8Array([1, 2, 3, 4, 5])], 'a.pdf'), 'here');
  await flush();
  const offer = get(b.stream.messages).find(m => m.attachment?.kind === 'file')!;
  b.download(offer.created);
  for (let i = 0; i < 5; i++) await flush();
  hostA.deliver(BEN, { t: 'FileReq', fileId: 'unknown', transferId: 't-9', offset: 0, length: 1 });
  await flush();
  const all: FakeHearthHost['sent'] = [...hostA.sent, ...hostB.sent];
  const find = (pred: (c: HearthChunk) => boolean) => all.find(s => pred(s.chunk))!.chunk;
  a.stop();
  b.stop();
  return {
    msg: find(c => c.t === 'Msg' && !c.attachment && !c.ch),
    msgWithChannel: find(c => c.t === 'Msg' && c.ch !== undefined),
    msgWithImage: find(c => c.t === 'Msg' && c.attachment?.kind === 'image'),
    msgWithFile: find(c => c.t === 'Msg' && c.attachment?.kind === 'file'),
    ack: find(c => c.t === 'Ack'),
    ping: find(c => c.t === 'Ping'),
    fileReq: find(c => c.t === 'FileReq'),
    fileChunk: find(c => c.t === 'FileChunk'),
    fileGone: find(c => c.t === 'FileGone'),
  };
}

describe('hearth wire fixture', () => {
  it('has the shapes the sender test below makes', () => {
    expect(Object.keys(fixture).sort()).toEqual(
      ['ack', 'fileChunk', 'fileGone', 'fileReq', 'msg', 'msgWithChannel', 'msgWithFile', 'msgWithImage', 'ping'].sort(),
    );
  });

  it.each(Object.keys(fixture))('%s parses with exactly the fixture fields', (name) => {
    const parsed = parseHearthChunk(fixture[name], 1_700_000_000_000);
    expect(parsed).toBeDefined();
    expect(Object.keys(parsed!).sort()).toEqual(Object.keys(fixture[name]).sort());
    expect(parsed).toEqual(fixture[name]);
  });

  it('the attachment fields match too', () => {
    for (const name of ['msgWithImage', 'msgWithFile']) {
      const parsed = parseHearthChunk(fixture[name], 1_700_000_000_000) as { attachment: object };
      const sent = fixture[name].attachment as object;
      expect(Object.keys(parsed.attachment).sort()).toEqual(Object.keys(sent).sort());
    }
  });

  it('each chunk the real senders send has exactly the fixture key paths', async () => {
    const sent = await sentShapes();
    expect(Object.keys(sent).sort()).toEqual(Object.keys(fixture).sort());
    for (const name of Object.keys(fixture)) {
      expect({ name, keys: keyPaths(sent[name]) }).toEqual({ name, keys: keyPaths(fixture[name]) });
    }
  });

  it('negative control: a renamed, an added or a dropped key makes the key paths differ', () => {
    const msg = fixture.msgWithFile as { attachment: Record<string, unknown> };
    const renamed = { ...msg, attachment: { ...msg.attachment, filename: 'a', name: undefined } };
    delete (renamed.attachment as Record<string, unknown>).name;
    expect(keyPaths(renamed)).not.toEqual(keyPaths(msg));
    expect(keyPaths({ ...fixture.ack, extra: 1 })).not.toEqual(keyPaths(fixture.ack));
    const { created: _c, ...dropped } = fixture.ping;
    expect(keyPaths(dropped)).not.toEqual(keyPaths(fixture.ping));
  });
});
