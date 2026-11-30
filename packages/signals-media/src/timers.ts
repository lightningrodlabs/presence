/**
 * Timer access for the carriers. A host clock may supply its own
 * `setTimeout`/`clearTimeout` (a test clock, or a host that wants one timer
 * authority); a 0.1.0 clock has only `now()`, and falls back to the platform
 * timers so every carrier timer still fires.
 */

import type { MediaClock } from './types.js';

export function timersOf(clock: MediaClock): Required<MediaClock> {
  if (clock.setTimeout && clock.clearTimeout) {
    return clock as Required<MediaClock>;
  }
  return {
    now: () => clock.now(),
    setTimeout: (fn, ms) =>
      globalThis.setTimeout(fn, ms) as unknown as number,
    clearTimeout: id => {
      if (id !== undefined) {
        globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
      }
    },
  };
}
