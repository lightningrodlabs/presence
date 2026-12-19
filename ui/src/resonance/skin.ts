import type { KeyValueStore } from '../store-deps';

/** Working name of the product in the Resonance skin's sidebar header. */
export const APP_NAME = 'Resonance';

export const SKIN_KEY = 'presence:skin';
export const APPEARANCE_KEY = 'presence:appearance';

export type Skin = 'classic' | 'resonance';
export type Appearance = 'system' | 'light' | 'dark';

/** Only the exact value 'resonance' turns the skin on. Read once per page load. */
export function readSkin(store: KeyValueStore): Skin {
  return store.getItem(SKIN_KEY) === 'resonance' ? 'resonance' : 'classic';
}

export function readAppearance(store: KeyValueStore): Appearance {
  const v = store.getItem(APPEARANCE_KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

/** 'system' follows the device's `prefers-color-scheme`. */
export function decideTheme(appearance: Appearance, prefersDark: boolean): 'light' | 'dark' {
  if (appearance === 'system') return prefersDark ? 'dark' : 'light';
  return appearance;
}

/**
 * The longest the opening overlay stays up when the next view never reports
 * ready (a stuck load): it then clears and the frame's sidebar takes clicks.
 * A UI bound on a screen state, NOT a liveness predicate.
 */
export const RZ_OPENING_MAX_MS = 20_000;
