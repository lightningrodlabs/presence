// Copied from presence ui/src/room/modules/voice-reorder.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
/**
 * The voice receiver's reorder window (2026-11-24).
 *
 * Why: the conductor does not keep the order of direct signals. The
 * sending conductor handles app requests concurrently, each one waiting
 * on a keystore signature; the receiving conductor spawns a task per
 * incoming message, each one verifying a signature and reading a grant
 * (Holochain 0.7.1, `interface/websocket.rs` and `holochain_p2p`'s
 * `spawn/actor.rs`). The 2026-11-24 field logs showed every voice message
 * arriving and about 15% of batches arriving after a later one. The
 * receiver played the later batch, counted the gap as missing, and threw
 * the late batch away.
 *
 * What: a frame that arrives ahead of a gap waits for the gap to fill.
 * When the oldest waiting frame has waited `VOICE_REORDER_HOLD_MS`, the
 * gap is declared and play resumes past it.
 *
 * Pure: plain values in, plain values out, no clock (the caller passes
 * `nowMs`). Shape per `transport/media-event-policy.ts`.
 */
// Deviation from the Presence copy: the package's VoiceFrame (same fields) lives in voice-carrier.
import type { VoiceFrame } from './voice-carrier.js';

/**
 * How long a frame waits for the frames before it. Serves voice playout
 * order only, on the store clock; NOT a liveness predicate. Two batch
 * periods (`VOICE_BATCH_FRAMES` x 20 ms = 60 ms): long enough for a batch
 * overtaken by its successor, short enough that the wait, which the
 * playout buffer absorbs as depth, stays well under
 * `PLAYBACK_RESET_DRIFT_MS`. The `arx` log record's `stale` count says
 * whether it is long enough: a primary that arrives after its gap was
 * declared is counted there.
 */
export const VOICE_REORDER_HOLD_MS = 120;

export type OfferedFrame = {
  frame: VoiceFrame;
  /** Arrived in its own packet, not as a redundant copy. */
  primary: boolean;
  /** Its packet waited in a queue too long to be played (`VOICE_STALE_PLAY_MS`). */
  stale: boolean;
};

export type HeldFrame = OfferedFrame & { heldAtMs: number };

export type PlayedFrame = HeldFrame & {
  /** How long it waited for the frames before it. */
  waitedMs: number;
  /** Frames between the previous played frame and this one that never came. */
  gapBefore: number;
};

/**
 * Adds frames to the held set, sorted by seq. One entry per seq: a
 * primary replaces a redundant copy (and not the other way round), and
 * the entry keeps the earliest arrival time, which is what bounds the
 * wait.
 */
export function holdFrames(
  held: readonly HeldFrame[],
  offered: readonly OfferedFrame[],
  nowMs: number,
): HeldFrame[] {
  const bySeq = new Map<number, HeldFrame>(held.map(h => [h.frame.seq, h]));
  for (const o of offered) {
    const existing = bySeq.get(o.frame.seq);
    if (!existing) bySeq.set(o.frame.seq, { ...o, heldAtMs: nowMs });
    else if (o.primary && !existing.primary) bySeq.set(o.frame.seq, { ...o, heldAtMs: existing.heldAtMs });
  }
  return [...bySeq.values()].sort((a, b) => a.frame.seq - b.frame.seq);
}

export type ReorderDrain = {
  /** Frames to play now, in order. */
  play: PlayedFrame[];
  /** The playhead after them. */
  lastSeq: number;
  /** Frames still waiting for a gap to fill. */
  held: HeldFrame[];
  /** When the wait ends (drain again then); null when nothing waits. */
  deadlineMs: number | null;
};

/**
 * Plays every held frame that is next in order. At a gap: waits, unless
 * the oldest held frame has waited the full window, in which case the
 * gap is declared (`gapBefore`) and play resumes at the lowest held seq.
 * `lastSeq` 0 is a session with nothing played yet: its first frame
 * plays whatever its seq.
 */
export function drainReorder(input: {
  lastSeq: number;
  /** Sorted by seq (`holdFrames`). */
  held: readonly HeldFrame[];
  nowMs: number;
  holdMs?: number;
}): ReorderDrain {
  const holdMs = input.holdMs ?? VOICE_REORDER_HOLD_MS;
  let lastSeq = input.lastSeq;
  let held = input.held.filter(h => lastSeq === 0 || h.frame.seq > lastSeq);
  const play: PlayedFrame[] = [];
  while (held.length > 0) {
    const next = held[0];
    const gap = lastSeq === 0 ? 0 : next.frame.seq - lastSeq - 1;
    if (gap > 0) {
      const oldestMs = Math.min(...held.map(h => h.heldAtMs));
      if (input.nowMs - oldestMs < holdMs) {
        return { play, lastSeq, held, deadlineMs: oldestMs + holdMs };
      }
    }
    play.push({ ...next, waitedMs: input.nowMs - next.heldAtMs, gapBefore: gap });
    lastSeq = next.frame.seq;
    held = held.slice(1);
  }
  return { play, lastSeq, held: [], deadlineMs: null };
}
