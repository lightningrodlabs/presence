import { test, expect } from '@playwright/test';

/**
 * Real-Chromium tier of the screen-share area crop. Runs the PRODUCTION
 * `ScreenShareCropper` over a 1280x720 canvas capture and reads the output
 * track back through a second MediaStreamTrackProcessor. The node suites
 * fake that API; this is where `VideoFrame` `visibleRect` cropping is real.
 *
 * Run with: npm run test:harness -w ui (the `screen-share` filter matches).
 */

type Size = { width: number; height: number };
type Rgb = [number, number, number];
type RunResult = {
  ok: boolean;
  error?: string;
  whole: Size | null;
  cropped: Size | null;
  croppedCentre: Rgb | null;
  croppedCorner: Rgb | null;
  rawHint: string | null;
  outputHint: string | null;
  rawEnded: boolean;
  outputEnded: boolean;
};

/** The harness page's colours (`screen-share-crop-harness.ts`). */
const CENTRE_RGB: Rgb = [0, 200, 0];
const OUTSIDE_RGB: Rgb = [200, 0, 0];
/** Per-channel slack for YUV conversion of the canvas capture. */
const TOLERANCE = 50;
const near = (a: Rgb | null, b: Rgb) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= TOLERANCE);

test('the cropper passes the whole frame, crops to the area, and ends both tracks on stop', async ({ page }) => {
  await page.goto('/harness/screen-share-crop-harness.html');
  await page.waitForFunction(() => typeof (window as any).runScreenShareCrop === 'function');
  const r: RunResult = await page.evaluate(() => (window as any).runScreenShareCrop({}));
  expect(r.error).toBeUndefined();
  expect(r.ok).toBe(true);
  expect(r.whole).toEqual({ width: 1280, height: 720 });
  expect(r.cropped).toEqual({ width: 640, height: 360 });
  // The crop honours the rect's offset: both the centre and a corner of the
  // output lie inside the source's centre quadrant. A crop at (0,0) of the
  // same size would put the corner in the outside colour.
  expect(near(r.croppedCentre, CENTRE_RGB), `centre ${r.croppedCentre}`).toBe(true);
  expect(near(r.croppedCorner, CENTRE_RGB), `corner ${r.croppedCorner}`).toBe(true);
  expect(near(r.croppedCorner, OUTSIDE_RGB)).toBe(false);
  // The canvas track carries no hint, so the generator asks for screen content.
  expect(r.rawHint).toBe('');
  expect(r.outputHint).toBe('detail');
  expect(r.rawEnded).toBe(true);
  expect(r.outputEnded).toBe(true);
});
