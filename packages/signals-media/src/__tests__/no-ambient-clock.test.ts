import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The pure policies read no clock and arm no timer: every one takes its
 * times as arguments, which is what lets a host put them on its own clock
 * and lets the link simulations run in virtual time.
 *
 * Presence pinned these files in its own `no-ambient-clock.test.ts` until
 * its adoption round (2026-12-02) deleted its copies; this is that pin,
 * moved to where the files live. It reads only this package's `src/`.
 */
const PINNED = [
  'av-sync.ts',
  'filmstrip-ack-window.ts',
  'filmstrip-chunking.ts',
  'filmstrip-feedback-policy.ts',
  'filmstrip-profile.ts',
  'filmstrip-rate-policy.ts',
  'filmstrip-target-link.ts',
  'filmstrip-targets.ts',
  'opus-toc.ts',
  'send-timing.ts',
  'signals-cadence-policy.ts',
  'voice-admission.ts',
  'voice-playout.ts',
  'voice-quality.ts',
  'voice-reorder.ts',
  'voice-send-window.ts',
];

const PATTERNS: Array<[string, RegExp]> = [
  ['Date.now', /\bDate\.now\s*\(/],
  ['new Date()', /\bnew\s+Date\s*\(\s*\)/],
  ['performance.now', /\bperformance\.now\s*\(/],
  ['setTimeout', /\bsetTimeout\s*\(/],
  ['setInterval', /\bsetInterval\s*\(/],
];

/** Code only: block and line comments may name what the file avoids. */
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const hits = (src: string): string[] =>
  PATTERNS.filter(([, re]) => re.test(stripComments(src))).map(([name]) => name);

describe('the pure policies read no ambient clock', () => {
  for (const file of PINNED) {
    it(file, () => {
      const src = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
      expect(hits(src)).toEqual([]);
    });
  }

  it('negative control: the checker reports each ambient read, and ignores comments', () => {
    expect(hits('const t = Date.now();')).toEqual(['Date.now']);
    expect(hits('setTimeout(() => {}, 1); const p = performance.now();')).toEqual([
      'performance.now',
      'setTimeout',
    ]);
    expect(hits('// never Date.now() here\n/* nor setInterval( */')).toEqual([]);
  });
});
