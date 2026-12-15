/**
 * The chunking of a clip and the receiver's assembly (spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`,
 * D4). Pure, table-driven.
 */
import { describe, it, expect } from 'vitest';
import {
  FILMSTRIP_ASSEMBLY_MAX_CLIPS,
  FILMSTRIP_ASSEMBLY_TTL_MS,
  FILMSTRIP_MAX_PARTS,
  assembleChunks,
  chunkClip,
  emptyAssembly,
  isChunkPayload,
  validChunkFields,
  validEdges,
  type ChunkPayload,
  type ClipHeader,
} from '../filmstrip-chunking.js';

const header: ClipHeader = { seq: 7, ts: 1000, w: 800, h: 450, n: 1, p: 1000, t0: 990 };

describe('chunkClip', () => {
  it('a clip at the chunk size is one whole payload with no part fields', () => {
    const out = chunkClip(header, 'x'.repeat(8192), 8192);
    expect(out).toHaveLength(1);
    expect('part' in out[0]).toBe(false);
    expect(Object.keys(out[0])).toEqual(['seq', 'ts', 'w', 'h', 'n', 'p', 't0', 'data']);
  });

  it('one character more is two parts, in order, with the header on each', () => {
    const out = chunkClip(header, 'x'.repeat(8193), 8192);
    expect(out.map(p => [p.part, p.parts, p.data.length])).toEqual([[0, 2, 8192], [1, 2, 1]]);
    expect(Object.keys(out[0])).toEqual(['seq', 'ts', 'w', 'h', 'n', 'p', 't0', 'part', 'parts', 'data']);
    expect(out.map(p => p.data).join('')).toBe('x'.repeat(8193));
  });

  it('a whole payload is not a chunk; a part is', () => {
    expect(isChunkPayload(chunkClip(header, 'ab', 2)[0])).toBe(false);
    expect(isChunkPayload(chunkClip(header, 'abc', 2)[0])).toBe(true);
  });
});

describe('assembleChunks', () => {
  const parts = chunkClip(header, 'abcdefgh', 3) as ChunkPayload[]; // 3 parts

  it('completes out of order and joins in order', () => {
    let s = emptyAssembly();
    let r = assembleChunks(s, parts[2], 0); s = r.state; expect(r.complete).toBeNull();
    r = assembleChunks(s, parts[0], 10); s = r.state; expect(r.complete).toBeNull();
    r = assembleChunks(s, parts[1], 20);
    expect(r.complete?.data).toBe('abcdefgh');
    expect(r.complete && 'part' in r.complete).toBe(false);
    expect(r.complete && Object.keys(r.complete)).toEqual(['seq', 'ts', 'w', 'h', 'n', 'p', 't0', 'data']);
    expect(r.state.size).toBe(0);
  });

  it('a repeated part changes nothing; a part whose parts count differs is ignored (Review Focus 1)', () => {
    const s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    expect(assembleChunks(s, parts[0], 1).state).toBe(s);
    const lying = { ...parts[1], parts: 5 };
    expect(assembleChunks(s, lying, 1).state).toBe(s);
    // The entry keeps its own length: the lying part neither grew nor shrank it.
    expect(s.get(7)!.parts).toHaveLength(3);
  });

  it('drops an incomplete clip after the TTL', () => {
    let s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    s = assembleChunks(s, { ...parts[0], seq: 8 }, FILMSTRIP_ASSEMBLY_TTL_MS + 1).state;
    expect([...s.keys()]).toEqual([8]);
  });

  it('keeps an incomplete clip at exactly the TTL', () => {
    let s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    s = assembleChunks(s, { ...parts[0], seq: 8 }, FILMSTRIP_ASSEMBLY_TTL_MS).state;
    expect([...s.keys()].sort()).toEqual([7, 8]);
  });

  it('a completed newer seq drops older incomplete clips', () => {
    let s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    const single = chunkClip({ ...header, seq: 9 }, 'ab', 1) as ChunkPayload[];
    s = assembleChunks(s, single[0], 1).state;
    const r = assembleChunks(s, single[1], 2);
    expect(r.complete?.seq).toBe(9);
    expect(r.state.size).toBe(0);
  });

  it('a completed older seq keeps newer incomplete clips', () => {
    let s = assembleChunks(emptyAssembly(), { ...parts[0], seq: 20 }, 0).state;
    const single = chunkClip({ ...header, seq: 9 }, 'ab', 1) as ChunkPayload[];
    s = assembleChunks(s, single[0], 1).state;
    const r = assembleChunks(s, single[1], 2);
    expect(r.complete?.seq).toBe(9);
    expect([...r.state.keys()]).toEqual([20]);
  });

  it('holds at most FILMSTRIP_ASSEMBLY_MAX_CLIPS, oldest dropped first', () => {
    let s = emptyAssembly();
    for (let i = 0; i < FILMSTRIP_ASSEMBLY_MAX_CLIPS + 1; i++) s = assembleChunks(s, { ...parts[0], seq: 100 + i }, i).state;
    expect(s.size).toBe(FILMSTRIP_ASSEMBLY_MAX_CLIPS);
    expect(s.has(100)).toBe(false);
  });

  it('does not mutate the state it was given', () => {
    const s0 = emptyAssembly();
    const s1 = assembleChunks(s0, parts[0], 0).state;
    assembleChunks(s1, parts[1], 1);
    expect(s0.size).toBe(0);
    expect(s1.get(7)!.received).toBe(1);
    expect(s1.get(7)!.parts[1]).toBeUndefined();
  });
});

describe('limits', () => {
  const parts = chunkClip(header, 'abcdefgh', 3) as ChunkPayload[];

  // The brief's table had [0, 2] here, which the rule it states makes
  // valid (it is in the valid table below); [1, 1] is the past-the-end
  // case for a one-part clip, and [0, 2.5] a non-integer count.
  it.each([[1, 1], [2, 2], [-1, 2], [0, 0], [0, FILMSTRIP_MAX_PARTS + 1], [0.5, 2], [0, 2.5]])('part %s of %s is invalid', (part, count) => {
    expect(validChunkFields({ ...parts[0], part, parts: count })).toBe(false);
  });

  it.each([[0, 1], [0, 2], [1, 2], [FILMSTRIP_MAX_PARTS - 1, FILMSTRIP_MAX_PARTS]])('part %s of %s is valid', (part, count) => {
    expect(validChunkFields({ ...parts[0], part, parts: count })).toBe(true);
  });

  it('a chunk whose data is not a string is invalid', () => {
    expect(validChunkFields({ ...parts[0], data: 5 as unknown as string })).toBe(false);
  });

  it('edges over FILMSTRIP_MAX_EDGE are invalid', () => {
    expect(validEdges({ w: 2048, h: 2048 })).toBe(true);
    expect(validEdges({ w: 2049, h: 2 })).toBe(false);
    expect(validEdges({ w: 0, h: 2 })).toBe(false);
  });

  it.each([[1.5, 2], [2, '2'], [undefined, 2], [2, Number.NaN]])('edges %s x %s are invalid', (w, h) => {
    expect(validEdges({ w, h })).toBe(false);
  });
});
