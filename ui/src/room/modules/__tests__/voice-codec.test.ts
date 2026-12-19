import { describe, it, expect, vi } from 'vitest';
import type { OpusCodec } from '@lightningrodlabs/signals-media';
import { voiceCodecSource } from '../voice-codec';

const codec = (name: string): OpusCodec =>
  ({ name, createEncoder: vi.fn(), createDecoder: vi.fn() }) as unknown as OpusCodec;

const flush = () => new Promise(r => setTimeout(r, 0));

describe('voiceCodecSource (2026-12-19: Apple WebKit before Safari 26 had no codec)', () => {
  it('answers WebCodecs where the engine has it, and never loads WASM', async () => {
    const webcodecs = codec('webcodecs');
    const loadWasm = vi.fn(async () => codec('wasm'));
    const source = voiceCodecSource({ webCodecs: () => webcodecs, loadWasm, warn: vi.fn() });
    expect(source()).toBe(webcodecs);
    await flush();
    expect(source()).toBe(webcodecs);
    expect(loadWasm).not.toHaveBeenCalled();
  });

  it('without WebCodecs audio: null while WASM loads, then the WASM codec', async () => {
    const wasm = codec('wasm');
    let resolve!: (c: OpusCodec) => void;
    const loadWasm = vi.fn(() => new Promise<OpusCodec>(r => (resolve = r)));
    const source = voiceCodecSource({ webCodecs: () => null, loadWasm, warn: vi.fn() });
    expect(source()).toBeNull();
    expect(source()).toBeNull();
    expect(loadWasm).toHaveBeenCalledTimes(1);
    resolve(wasm);
    await flush();
    expect(source()).toBe(wasm);
    expect(loadWasm).toHaveBeenCalledTimes(1);
  });

  it('a failed load is logged and retried at the next call', async () => {
    const wasm = codec('wasm');
    const warn = vi.fn();
    const loadWasm = vi
      .fn<[], Promise<OpusCodec>>()
      .mockRejectedValueOnce(new Error('no wasm'))
      .mockResolvedValueOnce(wasm);
    const source = voiceCodecSource({ webCodecs: () => null, loadWasm, warn });
    expect(source()).toBeNull();
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(source()).toBeNull();
    await flush();
    expect(source()).toBe(wasm);
    expect(loadWasm).toHaveBeenCalledTimes(2);
  });
});
