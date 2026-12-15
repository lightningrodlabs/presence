// Written for Hearth; the cases follow Moss `src/renderer/src/groups/stream.ts`
// at 3ae5522c (no Moss test existed for it).
import { get } from '@holochain-open-dev/stores';
import { describe, expect, it } from 'vitest';
import { HearthStream, type HearthMessage } from '../hearth-stream.js';

const BEN = 'uhCAkben';
const CAT = 'uhCAkcat';
const msg = (created: number, received = created, text = `m${created}`): HearthMessage => ({
  created,
  text,
  from: BEN,
  received,
});

describe('HearthStream', () => {
  it('returns false for a repeat created', () => {
    const s = new HearthStream();
    expect(s.addMessage(msg(1))).toBe(true);
    expect(s.addMessage(msg(1, 5, 'other'))).toBe(false);
    expect(get(s.messages)).toHaveLength(1);
    expect(get(s.messages)[0].text).toBe('m1');
  });

  it('sorts messages by created', () => {
    const s = new HearthStream();
    s.addMessage(msg(3));
    s.addMessage(msg(1));
    s.addMessage(msg(2));
    expect(get(s.messages).map(m => m.created)).toEqual([1, 2, 3]);
  });

  it('collects acks per message without repeats', () => {
    const s = new HearthStream();
    s.addMessage(msg(1));
    s.addAck(1, BEN);
    s.addAck(1, BEN);
    s.addAck(1, CAT);
    expect(get(s.acks)[1]).toEqual([BEN, CAT]);
  });

  it('removeReceivedBefore drops the message and its acks', () => {
    const s = new HearthStream();
    s.addMessage(msg(1, 100));
    s.addMessage(msg(2, 200));
    s.addAck(1, BEN);
    s.addAck(2, BEN);
    expect(s.removeReceivedBefore(150)).toBe(true);
    expect(get(s.messages).map(m => m.created)).toEqual([2]);
    expect(get(s.acks)[1]).toBeUndefined();
    expect(get(s.acks)[2]).toEqual([BEN]);
    expect(s.findMessage(1)).toBeUndefined();
    expect(s.removeReceivedBefore(150)).toBe(false);
  });

  it('allows the same created again after removal', () => {
    const s = new HearthStream();
    s.addMessage(msg(1, 100));
    s.removeReceivedBefore(150);
    expect(s.addMessage(msg(1, 300))).toBe(true);
  });

  it('setAttachment completes a message and notifies', () => {
    const s = new HearthStream();
    s.addMessage(msg(1));
    const seen: number[] = [];
    const un = s.messages.subscribe(m => seen.push(m.filter(x => x.attachment).length));
    s.setAttachment(1, { kind: 'image', dataUrl: 'data:image/webp;base64,AA', width: 1, height: 1 });
    un();
    expect(seen).toEqual([0, 1]);
    expect(s.findMessage(1)?.attachment?.kind).toBe('image');
    s.setAttachment(42, { kind: 'image', dataUrl: 'x', width: 1, height: 1 }); // unknown: ignored
  });
});
