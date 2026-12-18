import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('font bundling source pins', () => {
  it('fonts.ts imports the five weights as literal specifiers', () => {
    const src = readFileSync(resolve(__dirname, '../fonts.ts'), 'utf8');
    for (const w of ['400', '500', '600', '700', '800']) {
      expect(src).toContain(`import '@fontsource/plus-jakarta-sans/${w}.css';`);
    }
  });
  it('presence-root loads it through one literal dynamic import with a catch', () => {
    const src = readFileSync(resolve(__dirname, '../../presence-root.ts'), 'utf8');
    expect(src).toMatch(/import\('\.\/resonance\/fonts'\)\.catch\(/);
    expect(src).not.toContain('plus-jakarta-sans/${');
  });
});
