/**
 * What kind of picture one filmstrip carrier sends: its frame geometry,
 * its ladders of sizes and frame rates, where it starts, its JPEG bytes
 * model, and whether the rate policy gives way in frame rate or in size.
 *
 * Design: `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * D1. The rate policy (`filmstrip-rate-policy.ts`) and the target link
 * parameters (`filmstrip-target-link.ts`, `targetLinkParamsFor`) read the
 * profile where they read module constants before. The camera profile is
 * those constants' values, so the camera carrier keeps its 0.3.0
 * behavior (pinned in `__tests__/filmstrip-profile.test.ts`).
 *
 * Every value here is a send-pacing or encode-level control, declared NOT
 * liveness (working agreement 2): they decide what to send, never whether
 * a peer is present. This file reads no clock.
 */

/** `square`: a centre-cropped square of `side`. `fit`: the frame keeps its aspect, its longer edge `side`. */
export type FilmstripGeometry = 'square' | 'fit';

/** One encode level: frames per second and the capture side in pixels. */
export type FilmstripLevel = { fps: number; side: number };

/**
 * Wire bytes of one clip at a reference side, and how bytes grow with the
 * side (`bytes * (s / side) ^ exponent`). Serves the rate policy's level
 * choice; NOT liveness.
 */
export type FilmstripBytesModel = { side: number; bytes: number; exponent: number };

export interface FilmstripProfile {
  geometry: FilmstripGeometry;
  /** The capture sides Auto mode chooses from, ascending. */
  sides: readonly number[];
  /** The frame rates Auto mode chooses from, ascending. */
  fpsSteps: readonly number[];
  /** The level every capture starts at. */
  start: FilmstripLevel;
  maxFps: number;
  maxSide: number;
  bytesModel: FilmstripBytesModel;
  /** JPEG quality, 0 to 1. */
  jpegQuality: number;
  /** The `contentHint` the capture track gets. */
  contentHint: 'motion' | 'detail';
  /** Base64 characters per message part, or null for a clip in one message. */
  chunkBytes: number | null;
  /** What the level gives up first when the rate falls: `fps` keeps the size, `size` keeps the frame rate low and the picture large. */
  prefer: 'fps' | 'size';
}

/** Freezes a profile and the objects and arrays it holds, so a caller
 *  cannot change the shared constants every carrier reads. */
function freezeProfile(p: FilmstripProfile): Readonly<FilmstripProfile> {
  Object.freeze(p.sides);
  Object.freeze(p.fpsSteps);
  Object.freeze(p.start);
  Object.freeze(p.bytesModel);
  return Object.freeze(p);
}

/**
 * The camera: the 0.3.0 ladders and model (192 px clips measured at 6400
 * bytes on 2026-11-19; 192 to 384 px gave 2.5 times the bytes, so the
 * exponent is 1.32). Serves filmstrip send pacing; NOT liveness.
 */
export const CAMERA_FILMSTRIP_PROFILE: Readonly<FilmstripProfile> = freezeProfile({
  geometry: 'square',
  sides: [128, 160, 192, 256, 320, 384],
  fpsSteps: [1, 2, 3, 4, 5, 6, 8, 10, 12, 15],
  start: { fps: 6, side: 192 },
  maxFps: 15,
  maxSide: 384,
  bytesModel: { side: 192, bytes: 6400, exponent: 1.32 },
  jpegQuality: 0.6,
  contentHint: 'motion',
  chunkBytes: null,
  prefer: 'fps',
});

/**
 * Base64 characters per message part of a screen clip (spec D4). A part
 * blocks voice on the shared ordered stream for its transmit time, so the
 * transmit-time budgets measure a part, not the clip (`budgetUnitBytes`).
 * Serves filmstrip send pacing; NOT liveness.
 */
export const SCREEN_CHUNK_BYTES = 8192;

/**
 * The screen: aspect-preserving frames, a ladder that keeps text
 * readable, and size preferred over frame rate. Serves filmstrip send
 * pacing; NOT liveness.
 */
export const SCREEN_FILMSTRIP_PROFILE: Readonly<FilmstripProfile> = freezeProfile({
  geometry: 'fit',
  sides: [480, 640, 800, 960, 1280],
  fpsSteps: [0.5, 1, 2, 3, 5],
  start: { fps: 1, side: 800 },
  maxFps: 5,
  maxSide: 1280,
  // Measured 2026-12-17 (spec Stage 0): 1920x1080 text screens in
  // Chromium, JPEG quality 0.6 through createImageBitmap and
  // OffscreenCanvas.convertToBlob, gave 46 to 94 KB at 960 px (a dark code
  // editor 46,477, a mixed web page 58,934, a light document 93,518) and
  // grew with the side at exponents 1.53 to 1.64 between 640 and 1280 px.
  // The model is the web page in wire characters (base64, 4/3 of the
  // bytes), the unit of every byte quantity of the rate policy.
  bytesModel: { side: 960, bytes: 78_600, exponent: 1.6 },
  jpegQuality: 0.6,
  contentHint: 'detail',
  chunkBytes: SCREEN_CHUNK_BYTES,
  prefer: 'size',
});

/**
 * The bytes the transmit-time budgets measure, in wire characters like
 * every byte quantity of the rate policy (`updateEstimate` folds the
 * carrier's `body.length`): one part (`chunkBytes`) when the profile sends
 * in parts, the whole clip otherwise, and the whole clip when it is no
 * larger than one part. Spec D4 does the same arithmetic on the bare
 * 8192 characters; the part's envelope is not counted.
 */
export function budgetUnitBytes(profile: FilmstripProfile, clipBytes: number): number {
  if (profile.chunkBytes === null) return clipBytes;
  return Math.min(clipBytes, profile.chunkBytes);
}
