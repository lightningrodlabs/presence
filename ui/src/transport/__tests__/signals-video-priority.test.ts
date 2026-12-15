import { describe, expect, it } from 'vitest';
import { decideSignalsVideoPriority } from '../signals-video-priority';

describe('decideSignalsVideoPriority', () => {
  it.each([
    [true, { cameraCeiling: { fps: 1, side: 128 }, reason: 'screen-first' }],
    [false, { cameraCeiling: null, reason: 'camera-free' }],
  ])('screenCapturing %s', (screenCapturing, expected) => {
    expect(decideSignalsVideoPriority({ screenCapturing })).toEqual(expected);
  });
});
