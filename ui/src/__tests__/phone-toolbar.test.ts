// @vitest-environment jsdom
/**
 * The phone toolbar and its sheet (Android test build, 2026-12-15: the
 * full row's buttons were too small to hit, and a wrapped row took too
 * much of the screen).
 */
import { describe, it, expect, vi } from 'vitest';
import { html, render } from 'lit';

vi.mock('../room/logs-graph', () => ({}));

import '../room/room-view';
import { phoneGridShape } from '../room/layout';

function makeView() {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el._phone = true;
  el.streamsStore = { updateMediaDevices: vi.fn(async () => {}) };
  // The buttons and menu bodies have their own tests; here they are marks.
  const mark = (name: string) => () => html`<div class="mark" data-mark=${name}></div>`;
  for (const m of [
    '_renderMicButton', '_renderCameraButton', '_renderLeaveButton', '_renderWalButton',
    '_renderScreenShareToolbarButton', '_renderTranscriptionToolbarButton', '_renderConnectionButton',
    '_renderAudioSourcesMenu', '_renderVideoSourcesMenu', '_renderTranscriptionMenu',
    '_renderConnectionMenu', '_renderViewSettingsMenu',
  ]) el[m] = mark(m);
  el._renderModuleToolbarButton = (id: string) => mark(`module:${id}`)();
  return el;
}

function marks(t: unknown): string[] {
  const host = document.createElement('div');
  render(t, host);
  return Array.from(host.querySelectorAll('.mark, .more-btn, .sheet-row')).map(e =>
    e.classList.contains('more-btn') ? 'more' : e.classList.contains('sheet-row')
      ? `row:${(e as HTMLElement).dataset.section}` : (e as HTMLElement).dataset.mark!,
  );
}

describe('the phone toolbar', () => {
  it('is microphone, camera, hand, More, Leave, and nothing else', () => {
    const el = makeView();
    expect(marks(el._renderPhoneToolbar())).toEqual([
      '_renderMicButton', '_renderCameraButton', 'module:raise-hand', 'more', '_renderLeaveButton',
    ]);
  });

  it('renderToggles gives the phone toolbar on a phone only', () => {
    const el = makeView();
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    expect(host.querySelector('.toggles-panel.phone')).not.toBeNull();
  });

  it('the sheet holds the other buttons and one row per menu', () => {
    const el = makeView();
    el._showMoreSheet = true;
    expect(marks(el._renderMoreSheet())).toEqual([
      '_renderWalButton', '_renderScreenShareToolbarButton', 'module:timer',
      '_renderTranscriptionToolbarButton', '_renderConnectionButton',
      'row:audio', 'row:video', 'row:transcription', 'row:connection', 'row:settings',
    ]);
  });

  it('only the open section renders its menu body', () => {
    const el = makeView();
    el._showMoreSheet = true;
    el._sheetSection = 'video';
    const got = marks(el._renderMoreSheet());
    expect(got).toContain('_renderVideoSourcesMenu');
    expect(got).not.toContain('_renderAudioSourcesMenu');
    expect(got.indexOf('_renderVideoSourcesMenu')).toBe(got.indexOf('row:video') + 1);
  });

  it('a menu toggle opens that section of the sheet and no desktop menu', () => {
    const el = makeView();
    el._toggleToolbarMenu('transcription');
    expect(el._showMoreSheet).toBe(true);
    expect(el._sheetSection).toBe('transcription');
    expect(el._showTranscriptionMenu).toBe(false);
    el._toggleToolbarMenu('transcription');
    expect(el._sheetSection).toBeNull();
  });

  it('closeClosables closes the sheet', () => {
    const el = makeView();
    el._showMoreSheet = true;
    el._sheetSection = 'audio';
    el.closeClosables();
    expect(el._showMoreSheet).toBe(false);
    expect(el._sheetSection).toBeNull();
  });
});

describe('phoneGridShape', () => {
  it.each([
    [1, { cols: 1, rows: 1 }],
    [2, { cols: 1, rows: 2 }],
    [3, { cols: 1, rows: 2 }],
    [9, { cols: 1, rows: 2 }],
  ])('%i tiles', (n, shape) => {
    expect(phoneGridShape(n)).toEqual(shape);
  });
});
