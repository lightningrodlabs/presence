/**
 * Tiles that fill the room (field reports 2026-12-17: on a tall, narrow
 * window two 16:9 tiles left half the height empty, a lone peer with the own
 * thumbnail sat small in the middle, and a lone circle did not fill).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { decideTileFill, toolbarReserve, TOOLBAR_GUTTER } from '../room/layout';

describe('decideTileFill', () => {
  const portrait = { roomWidth: 390, roomHeight: 700 };
  const landscape = { roomWidth: 1200, roomHeight: 700 };
  const peerOnly = { selfInGrid: false };
  it.each([
    ['a lone peer, rectangles, portrait', { circle: false, tileCount: 1, ...peerOnly, ...portrait }, { fill: true, cols: 1, rows: 1, reason: 'one-tile' }],
    ['a lone peer, rectangles, landscape', { circle: false, tileCount: 1, ...peerOnly, ...landscape }, { fill: true, cols: 1, rows: 1, reason: 'one-tile' }],
    ['a lone peer, circles (own tile hidden or a thumbnail)', { circle: true, tileCount: 1, ...peerOnly, ...landscape }, { fill: true, cols: 1, rows: 1, reason: 'one-tile' }],
    ['alone in the room, circles: the own circle stays', { circle: true, tileCount: 1, selfInGrid: true, ...portrait }, { fill: false, reason: 'circle-self-alone' }],
    ['alone in the room, rectangles', { circle: false, tileCount: 1, selfInGrid: true, ...portrait }, { fill: true, cols: 1, rows: 1, reason: 'one-tile' }],
    ['two rectangles, portrait: stacked', { circle: false, tileCount: 2, selfInGrid: true, ...portrait }, { fill: true, cols: 1, rows: 2, reason: 'two-rectangles' }],
    ['two rectangles, landscape: side by side', { circle: false, tileCount: 2, selfInGrid: true, ...landscape }, { fill: true, cols: 2, rows: 1, reason: 'two-rectangles' }],
    ['two rectangles, a square room: side by side', { circle: false, tileCount: 2, ...peerOnly, roomWidth: 500, roomHeight: 500 }, { fill: true, cols: 2, rows: 1, reason: 'two-rectangles' }],
    ['two circles keep their shape', { circle: true, tileCount: 2, ...peerOnly, ...portrait }, { fill: false, reason: 'circle-pair' }],
    ['three rectangles', { circle: false, tileCount: 3, ...peerOnly, ...portrait }, { fill: false, reason: 'count' }],
    ['no tile', { circle: false, tileCount: 0, ...peerOnly, ...portrait }, { fill: false, reason: 'count' }],
  ] as const)('%s', (_name, input, want) => {
    expect(decideTileFill(input)).toEqual(want);
  });
});

describe('the fill-tiles CSS (room-view.ts)', () => {
  const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
  it('drops 16:9 and gives each tile the width and 1/n of the height', () => {
    const i = src.indexOf('.videos-container.auto-grid.fill-tiles\n        .video-container.square-view');
    expect(i).toBeGreaterThan(-1);
    const rule = src.slice(i, src.indexOf('}', i));
    expect(rule).toContain('aspect-ratio: auto');
    expect(rule).toContain('width: calc(100cqw / var(--cols, 1) - 14px)');
    expect(rule).toContain('height: calc(100cqh / var(--rows, 1) - 14px)');
    expect(rule).toContain(':not(.self-thumbnail)');
  });
  it('_updateGrid writes _fillTiles from decideTileFill', () => {
    expect(src).toMatch(/const fill = decideTileFill\(\{\s*circle: this\._circleView,\s*tileCount: n,\s*selfInGrid: this\._selfPlacement\(\) === 'grid',/);
  });
  it('a filled grid tile is drawn as a rectangle, and the own thumbnail keeps the view', () => {
    // The compact frame never fills, so it ignores a fill left from the
    // full view (post-run review M4, pinned in room-view-compact.test.ts).
    expect(src).toMatch(/return this\._circleView && !\(inGrid && this\._fillTiles && !this\.compact\);/);
    expect(src).not.toMatch(/\$\{this\._circleView \? '' : ' square-view'\}/);
    expect(src).toContain("this._tileIsCircle(selfPlacement !== 'thumbnail') ? '' : ' square-view'");
  });
});

describe('toolbarReserve (field report 2026-12-17: a gap above the toolbar that grew as its buttons shrank)', () => {
  it.each([
    ['a 52px-button toolbar', 870, 870 - 76, 76 + TOOLBAR_GUTTER],
    ['a shrunk toolbar', 870, 870 - 58, 58 + TOOLBAR_GUTTER],
    ['a fractional top rounds up', 800, 739.4, 61 + TOOLBAR_GUTTER],
    ['no toolbar', 870, undefined, undefined],
    ['a toolbar below the viewport', 870, 900, undefined],
    ['a top above the viewport', 870, -10, undefined],
  ] as const)('%s', (_name, vh, top, want) => {
    expect(toolbarReserve(vh, top)).toBe(want);
  });

  it('room-view pads the grid, the split and a maximized share by it', () => {
    const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
    // Plus the video-off strip's height while it shows (spec 2026-12-19,
    // section 4): the grid, the split, a maximized share, and a maximized
    // people tile with the strip.
    expect(
      src.match(
        /padding-bottom: calc\(var\(--toolbar-reserve, 90px\) \+ var\(--video-off-strip-reserve, 0px\)\)/g,
      )?.length,
    ).toBe(4);
    expect(src).not.toMatch(/padding-bottom: var\(--toolbar-reserve, 90px\)/);
    expect(src).not.toMatch(/padding-bottom: 90px/);
  });
});

describe('the self thumbnail sits above the split line (field report 2026-12-17)', () => {
  it('its z-index is above .resize-handle', () => {
    const css = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8').replace(/\s+/g, ' ');
    const z = (sel: string) => {
      const m = css.match(new RegExp(`${sel.replace(/[.]/g, '\\.')} \\{[^}]*?z-index: (\\d+)`));
      return m ? Number(m[1]) : NaN;
    };
    expect(z('.video-container.self-thumbnail')).toBeGreaterThan(z('.resize-handle'));
  });
});
