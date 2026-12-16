/**
 * The self-view thumbnail's drag (src/room/tile-drag.ts) under real touch
 * input in an emulated phone (2026-12-16). Touches go through CDP
 * Input.dispatchTouchEvent, so the browser makes the pointer events and
 * decides about scrolling itself. The page is taller than the screen, so
 * without `touch-action: none` the browser takes the touch for a scroll and
 * cancels the pointer: that case is the negative control for the CSS rule.
 */
import { test, expect, devices, type Page } from '@playwright/test';

test.use({ ...devices['Pixel 7'] });

async function touchDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  const point = (p: { x: number; y: number }) => [{ x: p.x, y: p.y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) });
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(p) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(100);
}

const state = (page: Page) => page.evaluate(() => (window as any).__tileDrag);
const tileBox = async (page: Page) => (await page.locator('#tile').boundingBox())!;

test('a touch drag moves the tile and the page does not scroll', async ({ page }) => {
  await page.goto('/harness/tile-drag-harness.html');
  await touchDrag(page, { x: 30, y: 80 }, { x: 230, y: 380 });
  const box = await tileBox(page);
  expect(box.x).toBeGreaterThan(180);
  expect(box.y).toBeGreaterThan(280);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const s = await state(page);
  expect(s.drops).toBe(1);
  expect(s.cancels).toBe(0);
  expect(s.clicks).toBe(0);
});

test('a drag past the screen edge keeps the tile on screen', async ({ page }) => {
  await page.goto('/harness/tile-drag-harness.html');
  const vw = await page.evaluate(() => window.innerWidth);
  await touchDrag(page, { x: 30, y: 80 }, { x: vw + 300, y: 80 });
  const box = await tileBox(page);
  expect(box.x + box.width).toBeLessThanOrEqual(vw);
});

test('a tap is a click on the tile, and a tap on a control reaches the control', async ({ page }) => {
  await page.goto('/harness/tile-drag-harness.html');
  const box = await tileBox(page);
  await page.touchscreen.tap(box.x + 70, box.y + 70);
  await page.locator('#ctl').tap();
  const s = await state(page);
  expect(s.moves).toBe(0);
  expect(s.clicks).toBe(2); // the tile's own tap, and the control's click bubbling
  expect(s.controlClicks).toBe(1);
});

test('negative control: without touch-action none the page takes the touch', async ({ page }) => {
  await page.goto('/harness/tile-drag-harness.html?touchAction=auto');
  await touchDrag(page, { x: 30, y: 80 }, { x: 40, y: 380 });
  const s = await state(page);
  // The browser starts a scroll and cancels the pointer; the drag ends
  // where it was, far short of the finger.
  expect(s.cancels).toBe(1);
  const after = await tileBox(page);
  expect(after.y).toBeLessThan(150);
});
