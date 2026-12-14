/**
 * Signals video (the filmstrip): an adapter over `FilmstripCarrier` from
 * `@lightningrodlabs/signals-media`. The package owns sampling, the JPEG
 * worker, the wire, the rate policy, receiver feedback, the acknowledgement
 * window and the receive side. This file owns the host record built from the
 * store and the two module registrations that route received data to the
 * carrier. Painting is `room/elements/peer-filmstrip.ts`. The host also
 * answers `videoExpected` (`StreamsStore.filmstripVideoExpected`), which
 * keeps the last frame up through a gap in clips.
 *
 * Capture: the carrier acquires the camera from `CameraSource` as consumer
 * `video-filmstrip` and samples it through a detached `<video>` and
 * `createImageBitmap`. The worker is the package's own file, resolved
 * relative to the package (`FilmstripHost.createWorker` is left out).
 */
import { mdiVideo } from '@mdi/js';
import { FilmstripCarrier, type FilmstripHost } from '@lightningrodlabs/signals-media';
import { registerModule } from './registry';
import type { ModuleDefinition } from './types';
import type { StreamsStore } from '../../streams-store';
import { MODULE_ID_BY_KIND, mediaHostFor } from './signals-media-host';

/** The one filmstrip carrier. The store binds it in
 *  `_startMediaControllers` and drives its capture from
 *  `_reconcileSignalsVideo`. */
export const filmstripController = new FilmstripCarrier();

export function filmstripHostFor(store: StreamsStore): FilmstripHost {
  return {
    ...mediaHostFor(store),
    targets: () => store.signalsVideoTargets(),
    acquireCamera: onTrackChanged =>
      store.cameraSource.acquire({ id: 'video-filmstrip', onTrackChanged }),
    videoExpected: peer => store.filmstripVideoExpected(peer),
  };
}

/** Receive-only registrations: data routing, no UI. */
const filmstripModule: ModuleDefinition = {
  id: MODULE_ID_BY_KIND.filmstrip,
  type: 'agent',
  label: 'Filmstrip video',
  icon: mdiVideo,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    filmstripController.receiveFrame(agentPubKeyB64, chunk);
  },
};

registerModule(filmstripModule);

const filmstripFeedbackModule: ModuleDefinition = {
  id: MODULE_ID_BY_KIND['filmstrip-feedback'],
  type: 'agent',
  label: 'Filmstrip feedback',
  icon: mdiVideo,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    filmstripController.receiveFeedback(agentPubKeyB64, chunk);
  },
};

registerModule(filmstripFeedbackModule);
