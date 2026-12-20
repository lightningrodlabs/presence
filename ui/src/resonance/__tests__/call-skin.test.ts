// @vitest-environment jsdom
/**
 * The call skin on `<room-view>`: `skin="resonance"` labels the toolbar
 * buttons, forces the square tile view without touching the stored choice,
 * and carries the design's rules in a `:host([skin='resonance'])` block.
 */
import { describe, it, expect, vi } from 'vitest';
import { html, render } from 'lit';
import { readFileSync } from 'fs';
import { join } from 'path';


import '../../room/room-view';
import { RoomView } from '../../room/room-view';
import { resonanceTokens, resonanceSkinTokens } from '../tokens';

function makeView(skin: string) {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el.skin = skin;
  el.streamsStore = { updateMediaDevices: vi.fn(async () => {}) };
  // Buttons without their own aria-label, wrapped in a tooltip as in the toolbar.
  const btn = (label: string, cls = 'toggle-btn') => () =>
    html`<sl-tooltip content=${label}><div class=${cls} tabindex="0"></div></sl-tooltip>`;
  el._renderMicButton = btn('Turn Audio Off');
  el._renderCameraButton = btn('Turn Camera Off');
  el._renderLeaveButton = btn('Leave Call', 'btn-stop');
  for (const m of [
    '_renderWalButton', '_renderScreenShareToolbarButton', '_renderTranscriptionToolbarButton',
    '_renderConnectionButton', '_renderSettingsButton', '_renderHearthToolbarButton',
  ]) el[m] = btn(m, 'toggle-btn btn-off');
  el._renderModuleToolbarButton = (id: string) => btn(id, 'toggle-btn btn-off')();
  return el;
}

function labelled(el: any) {
  const host = document.createElement('div');
  render(el.renderToggles(), host);
  el._applySkinLabels(host);
  return Array.from(host.querySelectorAll('.toggle-btn, .btn-stop')) as HTMLElement[];
}

describe('call skin labels', () => {
  it('every toolbar button has a short data-label and the full text as aria-label', () => {
    const buttons = labelled(makeView('resonance'));
    expect(buttons.length).toBeGreaterThan(3);
    for (const b of buttons) {
      expect(b.getAttribute('aria-label')).toBeTruthy();
      expect(b.dataset.label!.length).toBeLessThanOrEqual(12);
    }
    const byKey = (k: string) =>
      buttons.find((b) => (b.closest('[data-skin-key]') as HTMLElement).dataset.skinKey === k)!;
    expect(byKey('mic').dataset.label).toBe('Mute');
    expect(byKey('mic').getAttribute('aria-label')).toBe('Turn Audio Off');
    expect(byKey('camera').dataset.label).toBe('Camera');
    expect(byKey('share').dataset.label).toBe('Share screen');
    expect(byKey('hearth').dataset.label).toBe('Thread');
    expect(byKey('transcribe').dataset.label).toBe('Transcribe');
    expect(byKey('stats').dataset.label).toBe('Stats');
    expect(byKey('timer').dataset.label).toBe('Timer');
    expect(byKey('settings').dataset.label).toBe('More');
    expect(byKey('leave').dataset.label).toBe('Leave');
    expect(byKey('leave').getAttribute('aria-label')).toBe('Leave Call');
  });

  it('each button gets a Lucide icon; mic and camera icons follow their state', () => {
    const el = makeView('resonance');
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    for (const b of Array.from(host.querySelectorAll('.toggle-btn, .btn-stop'))) {
      expect(b.querySelector('.skin-icon svg'), b.getAttribute('aria-label')!).not.toBeNull();
    }
    const mic = host.querySelector('[data-skin-key=mic] .toggle-btn') as HTMLElement;
    expect((mic.querySelector('.skin-icon') as HTMLElement).dataset.icon).toBe('mic');
    mic.classList.add('btn-off');
    el._applySkinLabels(host);
    expect((mic.querySelector('.skin-icon') as HTMLElement).dataset.icon).toBe('micoff');
    expect(mic.dataset.label).toBe('Unmute');
    expect(mic.hasAttribute('data-skin-on')).toBe(false);
  });

  it('a toggle that is on carries data-skin-on; at rest, mic, camera, More and Leave never do', () => {
    const el = makeView('resonance');
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    const on = (k: string) =>
      (host.querySelector(`[data-skin-key=${k}] .toggle-btn, [data-skin-key=${k}] .btn-stop`) as HTMLElement).hasAttribute('data-skin-on');
    expect(on('hearth')).toBe(false);
    host.querySelector('[data-skin-key=hearth] .toggle-btn')!.classList.remove('btn-off');
    host.querySelector('[data-skin-key=mic] .toggle-btn')!.classList.remove('btn-off');
    el._applySkinLabels(host);
    expect(on('hearth')).toBe(true);
    for (const k of ['mic', 'camera', 'settings', 'leave']) expect(on(k)).toBe(false);
  });

  it('labels and accessible names follow a tooltip that changes (mic toggle)', () => {
    const el = makeView('resonance');
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    const tip = host.querySelector('sl-tooltip')!;
    const btn = tip.querySelector('.toggle-btn') as HTMLElement;
    expect(btn.dataset.label).toBe('Mute');
    tip.setAttribute('content', 'Turn Audio On');
    btn.classList.add('btn-off');
    el._applySkinLabels(host);
    expect(btn.dataset.label).toBe('Unmute');
    expect(btn.getAttribute('aria-label')).toBe('Turn Audio On');
  });

  it('a button\'s own template aria-label stays the source', () => {
    const el = makeView('resonance');
    const host = document.createElement('div');
    host.innerHTML = '<div class="toggles-panel"><sl-tooltip content="tip"><div class="toggle-btn" aria-label="Own"></div></sl-tooltip></div>';
    el._applySkinLabels(host);
    const b = host.querySelector('.toggle-btn') as HTMLElement;
    expect(b.dataset.label).toBe('Own');
    expect(b.getAttribute('aria-label')).toBe('Own');
  });

  it('the classic skin has no data-label (control)', () => {
    const el = makeView('classic');
    const buttons = labelled(el);
    expect(buttons.length).toBeGreaterThan(3);
    for (const b of buttons) {
      expect(b.hasAttribute('data-label')).toBe(false);
      expect(b.querySelector('.skin-icon')).toBeNull();
    }
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    expect(host.querySelector('.skin-slot')).toBeNull();
  });
});

describe('call skin square view', () => {
  it('forces square tiles whatever is stored, and writes nothing', () => {
    window.localStorage.setItem('presence:circleView', 'true');
    const el = makeView('resonance');
    el._circleViewStored = true;
    expect(el._circleView).toBe(false);
    expect(window.localStorage.getItem('presence:circleView')).toBe('true');
  });

  it('classic keeps the stored circle view (control)', () => {
    const el = makeView('classic');
    el._circleViewStored = true;
    expect(el._circleView).toBe(true);
    el._circleViewStored = false;
    expect(el._circleView).toBe(false);
  });
});

describe('call skin styles', () => {
  const src = readFileSync(join(__dirname, '../../room/room-view.ts'), 'utf8');
  const rule = (sel: string) => {
    const i = src.indexOf(`:host([skin='resonance']) ${sel} {`);
    expect(i, sel).toBeGreaterThan(-1);
    return src.slice(i, src.indexOf('}', i));
  };

  it('the people list is readable on --bg-chrome: group headings and dividers (owner report 2026-12-19)', () => {
    // Classic colours these #0d1543, for its light-blue panel; under the
    // skin the panel is dark and they could not be read. The close row and
    // tab strip are replaced by the skin's own header (room-view-hearth-render.test.ts).
    expect(rule('.connectivity-title')).toContain('color: var(--mute)');
    expect(rule('.divider')).toContain('background: var(--line)');
    // Control: classic keeps its navy.
    expect(src).toMatch(/\n      \.connectivity-title \{[^}]*color: #0d1543/);
  });

  it('toggle buttons: 48px, radius 16, --raised', () => {
    const r = rule('.toggle-btn');
    expect(r).toMatch(/width:\s*48px/);
    expect(r).toMatch(/border-radius:\s*16px/);
    expect(r).toContain('var(--raised)');
  });
  it('the leave button is --danger', () => {
    expect(rule('.btn-stop')).toContain('var(--danger)');
  });
  it('tiles: radius 16 and --tile-gradient', () => {
    const r = rule('.video-container');
    expect(r).toMatch(/border-radius:\s*16px/);
    expect(r).toContain('var(--tile-gradient)');
  });
  it('the name label: #000000b3, radius 8', () => {
    const r = rule('.tile-meta.square avatar-with-nickname');
    expect(r).toContain('#000000b3');
    expect(r).toMatch(/border-radius:\s*8px/);
  });
  it('labels render from data-label at 11/600 --ink-2, in a column no wider than 74px', () => {
    expect(rule('.toggle-btn::before,\n      :host([skin=\'resonance\']) .btn-stop::before')).toMatch(/width:\s*74px/);
    expect(rule('.skin-slot')).toMatch(/width:\s*74px/);
    const r = rule('.toggle-btn::before,\n      :host([skin=\'resonance\']) .btn-stop::before');
    expect(r).toContain('attr(data-label)');
    expect(r).toContain('var(--ink-2)');
    expect(r).toMatch(/font-size:\s*11px/);
    expect(r).toMatch(/font-weight:\s*600/);
  });
  it('the toolbar is a full-width bar: --bg-chrome, 1px --line top border, centered, flush bottom', () => {
    const r = rule('.toggles-panel');
    expect(r).toContain('var(--bg-chrome)');
    expect(r).toMatch(/border-top:\s*1px solid var\(--line\)/);
    expect(r).toMatch(/left:\s*0/);
    expect(r).toMatch(/right:\s*var\(--side-panel-width, 0px\)/);
    expect(r).toMatch(/bottom:\s*0/);
    expect(r).toMatch(/border-radius:\s*0/);
    expect(r).toMatch(/max-width:\s*none/);
    expect(r).toMatch(/justify-content:\s*center/);
  });
  it('the classic toolbar is still the floating pill (control)', () => {
    const i = src.indexOf('      .toggles-panel {');
    const classic = src.slice(i, src.indexOf('}', i));
    expect(classic).toContain('border-radius: 37px');
    expect(classic).toContain('background: #0e142c');
  });
  it('the call stays dark: the tokens are scoped to the skin on the host', () => {
    expect(src).toMatch(/static styles = \[\s*resonanceSkinTokens/);
    expect(src).not.toMatch(/static styles = \[\s*resonanceTokens/);
  });
  it('skin rules do not draw on .toggle-btn::after (the intent badge owns it)', () => {
    expect(src).not.toMatch(/\[skin='resonance'\][^{]*\.toggle-btn::after/);
    expect(src).toMatch(/\.intent-badge::after \{/);
  });
  it('only Leave is red: no skin rule colours .btn-off, the on state takes the accent', () => {
    expect(src).not.toMatch(/\[skin='resonance'\][^{]*\.btn-off/);
    const on = rule('.toggle-btn[data-skin-on]');
    expect(on).toContain('var(--accent)');
    expect(on).toContain('var(--on-accent)');
    expect(rule('.toggle-btn')).toContain('var(--raised)');
    expect(rule('.toggle-btn')).toContain('var(--ink)');
  });
  it('the font, the flat room background and the header room name', () => {
    const host = src.indexOf(":host([skin='resonance']) {");
    expect(host).toBeGreaterThan(-1);
    const h = src.slice(host, src.indexOf('}', host));
    expect(h).toContain('font-family: var(--font)');
    expect(h).toContain('background: var(--bg)');
    const f = rule('.primary-font,\n      :host([skin=\'resonance\']) .secondary-font,\n      :host([skin=\'resonance\']) .tertiary-font,\n      :host([skin=\'resonance\']) avatar-with-nickname');
    expect(f).toContain('var(--font)');
    const n = rule('.room-name');
    expect(n).toContain('var(--font)');
    expect(n).toContain('top: calc(14px + env(safe-area-inset-top, 0px))');
    expect(n).toContain('var(--ink)');
    expect(n).toMatch(/font-weight:\s*700/);
    expect(rule('.room-people')).toContain('var(--mute)');
  });
  it('the chevron sub-button sits on --line-strong and the classic icons are hidden', () => {
    expect(rule('.toggle-sub-btn')).toContain('var(--line-strong)');
    expect(rule('.toggle-btn-icon,\n      :host([skin=\'resonance\']) .hangup-icon')).toContain('display: none');
  });
});

/** Selectors whose block sets a Resonance custom property. */
function tokenSelectors(cssText: string): string[] {
  const out: string[] = [];
  for (const m of cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/--surface\s*:/.test(m[2])) out.push(m[1].trim());
  }
  return out;
}

describe('the room view sets no Resonance token outside the skin', () => {
  const sheets = ((RoomView as any).styles as any[]).flat(Infinity);
  const tokenText = sheets
    .map((x) => x.cssText as string)
    .filter((t) => /--surface\s*:/.test(t))
    .join('\n');

  it('every block that sets a token is scoped to skin=resonance', () => {
    const selectors = tokenSelectors(tokenText);
    expect(selectors.length).toBeGreaterThan(0);
    for (const sel of selectors) expect(sel).toContain("[skin='resonance']");
  });

  it('negative control: the unscoped token sheet is flagged by the same check', () => {
    const sels = tokenSelectors(resonanceTokens.cssText);
    expect(sels.some((s) => !s.includes("[skin='resonance']"))).toBe(true);
  });

  it('the scoped dark values equal the appendix dark block', () => {
    const body = (t: string) => /\{([^{}]*)\}/.exec(t)![1].replace(/\s+/g, ' ').trim();
    expect(body(resonanceSkinTokens.cssText)).toBe(body(resonanceTokens.cssText));
  });
});

describe('call skin: view shape picker', () => {
  function settings(skin: string) {
    const el = document.createElement('room-view') as any;
    el.requestUpdate = vi.fn();
    el.skin = skin;
    el._host = { kind: 'standalone' };
    const host = document.createElement('div');
    render(el._renderViewSettingsMenu(), host);
    return host;
  }
  it('is hidden under the skin and shown in classic', () => {
    expect(settings('resonance').querySelectorAll('.view-shape-option').length).toBe(0);
    expect(settings('classic').querySelectorAll('.view-shape-option').length).toBe(2);
  });
  it('the Layout section keeps speaker view and the strip under the skin', () => {
    const host = settings('resonance');
    expect(host.textContent).toContain('Layout');
    expect(host.querySelector('.speaker-view-option')).not.toBeNull();
    expect(host.querySelector('.video-off-strip-option')).not.toBeNull();
  });
});

describe('call skin: an absent button leaves no column', () => {
  // The stand-alone host has no assets, so the asset button renders nothing;
  // its empty 74px column was a gap between Hand and Share screen (owner's
  // run, 2026-12-18).
  for (const empty of ['', undefined, null]) {
    it(`a button that renders ${JSON.stringify(empty)} has no slot`, () => {
      const el = makeView('resonance');
      el._renderWalButton = () => empty;
      const host = document.createElement('div');
      render(el.renderToggles(), host);
      expect(host.querySelector('[data-skin-key=wal]')).toBeNull();
      expect(host.querySelector('[data-skin-key=share]')).not.toBeNull();
    });
  }
  it('control: a present button keeps its slot', () => {
    const host = document.createElement('div');
    render(makeView('resonance').renderToggles(), host);
    expect(host.querySelector('[data-skin-key=wal]')).not.toBeNull();
  });
});

describe('call skin on a phone', () => {
  function phoneView(skin: string) {
    const el = makeView(skin);
    el._phone = true;
    el._audioInputDevices = { value: [{ deviceId: 'default', label: 'Default' }, { deviceId: 'a', label: 'AirPods Pro' }] };
    el._audioInputId = { value: 'a' };
    el._videoInputDevices = { value: [{ deviceId: 'v', label: 'Front camera' }] };
    el._videoInputId = { value: undefined };
    return el;
  }
  const keys = (host: Element) =>
    Array.from(host.querySelectorAll('[data-skin-key]')).map((n) => (n as HTMLElement).dataset.skinKey);

  it("the phone row is the design's six, each in a labelled slot", () => {
    const el = phoneView('resonance');
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    expect(keys(host)).toEqual(['mic', 'camera', 'hearth', 'hand', 'more', 'leave']);
    const label = (k: string) => (host.querySelector(`[data-skin-key=${k}] .toggle-btn, [data-skin-key=${k}] .btn-stop`) as HTMLElement).dataset.label;
    expect(label('hearth')).toBe('Thread');
    expect(label('hand')).toBe('Hand');
    expect(label('more')).toBe('More');
    expect(label('leave')).toBe('Leave');
  });

  it('control: the classic phone row has no skin slots and no labels', () => {
    const el = phoneView('classic');
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    expect(keys(host)).toEqual([]);
    expect(host.querySelector('[data-label]')).toBeNull();
  });

  it('the More sheet has the grid, Devices (with the current names) and This call', () => {
    const el = phoneView('resonance');
    const host = document.createElement('div');
    render(el._renderMoreSheet(), host);
    el._applySkinLabels(host);
    expect(host.querySelector('.sheet-grabber')).not.toBeNull();
    expect(host.querySelector('.sheet-title')!.textContent).toBe('More');
    expect(keys(host.querySelector('.sheet-grid')!)).toEqual(['share', 'timer', 'transcribe', 'wal']);
    const labels = Array.from(host.querySelectorAll('.sheet-grid .toggle-btn')).map((b) => (b as HTMLElement).dataset.label);
    expect(labels).toEqual(['Share screen', 'Timer', 'Transcribe', 'Asset']);
    expect(Array.from(host.querySelectorAll('.sheet-heading')).map((h) => h.textContent)).toEqual(['Devices', 'This call']);
    const sub = (s: string) => host.querySelector(`[data-section=${s}] .row-sub`)!.textContent;
    expect(sub('audio')).toBe('AirPods Pro');
    expect(sub('video')).toBe('Front camera');
    expect(sub('connection')).toBe('Details and logs, for troubleshooting');
    expect(host.querySelector('.own-video')!.getAttribute('aria-checked')).toBe('true');
  });

  it('a button that renders nothing has no tile', () => {
    const el = phoneView('resonance');
    el._renderWalButton = () => '';
    const host = document.createElement('div');
    render(el._renderMoreSheet(), host);
    expect(keys(host.querySelector('.sheet-grid')!)).toEqual(['share', 'timer', 'transcribe']);
  });

  it('"Show my own video" switches self view between hidden and thumbnail', () => {
    window.localStorage.clear();
    const el = phoneView('resonance');
    const host = document.createElement('div');
    render(el._renderMoreSheet(), host);
    (host.querySelector('.own-video') as HTMLElement).click();
    expect(el._selfView).toBe('hidden');
    render(el._renderMoreSheet(), host);
    expect(host.querySelector('.own-video')!.getAttribute('aria-checked')).toBe('false');
    (host.querySelector('.own-video') as HTMLElement).click();
    expect(el._selfView).toBe('thumbnail');
    window.localStorage.clear();
  });

  it('a device row opens its menu body in the sheet', async () => {
    const el = phoneView('resonance');
    el._renderAudioSourcesMenu = () => html`<div class="menu-body">m</div>`;
    const host = document.createElement('div');
    await el._toggleSheetSection('audio');
    render(el._renderMoreSheet(), host);
    expect(host.querySelector('.sheet-section .menu-body')).not.toBeNull();
    expect(el.streamsStore.updateMediaDevices).toHaveBeenCalled();
  });

  it('control: the classic sheet is the old one (no grabber, no Devices heading)', () => {
    const el = phoneView('classic');
    const host = document.createElement('div');
    render(el._renderMoreSheet(), host);
    expect(host.querySelector('.sheet-buttons')).not.toBeNull();
    expect(host.querySelector('.sheet-grabber')).toBeNull();
    expect(host.querySelector('.sheet-heading')).toBeNull();
  });
});

describe('call skin: minimizing the call', () => {
  function view(skin: string, phone: boolean, canMinimize = true) {
    const el = makeView(skin) as any;
    el._phone = phone;
    el.canMinimize = canMinimize;
    el._circleView = true;
    el._renderMoreButton = () => html``;
    return el;
  }
  const keys = (host: Element) =>
    Array.from(host.querySelectorAll('[data-skin-key]')).map((n) => (n as HTMLElement).dataset.skinKey);

  it('the desktop skin toolbar has a Minimize column before Leave', () => {
    const el = view('resonance', false);
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    const k = keys(host);
    expect(k.slice(-2)).toEqual(['minimize', 'leave']);
    const btn = host.querySelector('[data-skin-key=minimize] .toggle-btn') as HTMLElement;
    expect(btn.dataset.label).toBe('Minimize');
  });

  it('control: no Minimize column where the call cannot minimize', () => {
    const el = view('resonance', false, false);
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    expect(host.querySelector('[data-skin-key=minimize] .toggle-btn')).toBeNull();
  });

  it('the skin phone row has no minimize button; the back arrow minimizes', () => {
    const el = view('resonance', true);
    const row = document.createElement('div');
    render(el.renderToggles(), row);
    expect(row.querySelector('.minimize-call')).toBeNull();
    const host = document.createElement('div');
    render(el._renderSkinBack(), host);
    const back = host.querySelector('.skin-back') as HTMLElement;
    expect(back).not.toBeNull();
    const fired: any[] = [];
    el.addEventListener('minimize-call', (e: CustomEvent) => fired.push(e.detail));
    back.click();
    // The skin's tiles are always square, whatever the stored shape.
    expect(fired).toEqual([{ shape: 'rectangle' }]);
  });

  it('control: no back arrow in classic or where the call cannot minimize', () => {
    for (const el of [view('classic', true), view('resonance', true, false)]) {
      const host = document.createElement('div');
      render(el._renderSkinBack(), host);
      expect(host.querySelector('.skin-back')).toBeNull();
    }
  });
});
