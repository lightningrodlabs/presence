/**
 * The receive-video switch over a real WebRTC link: two production
 * StreamsStores on the carrier-handover page (real RTCPeerConnections, a
 * fake camera and microphone). B turns incoming video off. A must stop
 * sending video bytes on the SAME link while audio continues, the
 * dead-track rule must not close the link, and video must come back.
 *
 * The unit suites pin that `setVideoSending` is called and sets
 * `encodings[].active`; only a browser shows that the bytes stop.
 */
import { test, expect, type Page } from '@playwright/test';

const open = async (page: Page, me: string, peer: string) => {
  await page.goto(`/harness/carrier-handover-harness.html?me=${me}&peer=${peer}`);
  await page.waitForFunction(() => (window as any).carrierHarness !== undefined);
  await page.evaluate(() => (window as any).carrierHarness.start());
};

const received = (page: Page): Promise<{ audio: number; video: number }> =>
  page.evaluate(async () => {
    const store = (window as any).carrierHarness.store();
    const stats = await store.mediaTransport.getStats((window as any).__peer);
    const out: any = { audio: 0, video: 0 };
    stats?.raw.forEach((r: any) => {
      if (r.type === 'inbound-rtp') out[r.kind] += r.bytesReceived;
    });
    return out;
  });

/** Bytes received over `ms`. */
const flow = async (page: Page, ms: number) => {
  const before = await received(page);
  await page.waitForTimeout(ms);
  const after = await received(page);
  return { audio: after.audio - before.audio, video: after.video - before.video };
};

test('turning incoming video off stops the bytes, keeps the link and the audio', async ({ context }) => {
  test.setTimeout(120_000);
  const a = await context.newPage();
  const b = await context.newPage();
  await open(a, 'agent-A', 'agent-B');
  await open(b, 'agent-B', 'agent-A');
  for (const page of [a, b]) {
    await page.evaluate(() => (window as any).carrierHarness.connect());
  }
  for (const page of [a, b]) {
    await page.waitForFunction(
      () => (window as any).carrierHarness.state().carrier === 'webrtc',
      undefined,
      { timeout: 30_000 },
    );
  }
  await b.evaluate(() => {
    const store = (window as any).carrierHarness.store();
    store._openConnections.subscribe((c: any) => { (window as any).__peer = Object.keys(c)[0]; })();
  });
  await a.evaluate(async () => {
    const store = (window as any).carrierHarness.store();
    await store.audioOn(true);
    await store.videoOn();
  });
  await expect.poll(async () => (await flow(b, 1_000)).video, { timeout: 20_000 }).toBeGreaterThan(5_000);
  const linkBefore = (await b.evaluate(() => (window as any).carrierHarness.state())).slot.connectionId;

  await b.evaluate(() => (window as any).carrierHarness.store().setReceiveVideo(false));
  await b.waitForTimeout(1_500);
  // Longer than the dead-track rule needs (about 16 s) to close a link.
  const off = await flow(b, 20_000);
  expect(off.video).toBe(0);
  expect(off.audio).toBeGreaterThan(5_000);
  const during = (await b.evaluate(() => (window as any).carrierHarness.state())).slot;
  expect(during).toEqual({ connectionId: linkBefore, connected: true });

  await b.evaluate(() => (window as any).carrierHarness.store().setReceiveVideo(true));
  await expect.poll(async () => (await flow(b, 1_000)).video, { timeout: 10_000 }).toBeGreaterThan(5_000);
  expect((await b.evaluate(() => (window as any).carrierHarness.state())).slot.connectionId).toBe(linkBefore);
});
