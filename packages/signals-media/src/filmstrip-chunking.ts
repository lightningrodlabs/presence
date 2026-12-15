/**
 * A clip sent in parts, and the receiver's assembly of the parts (spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * D4). A screen frame is far larger than a camera clip, and the message
 * channel is one ordered stream shared with voice: a profile with
 * `chunkBytes` (`filmstrip-profile.ts`) sends a clip as parts of at most
 * that many base64 characters, one in flight, so a voice batch can go
 * out between any two parts.
 *
 * Wire: a part is a `FilmstripClipPayload` with `part` (0-based) and
 * `parts` (count), and `data` holding that part's slice of the clip's
 * base64. Every part repeats `seq, ts, w, h, n, p, t0`. A payload with
 * neither member is a whole clip, the 0.3.0 wire, which is all the
 * camera profile ever sends. Pinned by the `filmstripChunk` case of
 * `__tests__/fixtures/wire.json`.
 *
 * Pure: no clock is read here; callers pass the time (pinned in
 * `__tests__/no-ambient-clock.test.ts`). Table-tested in
 * `__tests__/filmstrip-chunking.test.ts`.
 */
import type { FilmstripClipPayload } from './filmstrip-carrier.js';

/**
 * Most parts a receiver accepts for one clip. Bounds remote input: at
 * `SCREEN_CHUNK_BYTES` (8192 characters) it is 512 KB of base64 per
 * frame, far above an honest screen frame. Serves the receiver's memory
 * bound, declared NOT a liveness predicate (working agreement 2).
 */
export const FILMSTRIP_MAX_PARTS = 64;

/**
 * Largest frame width or height, in pixels, a receiver accepts on any
 * clip, chunked or whole. The screen profile's largest side is 1280.
 * Bounds remote input; declared NOT a liveness predicate.
 */
export const FILMSTRIP_MAX_EDGE = 2048;

/**
 * How long an incomplete clip is held for its missing parts. Bounds the
 * memory a clip whose parts never all arrive holds. Serves display;
 * declared NOT a liveness predicate (working agreement 2).
 */
export const FILMSTRIP_ASSEMBLY_TTL_MS = 10_000;

/**
 * Most incomplete clips held per sender, the oldest dropped first.
 * Bounds memory; declared NOT a liveness predicate.
 */
export const FILMSTRIP_ASSEMBLY_MAX_CLIPS = 4;

/** What every part of a clip repeats: everything but the data and the part fields. */
export type ClipHeader = Omit<FilmstripClipPayload, 'data' | 'part' | 'parts' | 'kind'>;

/** A clip payload that is one part of a clip. */
export type ChunkPayload = FilmstripClipPayload & { part: number; parts: number };

/** A payload carrying either part field is a chunk; one with neither is a whole clip. */
export function isChunkPayload(p: FilmstripClipPayload): p is ChunkPayload {
  return p.part !== undefined || p.parts !== undefined;
}

/** `parts` integer in 1..FILMSTRIP_MAX_PARTS, `part` integer in 0..parts-1, `data` a string. */
export function validChunkFields(p: ChunkPayload): boolean {
  return (
    Number.isInteger(p.parts) &&
    p.parts >= 1 &&
    p.parts <= FILMSTRIP_MAX_PARTS &&
    Number.isInteger(p.part) &&
    p.part >= 0 &&
    p.part < p.parts &&
    typeof p.data === 'string'
  );
}

/** `w` and `h` integers in 1..FILMSTRIP_MAX_EDGE. Every clip, chunked or whole. */
export function validEdges(p: { w: unknown; h: unknown }): boolean {
  const ok = (v: unknown) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= FILMSTRIP_MAX_EDGE;
  return ok(p.w) && ok(p.h);
}

/** The header's members in wire order, `t0` only when the header has it. */
function headerOf(h: ClipHeader): ClipHeader {
  return {
    seq: h.seq,
    ts: h.ts,
    w: h.w,
    h: h.h,
    n: h.n,
    p: h.p,
    ...(h.t0 !== undefined ? { t0: h.t0 } : {}),
  };
}

/** One payload with no part/parts when data.length <= chunkBytes; else ceil(data.length / chunkBytes) parts. */
export function chunkClip(header: ClipHeader, data: string, chunkBytes: number): FilmstripClipPayload[] {
  const h = headerOf(header);
  if (data.length <= chunkBytes) return [{ ...h, data }];
  const parts = Math.ceil(data.length / chunkBytes);
  const out: FilmstripClipPayload[] = [];
  for (let part = 0; part < parts; part++) {
    out.push({ ...h, part, parts, data: data.slice(part * chunkBytes, (part + 1) * chunkBytes) });
  }
  return out;
}

/** One incomplete clip: its header, the parts received so far by index,
 *  how many, and when its first part arrived (host clock). */
export type AssemblyEntry = {
  header: ClipHeader;
  parts: Array<string | undefined>;
  received: number;
  firstAtMs: number;
};

/** A sender's incomplete clips, keyed by seq. */
export type AssemblyState = ReadonlyMap<number, AssemblyEntry>;

export function emptyAssembly(): AssemblyState {
  return new Map();
}

/** The state without entries older than the TTL; the same map when none is. */
function pruneExpired(state: AssemblyState, nowMs: number): AssemblyState {
  let out: Map<number, AssemblyEntry> | null = null;
  for (const [seq, e] of state) {
    if (nowMs - e.firstAtMs > FILMSTRIP_ASSEMBLY_TTL_MS) {
      out ??= new Map(state);
      out.delete(seq);
    }
  }
  return out ?? state;
}

/**
 * Pure. Drops entries older than the TTL, caps at FILMSTRIP_ASSEMBLY_MAX_CLIPS
 * (oldest firstAtMs first), ignores a part whose `parts` differs from the
 * entry's, ignores a repeated part. On completion removes the entry and every
 * lower-seq entry and returns the whole clip.
 *
 * The caller validates the part first (`validChunkFields`). An ignored part
 * returns the pruned state unchanged, the same object when nothing expired.
 */
export function assembleChunks(
  state: AssemblyState,
  chunk: ChunkPayload,
  nowMs: number,
): { state: AssemblyState; complete: FilmstripClipPayload | null } {
  const pruned = pruneExpired(state, nowMs);
  const existing = pruned.get(chunk.seq);
  if (existing !== undefined) {
    // A sender that changes `parts` mid-clip: the part cannot belong to
    // this entry, and the entry neither grows nor shrinks for it.
    if (existing.parts.length !== chunk.parts) return { state: pruned, complete: null };
    if (existing.parts[chunk.part] !== undefined) return { state: pruned, complete: null };
  }
  const entry: AssemblyEntry = existing
    ? { ...existing, parts: [...existing.parts] }
    : {
        header: headerOf(chunk),
        parts: new Array<string | undefined>(chunk.parts).fill(undefined),
        received: 0,
        firstAtMs: nowMs,
      };
  entry.parts[chunk.part] = chunk.data;
  entry.received += 1;

  const next = new Map(pruned);
  if (entry.received === entry.parts.length) {
    next.delete(chunk.seq);
    for (const seq of [...next.keys()]) if (seq < chunk.seq) next.delete(seq);
    const complete: FilmstripClipPayload = { ...entry.header, data: entry.parts.join('') };
    return { state: next, complete };
  }
  next.set(chunk.seq, entry);
  while (next.size > FILMSTRIP_ASSEMBLY_MAX_CLIPS) {
    let oldest: [number, AssemblyEntry] | null = null;
    for (const kv of next) {
      if (
        oldest === null ||
        kv[1].firstAtMs < oldest[1].firstAtMs ||
        (kv[1].firstAtMs === oldest[1].firstAtMs && kv[0] < oldest[0])
      ) {
        oldest = kv;
      }
    }
    next.delete(oldest![0]);
  }
  return { state: next, complete: null };
}
