/**
 * Screen share over signals: an adapter over a second `FilmstripCarrier`
 * from `@lightningrodlabs/signals-media`, built with
 * `SCREEN_FILMSTRIP_PROFILE`. It carries our screen share to present peers
 * that have no connected outgoing screen slot and declare
 * `CAP_SCREEN_FILMSTRIP` (`StreamsStore._screenSignalsTargets`, over
 * `computeScreenSignalsTargets` in `transport/carrier-coverage.ts`). Spec:
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`.
 *
 * The camera adapter `video-filmstrip.ts` is the pattern. This file owns
 * the screen carrier's host record and the two module registrations that
 * route received data to it. The store binds it in `_startMediaControllers`
 * and drives its capture from `_reconcileSignalsScreen`.
 *
 * Capture: the carrier samples the video track of our running share
 * (`StreamsStore.screenShareStream`, the cropper's output when an area was
 * chosen), or, for the stand-alone app's native share, takes the store's
 * `nativeScreenSource` as its clip source (`acquireClipSource`). The
 * share's lifetime is the store's (`screenShareOn`/`screenShareOff`), so
 * the handle releases nothing and the clip source's `stop` ends no
 * session.
 */
import { mdiMonitorShare } from '@mdi/js';
import { get } from '@holochain-open-dev/stores';
import {
  FilmstripCarrier,
  SCREEN_FILMSTRIP_PROFILE,
  SendTimings,
  type FilmstripHost,
  type MediaKind,
} from '@lightningrodlabs/signals-media';
import { registerModule } from './registry';
import type { ModuleDefinition } from './types';
import type { StreamsStore } from '../../streams-store';
import { mediaHostFor } from './signals-media-host';

/** Module id of screen clips on the `ModuleData` wire. Wire surface. */
export const SCREEN_FILMSTRIP_MODULE_ID = 'screen-filmstrip';
/** Module id of the screen receivers' feedback. Wire surface. */
export const SCREEN_FILMSTRIP_FEEDBACK_MODULE_ID = 'screen-filmstrip-rx';

/** The screen carrier's send timings. Task 12 tees voice into it. */
export const screenSendTimings = new SendTimings();

/** The one screen filmstrip carrier. */
export const screenFilmstripController = new FilmstripCarrier(SCREEN_FILMSTRIP_PROFILE);

/** The screen carrier's mapping from message kinds to module ids. A
 *  filmstrip carrier never sends a voice kind, so one is an error. */
function screenModuleIdFor(kind: MediaKind): string {
  switch (kind) {
    case 'filmstrip':
      return SCREEN_FILMSTRIP_MODULE_ID;
    case 'filmstrip-feedback':
      return SCREEN_FILMSTRIP_FEEDBACK_MODULE_ID;
    case 'voice':
    case 'voice-ack':
      throw new Error(`screen filmstrip carrier sent a voice kind: ${kind}`);
  }
}

export function screenFilmstripHostFor(store: StreamsStore): FilmstripHost {
  return {
    ...mediaHostFor(store),
    targets: () => get(store._screenSignalsTargets),
    send: (kind, payload, targets) =>
      store.sendModuleData(screenModuleIdFor(kind), payload, targets),
    // A native share: the session's finished JPEG clips, no sampler.
    // Null for a browser share, so the carrier samples its track below.
    acquireClipSource: async () => store.nativeScreenSource,
    acquireVideo: async () => {
      const track = store.screenShareStream?.getVideoTracks()[0];
      return track ? { track, release: () => {} } : null;
    },
    videoExpected: peer => store.screenFilmstripVideoExpected(peer),
    sendTimings: () => screenSendTimings,
    // Prefixed so the two carriers' FilmstripRateChange/FilmstripTarget
    // lines can be told apart in exports (spec D10).
    log: line => store.logger.logCustomMessage('screen ' + line),
  };
}

/** Receive-only registrations: data routing, no UI. */
const screenFilmstripModule: ModuleDefinition = {
  id: SCREEN_FILMSTRIP_MODULE_ID,
  type: 'agent',
  label: 'Screen filmstrip',
  icon: mdiMonitorShare,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    screenFilmstripController.receiveFrame(agentPubKeyB64, chunk);
  },
};

registerModule(screenFilmstripModule);

const screenFilmstripFeedbackModule: ModuleDefinition = {
  id: SCREEN_FILMSTRIP_FEEDBACK_MODULE_ID,
  type: 'agent',
  label: 'Screen filmstrip feedback',
  icon: mdiMonitorShare,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    screenFilmstripController.receiveFeedback(agentPubKeyB64, chunk);
  },
};

registerModule(screenFilmstripFeedbackModule);
