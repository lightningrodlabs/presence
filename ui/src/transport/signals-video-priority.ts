/**
 * Pure priority rule between the two signals filmstrip carriers (spec
 * 2026-12-14, screen share over signals): while the screen carrier
 * captures, the camera filmstrip is held to `CAMERA_LOW_LEVEL`, and it is
 * freed when the screen capture stops. Plain object in, tagged result out
 * with a `reason`; table-pinned in `__tests__/signals-video-priority.test.ts`.
 *
 * `CAMERA_LOW_LEVEL` serves the signals video priority between the two
 * filmstrip carriers (it bounds how much of the shared upload the camera
 * takes while a screen is shared). It is NOT a liveness threshold.
 *
 * Constrains `StreamsStore._reconcileSignalsScreen` (`streams-store.ts`),
 * which applies it through `FilmstripCarrier.setLevelCeiling`.
 */
import type { FilmstripLevel } from '@lightningrodlabs/signals-media';

export const CAMERA_LOW_LEVEL: FilmstripLevel = { fps: 1, side: 128 };

export type SignalsVideoPriority = {
  cameraCeiling: FilmstripLevel | null;
  reason: 'screen-first' | 'camera-free';
};

export function decideSignalsVideoPriority(input: { screenCapturing: boolean }): SignalsVideoPriority {
  return input.screenCapturing
    ? { cameraCeiling: { ...CAMERA_LOW_LEVEL }, reason: 'screen-first' }
    : { cameraCeiling: null, reason: 'camera-free' };
}
