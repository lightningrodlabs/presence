// @vitest-environment jsdom
/**
 * The five toolbar menus (field report 2026-12-15: a second menu
 * opened beside the first). `_toggleToolbarMenu` is the one toggle.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../room/logs-graph', () => ({}));

const FIELDS = ['_showAudioSources', '_showVideoSources', '_showConnectionMenu', '_showTranscriptionMenu', '_showViewSettings'] as const;
const KIND = { _showAudioSources: 'audio', _showVideoSources: 'video', _showConnectionMenu: 'connection', _showTranscriptionMenu: 'transcription', _showViewSettings: 'settings' } as const;

describe('toolbar chevron menus', () => {
  it('opening one closes the others, and a second toggle closes it', async () => {
    const { RoomView } = await import('../room/room-view');
    const toggle = (RoomView.prototype as any)._toggleToolbarMenu;
    for (const field of FIELDS) {
      const view: Record<string, boolean> = Object.fromEntries(FIELDS.map(f => [f, true]));
      view[field] = false;
      toggle.call(view, KIND[field]);
      for (const f of FIELDS) expect(view[f], `${field} opens: ${f}`).toBe(f === field);
      toggle.call(view, KIND[field]);
      for (const f of FIELDS) expect(view[f], `${field} closes: ${f}`).toBe(false);
    }
  });

  it('no site flips a menu field on its own', () => {
    const src = readFileSync(resolve(__dirname, '../room/room-view.ts'), 'utf8');
    for (const f of FIELDS) {
      expect(src.includes(`this.${f} = !this.${f}`), f).toBe(false);
    }
  });
});
