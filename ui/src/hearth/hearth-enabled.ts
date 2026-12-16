// Whether this device runs a room Hearth. Stand-alone: always. Moss: only
// when the per-device switch is on (spec, "Panel": usually off in Moss). If
// it is off, `room-container.ts` builds no `RoomHearth`: nothing is sent,
// confirmed or stored.

import type { KeyValueStore } from '../store-deps.js';

/** The local-storage key of the Moss switch; the value is 'true' when on. */
export const HEARTH_ENABLED_IN_MOSS_KEY = 'hearthEnabledInMoss';

export type HearthEnabled = {
  enabled: boolean;
  reason: 'standalone' | 'moss-switch-on' | 'moss-default-off';
};

function readSwitch(store: KeyValueStore): string | null {
  try {
    return store.getItem(HEARTH_ENABLED_IN_MOSS_KEY);
  } catch {
    return null;
  }
}

export function hearthEnabled(kind: 'moss' | 'standalone', store: KeyValueStore): HearthEnabled {
  switch (kind) {
    case 'standalone':
      return { enabled: true, reason: 'standalone' };
    case 'moss':
      return readSwitch(store) === 'true'
        ? { enabled: true, reason: 'moss-switch-on' }
        : { enabled: false, reason: 'moss-default-off' };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/** Takes effect at the next room join: the container reads it once. */
export function setHearthEnabledInMoss(store: KeyValueStore, on: boolean): void {
  store.setItem(HEARTH_ENABLED_IN_MOSS_KEY, on ? 'true' : 'false');
}
