/**
 * Does a camera track that just opened deliver a picture?
 *
 * `getUserMedia` can resolve with a live track that never produces a frame.
 * WebKitGTK does that when another program holds the camera (field report,
 * 2026-12-15: Moss had the camera, the stand-alone app's camera button
 * turned on and its tile stayed black with no message). `CameraSource` asks
 * this before it calls a track `live`, so such an open is a failed open and
 * goes down the one failed-open path (`StreamsStore._cameraOpenFailed`).
 *
 * The evidence is `play()` on a `<video>` bound to the track: on a
 * MediaStream element it settles when the first frame arrives. The same
 * evidence, and the same in-page one-pixel element, as the signals-media
 * `FilmstripSampler` (packages/signals-media/src/filmstrip-sampler.ts),
 * which records why the element must be in the page on WebKitGTK.
 */

import type { Clock } from './clock';

/**
 * How long a newly opened camera has to deliver its first frame. It serves
 * camera open only. It is NOT a liveness predicate: nothing reads it once
 * the track is live.
 */
export const CAMERA_FIRST_FRAME_TIMEOUT_MS = 5000;

/** The lifecycle error text of an open that delivered no frame. */
export const CAMERA_NO_FRAMES_ERROR = 'no frames from the camera';

/** What the user reads when an open delivered no frame. */
export const CAMERA_NO_PICTURE_COPY =
  'No picture from the camera — another app may be using it. Click the camera to try again';

/**
 * `unknown`: the page cannot judge (no document, or the engine refused to
 * play the element). The caller treats it as a working camera, so a browser
 * this check does not fit loses nothing.
 */
export type FirstFrameOutcome = 'frame' | 'no-frame' | 'unknown';

export type FirstFrameTimers = Pick<Clock, 'setTimeout' | 'clearTimeout'>;

export async function awaitFirstFrame(
  track: MediaStreamTrack,
  timers: FirstFrameTimers,
): Promise<FirstFrameOutcome> {
  if (typeof document === 'undefined' || typeof MediaStream === 'undefined') return 'unknown';
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  Object.assign(v.style, {
    position: 'fixed',
    left: '0',
    top: '0',
    width: '1px',
    height: '1px',
    opacity: '0',
    pointerEvents: 'none',
  });
  document.body?.appendChild(v);
  try {
    v.srcObject = new MediaStream([track]);
    let played: Promise<void>;
    try {
      played = Promise.resolve(v.play());
    } catch (e) {
      played = Promise.reject(e);
    }
    return await new Promise<FirstFrameOutcome>(resolve => {
      const giveUp = timers.setTimeout(() => resolve('no-frame'), CAMERA_FIRST_FRAME_TIMEOUT_MS);
      const settle = (o: FirstFrameOutcome): void => {
        timers.clearTimeout(giveUp);
        resolve(o);
      };
      played.then(
        () => settle('frame'),
        () => settle(track.readyState === 'ended' ? 'no-frame' : 'unknown'),
      );
    });
  } finally {
    try { v.pause(); } catch {}
    v.srcObject = null;
    v.remove();
  }
}
