import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// jsdom computes no layout, so the box is pinned in the source: the frame
// must take the shell's fixed full-window box. In flow, <presence-app>'s
// centered column shrank it to the sidebar (owner's run, 2026-12-18).
const src = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');
const hostBlock = (s: string) => /:host\s*\{([^}]*)\}/.exec(s)?.[1] ?? '';

describe('the switch frame covers the window like the shell', () => {
  it('is fixed at inset 0', () => {
    const frame = hostBlock(src('rz-switch-frame.ts'));
    expect(frame).toMatch(/position:\s*fixed/);
    expect(frame).toMatch(/inset:\s*0/);
  });
  it('control: the shell has the same box', () => {
    const shell = hostBlock(src('rz-shell.ts'));
    expect(shell).toMatch(/position:\s*fixed/);
    expect(shell).toMatch(/inset:\s*0/);
  });
});
