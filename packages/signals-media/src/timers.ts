/**
 * Timer access for the carriers. A host clock may supply its own
 * `setTimeout`/`clearTimeout` (a test clock, or a host that wants one timer
 * authority); a 0.1.0 clock has only `now()`, and falls back to the platform
 * timers so every carrier timer still fires.
 */

import type { MediaClock } from './types.js';

export function timersOf(clock: MediaClock): Required<MediaClock> {
  const { setTimeout: set, clearTimeout: clear } = clock;
  if (set && clear) {
    // Called detached: a host may pass the window globals, which throw
    // "Illegal invocation" when `this` is the clock.
    return {
      now: () => clock.now(),
      setTimeout: (fn, ms) => set(fn, ms),
      clearTimeout: id => clear(id),
    };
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
