import { describe, it, expect } from 'vitest';
import {
  selectionToArea,
  cropRectForFrame,
  MIN_SHARE_AREA_PX,
} from '../screen-share-crop';

describe('selectionToArea', () => {
  const box = { left: 100, top: 50, width: 800, height: 450 };
  it('maps a drag inside the box', () => {
    expect(selectionToArea(box, 300, 140, 700, 365)).toEqual({
      x: 0.25, y: 0.2, width: 0.5, height: 0.5,
    });
  });
  it('reverse drag', () => {
    expect(selectionToArea(box, 700, 365, 300, 140)).toEqual({
      x: 0.25, y: 0.2, width: 0.5, height: 0.5,
    });
  });
  it('clamps a drag past the video edge', () => {
    expect(selectionToArea(box, 0, 0, 500, 275)).toEqual({
      x: 0, y: 0, width: 0.5, height: 0.5,
    });
  });
  it('rejects a click', () => {
    expect(selectionToArea(box, 300, 140, 303, 142)).toBeNull();
  });
});

describe('cropRectForFrame', () => {
  it('null area passes through', () => {
    expect(cropRectForFrame(null, { x: 0, y: 0, width: 100, height: 100 })).toBeNull();
  });
  it('aligns to even pixels', () => {
    const r = cropRectForFrame(
      { x: 0.25, y: 0.2, width: 0.5, height: 0.5 },
      { x: 0, y: 0, width: 1921, height: 1081 },
    )!;
    for (const v of [r.x, r.y, r.width, r.height]) expect(v % 2).toBe(0);
    expect(r.x + r.width).toBeLessThanOrEqual(1921);
    expect(r.y + r.height).toBeLessThanOrEqual(1081);
  });
  it("offsets by the frame's visible origin", () => {
    expect(
      cropRectForFrame(
        { x: 0, y: 0, width: 0.5, height: 0.5 },
        { x: 8, y: 4, width: 1000, height: 500 },
      ),
    ).toEqual({ x: 8, y: 4, width: 500, height: 250 });
  });
  it('clamps to a smaller frame', () => {
    const r = cropRectForFrame(
      { x: 0.9, y: 0.9, width: 0.1, height: 0.1 },
      { x: 0, y: 0, width: 200, height: 100 },
    )!;
    expect(r.width).toBeGreaterThanOrEqual(MIN_SHARE_AREA_PX);
    expect(r.height).toBeGreaterThanOrEqual(MIN_SHARE_AREA_PX);
    expect(r.x + r.width).toBeLessThanOrEqual(200);
    expect(r.y + r.height).toBeLessThanOrEqual(100);
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
  });
  it('whole frame below the minimum', () => {
    expect(
      cropRectForFrame(
        { x: 0, y: 0, width: 0.5, height: 0.5 },
        { x: 0, y: 0, width: 20, height: 20 },
      ),
    ).toBeNull();
  });
});
