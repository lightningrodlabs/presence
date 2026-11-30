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
  reconnectMs?: number; peersA?: number; peersB?: number;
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

/**
 * Second review 2026-11-26: the full-reconnect paths against real
 * RTCPeerConnections. A new connection on one side meets the other
 * side's old one; the unit mocks let the old one answer, a browser does
 * not.
 */
test('only the impolite side notices a dead link: the other, still connected, answers on a fresh peer', async ({ page }) => {
  const r = await run(page, { candidateFirst: false, holdEarlyOffer: true, thenFullReconnect: 'impolite' });
  expect(r.ok, r.error).toBe(true);
  expect([r.aState, r.bState]).toEqual(['connected', 'connected']);
  expect([r.aDataChannel, r.bDataChannel]).toEqual(['open', 'open']);
  expect([r.peersA, r.peersB]).toEqual([2, 2]);
  // Well under the 7 s connection timeout the field log waited out.
  expect(r.reconnectMs!).toBeLessThan(3000);
});

test('both sides notice at once: the polite side yields, one fresh peer each, no connection timeout', async ({ page }) => {
  const r = await run(page, { candidateFirst: false, holdEarlyOffer: true, thenFullReconnect: 'both' });
  expect(r.ok, r.error).toBe(true);
  expect([r.aState, r.bState]).toEqual(['connected', 'connected']);
  expect([r.aDataChannel, r.bDataChannel]).toEqual(['open', 'open']);
  expect([r.peersA, r.peersB]).toEqual([2, 2]);
  expect(r.reconnectMs!).toBeLessThan(3000);
});

/**
 * Third review 2026-11-26: the same two cases with every signal delayed
 * by 20 to 250 ms, so offers cross and signals overtake each other, and
 * with an offer of the old peer still in flight. Repeated, because the
 * order is random.
 */
for (const mode of ['impolite', 'both'] as const) {
  test(`full reconnect (${mode}) with delayed, reordered signals and an old offer in flight: 8 runs`, async ({ page }) => {
    test.setTimeout(120_000);
    for (let i = 0; i < 8; i++) {
      const r = await run(page, {
        candidateFirst: false, holdEarlyOffer: true, thenFullReconnect: mode,
        signalDelayMs: [20, 250], oldOfferDelayMs: 60,
      });
      const where = `run ${i}: ${JSON.stringify({ ...r, trail: undefined })}\n${((r as any).trail ?? []).slice(-25).join('\n')}`;
      expect(r.ok, where).toBe(true);
      expect([r.aState, r.bState], where).toEqual(['connected', 'connected']);
      expect([r.aDataChannel, r.bDataChannel], where).toEqual(['open', 'open']);
      // One new session for the reconnect, at most one more for a crossing.
      expect(Math.max(r.peersA!, r.peersB!), where).toBeLessThanOrEqual(3);
      expect(r.errors.filter(e => /Rejected data channel/.test(e)), where).toEqual([]);
    }
  });
}

/**
 * Fourth review 2026-11-30: a failure with no yield (`dtls-failed`), so
 * the offers of the two fresh peers really cross, with signals reordered
 * so that a candidate can arrive ahead of the crossing offer. The polite
 * side must answer on another fresh peer; when it applied the offer to
 * the peer that had just offered, the rollback left Chromium rejecting
 * the data channel.
 */
test('both sides fully reconnect at once with no yield, signals reordered: 12 runs', async ({ page }) => {
  test.setTimeout(180_000);
  for (let i = 0; i < 12; i++) {
    const r = await run(page, {
      candidateFirst: false, holdEarlyOffer: true, thenFullReconnect: 'both', failureReason: 'dtls-failed',
      signalDelayMs: [20, 250],
    });
    const where = `run ${i}: ${JSON.stringify({ ...r, trail: undefined })}\n${((r as any).trail ?? []).slice(-25).join('\n')}`;
    expect(r.ok, where).toBe(true);
    expect([r.aState, r.bState], where).toEqual(['connected', 'connected']);
    expect([r.aDataChannel, r.bDataChannel], where).toEqual(['open', 'open']);
    expect(r.errors.filter(e => /Rejected data channel/.test(e)), where).toEqual([]);
    expect(r.reconnectMs!, where).toBeLessThan(3000);
  }
});
