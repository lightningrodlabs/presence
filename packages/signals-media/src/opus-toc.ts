/**
 * The audio length of one Opus packet, read from its TOC byte (RFC 6716,
 * section 3.1). Log only: it tells whether a backend makes 20 ms packets
 * (`VOICE_FRAME_MS`), whichever backend made them.
 *
 * The TOC byte's top five bits are the configuration, which fixes the
 * length of each frame; its low two bits are the frame count code
 * (0: one frame, 1 and 2: two frames, 3: the count is in the low six bits
 * of the next byte).
 */

/** Frame length in ms, by configuration 0 to 31. */
const FRAME_MS: readonly number[] = [
  // SILK-only, NB/MB/WB: 10, 20, 40, 60 ms each.
  10, 20, 40, 60, 10, 20, 40, 60, 10, 20, 40, 60,
  // Hybrid, SWB/FB: 10, 20 ms each.
  10, 20, 10, 20,
  // CELT-only, NB/WB/SWB/FB: 2.5, 5, 10, 20 ms each.
  2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20,
];

/** The packet's audio length in ms, or null for an empty or truncated
 *  packet. */
export function opusPacketDurationMs(packet: Uint8Array): number | null {
  if (packet.length === 0) return null;
  const toc = packet[0];
  const frameMs = FRAME_MS[toc >> 3];
  const code = toc & 3;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 1 || code === 2) frames = 2;
  else {
    if (packet.length < 2) return null;
    frames = packet[1] & 0x3f;
  }
  return frames * frameMs;
}

/**
 * The distinct values one log window saw, in first-seen order, at most
 * `DISTINCT_MAX`; values past that are counted, not kept. Log only.
 */
export class DistinctValues {
  private values: string[] = [];
  private more = 0;

  add(value: string): void {
    if (this.values.includes(value)) return;
    if (this.values.length < DISTINCT_MAX) this.values.push(value);
    else this.more += 1;
  }

  /** `a,b` (and `+n` past the cap), or null for an empty window; empties it. */
  take(): string | null {
    if (this.values.length === 0) return null;
    const out = this.values.join(',') + (this.more > 0 ? `,+${this.more}` : '');
    this.values = [];
    this.more = 0;
    return out;
  }
}

/** Distinct values a log window keeps. A memory bound, NOT liveness. */
export const DISTINCT_MAX = 4;
