import { describe, expect, it } from 'vitest';
import {
  clampSidePanelWidth,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  SIDE_PANEL_ROOM_MIN_WIDTH,
} from '../room/layout';

describe('clampSidePanelWidth', () => {
  const rows: Array<{ name: string; wanted: number; window: number; expected: number }> = [
    { name: 'a width that fits is kept', wanted: 400, window: 1400, expected: 400 },
    { name: 'a fraction is rounded', wanted: 400.6, window: 1400, expected: 401 },
    { name: 'never under the minimum', wanted: 50, window: 1400, expected: SIDE_PANEL_MIN_WIDTH },
    {
      name: 'never so wide that the room has less than its minimum',
      wanted: 1300,
      window: 1400,
      expected: 1400 - SIDE_PANEL_ROOM_MIN_WIDTH,
    },
    {
      name: 'a window too narrow for both: the panel keeps its minimum',
      wanted: 400,
      window: 500,
      expected: SIDE_PANEL_MIN_WIDTH,
    },
    { name: 'not a number: the default', wanted: NaN, window: 1400, expected: SIDE_PANEL_DEFAULT_WIDTH },
  ];
  for (const row of rows) {
    it(row.name, () => {
      expect(clampSidePanelWidth(row.wanted, row.window)).toBe(row.expected);
    });
  }
});
