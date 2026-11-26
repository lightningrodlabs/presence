import { test, expect } from '@playwright/test';

/**
 * The 2026-11-24 offer loop, against real RTCPeerConnections and the
 * production `PeerConnectionFSM` (review wave 2026-11-26, L4: the unit
 * mocks cannot roll back, so they could not show that the fix cures the
 * field defect). See harness/early-offer-harness.ts.
 */
type Result = {
  ok: boolean; error?: string; aState: string; bState: string;
  aDataChannel: string | null; bDataChannel: string | null;
  offersFromA: number; offersFromB: number; errors: string[];
};
const run = (page: import('@playwright/test').Page, opts: object): Promise<Result> =>
  page.evaluate(o => (window as any).runEarlyOffer(o), opts);

test.beforeEach(async ({ page }) => {
  await page.goto('/harness/early-offer-harness.html');
  await page.waitForFunction(() => typeof (window as any).runEarlyOffer === 'function');
});

test('offer first (the ordinary order): connected, data channels open, no loop', async ({ page }) => {
  const r = await run(page, { candidateFirst: false, holdEarlyOffer: true });
  expect(r.ok, r.error).toBe(true);
  expect([r.aState, r.bState]).toEqual(['connected', 'connected']);
  expect([r.aDataChannel, r.bDataChannel]).toEqual(['open', 'open']);
  expect(r.offersFromA + r.offersFromB).toBeLessThanOrEqual(3);
});

test('a candidate overtakes its offer: still connected, data channels open, no rejection, no loop', async ({ page }) => {
  const r = await run(page, { candidateFirst: true, holdEarlyOffer: true });
  expect(r.ok, r.error).toBe(true);
  expect(r.errors.filter(e => /Rejected data channel/.test(e))).toEqual([]);
  expect([r.aState, r.bState]).toEqual(['connected', 'connected']);
  expect([r.aDataChannel, r.bDataChannel]).toEqual(['open', 'open']);
  expect(r.offersFromB).toBe(0);
  expect(r.offersFromA).toBeLessThanOrEqual(3);
});

test('negative control: without the hold, the same order reproduces the field defect', async ({ page }) => {
  const r = await run(page, { candidateFirst: true, holdEarlyOffer: false, waitMs: 1500 });
  expect(r.ok, r.error).toBe(true);
  expect(r.offersFromB).toBeGreaterThan(0);
  expect(r.errors.some(e => /Rejected data channel/.test(e))).toBe(true);
});
