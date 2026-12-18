import { SCREEN_FILMSTRIP_PROFILE, type FilmstripProfile } from '../filmstrip-profile.js';

/**
 * The screen profile every package test uses: the shipped profile with a
 * fixed bytes model, so replacing the shipped model with the Stage 0
 * measurement (spec `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * section 8) changes no test.
 */
export const SCREEN_TEST: FilmstripProfile = {
  ...SCREEN_FILMSTRIP_PROFILE,
  bytesModel: { side: 960, bytes: 40_000, exponent: 1.32 },
};
