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

/**
 * Field log 2026-12-23: the starting side has no media, so the answering
 * side's tracks travel in an offer of its own, sent right after its
 * answer. That offer arrived ahead of the answer, the starting side
 * (impolite, still waiting for the answer) ignored it, and the link
 * stayed `connected` with no media. The library now sends an unanswered
 * offer again (`OFFER_RESEND_FIRST_MS`, rtc-peer.ts).
 */
type MediaResult = Result & { tracksOnA: number; bSignaling: string; mediaMs: number; yields: number; repeats: number; peersA: number; peersB: number; tracksAfterFirstPeer: number; trail?: string[] };
const runMedia = (page: import('@playwright/test').Page, opts: object) =>
  run(page, { candidateFirst: false, holdEarlyOffer: true, ...opts }) as Promise<MediaResult>;
const whereOf = (r: MediaResult) => `${JSON.stringify({ ...r, trail: undefined })}\n${(r.trail ?? []).slice(-30).join('\n')}`;

test('only the answering side has media, signals in order: its track arrives with no resend', async ({ page }) => {
  const r = await runMedia(page, { answererMedia: 'in-order' });
  expect(r.ok, r.error).toBe(true);
  expect([r.aState, r.bState, r.bSignaling], whereOf(r)).toEqual(['connected', 'connected', 'stable']);
  expect(r.tracksOnA, whereOf(r)).toBeGreaterThan(0);
  expect(r.offersFromB, whereOf(r)).toBe(1);
  expect(r.mediaMs, whereOf(r)).toBeLessThan(1500);
});

for (const mode of ['offer-overtakes-answer', 'offer-lost'] as const) {
  test(`the answering side's offer: ${mode}; resent, and its track arrives`, async ({ page }) => {
    const r = await runMedia(page, { answererMedia: mode });
    expect(r.ok, r.error).toBe(true);
    expect([r.aState, r.bState, r.bSignaling], whereOf(r)).toEqual(['connected', 'connected', 'stable']);
    expect(r.tracksOnA, whereOf(r)).toBeGreaterThan(0);
    expect([r.aDataChannel, r.bDataChannel], whereOf(r)).toEqual(['open', 'open']);
    // The first offer and one resend of it.
    expect(r.offersFromB, whereOf(r)).toBe(2);
    expect(r.errors, whereOf(r)).toEqual([]);
  });

  test(`negative control, ${mode}: without the resend the link is connected with no media`, async ({ page }) => {
    const r = await runMedia(page, { answererMedia: mode, offerResend: false, waitMs: 4000 });
    expect(r.ok, r.error).toBe(true);
    expect([r.aState, r.bState], whereOf(r)).toEqual(['connected', 'connected']);
    expect(r.bSignaling, whereOf(r)).toBe('have-local-offer');
    expect(r.tracksOnA, whereOf(r)).toBe(0);
  });
}

/**
 * Review of the first cut, 2026-12-23. Nothing is lost or out of order,
 * but the answering side's signals take longer than the first resend
 * wait. The starting side's second copy of its first offer then reaches
 * the answering side (polite) while its own offer for its tracks is out.
 * It must get the answer it already got and roll nothing back.
 */
test('a slow round trip: the second copy of an answered offer is answered again and rolls nothing back', async ({ page }) => {
  test.setTimeout(40_000);
  const r = await runMedia(page, { answererMedia: 'slow-round-trip', waitMs: 15_000 });
  expect(r.ok, r.error).toBe(true);
  expect([r.aState, r.bState, r.bSignaling], whereOf(r)).toEqual(['connected', 'connected', 'stable']);
  expect(r.tracksOnA, whereOf(r)).toBeGreaterThan(0);
  expect([r.aDataChannel, r.bDataChannel], whereOf(r)).toEqual(['open', 'open']);
  expect(r.yields, whereOf(r)).toBe(0);
  expect(r.repeats, whereOf(r)).toBeGreaterThan(0);
  expect(r.errors, whereOf(r)).toEqual([]);
});

test('negative control, slow round trip: without the repeat rule the answering side rolls its offer back', async ({ page }) => {
  test.setTimeout(40_000);
  const r = await runMedia(page, { answererMedia: 'slow-round-trip', repeatRule: false, waitMs: 15_000 });
  expect(r.ok, r.error).toBe(true);
  expect(r.yields, whereOf(r)).toBeGreaterThan(0);
  // Observed 2026-12-23 in Chromium: the rolled-back offer was already
  // applied on the starting side, whose later offers the browser refuses.
  expect(r.bSignaling, whereOf(r)).toBe('have-local-offer');
  expect(r.errors.some(e => e.includes('order of m-lines')), whereOf(r)).toBe(true);
});

/**
 * The same orders with the roles the other way round (in the app the
 * roles follow the agent keys, not who starts). Second review, 2026-12-23.
 * These check that nothing breaks in this polarity. Only `offer-lost`
 * needs the branch's rules here (the resend): the slow leg is on B's
 * signals, so the second copy reaches B, which is the impolite side in
 * these runs and would ignore it anyway.
 */
for (const mode of ['in-order', 'offer-lost', 'slow-round-trip'] as const) {
  test(`polite starter, ${mode}: the answering side's track arrives, nothing is rolled back`, async ({ page }) => {
    test.setTimeout(40_000);
    const r = await runMedia(page, { answererMedia: mode, starterPolite: true, waitMs: mode === 'slow-round-trip' ? 15_000 : 6000 });
    expect(r.ok, r.error).toBe(true);
    expect([r.aState, r.bState, r.bSignaling], whereOf(r)).toEqual(['connected', 'connected', 'stable']);
    expect(r.tracksOnA, whereOf(r)).toBeGreaterThan(0);
    expect(r.yields, whereOf(r)).toBe(0);
    expect(r.errors, whereOf(r)).toEqual([]);
  });
}

/**
 * DECLARED, not fixed: the polite starter takes the offer that overtook
 * its answer for a collision and rolls back an offer the other side has
 * already answered. Observed 2026-12-23 in Chromium: the browser then
 * refuses an answer ("Failed to set SSL role"), DTLS fails, and the link
 * comes back by a full reconnect on both sides. Older than the resend.
 * This case records that it does come back; a fix that makes the starter
 * wait for its answer turns the `yields` line red, which is the cue to
 * rewrite it.
 */
test('polite starter, offer overtakes answer: rolled back, then recovered by a full reconnect (declared)', async ({ page }) => {
  test.setTimeout(40_000);
  const r = await runMedia(page, {
    answererMedia: 'offer-overtakes-answer', starterPolite: true, untilPeerSession: 2, waitMs: 20_000,
  });
  expect(r.ok, r.error).toBe(true);
  expect(r.yields, whereOf(r)).toBeGreaterThan(0);
  // The rollback was not harmless: the browser refused a description and
  // both sides built a second peer.
  expect(r.errors.some(e => e.includes('SSL role')), whereOf(r)).toBe(true);
  expect([r.peersA, r.peersB], whereOf(r)).toEqual([2, 2]);
  // And the link is whole again on that peer, media included.
  expect([r.aState, r.bState, r.bSignaling], whereOf(r)).toEqual(['connected', 'connected', 'stable']);
  expect([r.aDataChannel, r.bDataChannel], whereOf(r)).toEqual(['open', 'open']);
  expect(r.tracksAfterFirstPeer, whereOf(r)).toBeGreaterThan(0);
});
