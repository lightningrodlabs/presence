import { describe, expect, it } from 'vitest';
import {
  placeSidePanel,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  SIDE_PANEL_ROOM_MIN_WIDTH,
  type SidePanelPlacement,
} from '../room/layout';

const docked = (width: number): SidePanelPlacement => ({ mode: 'docked', width, reason: 'fits-beside-room' });
const overlay = (width: number): SidePanelPlacement => ({ mode: 'overlay', width, reason: 'window-too-narrow' });
const EDGE = SIDE_PANEL_MIN_WIDTH + SIDE_PANEL_ROOM_MIN_WIDTH;

describe('placeSidePanel', () => {
  const rows: Array<{ name: string; wanted: number; window: number; expected: SidePanelPlacement }> = [
    { name: 'a width that fits is kept', wanted: 400, window: 1400, expected: docked(400) },
    { name: 'a fraction is rounded', wanted: 400.6, window: 1400, expected: docked(401) },
    { name: 'never under the minimum', wanted: 50, window: 1400, expected: docked(SIDE_PANEL_MIN_WIDTH) },
    {
      name: 'never so wide that the room has less than its minimum',
      wanted: 1300,
      window: 1400,
      expected: docked(1400 - SIDE_PANEL_ROOM_MIN_WIDTH),
    },
    { name: 'not a number: the default', wanted: NaN, window: 1400, expected: docked(SIDE_PANEL_DEFAULT_WIDTH) },
    { name: 'the narrowest window that docks', wanted: 400, window: EDGE, expected: docked(SIDE_PANEL_MIN_WIDTH) },
    { name: 'one px narrower: over the room', wanted: 400, window: EDGE - 1, expected: overlay(400) },
    { name: 'over the room, no wider than the window', wanted: 400, window: 360, expected: overlay(360) },
    { name: 'over the room, a small wanted width keeps the minimum', wanted: 50, window: 500, expected: overlay(SIDE_PANEL_MIN_WIDTH) },
    { name: 'a window narrower than the minimum', wanted: 400, window: 200, expected: overlay(200) },
    { name: 'no window width', wanted: 400, window: NaN, expected: overlay(0) },
  ];
  for (const row of rows) {
    it(row.name, () => {
      expect(placeSidePanel(row.wanted, row.window)).toEqual(row.expected);
    });
  }

  it('a docked panel always leaves the toolbar its floor: 14 buttons at 24px plus 20px', () => {
    for (let w = EDGE; w < 2000; w += 37) {
      for (const wanted of [0, 280, 400, 900, 5000]) {
        const p = placeSidePanel(wanted, w);
        expect(p.mode).toBe('docked');
        expect(w - p.width).toBeGreaterThanOrEqual(14 * 24 + 20);
      }
    }
  });
});
