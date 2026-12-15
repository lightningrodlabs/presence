/**
 * Screen share over signals, end to end in Chromium (spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * Stage 4).
 *
 * Two pages, each a real `StreamsStore` (`screen-share-signals-harness.ts`)
 * over a `BroadcastChannel` bus. The sharer is built with no WebRTC
 * (`?role=sharer`, `deps.webrtcSupported = false`), so the viewer is a
 * screen signals target (`computeScreenSignalsTargets`) and the store's own
 * `_reconcileSignalsScreen` starts the screen `FilmstripCarrier` on the
 * real `screenShareOn()`. The viewer paints the clips on the real
 * `<peer-screen-filmstrip>` under `RoomView`'s styles.
 *
 * Asserts: clips cross as `ModuleData` and none as `SdpFsmScreen`; the
 * viewer's canvas paints and fits its 400 by 300 frame, and in a 1600 by
 * 800 frame (larger than the clip) its picture is scaled up to where the
 * annotations overlay puts the surface; the camera
 * filmstrip's ceiling is the screen-priority level while the screen
 * carrier runs and null after; `screenShareOff()` clears the viewer's
 * canvas. Negative control: with WebRTC on both pages the share crosses
 * as `SdpFsmScreen`, and once the outgoing screen slot is `connected` the
 * viewer is no screen signals target and no further clip arrives.
 *
 * Measured 2026-12-15, headless Chromium on one machine (the `[measured]`
 * line this spec prints): before `fit` stopped scaling a source up, two
 * runs painted the first frame 1117 and 1127 ms after the sharer's
 * `screenShareOn()` call and received 2.1 to 2.2 clips per second, one
 * frame each, from a 10 fps source, as 1280 by 720 clips of the 640 by 360
 * source. After it, one run: first paint 1116 ms, 4.0 clips per second,
 * 640 by 360 clips, the policy at 3 fps and side 1280, no drops.
 *
 * The negative control needs real ICE on loopback; inside the command
 * sandbox (a private network namespace) no WebRTC link connects, so that
 * case and the other WebRTC specs of the gate time out there.
 *
 * Runs in the harness gate (`npm run test:harness`), not in `verify`.
 */
import { test, expect, type Page } from '@playwright/test';

type HarnessState = {
  me: string;
  peerB64: string;
  started: boolean;
  sharing: boolean;
  peerPresent: boolean;
  screenTargets: string[];
  outSlotConnected: boolean;
  inSlotConnected: boolean;
  framesSent: number;
  framesReceived: number;
  frameImagesReceived: number;
  firstFrameAtMs: number | null;
  lastFrameAtMs: number | null;
  firstPaintAtMs: number | null;
  shareStartedAtMs: number | null;
  canvas: {
    w: number;
    h: number;
    painted: boolean;
    box: { x: number; y: number; w: number; h: number } | null;
  };
  frameBox: { x: number; y: number; w: number; h: number };
  largeFrame: {
    painted: boolean;
    w: number;
    h: number;
    picture: { x: number; y: number; w: number; h: number } | null;
    surface: { x: number; y: number; w: number; h: number } | null;
  };
  cameraCeiling: { fps: number; side: number } | null;
  screenSignalTypes: Record<string, number>;
  moduleDataById: Record<string, number>;
};

const PAGE_URL = (me: string, peer: string, sharer: boolean) =>
  `/harness/screen-share-signals-harness.html?me=${me}&peer=${peer}${sharer ? '&role=sharer' : ''}`;

async function harnessState(page: Page): Promise<HarnessState> {
  return page.evaluate(() => (window as any).screenHarness.state());
}

async function openAgent(page: Page, me: string, peer: string, sharer: boolean): Promise<void> {
  await page.goto(PAGE_URL(me, peer, sharer));
  await page.waitForFunction(() => (window as any).screenHarness !== undefined);
  await page.evaluate(() => (window as any).screenHarness.start());
}

async function connectBoth(a: Page, b: Page): Promise<void> {
  await a.evaluate(() => (window as any).screenHarness.connect());
  await b.evaluate(() => (window as any).screenHarness.connect());
  for (const page of [a, b]) {
    await page.waitForFunction(
      () => (window as any).screenHarness.state().peerPresent === true,
      undefined,
      { timeout: 15_000 },
    );
  }
}

async function waitForState(page: Page, pick: string, timeoutMs: number): Promise<void> {
  await page.waitForFunction(
    // eslint-disable-next-line no-new-func
    expr => new Function('s', `return ${expr}`)((window as any).screenHarness.state()),
    pick,
    { timeout: timeoutMs },
  );
}

test.describe('screen share over the signals carrier', () => {
  test.setTimeout(120_000);

  test('a sharer with no WebRTC reaches the viewer as filmstrip clips', async ({ context }) => {
    const sharer = await context.newPage();
    const viewer = await context.newPage();
    await openAgent(sharer, 'agent-A', 'agent-B', true);
    await openAgent(viewer, 'agent-B', 'agent-A', false);
    await connectBoth(sharer, viewer);

    // The viewer's caps (screen-filmstrip-v1) reach the sharer in pong
    // metadata; before the share it is already a screen signals target.
    const viewerKey = (await harnessState(sharer)).peerB64;
    await waitForState(sharer, `s.screenTargets.includes(${JSON.stringify(viewerKey)})`, 15_000);

    await sharer.evaluate(() => (window as any).screenHarness.share());
    await waitForState(viewer, 's.framesReceived >= 2 && s.canvas.painted && s.canvas.w > 0', 20_000);

    // Let the carrier run a few seconds to measure its rate.
    await viewer.waitForTimeout(8_000);

    const v = await harnessState(viewer);
    const s = await harnessState(sharer);
    expect(v.framesReceived).toBeGreaterThanOrEqual(2);
    expect(v.canvas.painted).toBe(true);
    expect(v.canvas.w).toBeGreaterThan(0);
    expect(v.canvas.h).toBeGreaterThan(0);
    expect(s.screenTargets).toContain(viewerKey);
    expect(s.framesSent).toBeGreaterThanOrEqual(2);
    expect(s.cameraCeiling).toEqual({ fps: 1, side: 128 });
    expect(s.screenSignalTypes.SdpFsmScreen ?? 0).toBe(0);
    expect(v.screenSignalTypes.SdpFsmScreen ?? 0).toBe(0);
    expect(v.moduleDataById['screen-filmstrip'] ?? 0).toBeGreaterThan(0);
    expect(v.inSlotConnected).toBe(false);

    // The canvas fits its 400 by 300 share frame under RoomView's CSS.
    const box = v.canvas.box!;
    const frame = v.frameBox;
    expect(box.w).toBeGreaterThan(0);
    expect(box.x).toBeGreaterThanOrEqual(frame.x - 0.5);
    expect(box.y).toBeGreaterThanOrEqual(frame.y - 0.5);
    expect(box.x + box.w).toBeLessThanOrEqual(frame.x + frame.w + 0.5);
    expect(box.y + box.h).toBeLessThanOrEqual(frame.y + frame.h + 0.5);

    // A frame larger than the clip (the real share-frame classes, 1600 by
    // 800): the picture is scaled UP to where the annotations overlay's
    // surfaceBox('contained-video', ...) puts it. With the canvas sized by
    // max-width/max-height only, it stayed at its own size, centred, and
    // strokes landed at the wrong share pixels.
    const large = v.largeFrame;
    expect(large.painted).toBe(true);
    expect(large.w).toBeGreaterThan(0);
    expect(large.w).toBeLessThan(1600);
    const pic = large.picture!;
    const surf = large.surface!;
    for (const k of ['x', 'y', 'w', 'h'] as const) {
      expect(Math.abs(pic[k] - surf[k])).toBeLessThanOrEqual(1);
    }

    const seconds = (v.lastFrameAtMs! - v.firstFrameAtMs!) / 1000;
    const imagesPerSec = (v.frameImagesReceived - 1) / seconds;
    const clipsPerSec = (v.framesReceived - 1) / seconds;
    const firstPaintMs = v.firstPaintAtMs! - s.shareStartedAtMs!;
    console.log(
      `[measured] clips=${v.framesReceived} images=${v.frameImagesReceived} over ${seconds.toFixed(1)}s ` +
        `clipsPerSec=${clipsPerSec.toFixed(2)} imagesPerSec=${imagesPerSec.toFixed(2)} ` +
        `firstPaintMs=${firstPaintMs} canvas=${v.canvas.w}x${v.canvas.h} ` +
        `box=${box.w.toFixed(0)}x${box.h.toFixed(0)} send=${JSON.stringify((s as any).send)}`,
    );

    await sharer.evaluate(() => (window as any).screenHarness.stop());
    await waitForState(viewer, '!s.canvas.painted', 5_000);
    await waitForState(sharer, 's.cameraCeiling === null', 5_000);
  });

  test('negative control: with WebRTC on both pages the share crosses as SdpFsmScreen', async ({
    context,
  }) => {
    const sharer = await context.newPage();
    const viewer = await context.newPage();
    await openAgent(sharer, 'agent-A', 'agent-B', false);
    await openAgent(viewer, 'agent-B', 'agent-A', false);
    await connectBoth(sharer, viewer);

    await sharer.evaluate(() => (window as any).screenHarness.share());
    await waitForState(sharer, 's.outSlotConnected', 30_000);
    await waitForState(viewer, 's.inSlotConnected', 30_000);

    // Signals covers the share only until the WebRTC slot connects
    // (`computeScreenSignalsTargets`): from then on the viewer is no
    // target and no further clip arrives.
    const atConnect = await harnessState(viewer);
    await viewer.waitForTimeout(5_000);
    const v = await harnessState(viewer);
    const s = await harnessState(sharer);
    expect(s.screenTargets).toEqual([]);
    expect(s.screenSignalTypes.SdpFsmScreen ?? 0).toBeGreaterThan(0);
    expect(v.screenSignalTypes.SdpFsmScreen ?? 0).toBeGreaterThan(0);
    expect(v.framesReceived).toBe(atConnect.framesReceived);
    expect(s.cameraCeiling).toBeNull();
    console.log(
      `[negative] clips before the WebRTC connect=${atConnect.framesReceived}, after=${v.framesReceived}`,
    );
  });
});
