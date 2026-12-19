/**
 * The Opus backend of the signals voice carrier: WebCodecs where the engine
 * has WebCodecs audio, else the package's WASM backend (`wasmOpus`, subpath
 * `@lightningrodlabs/signals-media/opus-wasm`).
 *
 * Apple WebKit before Safari 26 has no `AudioEncoder`/`AudioDecoder`, so a
 * stand-alone build on such a Mac or iPhone neither sent nor played signals
 * voice: the carrier logged "voice: no Opus codec available" and dropped
 * every frame (2026-12-19 call, build 117).
 *
 * `wasmOpus()` is async and the carrier's codec seam is synchronous
 * (`VoiceHost.codec`). The first call starts the WASM load and answers
 * null; the carrier does not cache a null answer and asks again at the
 * next received frame and the next capture start, so voice starts once
 * the load is done. A failed load is logged once and retried at the next
 * call after it failed.
 */
import type { OpusCodec } from '@lightningrodlabs/signals-media';

export interface VoiceCodecDeps {
  /** The WebCodecs backend, or null on an engine without WebCodecs audio. */
  webCodecs: () => OpusCodec | null;
  /** Loads the WASM backend. */
  loadWasm: () => Promise<OpusCodec>;
  warn: (message: string, e: unknown) => void;
}

/** A `VoiceHost.codec` function over `deps`. */
export function voiceCodecSource(deps: VoiceCodecDeps): () => OpusCodec | null {
  let wasm: OpusCodec | null = null;
  let loading = false;
  return () => {
    const native = deps.webCodecs();
    if (native) return native;
    if (wasm) return wasm;
    if (!loading) {
      loading = true;
      deps.loadWasm().then(
        codec => {
          wasm = codec;
          loading = false;
        },
        e => {
          loading = false;
          deps.warn('voice: WASM Opus failed to load', e);
        }
      );
    }
    return null;
  };
}
