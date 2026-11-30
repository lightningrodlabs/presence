/**
 * Every `container-type` rule also declares `contain: layout`.
 *
 * In the Chromium that Moss ships (Electron 32), `container-type` makes
 * an element the containing block of its `position: fixed` descendants,
 * and leaves the computed `contain` at `none`. Shoelace positions a
 * hoisted popup (`<sl-tooltip hoist>`) with floating-ui, which finds
 * containing blocks by reading `contain`, `transform` and the like, not
 * `container-type`. Unseen, the container's offset in the viewport is
 * added to the popup twice: the tooltips of a tile's connection icons
 * opened displaced by the tile's own position (field report 2026-11-30;
 * the same mechanism is recorded in `room/transcripts/transcripts-dialog.ts`).
 * The explicit `contain: layout` states what that Chromium already does
 * and is what floating-ui reads.
 *
 * The mechanism was reproduced in Chromium 156 with `content-visibility:
 * auto`, another containing block floating-ui does not see: both popups
 * moved by the container's offset, and `contain: layout` put them back.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === '__tests__' ? [] : sources(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

/** The CSS rule bodies of a source file that declare `container-type`. */
function containerRules(text: string): string[] {
  const out: string[] = [];
  const re = /^\s*container-type:\s*[a-z-]+;/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = text.lastIndexOf('{', m.index);
    const close = text.indexOf('}', m.index);
    out.push(text.slice(open, close));
  }
  return out;
}

describe('container-type rules declare layout containment', () => {
  const rules = sources(SRC).flatMap(f =>
    containerRules(readFileSync(f, 'utf8')).map(body => ({ f: f.slice(SRC.length + 1), body })));

  it('finds the rules (the pin is not vacuous)', () => {
    expect(rules.length).toBeGreaterThanOrEqual(6);
  });

  it.each(rules)('$f', ({ body }) => {
    expect(body).toMatch(/^\s*contain:\s*layout;/m);
  });
});
