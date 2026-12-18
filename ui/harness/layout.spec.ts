import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GRID_MIN_TILE_WIDTH } from '../src/room/layout';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Layout invariants, checked against the real room CSS + column math via the
 * standalone harness. Produces three artifacts for a tight feedback loop:
 *   1. stdout table of every (scenario × invariant) pass/fail  -> the LLM signal
 *   2. harness/__results__/summary.md                          -> same, persisted
 *   3. harness/__screenshots__/*.png                           -> the human signal
 * The test fails iff any invariant is violated, and the failure message names
 * the scenario, invariant, and the offending measurement.
 */

type Mode = 'grid' | 'split';

interface Viewport {
  name: string;
  width: number;
  height: number;
}

const VIEWPORTS: Viewport[] = [
  { name: 'square', width: 720, height: 720 },
  { name: 'wide-short', width: 1400, height: 460 },
  { name: 'narrow-tall', width: 460, height: 1040 },
];

const SHAPES = ['circle', 'rect'] as const;
const COUNTS = [2, 3, 5];

interface Scenario {
  mode: Mode;
  shape: (typeof SHAPES)[number];
  n: number;
  vp: Viewport;
}

function scenarios(): Scenario[] {
  const out: Scenario[] = [];
  for (const mode of ['grid', 'split'] as Mode[]) {
    for (const shape of SHAPES) {
      for (const n of COUNTS) {
        for (const vp of VIEWPORTS) {
          out.push({ mode, shape, n, vp });
        }
      }
    }
  }
  return out;
}

function id(s: Scenario): string {
  return `${s.mode}_${s.shape}_n${s.n}_${s.vp.name}`;
}

// Geometry shapes mirror layout-harness.ts.
interface PaneReport {
  role: string;
  clientW: number;
  clientH: number;
  scrollW: number;
  scrollH: number;
  scrollbar: boolean;
}
interface TileReport {
  index: number;
  pane: string;
  role: string;
  expectAspect: number;
  width: number;
  height: number;
  aspect: number;
  overflow: number;
  windowOverflow: number;
}
interface HarnessReport {
  mode: Mode;
  shape: string;
  n: number;
  shares: number;
  cols: number;
  rows: number;
  measuredW: number;
  measuredH: number;
  panes: PaneReport[];
  tiles: TileReport[];
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const OVERFLOW_TOL = 1.5; // px
const ASPECT_TOL = 0.1; // relative
const FLOOR_TOL = 2; // px

function evaluate(r: HarnessReport): Check[] {
  const checks: Check[] = [];

  // 1. No tile overflows its immediate pane.
  const worstOverflow = Math.max(0, ...r.tiles.map((t) => t.overflow));
  checks.push({
    name: 'no-overflow',
    ok: worstOverflow <= OVERFLOW_TOL,
    detail: `worst tile overflow ${worstOverflow.toFixed(1)}px`,
  });

  // 1b. No tile spills past the visible WINDOW. This is the real invariant #1:
  //     tiles stay inside the window if they could be shrunk to fit. Catches
  //     the embedding bug where the pane itself grows with the tiles (so the
  //     per-pane check passes but the window still scrolls/clips).
  const worstWindow = Math.max(0, ...r.tiles.map((t) => t.windowOverflow));
  checks.push({
    name: 'within-window',
    ok: worstWindow <= OVERFLOW_TOL,
    detail: `worst window overflow ${worstWindow.toFixed(1)}px`,
  });

  // 2. Aspect ratio preserved per tile. Only people tiles have a fixed shape;
  //    screen-share tiles letterbox (aspect-ratio:auto) so are excluded.
  //    Rectangle tiles that fill a portrait room (decideTileFill) give up
  //    16:9 by design; the 'rectangles fill a portrait room' case checks them.
  const filled = r.mode === 'grid' && (r.n === 1 || (r.shape === 'rect' && r.n === 2));
  const people = filled ? [] : r.tiles.filter((t) => t.role === 'person');
  const worstAspect = people.reduce((m, t) => {
    const rel = Math.abs(t.aspect - t.expectAspect) / t.expectAspect;
    return Math.max(m, rel);
  }, 0);
  checks.push({
    name: 'aspect-kept',
    ok: worstAspect <= ASPECT_TOL,
    detail: `worst people-aspect dev ${(worstAspect * 100).toFixed(0)}%`,
  });

  // 3. No scrollbar unless tiles are already at the min-size floor (i.e. they
  //    genuinely cannot shrink further to fit).
  const minTileW = Math.min(...r.tiles.map((t) => t.width));
  const atFloor = minTileW <= GRID_MIN_TILE_WIDTH + FLOOR_TOL;
  const scrollingPanes = r.panes.filter((p) => p.scrollbar).map((p) => p.role);
  checks.push({
    name: 'no-needless-scroll',
    ok: scrollingPanes.length === 0 || atFloor,
    detail: scrollingPanes.length
      ? `scroll in [${scrollingPanes.join(',')}], min tile ${minTileW.toFixed(0)}px (floor ${GRID_MIN_TILE_WIDTH})`
      : 'no scroll',
  });

  // 4. Tiles never rendered below the min-size floor.
  checks.push({
    name: 'above-floor',
    ok: minTileW >= GRID_MIN_TILE_WIDTH - FLOOR_TOL,
    detail: `min tile ${minTileW.toFixed(0)}px (floor ${GRID_MIN_TILE_WIDTH})`,
  });

  return checks;
}

interface Row {
  id: string;
  cols: number;
  rows: number;
  measured: string;
  checks: Check[];
}

const rows: Row[] = [];
const SHOTS = join(HERE, '__screenshots__');
const RESULTS = join(HERE, '__results__');

test('layout invariants across viewport / shape / count / mode', async ({
  page,
}) => {
  mkdirSync(SHOTS, { recursive: true });
  mkdirSync(RESULTS, { recursive: true });

  for (const s of scenarios()) {
    await page.setViewportSize({ width: s.vp.width, height: s.vp.height });
    const url = `/harness/layout-harness.html?mode=${s.mode}&shape=${s.shape}&n=${s.n}`;
    await page.goto(url);
    await page.waitForFunction(() => !!(window as any).harness);

    const report = await page.evaluate(() => {
      const h = (window as any).harness;
      h.relayout();
      return h.measure();
    });

    const checks = evaluate(report as HarnessReport);
    rows.push({
      id: id(s),
      cols: report.cols,
      rows: report.rows,
      measured: `${Math.round(report.measuredW)}x${Math.round(report.measuredH)}`,
      checks,
    });

    await page.screenshot({ path: join(SHOTS, `${id(s)}.png`) });
  }

  // ---- Emit the table (stdout + markdown) ----
  const invariantNames = rows[0].checks.map((c) => c.name);
  const header = ['scenario', 'grid', 'measured(WxH)', ...invariantNames];
  const lines: string[] = [];
  lines.push(`| ${header.join(' | ')} |`);
  lines.push(`| ${header.map(() => '---').join(' | ')} |`);
  let failures = 0;
  for (const r of rows) {
    const cells = [
      r.id,
      `${r.cols}x${r.rows}`,
      r.measured,
      ...r.checks.map((c) => {
        if (!c.ok) failures += 1;
        return c.ok ? 'pass' : `FAIL (${c.detail})`;
      }),
    ];
    lines.push(`| ${cells.join(' | ')} |`);
  }
  const md = lines.join('\n');
  // eslint-disable-next-line no-console
  console.log('\n' + md + '\n');
  writeFileSync(join(RESULTS, 'summary.md'), md + '\n');
  writeFileSync(
    join(RESULTS, 'summary.json'),
    JSON.stringify(rows, null, 2) + '\n'
  );

  // Surface every violation in the assertion message so one run tells the whole
  // story without re-reading screenshots.
  const violations = rows.flatMap((r) =>
    r.checks
      .filter((c) => !c.ok)
      .map((c) => `${r.id} (${r.cols}x${r.rows}) ${c.name}: ${c.detail}`)
  );
  expect(violations, `\n${violations.join('\n')}\n`).toEqual([]);
  void failures;
});

/**
 * Circle tiles stay 1:1 through WebRTC establishment.
 *
 * The room owner's long-standing "tile goes oval, then snaps back" flash:
 * the circle-mode override `.video-container:not(.square-view):not(.screen-share)
 * { overflow: visible }` (room-view.ts) makes the tile a non-scroll
 * container, so its `min-height: auto` becomes the content-based automatic
 * minimum that css-sizing-4 imposes on aspect-ratio boxes — and whenever
 * the in-flow content stack (the `<video>` at `height: 100%` plus a status
 * line) is taller than the ratio-derived height, the tile grows taller
 * than wide. Square view keeps `overflow: hidden` (a scroll container, no
 * content-based minimum) and never ovals — the differential.
 *
 * This case drives the real content stack of `_renderPeerTile` (see
 * `peerTileContent` in layout-harness.ts) through tile states whose
 * background and status line come from the real `describePeerTile`, and
 * asserts |width - height| <= 1px after each, at tile widths where the
 * status line alone is enough to tip the sum past the width.
 *
 * Negative control (re-run 2026-10-01 after the peer-tile merge): with
 * the `min-height: 0` rule removed, the case fails at exactly
 * `video-with-wait-line` and `video-with-act-line` at all three
 * viewports — the states where a visible <video> and a status line are
 * in flow together (peer-tile spec row 1k) — and nowhere else.
 */
const PEER_TILE_VIEWPORTS = [320, 400, 480];

test('circle tile stays 1:1 through WebRTC establishment (peer-tile content stack)', async ({
  page,
}) => {
  mkdirSync(RESULTS, { recursive: true });
  mkdirSync(SHOTS, { recursive: true });
  const lines: string[] = [];
  lines.push('| viewport | state | tile w x h | video shown | video w x h | in-flow | lines | ok |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  const violations: string[] = [];

  for (const vp of PEER_TILE_VIEWPORTS) {
    await page.setViewportSize({ width: vp, height: vp });
    await page.goto('/harness/layout-harness.html?mode=grid&shape=circle&n=2&content=peer');
    await page.waitForFunction(() => !!(window as any).harness?.peerTile);
    await page.evaluate(() => (window as any).harness.relayout());

    // The state list is the harness's own (PEER_STATES, exposed as
    // harness.peerTile.states), so a state added there is walked here
    // without a second copy to keep in step.
    const states: string[] = await page.evaluate(
      () => (window as any).harness.peerTile.states
    );
    for (const state of states) {
      const m = await page.evaluate(
        (s) => (window as any).harness.peerTile.setState(s),
        state
      );
      const dw = Math.abs(m.tile.width - m.tile.height);
      const ok = dw <= 1;
      await page.screenshot({
        path: join(SHOTS, `circle-tile_${vp}_${state}.png`),
      });
      lines.push(
        `| ${vp} | ${state} | ${m.tile.width.toFixed(1)} x ${m.tile.height.toFixed(1)} | ${m.video.shown} | ${m.video.width.toFixed(1)} x ${m.video.height.toFixed(1)} | ${m.inFlow.toFixed(1)} | ${m.lines.join(' / ')} | ${ok ? 'pass' : 'FAIL'} |`
      );
      if (!ok) {
        violations.push(
          `vp ${vp} state ${state}: tile ${m.tile.width.toFixed(1)} x ${m.tile.height.toFixed(1)} (|dw| ${dw.toFixed(1)}px, in-flow ${m.inFlow.toFixed(1)}px)`
        );
      }
    }
  }

  const md = lines.join('\n');
  // eslint-disable-next-line no-console
  console.log('\n' + md + '\n');
  writeFileSync(join(RESULTS, 'circle-tile-oval.md'), md + '\n');
  expect(violations, `\n${violations.join('\n')}\n`).toEqual([]);
});

/**
 * Field report 2026-12-11: with a share active, a double click on a
 * people tile maximized it and no later click reached it, so it could not
 * be made small again. Outside split mode `.screen-share-panel` is
 * `position: absolute; inset: 0; z-index: 2`; with a people tile
 * maximized every share inside it is `hidden`, and the empty panel still
 * covered the tile and took its clicks.
 *
 * Negative control: without the `pointer-events` rules on
 * `.videos-container:not(.split-mode) .screen-share-panel` this fails for
 * both shapes.
 */
test('a maximized people tile takes clicks while a share is active', async ({ page }) => {
  for (const shape of ['circle', 'rect']) {
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`/harness/layout-harness.html?mode=maximized-person&shape=${shape}&n=3`);
    await page.waitForFunction(() => !!(window as any).harness);
    const ok = await page.evaluate(() => (window as any).harness.maximizedTileTakesClicks());
    expect(ok, `shape=${shape}`).toBe(true);
  }
});

/**
 * Field report 2026-12-11: a maximized circle tile took the pane's width
 * as its diameter and ran off the bottom of a landscape window (a
 * 734 px circle in a 730 x 620 window), where the rectangle fits.
 *
 * Negative control: without the
 * `.video-container.maximized:not(.square-view):not(.screen-share)` rule
 * the landscape viewport fails here.
 */
test('a maximized circle tile fits the pane', async ({ page }) => {
  for (const vp of [
    { width: 730, height: 620 },
    { width: 500, height: 800 },
  ]) {
    await page.setViewportSize(vp);
    await page.goto('/harness/layout-harness.html?mode=maximized-person&shape=circle&n=2');
    await page.waitForFunction(() => !!(window as any).harness);
    const t = await page.evaluate(() => {
      const m = (window as any).harness.measure();
      return m.tiles.find((x: any) => x.role === 'person' && x.width > 0);
    });
    const label = `${vp.width}x${vp.height}`;
    expect(Math.abs(t.width - t.height), label).toBeLessThanOrEqual(1);
    expect(t.windowOverflow, label).toBeLessThanOrEqual(1);
    expect(t.left, label).toBeGreaterThanOrEqual(-1);
    expect(t.left + t.width, label).toBeLessThanOrEqual(vp.width + 1);
  }
});

/**
 * Review I2 (2026-12-12): the panel takes no pointer events outside split
 * mode, so a maximized share is clickable only through the
 * `.screen-share-panel > * { pointer-events: auto }` rule. Without it the
 * frame's header (minimize, hide, stop) is dead.
 */
test('a maximized share takes clicks', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto('/harness/layout-harness.html?mode=maximized-person&shape=circle&n=3');
  await page.waitForFunction(() => (window as any).harness);
  expect(await page.evaluate(() => (window as any).harness.maximizedShareTakesClicks())).toBe(true);
});

/**
 * Review I1 (2026-12-12): with every share hidden the chips row is the
 * panel's only child. Centred, it lay over the first people tile and took
 * its clicks. It sits at the panel's top.
 */
test('with every share hidden the chips row sits at the top of the room', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto('/harness/layout-harness.html?mode=maximized-person&shape=circle&n=3');
  await page.waitForFunction(() => (window as any).harness);
  const offset = await page.evaluate(() => (window as any).harness.chipsRowOffset());
  expect(offset).toBeLessThan(10);
});

/**
 * Field report 2026-12-11: hiding a share for yourself left its room
 * empty. `.screen-share-panel > *` gives every child of the panel an
 * equal part of its height, and the chips row was one such child.
 *
 * Negative control: without the `.screen-share-panel > .hidden-shares`
 * rule the chips row takes half the panel and this fails.
 */
test('a share hidden for me gives its room to the other shares', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto('/harness/layout-harness.html?mode=split&shape=circle&n=2&shares=2');
  await page.waitForFunction(() => !!(window as any).harness);
  const m = await page.evaluate(() => (window as any).harness.hideFirstShare());
  expect(m.chips).toBeLessThanOrEqual(60);
  expect(m.visible).toBeGreaterThanOrEqual(m.panel - m.chips - 20);
});

/**
 * Field report 2026-12-12: at some window widths the toolbar wrapped with
 * one or two buttons on a second row. Its sizes stepped down at fixed
 * window widths chosen for an older, smaller set of buttons. The buttons
 * now shrink to share the row, whatever their number.
 */
test('the toolbar stays on one row at every width, for any number of buttons', async ({ page }) => {
  const DEFAULT = 52;
  for (const width of [1200, 760, 640, 590, 470, 400, 330]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/harness/layout-harness.html?mode=grid&shape=circle&n=2');
    await page.waitForFunction(() => (window as any).harness);
    for (const n of [6, 10, 13]) {
      const t = await page.evaluate(k => (window as any).harness.toolbar(k), n);
      const at = `width=${width} n=${n}`;
      expect(t.rows, at).toBe(1);
      // Edges of the buttons, not of the panel (review M1). Declared
      // limit: a button does not go under 18px (24px with its margin),
      // so past that the row runs out of the window on both sides.
      if (width >= n * 24 + 40) {
        expect(t.left, at).toBeGreaterThanOrEqual(0);
        expect(t.right, at).toBeLessThanOrEqual(width);
      }
      expect(Math.abs(t.w - t.h), at).toBeLessThan(0.6);
      expect(t.w, at).toBeLessThanOrEqual(DEFAULT + 0.1);
      expect(t.w, at).toBeGreaterThanOrEqual(18);
      expect(t.iconW, at).toBeLessThan(t.w);
      expect(t.iconW, at).toBeGreaterThan(t.w * 0.5);
      // Room for all at the default size: nothing shrinks.
      if (width >= n * (DEFAULT + 6) + 44) expect(t.w, at).toBeCloseTo(DEFAULT, 0);
    }
  }
});

/**
 * Android test build, 2026-12-15: on a phone the shrunk buttons were about
 * 26px and a tap on a button opened its chevron menu. The phone row
 * (.toggles-panel.phone) is five buttons, or six with the Hearth, on one
 * row with no chevron: 54px where the screen has room, never under 44px
 * (iOS test build, 2026-12-16: the five had room to spare).
 */
test('on a phone the toolbar is one row of five or six large buttons with no chevron', async ({ page }) => {
  for (const width of [360, 375, 393, 430]) {
    for (const n of [5, 6]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/harness/layout-harness.html?mode=grid&shape=circle&n=2');
      await page.waitForFunction(() => (window as any).harness);
      const t = await page.evaluate((n) => (window as any).harness.toolbar(n, true), n);
      const at = `width=${width} n=${n}`;
      expect(t.rows, at).toBe(1);
      expect(t.w, at).toBeGreaterThanOrEqual(44);
      expect(t.w, at).toBeLessThanOrEqual(54.5);
      expect(Math.abs(t.w - t.h), at).toBeLessThan(0.5);
      if (n === 5 || width >= 393) expect(t.w, at).toBeCloseTo(54, 0);
      expect(t.left, at).toBeGreaterThanOrEqual(0);
      expect(t.right, at).toBeLessThanOrEqual(width);
      expect(t.panelH, at).toBeLessThanOrEqual(70);
      expect(t.subShown, at).toBe(0);
    }
  }
});

/**
 * Field report 2026-12-12: in split mode with circle tiles, a tall narrow
 * window (people panel under the share: wide and short) left most of the
 * panel empty. The per-count rules sized each circle as if the tiles
 * always stacked in one column or sat two to a row.
 *
 * The bar: each circle is at least 85% of the largest circle that any
 * rows-by-columns arrangement of n tiles allows in the panel, every tile
 * is inside the panel, and every tile is round.
 */
test('people-panel circles use the panel in either direction', async ({ page }) => {
  const VPS = [
    { width: 720, height: 1000 },
    { width: 460, height: 1040 },
    { width: 1400, height: 700 },
    { width: 1000, height: 700 },
  ];
  for (const vp of VPS) {
    await page.setViewportSize(vp);
    for (const n of [2, 3, 4, 5, 6, 8, 10]) {
      await page.goto(`/harness/layout-harness.html?mode=split&shape=circle&n=${n}&shares=1`);
      await page.waitForFunction(() => !!(window as any).harness);
      const r = await page.evaluate(() => (window as any).harness.peoplePanel());
      const m = {
        W: r.panel.w, H: r.panel.h, tiles: r.tiles,
        pl: r.panel.l, pr: r.panel.r, pt: r.panel.t, pb: r.panel.b,
      };
      const at = `vp=${vp.width}x${vp.height} n=${n} panel=${Math.round(m.W)}x${Math.round(m.H)}`;
      expect(m.tiles.length, at).toBe(n);
      let best = 0;
      for (let c = 1; c <= n; c += 1) {
        best = Math.max(best, Math.min(m.W / c, m.H / Math.ceil(n / c)));
      }
      for (const t of m.tiles) {
        expect(Math.abs(t.w - t.h), at).toBeLessThan(1);
        expect(t.w, at).toBeGreaterThanOrEqual(best * 0.85 - 10);
        expect(t.l, at).toBeGreaterThanOrEqual(m.pl - 0.5);
        expect(t.r, at).toBeLessThanOrEqual(m.pr + 0.5);
        expect(t.t, at).toBeGreaterThanOrEqual(m.pt - 0.5);
        expect(t.b, at).toBeLessThanOrEqual(m.pb + 0.5);
      }
    }
  }
});

/**
 * Field report 2026-12-17: rectangle tiles in the people panel took the
 * panel's width and a capped height, so a wide, short panel showed two
 * long strips stacked and the video was cropped. A rectangle keeps 16:9
 * and takes the largest arrangement, as a circle does above.
 */
test('people-panel rectangles keep 16:9 and use the panel in either direction', async ({ page }) => {
  const VPS = [
    { width: 720, height: 1000 },
    { width: 460, height: 1040 },
    { width: 1400, height: 700 },
    { width: 1000, height: 700 },
  ];
  for (const vp of VPS) {
    await page.setViewportSize(vp);
    for (const split of [50, 15]) {
      for (const n of [1, 2, 3, 4, 5, 6, 8, 10]) {
        await page.goto(`/harness/layout-harness.html?mode=split&shape=rect&n=${n}&shares=1&split=${split}`);
        await page.waitForFunction(() => !!(window as any).harness);
        const r = await page.evaluate(() => (window as any).harness.peoplePanel());
        const m = {
          W: r.panel.w, H: r.panel.h, tiles: r.tiles,
          pl: r.panel.l, pr: r.panel.r, pt: r.panel.t, pb: r.panel.b,
        };
        const at = `vp=${vp.width}x${vp.height} split=${split} n=${n} panel=${Math.round(m.W)}x${Math.round(m.H)}`;
        expect(m.tiles.length, at).toBe(n);
        // A class that covers two counts sizes for the larger (sextett:
        // 5 and 6), as the circles do.
        const sized = n === 5 ? 6 : n === 7 ? 8 : n > 8 ? 12 : n;
        let best = 0;
        for (let c = 1; c <= sized; c += 1) {
          best = Math.max(best, Math.min(m.W / c, (m.H / Math.ceil(sized / c)) * 16 / 9));
        }
        for (const t of m.tiles) {
          // Inside the 2px border, which aspect-ratio does not include.
          expect(Math.abs((t.w - 4) / (t.h - 4) - 16 / 9), at).toBeLessThan(0.03);
          expect(t.w, at).toBeGreaterThanOrEqual(best * 0.85 - 10);
          expect(t.l, at).toBeGreaterThanOrEqual(m.pl - 0.5);
          expect(t.r, at).toBeLessThanOrEqual(m.pr + 0.5);
          expect(t.t, at).toBeGreaterThanOrEqual(m.pt - 0.5);
          expect(t.b, at).toBeLessThanOrEqual(m.pb + 0.5);
        }
      }
    }
  }
});

/**
 * Field report 2026-12-12: on a narrow tile the icons, avatar and name were
 * full size and ran over the picture, and under 200px all of it vanished
 * (a 190px circle under a share showed no name and no icons). The chrome
 * now drops the name first, then shrinks, and goes only on a very small
 * tile. One rule set for both tile shapes and every panel.
 */
test('tile chrome drops the name, then shrinks, then goes', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto('/harness/layout-harness.html?mode=grid&shape=circle&n=2');
  await page.waitForFunction(() => !!(window as any).harness);
  for (const kind of ['circle', 'square'] as const) {
    const at = async (w: number) =>
      page.evaluate(([w2, k]) => (window as any).harness.tileMeta(w2, k), [w, kind] as const);
    const wide = await at(400);
    expect(wide, kind).toMatchObject({ shown: true, nameShown: true });
    expect(wide.scale, kind).toBeCloseTo(1, 2);
    const mid = await at(240);
    expect(mid, kind).toMatchObject({ shown: true, nameShown: false });
    expect(mid.scale, kind).toBeLessThan(0.85);
    const small = await at(190);
    expect(small, kind).toMatchObject({ shown: true, nameShown: false });
    expect(small.scale, kind).toBeLessThan(mid.scale);
    expect(small.scale, kind).toBeGreaterThan(0.5);
    // The shrunk chrome keeps its anchor: 10px from the bottom, centred
    // in a circle, 10px from the right in a rectangle.
    for (const m of [mid, small]) {
      expect(m.bottomGap, kind).toBeCloseTo(12, 0);
      if (kind === 'circle') expect(Math.abs(m.centerOff), kind).toBeLessThan(1);
      else expect(m.rightGap, kind).toBeCloseTo(12, 0);
    }
    // A menu opened from the shrunk chrome is not shrunk (review I1).
    for (const m of [wide, mid, small]) expect(m.menuH, kind).toBeCloseTo(80, 0);
    expect((await at(90)).shown, kind).toBe(false);
  }
});

/**
 * Split mode's panel button (review I2). Portrait: the button in the
 * people panel shows, below the share. Landscape: the room-level one
 * shows and takes the click even with the people panel dragged to its
 * narrowest, where a button inside the panel was clipped away.
 */
test('the panel button shows once and takes clicks in both split directions', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1000 });
  await page.goto('/harness/layout-harness.html?mode=split&shape=circle&n=2&shares=1');
  await page.waitForFunction(() => !!(window as any).harness);
  let b = await page.evaluate(() => (window as any).harness.panelButtons());
  expect(b.panel).toMatchObject({ shown: true, hit: true });
  expect(b.room.shown).toBe(false);
  expect(b.panel.top).toBeGreaterThanOrEqual(b.shareBottom);

  await page.setViewportSize({ width: 1000, height: 700 });
  for (const split of [50, 95]) {
    await page.goto(`/harness/layout-harness.html?mode=split&shape=circle&n=2&shares=1&split=${split}`);
    await page.waitForFunction(() => !!(window as any).harness);
    b = await page.evaluate(() => (window as any).harness.panelButtons());
    expect(b.room, `split=${split}`).toMatchObject({ shown: true, hit: true });
    expect(b.panel.shown, `split=${split}`).toBe(false);
    expect(b.room.right, `split=${split}`).toBeLessThanOrEqual(1000);
  }
});

test('tiles fill the room: one tile in either view, two rectangles stacked or side by side (2026-12-17)', async ({ page }) => {
  const cases = [
    { vp: { width: 390, height: 844 }, shape: 'rect', n: 1, cols: 1, rows: 1 },
    { vp: { width: 435, height: 870 }, shape: 'rect', n: 2, cols: 1, rows: 2 },
    { vp: { width: 1200, height: 700 }, shape: 'rect', n: 1, cols: 1, rows: 1 },
    { vp: { width: 1200, height: 700 }, shape: 'rect', n: 2, cols: 2, rows: 1 },
    { vp: { width: 390, height: 844 }, shape: 'circle', n: 1, cols: 1, rows: 1 },
    { vp: { width: 1200, height: 700 }, shape: 'circle', n: 1, cols: 1, rows: 1 },
  ];
  for (const c of cases) {
    await page.setViewportSize(c.vp);
    await page.goto(`/harness/layout-harness.html?mode=grid&shape=${c.shape}&n=${c.n}`);
    await page.waitForFunction(() => !!(window as any).harness);
    const r = await page.evaluate(() => {
      const h = (window as any).harness;
      h.relayout();
      return h.measure();
    });
    const at = `vp=${c.vp.width}x${c.vp.height} ${c.shape} n=${c.n} measured=${Math.round(r.measuredW)}x${Math.round(r.measuredH)}`;
    expect(r.tiles.length, at).toBe(c.n);
    for (const t of r.tiles) {
      expect(t.width, at).toBeGreaterThan(r.measuredW / c.cols - 40);
      expect(t.height, at).toBeGreaterThan(r.measuredH / c.rows - 40);
      expect(t.overflow, at).toBeLessThanOrEqual(1);
      expect(t.windowOverflow, at).toBeLessThanOrEqual(1);
    }
  }
  // Two circles keep their shape.
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto(`/harness/layout-harness.html?mode=grid&shape=circle&n=2`);
  await page.waitForFunction(() => !!(window as any).harness);
  const pair = await page.evaluate(() => {
    const h = (window as any).harness;
    h.relayout();
    return h.measure();
  });
  for (const t of pair.tiles) expect(Math.abs(t.aspect - 1)).toBeLessThan(0.05);
});

test('the people grid has equal left and right margins (2026-12-17: the right was 15px wider)', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 480 });
  for (const [shape, n] of [['rect', 2], ['circle', 1], ['circle', 3], ['rect', 4], ['circle', 12]] as const) {
    await page.goto(`/harness/layout-harness.html?mode=grid&shape=${shape}&n=${n}`);
    await page.waitForFunction(() => !!(window as any).harness);
    const m = await page.evaluate(() => {
      (window as any).harness.relayout();
      const find = (root: ParentNode): Element | null => {
        const el = root.querySelector('.videos-container');
        if (el) return el;
        for (const e of root.querySelectorAll('*')) {
          if (e.shadowRoot) { const f = find(e.shadowRoot); if (f) return f; }
        }
        return null;
      };
      const c = find(document)!;
      const cr = c.getBoundingClientRect();
      const tiles = [...c.querySelectorAll('.video-container')].map((t) => t.getBoundingClientRect());
      return {
        left: Math.min(...tiles.map((t) => t.left)) - cr.left,
        right: cr.right - Math.max(...tiles.map((t) => t.right)),
      };
    });
    expect(Math.abs(m.left - m.right), `${shape} n=${n} left=${m.left} right=${m.right}`).toBeLessThan(1);
  }
});
