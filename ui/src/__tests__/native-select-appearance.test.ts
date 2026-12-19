import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// WebKitGTK (the stand-alone app on Linux) draws a native <select> with the
// light GTK theme and ignores the CSS background unless `appearance` is
// none, so the text was unreadable (owner's runs, 2026-12-18). Every file
// that renders a <select> must style it with appearance none.
const FILES = [
  'hearth/elements/hearth-panel.ts',
  'standalone/standalone-about.ts',
  'room/room-view.ts',
];

describe('native selects are drawn by our CSS, not the GTK theme', () => {
  for (const f of FILES) {
    it(f, () => {
      const s = readFileSync(resolve(__dirname, '..', f), 'utf8');
      expect(s).toContain('<select');
      expect(s).toMatch(/-webkit-appearance:\s*none/);
    });
  }
  it('lists every file under src that renders a <select>', async () => {
    const { execSync } = await import('node:child_process');
    const out = execSync(`grep -rl "<select" ${resolve(__dirname, '..')} --include=*.ts`, { encoding: 'utf8' });
    const found = out
      .split('\n')
      .filter(Boolean)
      .filter(p => !p.includes('__tests__'))
      .map(p => p.slice(resolve(__dirname, '..').length + 1))
      .sort();
    expect(found).toEqual([...FILES].sort());
  });
});
