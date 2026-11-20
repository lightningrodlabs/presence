/**
 * What counts as an audible gap in a peer's voice, for display (the
 * connection panel and the tile stats line, 2026-11-20). Jitter and loss
 * stay low during the kind of stall that ruined the 2026-11-20 mobile
 * run; gaps are what the listener hears.
 *
 * Pure. Every constant here serves display only and is declared NOT a
 * liveness predicate.
 */

/** A playout reset shorter than this is not audible as a gap: a good
 *  link logs 7 to 13 ms resets every few seconds. Two Opus frames. */
export const VOICE_GAP_MIN_MS = 40;
/** Gaps are counted over this window. */
export const VOICE_GAP_WINDOW_MS = 60_000;

export type PlayoutEvent =
  /** Audio arrived after the playout head: silence was heard. */
  | { kind: 'behind'; ms: number }
  /** Audio was dropped to avoid overlapping playout. */
  | { kind: 'overcap-drop'; ms: number }
  /** A frame arrived too late to play (voice send window). */
  | { kind: 'late-skip'; ms: number };

export function isAudibleGap(e: PlayoutEvent): boolean {
  switch (e.kind) {
    case 'behind':
      return e.ms >= VOICE_GAP_MIN_MS;
    case 'overcap-drop':
    case 'late-skip':
      return true;
    default: {
      const exhaustive: never = e;
      return exhaustive;
    }
  }
}

/** Gap times (ms, any one clock), newest last, pruned to the window. */
export function recordGap(times: readonly number[], nowMs: number): number[] {
  return [...times, nowMs].filter(t => nowMs - t < VOICE_GAP_WINDOW_MS);
}

export function countGaps(times: readonly number[], nowMs: number): number {
  return times.filter(t => nowMs - t < VOICE_GAP_WINDOW_MS).length;
}
