import { describe, expect, test } from 'vitest';
import { DISTINCT_MAX, DistinctValues, opusPacketDurationMs } from '../opus-toc.js';

const toc = (config: number, code: number) => (config << 3) | code;

describe('opusPacketDurationMs (RFC 6716, 3.1)', () => {
  test.each([
    // [config, code, next byte, ms]
    [0, 0, 0, 10], // SILK NB 10 ms
    [1, 0, 0, 20], // SILK NB 20 ms
    [3, 0, 0, 60], // SILK NB 60 ms
    [11, 0, 0, 60], // SILK WB 60 ms
    [13, 0, 0, 20], // hybrid SWB 20 ms
    [16, 0, 0, 2.5], // CELT NB 2.5 ms
    [31, 0, 0, 20], // CELT FB 20 ms: what a 20 ms WebCodecs voice packet is
    [31, 1, 0, 40], // two frames, equal size
    [31, 2, 0, 40], // two frames, different sizes
    [31, 3, 3, 60], // code 3: the count is in the next byte
    [31, 3, 0x83, 60], // the count is the low six bits only
  ])('config %i code %i (next %i): %i ms', (config, code, next, ms) => {
    expect(opusPacketDurationMs(new Uint8Array([toc(config, code), next]))).toBe(ms);
  });

  test('an empty packet, and a code 3 packet with no count byte, have no length', () => {
    expect(opusPacketDurationMs(new Uint8Array([]))).toBeNull();
    expect(opusPacketDurationMs(new Uint8Array([toc(31, 3)]))).toBeNull();
  });
});

describe('DistinctValues', () => {
  test('keeps first-seen order, counts past the cap, and empties on take', () => {
    const d = new DistinctValues();
    expect(d.take()).toBeNull();
    for (const v of ['a', 'b', 'a', 'c', 'd', 'e', 'f']) d.add(v);
    expect(DISTINCT_MAX).toBe(4);
    expect(d.take()).toBe('a,b,c,d,+2');
    expect(d.take()).toBeNull();
  });
});
