/**
 * Signals voice: an adapter over `VoiceCarrier` from
 * `@lightningrodlabs/signals-media`. The package owns capture, Opus, the
 * wire, the reorder window, the send window and playout. This file owns
 * what is Presence's: the host record built from the store, and the two
 * module registrations that route received data to the carrier.
 *
 * Capture: the carrier takes `MicSource`'s OUTPUT track (the microphone, an
 * included system-audio share, or the two mixed) through an `outputOnly`
 * acquire, so it never opens a device; the capture reconciler owns the
 * microphone's lifetime. `MicSource` reports an output swap through
 * `onTrackChanged`, and the carrier's mute gate reads the track it was last
 * given. The carrier pulls audio through an `AudioWorklet` on the shared
 * 48 kHz `AudioContext`, so capture runs only while that context does.
 * The carrier reads the context at a capture start, at a track swap and
 * once per bind for playout, and `audioContext()` below resumes a
 * suspended one at each of those reads. Between them the store resumes
 * it on the presence tick (`StreamsStore._reconcileSignalsAudio`).
 */
import { mdiBroadcast } from '@mdi/js';
import { VoiceCarrier, teeSendTimings, webCodecsOpus, type VoiceHost } from '@lightningrodlabs/signals-media';
import { registerModule } from './registry';
import type { ModuleDefinition } from './types';
import type { StreamsStore } from '../../streams-store';
import { MODULE_ID_BY_KIND, mediaHostFor, signalsSendTimings } from './signals-media-host';
import { screenSendTimings } from './screen-filmstrip';
import { voiceCodecSource } from './voice-codec';

/** The one voice carrier. The store binds it in `_startMediaControllers`
 *  and drives its capture from `_reconcileSignalsAudio`. */
export const voiceController = new VoiceCarrier();

/** Voice is the one writer of voice send timings; each filmstrip carrier
 *  drains its own record, so the voice sends are teed into both. */
const voiceTimings = teeSendTimings(signalsSendTimings, screenSendTimings);

/** WebCodecs, else the WASM backend (`voice-codec.ts`). One for the page:
 *  the WASM module loads once. */
const voiceCodec = voiceCodecSource({
  webCodecs: webCodecsOpus,
  loadWasm: () =>
    import('@lightningrodlabs/signals-media/opus-wasm').then(m => m.wasmOpus()),
  warn: (message, e) => console.warn(message, e),
});

export function voiceHostFor(store: StreamsStore): VoiceHost {
  return {
    ...mediaHostFor(store),
    sendTimings: () => voiceTimings,
    acquireMic: onTrackChanged =>
      store.micSource.acquire({ id: 'voice', outputOnly: true, onTrackChanged }),
    audioContext: () => {
      const ctx = store.micSource.ensureAudioContext();
      if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    },
    batchEligible: () => store.voiceBatchEligible(),
    codec: voiceCodec,
  };
}

/**
 * Receive-only registrations: no toolbar button and no user-facing
 * activation. They exist for the `onData` hook.
 */
const voiceModule: ModuleDefinition = {
  id: MODULE_ID_BY_KIND.voice,
  type: 'agent',
  label: 'Voice',
  icon: mdiBroadcast,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    voiceController.receiveFrame(agentPubKeyB64, chunk);
  },
};

registerModule(voiceModule);

const voiceAckModule: ModuleDefinition = {
  id: MODULE_ID_BY_KIND['voice-ack'],
  type: 'agent',
  label: 'Voice acknowledgements',
  icon: mdiBroadcast,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    voiceController.receiveAck(agentPubKeyB64, chunk);
  },
};

registerModule(voiceAckModule);
