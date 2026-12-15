import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HEARTH_PING_INTERVAL_MS,
  HEARTH_REACHABLE_MS,
  decideHearthTargets,
  reachableAgents,
} from '../hearth-reach-policy.js';

const ME = 'uhCAkme';
const BEN = 'uhCAkben';
const CAT = 'uhCAkcat';
const NOW = 1_000_000;

describe('reachableAgents', () => {
  it('keeps the constants the spec fixes', () => {
    expect(HEARTH_PING_INTERVAL_MS).toBe(8000);
    expect(HEARTH_REACHABLE_MS).toBe(26_000);
  });

  it('heard 25_999 ms ago is reachable, 26_000 ms ago is not', () => {
    const heard = new Map([
      [BEN, NOW - 25_999],
      [CAT, NOW - 26_000],
    ]);
    expect(reachableAgents(heard, NOW)).toEqual([BEN]);
  });

  it('a stamp ahead of now (the clock stepped back) is not reachable (final review A7)', () => {
    const heard = new Map([
      [BEN, NOW + 60_000],
      [CAT, NOW],
    ]);
    expect(reachableAgents(heard, NOW)).toEqual([CAT]);
  });
});

describe('decideHearthTargets', () => {
  const base = { scope: 'room' as const, me: ME };

  it('targets the reachable agents', () => {
    expect(decideHearthTargets({ ...base, reachable: [BEN, CAT], blocked: [] })).toEqual({
      targets: [BEN, CAT],
      reason: 'room-reachable',
    });
  });

  it('never targets a blocked agent or me', () => {
    const d = decideHearthTargets({ ...base, reachable: [ME, BEN, CAT], blocked: [CAT] });
    expect(d.targets).toEqual([BEN]);
    expect(d.reason).toBe('room-reachable');
  });

  it('negative control: without the block, the agent is a target', () => {
    const d = decideHearthTargets({ ...base, reachable: [BEN, CAT], blocked: [] });
    expect(d.targets).toContain(CAT);
  });

  it('an empty set gives nobody-reachable', () => {
    expect(decideHearthTargets({ ...base, reachable: [], blocked: [] })).toEqual({
      targets: [],
      reason: 'nobody-reachable',
    });
    expect(decideHearthTargets({ ...base, reachable: [ME, BEN], blocked: [BEN] })).toEqual({
      targets: [],
      reason: 'nobody-reachable',
    });
  });

  it('switches exhaustively over the scope, with a never default', () => {
    const src = readFileSync(new URL('../hearth-reach-policy.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/switch \(s\.scope\)/);
    expect(src).toMatch(/const _exhaustive: never = s\.scope/);
  });
});
