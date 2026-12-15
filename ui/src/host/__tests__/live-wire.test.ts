// The page's codec against the fixture that also pins the bridge's
// (crates/weave-live-bridge/src/wire.rs).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { AUDIO_SAMPLES, HEADER_BYTES, decodeMedia, encodeAudio, encodeVideo } from '../live-wire.js';

type Case = { expect?: 'bad'; name: string; kind: 'video' | 'audio'; sub: number; width: number; height: number; payloadHex: string; hex: string };
const ALL_CASES: Case[] = JSON.parse(
  readFileSync(new URL('../../../../crates/weave-live-bridge/fixtures/wire.json', import.meta.url), 'utf8'),
);

const CASES = ALL_CASES.filter(c => c.expect !== 'bad');
const BAD_CASES = ALL_CASES.filter(c => c.expect === 'bad');

const unhex = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], b => parseInt(b, 16));
const bufferOf = (bytes: Uint8Array): ArrayBuffer => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
const hexOf = (buf: ArrayBuffer): string => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');

describe('the live media wire format', () => {
  it('has the five fixture cases', () => {
    expect(CASES.map(c => c.name)).toEqual(['video from host', 'video from page', 'audio from host', 'audio from page']);
    expect(BAD_CASES.map(c => c.name)).toEqual(['videoOddSize']);
  });

  it.each(BAD_CASES)('reports "$name" as bad, and refuses to encode its frame', c => {
    expect(decodeMedia(bufferOf(unhex(c.hex)))).toMatchObject({ kind: 'bad' });
    expect(() => encodeVideo({ width: c.width, height: c.height, data: unhex(c.payloadHex) })).toThrow();
  });

  it.each(CASES)('decodes "$name" to its fields', c => {
    const decoded = decodeMedia(bufferOf(unhex(c.hex)));
    const payload = unhex(c.payloadHex);
    if (c.kind === 'video') {
      expect(decoded).toEqual({ kind: 'video', sub: c.sub, frame: { width: c.width, height: c.height, data: payload } });
    } else {
      expect(decoded.kind).toBe('audio');
      if (decoded.kind !== 'audio') return;
      expect(decoded.sub).toBe(c.sub);
      expect(decoded.samples.length).toBe(AUDIO_SAMPLES);
      expect(hexOf(bufferOf(new Uint8Array(decoded.samples.buffer, decoded.samples.byteOffset, decoded.samples.byteLength)))).toBe(c.payloadHex);
    }
  });

  it.each(CASES.filter(c => c.sub === 0))('encodes "$name" to its bytes', c => {
    const payload = unhex(c.payloadHex);
    const encoded =
      c.kind === 'video'
        ? encodeVideo({ width: c.width, height: c.height, data: payload })
        : encodeAudio(new Float32Array(bufferOf(payload)));
    expect(hexOf(encoded)).toBe(c.hex);
  });

  it('copies nothing when it decodes: the result views the message', () => {
    const audio = bufferOf(unhex(CASES[2].hex));
    const decodedAudio = decodeMedia(audio);
    expect(decodedAudio.kind === 'audio' && decodedAudio.samples.buffer).toBe(audio);
    const video = bufferOf(unhex(CASES[0].hex));
    const decodedVideo = decodeMedia(video);
    expect(decodedVideo.kind === 'video' && decodedVideo.frame.data.buffer).toBe(video);
  });

  it('encodes a frame that is a view into a larger buffer', () => {
    const big = new Uint8Array(40).map((_, i) => i);
    const view = new Uint8Array(big.buffer, 10, 12);
    const decoded = decodeMedia(encodeVideo({ width: 4, height: 2, data: view }));
    expect(decoded.kind === 'video' && Array.from(decoded.frame.data)).toEqual(Array.from(view));
  });

  it.each([
    ['an empty message', new ArrayBuffer(0)],
    ['a header that is cut', new ArrayBuffer(HEADER_BYTES - 1)],
    ['an unknown kind', bufferOf(Uint8Array.from([9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))],
    ['a video with a short payload', bufferOf(unhex(CASES[0].hex).slice(0, -1))],
    ['a video with a long payload', bufferOf(Uint8Array.from([...unhex(CASES[0].hex), 0]))],
    ['an audio block with 959 samples', bufferOf(unhex(CASES[2].hex).slice(0, -4))],
  ])('reports %s as bad', (_name, buf) => {
    expect(decodeMedia(buf).kind).toBe('bad');
  });

  it('refuses to encode media of the wrong size', () => {
    expect(() => encodeVideo({ width: 4, height: 2, data: new Uint8Array(11) })).toThrow();
    expect(() => encodeAudio(new Float32Array(959))).toThrow();
  });
});
