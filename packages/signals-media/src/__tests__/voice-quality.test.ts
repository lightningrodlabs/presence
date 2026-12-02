// Copied from presence ui/src/room/modules/__tests__/voice-quality.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
import { describe, expect, test } from 'vitest';
import {
  silenceInsertedMs,
  countGaps,
  isAudibleGap,
  recordGap,
  VOICE_GAP_MIN_MS,
  VOICE_GAP_WINDOW_MS,
  latenessPercentiles,
} from '../voice-quality.js';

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

describe('silenceInsertedMs', () => {
  const base = { prevHeadSec: 0.12, atSec: 1.08, frameMs: 20 };

  test('with the sender on schedule, the whole gap in playout is silence inserted', () => {
    expect(silenceInsertedMs({ ...base, prevWtsMs: 1020, wtsMs: 1040 })).toBe(960);
  });

  test('the sender\'s own pause is taken out', () => {
    expect(silenceInsertedMs({ ...base, prevWtsMs: 1020, wtsMs: 1040 + 900 })).toBe(60);
  });

  test('a pause longer than the playout gap leaves nothing', () => {
    expect(silenceInsertedMs({ ...base, prevWtsMs: 1020, wtsMs: 1040 + 5000 })).toBe(0);
  });

  test('without the sender\'s stamps the cause is unknown and nothing is counted', () => {
    expect(silenceInsertedMs({ ...base, prevWtsMs: null, wtsMs: 1040 })).toBe(0);
    expect(silenceInsertedMs({ ...base, prevWtsMs: 1020, wtsMs: undefined })).toBe(0);
  });
});

describe('latenessPercentiles', () => {
  test('nothing arrived: no figure', () => {
    expect(latenessPercentiles([])).toBeNull();
  });

  test('the median, the 90th and the 99th of the window, rounded', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    expect(latenessPercentiles(values)).toEqual({ p50: 50, p90: 90, p99: 99 });
  });

  test('one rare spike moves the 99th and not the 90th', () => {
    const values = [...Array.from({ length: 99 }, () => 20), 600];
    expect(latenessPercentiles(values)).toEqual({ p50: 20, p90: 20, p99: 20 });
    expect(latenessPercentiles([...values, 600, 600])).toMatchObject({ p90: 20, p99: 600 });
  });

  test('order of arrival does not matter', () => {
    expect(latenessPercentiles([300, 10, 20])).toEqual({ p50: 20, p90: 300, p99: 300 });
  });
});
