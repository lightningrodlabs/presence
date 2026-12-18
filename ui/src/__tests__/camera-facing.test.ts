import { describe, it, expect } from 'vitest';
import { nextCameraFacing, selfViewMirrored, showCameraFlip } from '../camera-facing';

describe('nextCameraFacing', () => {
  it.each([
    ['front goes to back', 'user', 'environment'],
    ['back goes to front', 'environment', 'user'],
    ['unknown counts as front', undefined, 'environment'],
    ['a side camera goes to front', 'left', 'user'],
  ] as const)('%s', (_n, current, expected) => {
    expect(nextCameraFacing(current)).toBe(expected);
  });
});

describe('selfViewMirrored', () => {
  it.each([
    ['front: mirrored', 'user', true],
    ['back: not mirrored', 'environment', false],
    ['unknown (a laptop camera): mirrored', undefined, true],
  ] as const)('%s', (_n, facing, expected) => {
    expect(selfViewMirrored(facing)).toBe(expected);
  });
});

describe('showCameraFlip', () => {
  it.each([
    ['phone, camera on, two cameras: shown', { phone: true, cameraOn: true, videoInputCount: 2 }, true],
    ['not a phone: hidden', { phone: false, cameraOn: true, videoInputCount: 2 }, false],
    ['camera off: hidden', { phone: true, cameraOn: false, videoInputCount: 2 }, false],
    ['one camera: hidden', { phone: true, cameraOn: true, videoInputCount: 1 }, false],
  ] as const)('%s', (_n, input, expected) => {
    expect(showCameraFlip(input)).toBe(expected);
  });
});
