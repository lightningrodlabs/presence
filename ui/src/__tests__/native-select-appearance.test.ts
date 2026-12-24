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
  'standalone/background-audio-test-panel.ts',
  'room/room-view.ts',
];

/** The selectors of every CSS rule in the file whose body sets
 *  `-webkit-appearance: none`. */
function appearanceNoneSelectors(src: string): string[] {
  const out: string[] = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = rule.exec(src); m; m = rule.exec(src)) {
    if (/-webkit-appearance:\s*none/.test(m[2])) out.push(m[1]);
  }
  return out;
}

/** Each `<select ...>` tag in the file: its classes and id. */
function selectTags(src: string): { classes: string[]; id?: string }[] {
  const tags: { classes: string[]; id?: string }[] = [];
  const re = /<select\b([^>]*)>/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const cls = /class="([^"]*)"/.exec(m[1])?.[1] ?? '';
    tags.push({ classes: cls.split(/\s+/).filter(Boolean), id: /\bid="([^"]*)"/.exec(m[1])?.[1] });
  }
  return tags;
}

describe('native selects are drawn by our CSS, not the GTK theme', () => {
  for (const f of FILES) {
    it(`${f}: every <select> is matched by a rule that sets appearance none`, () => {
      const s = readFileSync(resolve(__dirname, '..', f), 'utf8');
      const tags = selectTags(s);
      expect(tags.length).toBeGreaterThan(0);
      const selectors = appearanceNoneSelectors(s).join(',');
      for (const t of tags) {
        const byType = /(^|[\s,>+~)])select\b/.test(selectors);
        const byClass = t.classes.some(c => new RegExp(`\\.${c}\\b`).test(selectors));
        const byId = t.id ? selectors.includes(`#${t.id}`) : false;
        expect(byType || byClass || byId, `<select ${t.classes.join(' ')} ${t.id ?? ''}>`).toBe(true);
      }
    });
  }
  it('control: a select with no matching rule is caught', () => {
    const src = '<select class="plain"></select> .other { -webkit-appearance: none; }';
    const t = selectTags(src)[0];
    const selectors = appearanceNoneSelectors(src).join(',');
    expect(t.classes.some(c => new RegExp(`\\.${c}\\b`).test(selectors))).toBe(false);
    expect(/(^|[\s,>+~)])select\b/.test(selectors)).toBe(false);
  });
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
