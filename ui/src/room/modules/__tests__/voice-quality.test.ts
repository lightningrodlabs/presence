import { describe, expect, test } from 'vitest';
import {
  countGaps,
  isAudibleGap,
  recordGap,
  VOICE_GAP_MIN_MS,
  VOICE_GAP_WINDOW_MS,
} from '../voice-quality';

describe('isAudibleGap', () => {
  test('a playout reset shorter than VOICE_GAP_MIN_MS is not a gap (the 7 ms resets of a good link)', () => {
    expect(isAudibleGap({ kind: 'behind', ms: VOICE_GAP_MIN_MS - 1 })).toBe(false);
    expect(isAudibleGap({ kind: 'behind', ms: VOICE_GAP_MIN_MS })).toBe(true);
  });

  test('dropped audio is always a gap', () => {
    expect(isAudibleGap({ kind: 'overcap-drop', ms: 1 })).toBe(true);
    expect(isAudibleGap({ kind: 'late-skip', ms: 0 })).toBe(true);
  });
});

describe('the gap count', () => {
  test('counts gaps within VOICE_GAP_WINDOW_MS of now', () => {
    let g = recordGap([], 0);
    g = recordGap(g, 30_000);
    expect(countGaps(g, VOICE_GAP_WINDOW_MS)).toBe(1);
    expect(countGaps(g, VOICE_GAP_WINDOW_MS - 1)).toBe(2);
  });

  test('recording prunes gaps that left the window', () => {
    const g = recordGap(recordGap([], 0), VOICE_GAP_WINDOW_MS + 1);
    expect(g).toEqual([VOICE_GAP_WINDOW_MS + 1]);
  });
});
