import { describe, it, expect, vi } from 'vitest';
import { screenSelectionFor } from '../moss-host';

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
