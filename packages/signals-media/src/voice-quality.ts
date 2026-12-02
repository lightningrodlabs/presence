// Copied from presence ui/src/room/modules/voice-quality.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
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

/** One Opus frame of signals voice. */
export const VOICE_FRAME_MS = 20;

/**
 * What arrived from one sender in its current capture session, and the
 * audio that did not reach the ear, by cause (2026-11-23). Cumulative, so
 * two log records subtract. Each cause has its own knob:
 *   - `lostMissingMs`: frames no packet carried. The sender withheld them
 *     (send window, cadence pause) or they were lost in transit; the
 *     sender's own counters tell the two apart.
 *   - `lostLateMs`: frames skipped as old audio (`VOICE_STALE_PLAY_MS`).
 *   - `lostBurstMs`: frames dropped because the playout buffer was too
 *     deep (`PLAYBACK_RESET_DRIFT_MS`).
 *   - `silenceMs`: silence inserted when the buffer ran dry
 *     (`JITTER_BUFFER_MS`). Not lost audio: it plays, later.
 */
export type VoiceRxCounters = {
  /** Frames that arrived in their own packet, played or skipped. */
  framesPrimary: number;
  /** Frames played from a redundant copy on a later packet. */
  framesRecovered: number;
  framesMissing: number;
  /** Primaries that arrived behind a frame already waiting (out of
   *  order) and were played in order by the reorder window. */
  framesReordered: number;
  /** Primaries that arrived after the playhead passed them: too late
   *  for the reorder window, or already played from a redundant copy. */
  framesStale: number;
  lostMissingMs: number;
  lostLateMs: number;
  lostBurstMs: number;
  silenceMs: number;
};

export function initialVoiceRxCounters(): VoiceRxCounters {
  return {
    framesPrimary: 0,
    framesRecovered: 0,
    framesMissing: 0,
    framesReordered: 0,
    framesStale: 0,
    lostMissingMs: 0,
    lostLateMs: 0,
    lostBurstMs: 0,
    silenceMs: 0,
  };
}

/**
 * Silence the playout inserted when its buffer ran dry: the gap between
 * where the next frame would have started (`prevHeadSec`) and where it
 * was scheduled (`atSec`), less the pause the sender made itself (the gap
 * in its own stamps beyond one frame: a mute, or frames it withheld,
 * which `lostMissingMs` counts). Without both stamps the cause is unknown
 * and nothing is counted (a declared under-count for senders with no
 * `wts`).
 */
export function silenceInsertedMs(i: {
  prevHeadSec: number;
  atSec: number;
  prevWtsMs: number | null;
  wtsMs: number | undefined;
  frameMs: number;
}): number {
  if (i.prevWtsMs === null || i.wtsMs === undefined) return 0;
  const playGapMs = (i.atSec - i.prevHeadSec) * 1000;
  const senderPauseMs = Math.max(0, i.wtsMs - i.prevWtsMs - i.frameMs);
  return Math.max(0, Math.round(playGapMs - senderPauseMs));
}

/**
 * The spread of how late voice packets arrived in one log window
 * (nearest-rank percentiles, rounded ms); null when none arrived. For the
 * stats log only (2026-11-24): the playout buffer must be about as deep
 * as the lateness it is to absorb, and the window's maximum alone does
 * not say whether that is every packet or one in a hundred.
 */
export function latenessPercentiles(
  lateMs: readonly number[],
): { p50: number; p90: number; p99: number } | null {
  if (lateMs.length === 0) return null;
  const sorted = [...lateMs].sort((a, b) => a - b);
  const at = (p: number) => Math.round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]);
  return { p50: at(0.5), p90: at(0.9), p99: at(0.99) };
}
