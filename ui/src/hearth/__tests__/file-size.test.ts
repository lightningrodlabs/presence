// Copied from Moss `src/renderer/src/groups/elements/file-size.test.ts` at
// 3ae5522c. Changed: the function is `formatFileSize`.
import { describe, expect, it } from 'vitest';
import { formatFileSize } from '../file-size.js';

describe('formatFileSize', () => {
  it('uses the largest unit that keeps the number at 1 or more', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(999)).toBe('999 B');
    expect(formatFileSize(1000)).toBe('1 KB');
    expect(formatFileSize(2_440_000)).toBe('2.4 MB');
    expect(formatFileSize(999_999)).toBe('1 MB');
    expect(formatFileSize(100_000_000)).toBe('100 MB');
  });
});
