// @vitest-environment jsdom
/**
 * Owner-review fixes of the call skin on `<room-view>` (findings 1, 2, 4, 5,
 * 10, 12 of the fix wave). Each case has a classic control.
 */
import { describe, it, expect, vi } from 'vitest';
import { html, render, nothing } from 'lit';
import { readFileSync } from 'fs';
import { join } from 'path';

vi.mock('../../room/logs-graph', () => ({}));

import '../../room/room-view';

function view(skin: string | undefined) {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  if (skin) el.skin = skin;
  el._host = { kind: 'standalone', assets: undefined };
  el._connectionStatuses = { value: {} };
  el._hearthUnread = { count: 0, mentioned: false };
  el.hearth = {} as any;
  return el;
}

describe('the people button after the Hearth (finding 1)', () => {
  function clickPeople(el: any) {
    const host = document.createElement('div');
    render(el.renderAttachmentButton('room'), host);
    (host.querySelector('.attachments-btn') as HTMLElement).click();
  }

  it('under the skin it shows the people tab', () => {
    const el = view('resonance');
    el._panelMode = 'hearth';
    expect(el._effectivePanelMode()).toBe('hearth');
    clickPeople(el);
    expect(el._showAttachmentsPanel).toBe(true);
    expect(el._panelMode).toBe('people');
    expect(el._effectivePanelMode()).toBe('people');
    expect(el._hearthThreadSkin()).toBe(false);
  });

  it('control: classic keeps the mode it had', () => {
    const el = view(undefined);
    el._panelMode = 'hearth';
    clickPeople(el);
    expect(el._showAttachmentsPanel).toBe(true);
    expect(el._panelMode).toBe('hearth');
  });
});

describe('an absent toolbar button takes no column (finding 2)', () => {
  it('the renderers of an absent button return nothing', () => {
    const el = view('resonance');
    el.hearth = undefined;
    el.streamsStore = { canShareScreen: false };
    el._asrAvailable = undefined;
    el._myModuleStates = { value: {} };
    expect(el._renderHearthToolbarButton()).toBe(nothing);
    expect(el._renderScreenShareToolbarButton()).toBe(nothing);
    expect(el._renderTranscriptionToolbarButton()).toBe(nothing);
    expect(el._renderModuleToolbarButton('no-such-module')).toBe(nothing);
  });

  it('a slot holding an html`` stub is empty, and the skin hides an empty slot or tile', () => {
    const el = view('resonance');
    const host = document.createElement('div');
    render(el._skinSlot('hearth', html``), host);
    const slot = host.querySelector('.skin-slot') as HTMLElement;
    expect(slot.matches(':empty')).toBe(true);
    const src = readFileSync(join(__dirname, '../../room/room-view.ts'), 'utf8');
    expect(src).toMatch(
      /\.skin-slot:empty,\s*\.skin-sheet \.sheet-tile:empty\s*\{\s*display: none !important;/,
    );
  });

  it('control: a slot with a button is not empty', () => {
    const el = view('resonance');
    const host = document.createElement('div');
    render(el._skinSlot('mic', html`<div class="toggle-btn"></div>`), host);
    expect((host.querySelector('.skin-slot') as HTMLElement).matches(':empty')).toBe(false);
  });
});
