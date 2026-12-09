/**
 * Presence loads no Shoelace theme stylesheet, in Moss or in the stand-alone
 * app, and the stand-alone app runs on WebKitGTK, which paints a native
 * <select> with the light GTK theme. Field report 2026-12-09 (stand-alone,
 * Linux): the share dialog had no panel or overlay, and the settings
 * selects showed light text on a light control.
 *
 * Source pins: each control that met one of the two gaps carries its own
 * styling.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8');

describe('controls that do not rely on a theme', () => {
  it('every native select in room-view is a .cp-select, and .cp-select drops the native look', () => {
    const view = src('room/room-view.ts');
    const selects = view.match(/<select\b[^>]*/g) ?? [];
    expect(selects.length).toBeGreaterThan(0);
    for (const s of selects) expect(s).toMatch(/class="[^"]*\bcp-select\b/);
    const rule = view.match(/\.cp-select \{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('appearance: none');
    expect(rule).toMatch(/background-color: #/);
    expect(rule).toContain('font-family: system-ui');
  });

  it('the share dialog sets the theme variables sl-dialog reads, and uses no sl-button', () => {
    const dialog = src('lobby/share-code-dialog.ts');
    for (const v of [
      '--sl-panel-background-color',
      '--sl-overlay-background-color',
      '--sl-spacing-large',
      '--sl-border-radius-medium',
    ]) {
      expect(dialog).toMatch(new RegExp(`${v}: [^;]+;`));
    }
    expect(dialog).not.toContain('<sl-button');
  });
});
