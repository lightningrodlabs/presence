import { describe, it, expect, vi } from 'vitest';
import {
  screenSelectionFor,
  cropRectForFrame,
  MIN_SHARE_AREA_PX,
} from '../screen-share-crop';

describe('screenSelectionFor', () => {
  const selection = { sourceId: 'screen:1', area: { x: 0, y: 0, width: 0.5, height: 0.5 } };
  const host = (withArea: boolean) => ({
    userSelectScreen: vi.fn(async () => 'window:2'),
    ...(withArea ? { userSelectScreenArea: vi.fn(async () => selection) } : {}),
  });

  it('uses the area picker when the host has it and this browser can crop', async () => {
    const h = host(true);
    await expect(screenSelectionFor(h, true)()).resolves.toBe(selection);
    expect(h.userSelectScreen).not.toHaveBeenCalled();
  });
  it('uses the plain picker, whole source, when this browser cannot crop', async () => {
    const h = host(true);
    await expect(screenSelectionFor(h, false)()).resolves.toEqual({ sourceId: 'window:2', area: null });
    expect(h.userSelectScreenArea).not.toHaveBeenCalled();
  });
  it('uses the plain picker on a host without the area picker', async () => {
    await expect(screenSelectionFor(host(false), true)()).resolves.toEqual({
      sourceId: 'window:2',
      area: null,
    });
  });
  it('passes a cancel through as a rejection', async () => {
    const h = { userSelectScreen: async () => 'x', userSelectScreenArea: async () => { throw 'Selection canceled by user.'; } };
    await expect(screenSelectionFor(h, true)()).rejects.toBe('Selection canceled by user.');
  });
});

describe('cropRectForFrame', () => {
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
