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
type RunResult = {
  ok: boolean;
  error?: string;
  whole: Size | null;
  cropped: Size | null;
  rawEnded: boolean;
  outputEnded: boolean;
};

test('the cropper passes the whole frame, crops to the area, and ends both tracks on stop', async ({ page }) => {
  await page.goto('/harness/screen-share-crop-harness.html');
  await page.waitForFunction(() => typeof (window as any).runScreenShareCrop === 'function');
  const r: RunResult = await page.evaluate(() => (window as any).runScreenShareCrop({}));
  expect(r.error).toBeUndefined();
  expect(r.ok).toBe(true);
  expect(r.whole).toEqual({ width: 1280, height: 720 });
  expect(r.cropped).toEqual({ width: 640, height: 360 });
  expect(r.rawEnded).toBe(true);
  expect(r.outputEnded).toBe(true);
});
