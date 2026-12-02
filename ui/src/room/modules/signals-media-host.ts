/**
 * The Presence side of the `@lightningrodlabs/signals-media` host seam
 * (`MediaHost`, packages/signals-media/src/types.ts): everything the two
 * carriers ask of their host that voice and video share. The voice and
 * filmstrip halves (`voice.ts`, `video-filmstrip.ts`) add their device.
 *
 * Every member is a read of an existing store authority. No decision lives
 * here: the target set is `_signalsTargets`, the cadence is
 * `signalsCadence()`, the wire is `sendModuleData`.
 */
import { get } from '@holochain-open-dev/stores';
import { SendTimings, type MediaHost, type MediaKind } from '@lightningrodlabs/signals-media';
import type { StreamsStore } from '../../streams-store';

/**
 * The ONE mapping from the package's message kinds to Presence module ids
 * (the `ModuleData` wire). The ids are wire surface: `voice` and
 * `video-filmstrip` are what every released build sends, `voice-rx` and
 * `video-filmstrip-rx` what 0.17.2 sends for acknowledgements and receiver
 * feedback. An exhaustive record, so a new `MediaKind` is a compile error
 * here. The receive half is the four `registerModule` calls in `voice.ts`
 * and `video-filmstrip.ts`, which read their ids from this record.
 */
export const MODULE_ID_BY_KIND: Record<MediaKind, string> = {
  voice: 'voice',
  'voice-ack': 'voice-rx',
  filmstrip: 'video-filmstrip',
  'filmstrip-feedback': 'video-filmstrip-rx',
};

/**
 * The ONE send-timing record for the signals carrier. Both carriers time
 * their sends here (`MediaHost.sendTimings`), so the filmstrip rate policy
 * sees voice sends too.
 */
export const signalsSendTimings = new SendTimings();

export function mediaHostFor(store: StreamsStore): MediaHost {
  return {
    targets: () => get(store._signalsTargets),
    cadence: () => store.signalsCadence().mode,
    send: (kind, payload, targets) =>
      store.sendModuleData(MODULE_ID_BY_KIND[kind], payload, targets),
    // Wrapped, not passed: the carriers call the timers detached.
    clock: {
      now: () => store.clock.now(),
      setTimeout: (fn, ms) => store.clock.setTimeout(fn, ms),
      clearTimeout: id => store.clock.clearTimeout(id),
    },
    log: line => store.logger.logCustomMessage(line),
    heardFromAgoMs: peer => store.heardFromAgoMs(peer),
    sendTimings: () => signalsSendTimings,
  };
}
