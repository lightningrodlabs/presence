// @vitest-environment jsdom
/**
 * The phone toolbar and its sheet (Android test build, 2026-12-15: the
 * full row's buttons were too small to hit, and a wrapped row took too
 * much of the screen).
 */
import { describe, it, expect, vi } from 'vitest';
import { html, render } from 'lit';
import { readFileSync } from 'fs';
import { join } from 'path';

vi.mock('../room/logs-graph', () => ({}));

import '../room/room-view';
import { phoneGridShape, selfTilePlacement } from '../room/layout';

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
    '_renderConnectionMenu', '_renderViewSettingsMenu', '_renderSettingsButton',
  ]) el[m] = mark(m);
  el._renderModuleToolbarButton = (id: string) => mark(`module:${id}`)();
  return el;
}

function marks(t: unknown): string[] {
  const host = document.createElement('div');
  render(t, host);
  return Array.from(host.querySelectorAll('.mark, .more-btn, .hearth-button, .sheet-row')).map(e =>
    e.classList.contains('more-btn') ? 'more' : e.classList.contains('hearth-button') ? 'hearth'
      : e.classList.contains('sheet-row')
      ? `row:${(e as HTMLElement).dataset.section}` : (e as HTMLElement).dataset.mark!,
  );
}

describe('the phone toolbar', () => {
  it('is microphone, camera, hand, More, Leave, and nothing else, in a room with no Hearth', () => {
    const el = makeView();
    expect(marks(el._renderPhoneToolbar())).toEqual([
      '_renderMicButton', '_renderCameraButton', 'module:raise-hand', 'more', '_renderLeaveButton',
    ]);
  });

  it('holds the Hearth after the camera when the room has one (iOS test build, 2026-12-16)', () => {
    const el = makeView();
    el.hearth = {};
    el._hearthUnread = { count: 0, mentioned: false };
    expect(marks(el._renderPhoneToolbar())).toEqual([
      '_renderMicButton', '_renderCameraButton', 'hearth', 'module:raise-hand', 'more', '_renderLeaveButton',
    ]);
  });

  it('renderToggles gives the phone toolbar on a phone only', () => {
    const el = makeView();
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    expect(host.querySelector('.toggles-panel.phone')).not.toBeNull();
    el._phone = false;
    render(el.renderToggles(), host);
    expect(host.querySelector('.toggles-panel.phone')).toBeNull();
    expect(host.querySelector('.toggles-panel')).not.toBeNull();
  });

  it('the Hearth button in the row carries the unread count, and More none', () => {
    const el = makeView();
    el.hearth = {};
    el._hearthUnread = { count: 3, mentioned: false };
    const host = document.createElement('div');
    render(el._renderPhoneToolbar(), host);
    expect(host.querySelector('.hearth-button .hearth-unread')?.textContent).toBe('3');
    expect(host.querySelector('.more-btn .hearth-unread')).toBeNull();
    expect(host.querySelector('.more-btn')?.getAttribute('aria-label')).not.toContain('3');
  });

  it('the Hearth button in the row opens the panel and closes an open sheet', () => {
    const el = makeView();
    el.hearth = {};
    el._hearthUnread = { count: 0, mentioned: false };
    el._showMoreSheet = true;
    el._sheetSection = 'audio';
    const host = document.createElement('div');
    render(el._renderPhoneToolbar(), host);
    (host.querySelector('.hearth-button') as HTMLElement).click();
    expect(el._showAttachmentsPanel).toBe(true);
    expect(el._panelMode).toBe('hearth');
    expect(el._showMoreSheet).toBe(false);
    expect(el._sheetSection).toBeNull();
  });

  it('turning into a phone closes the desktop menus; turning back closes the sheet', () => {
    const el = makeView();
    el._phone = false;
    el._showAudioSources = true;
    el._showViewSettings = true;
    el._phoneQuery = { matches: true };
    el._onPhoneQueryChange();
    expect(el._phone).toBe(true);
    expect(el._showAudioSources).toBe(false);
    expect(el._showViewSettings).toBe(false);
    el._showMoreSheet = true;
    el._sheetSection = 'video';
    el._phoneQuery = { matches: false };
    el._onPhoneQueryChange();
    expect(el._phone).toBe(false);
    expect(el._showMoreSheet).toBe(false);
    expect(el._sheetSection).toBeNull();
  });

  it('the phone query has one listener, taken on connect and dropped on disconnect', () => {
    // jsdom cannot run room-view's full connect, so the two halves are
    // pinned in the source and the listener itself is driven directly.
    const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
    const body = (name: string) => src.slice(src.indexOf(`  ${name}(): void {`), src.indexOf('\n  }\n', src.indexOf(`  ${name}(): void {`)));
    expect(body('connectedCallback')).toContain('this._listenPhoneQuery()');
    expect(body('disconnectedCallback')).toContain("this._phoneQuery?.removeEventListener('change', this._onPhoneQueryChange)");
    expect(body('disconnectedCallback')).toContain('this._phoneQuery = undefined');
    const query = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const matchMedia = vi.fn(() => query);
    vi.stubGlobal('matchMedia', matchMedia);
    try {
      const el = makeView();
      el._phone = false;
      el._listenPhoneQuery();
      el._listenPhoneQuery();
      expect(matchMedia).toHaveBeenCalledTimes(1);
      expect(query.addEventListener).toHaveBeenCalledWith('change', el._onPhoneQueryChange);
      expect(el._phone).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the sheet holds the other buttons and one row per menu, and no Hearth', () => {
    const el = makeView();
    el.hearth = {};
    el._hearthUnread = { count: 0, mentioned: false };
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

describe('selfTilePlacement (iOS test build, 2026-12-16: on a phone the own tile took as much room as a peer)', () => {
  const base = { selfViewHidden: false, phone: true, selfThumbnail: true, otherTileCount: 2 };
  it.each([
    ['a phone with the setting on and others on screen: thumbnail', base, 'thumbnail'],
    ['the setting off: grid', { ...base, selfThumbnail: false }, 'grid'],
    ['not a phone: grid, whatever the setting', { ...base, phone: false }, 'grid'],
    ['alone in the room: grid, so the own tile fills it', { ...base, otherTileCount: 0 }, 'grid'],
    ['Show self off: hidden, before anything else', { ...base, selfViewHidden: true }, 'hidden'],
    ['Show self off and not a phone: hidden', { ...base, selfViewHidden: true, phone: false }, 'hidden'],
  ] as const)('%s', (_name, input, want) => {
    expect(selfTilePlacement(input)).toBe(want);
  });
});

describe('the "Self as small thumbnail" setting', () => {
  function settingsRow(phone: boolean, on: boolean) {
    const el = document.createElement('room-view') as any;
    el.requestUpdate = vi.fn();
    el._phone = phone;
    el._selfThumbnail = on;
    el._host = { kind: 'standalone' };
    const host = document.createElement('div');
    render(el._renderViewSettingsMenu(), host);
    return { el, row: host.querySelector('.self-thumbnail-option') as HTMLElement | null };
  }

  it('is in the call settings on a phone only', () => {
    expect(settingsRow(true, true).row).not.toBeNull();
    expect(settingsRow(false, true).row).toBeNull();
  });

  it('is on by default and a click turns it off and stores that', () => {
    localStorage.removeItem('presence:selfThumbnail');
    const fresh = document.createElement('room-view') as any;
    expect(fresh._selfThumbnail).toBe(true);
    const { el, row } = settingsRow(true, true);
    row!.click();
    expect(el._selfThumbnail).toBe(false);
    expect(localStorage.getItem('presence:selfThumbnail')).toBe('false');
  });
});
