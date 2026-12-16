import { describe, expect, it } from 'vitest';
import { clampPanelPosition, DRAG_START_DISTANCE, dragPosition, isDragStarted, PANEL_EDGE_MARGIN } from '../room/floating-panel';

describe('dragPosition', () => {
  it('moves the panel by how far the pointer moved', () => {
    expect(dragPosition({ x: 10, y: 54 }, { x: 100, y: 100 }, { x: 130, y: 80 })).toEqual({ x: 40, y: 34 });
  });
});

describe('clampPanelPosition', () => {
  const size = { w: 300, h: 200 };
  const viewport = { w: 800, h: 600 };

  it('leaves a position inside the viewport alone', () => {
    expect(clampPanelPosition({ x: 100, y: 100 }, size, viewport)).toEqual({ x: 100, y: 100 });
  });

  it('keeps the panel inside the viewport, PANEL_EDGE_MARGIN from each edge', () => {
    expect(clampPanelPosition({ x: -50, y: -50 }, size, viewport)).toEqual({ x: PANEL_EDGE_MARGIN, y: PANEL_EDGE_MARGIN });
    expect(clampPanelPosition({ x: 900, y: 900 }, size, viewport)).toEqual({
      x: viewport.w - size.w - PANEL_EDGE_MARGIN,
      y: viewport.h - size.h - PANEL_EDGE_MARGIN,
    });
  });

  it('a panel larger than the viewport keeps its top-left corner on screen', () => {
    expect(clampPanelPosition({ x: 50, y: 50 }, { w: 1000, h: 1000 }, viewport)).toEqual({
      x: PANEL_EDGE_MARGIN,
      y: PANEL_EDGE_MARGIN,
    });
  });
});

describe('isDragStarted (the self-view thumbnail: a short press stays a click)', () => {
  it('is false under DRAG_START_DISTANCE and true at it', () => {
    expect(isDragStarted({ x: 0, y: 0 }, { x: DRAG_START_DISTANCE - 1, y: 0 })).toBe(false);
    expect(isDragStarted({ x: 0, y: 0 }, { x: 0, y: DRAG_START_DISTANCE })).toBe(true);
  });
});
