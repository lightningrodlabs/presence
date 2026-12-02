// Copied from presence ui/src/room/modules/__tests__/voice-reorder.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
import { describe, expect, test } from 'vitest';
import { drainReorder, holdFrames, VOICE_REORDER_HOLD_MS, type HeldFrame } from '../voice-reorder.js';

/**
 * The receiver's reorder window (2026-11-24). Field logs showed every
 * voice message arriving and 15% of batches arriving after a later one:
 * the conductor handles direct signals concurrently on both sides, so
 * order is not kept. A frame that arrives ahead of a gap waits for the
 * gap to fill, up to `VOICE_REORDER_HOLD_MS`.
 */

const f = (seq: number) => ({ seq, ts: seq * 20_000, type: 'key' as const, data: 'AA==' });
const offer = (held: readonly HeldFrame[], seqs: number[], nowMs: number, primary = true) =>
  holdFrames(held, seqs.map(s => ({ frame: f(s), primary, stale: false })), nowMs);
const seqs = (r: { play: Array<{ frame: { seq: number } }> }) => r.play.map(p => p.frame.seq);

describe('holdFrames', () => {
  test('keeps frames sorted by seq', () => {
    expect(offer(offer([], [5], 0), [3, 4], 10).map(h => h.frame.seq)).toEqual([3, 4, 5]);
  });

  test('a primary replaces a redundant copy of the same seq and keeps its arrival time', () => {
    const held = offer(offer([], [4], 0, false), [4], 30, true);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ primary: true, heldAtMs: 0 });
  });

  test('a redundant copy does not replace a primary', () => {
    const held = offer(offer([], [4], 0, true), [4], 30, false);
    expect(held[0]).toMatchObject({ primary: true, heldAtMs: 0 });
  });
});

describe('drainReorder', () => {
  test('frames in order play at once', () => {
    const r = drainReorder({ lastSeq: 3, held: offer([], [4, 5, 6], 100), nowMs: 100 });
    expect(seqs(r)).toEqual([4, 5, 6]);
    expect(r).toMatchObject({ lastSeq: 6, held: [], deadlineMs: null });
    expect(r.play.every(p => p.gapBefore === 0)).toBe(true);
  });

  test('the first frame of a session plays whatever its seq', () => {
    const r = drainReorder({ lastSeq: 0, held: offer([], [4, 5], 100), nowMs: 100 });
    expect(seqs(r)).toEqual([4, 5]);
    expect(r.play[0].gapBefore).toBe(0);
  });

  test('a frame ahead of a gap waits, and names when the wait ends', () => {
    const r = drainReorder({ lastSeq: 3, held: offer([], [7, 8, 9], 100), nowMs: 100 });
    expect(seqs(r)).toEqual([]);
    expect(r.lastSeq).toBe(3);
    expect(r.held).toHaveLength(3);
    expect(r.deadlineMs).toBe(100 + VOICE_REORDER_HOLD_MS);
  });

  test('the late batch fills the gap and everything plays in order, nothing missing', () => {
    const waiting = offer([], [7, 8, 9], 100);
    const r = drainReorder({ lastSeq: 3, held: offer(waiting, [4, 5, 6], 140), nowMs: 140 });
    expect(seqs(r)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(r.play.every(p => p.gapBefore === 0)).toBe(true);
    expect(r.play[3].waitedMs).toBe(40);
    expect(r.deadlineMs).toBeNull();
  });

  test('a gap partly filled plays up to the next gap and keeps waiting from the oldest arrival', () => {
    const waiting = offer([], [8, 9], 100);
    const r = drainReorder({ lastSeq: 3, held: offer(waiting, [4, 5], 130), nowMs: 130 });
    expect(seqs(r)).toEqual([4, 5]);
    expect(r.held.map(h => h.frame.seq)).toEqual([8, 9]);
    expect(r.deadlineMs).toBe(100 + VOICE_REORDER_HOLD_MS);
  });

  test('when the wait ends the gap is declared and play resumes past it', () => {
    const r = drainReorder({
      lastSeq: 3, held: offer([], [6, 7], 100), nowMs: 100 + VOICE_REORDER_HOLD_MS,
    });
    expect(seqs(r)).toEqual([6, 7]);
    expect(r.play[0].gapBefore).toBe(2);
    expect(r.play[1].gapBefore).toBe(0);
    expect(r.lastSeq).toBe(7);
  });

  test('one millisecond before the wait ends nothing plays', () => {
    const r = drainReorder({
      lastSeq: 3, held: offer([], [6], 100), nowMs: 100 + VOICE_REORDER_HOLD_MS - 1,
    });
    expect(seqs(r)).toEqual([]);
  });

  test('the wait is bounded by the oldest held frame, not restarted by later arrivals', () => {
    // 9 arrived at 100, 6 at 190: 5 is still missing. At 220 the oldest
    // (9) has waited its full time, so the gap before 6 is declared.
    const held = offer(offer([], [9], 100), [6], 190);
    const r = drainReorder({ lastSeq: 4, held, nowMs: 100 + VOICE_REORDER_HOLD_MS });
    expect(seqs(r)).toEqual([6, 9]);
    expect(r.play.map(p => p.gapBefore)).toEqual([1, 2]);
  });

  test('a held frame at or below the playhead is discarded', () => {
    const r = drainReorder({ lastSeq: 5, held: offer([], [4, 5, 6], 100), nowMs: 100 });
    expect(seqs(r)).toEqual([6]);
  });
});
