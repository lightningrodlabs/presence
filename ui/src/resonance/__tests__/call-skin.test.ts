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

vi.mock('../../room/logs-graph', () => ({}));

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
  ]) el[m] = btn(m);
  el._renderModuleToolbarButton = (id: string) => btn(id)();
  return el;
}

function labelled(el: any) {
  const host = document.createElement('div');
  render(el.renderToggles(), host);
  el._applySkinLabels(host);
  return Array.from(host.querySelectorAll('.toggle-btn, .btn-stop')) as HTMLElement[];
}

describe('call skin labels', () => {
  it('every toolbar button has a data-label equal to its aria-label', () => {
    const buttons = labelled(makeView('resonance'));
    expect(buttons.length).toBeGreaterThan(3);
    for (const b of buttons) {
      expect(b.getAttribute('aria-label')).toBeTruthy();
      expect(b.dataset.label).toBe(b.getAttribute('aria-label'));
    }
  });

  it('labels and accessible names follow a tooltip that changes (mic toggle)', () => {
    const el = makeView('resonance');
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    el._applySkinLabels(host);
    const tip = host.querySelector('sl-tooltip')!;
    const btn = tip.querySelector('.toggle-btn') as HTMLElement;
    expect(btn.dataset.label).toBe('Turn Audio Off');
    tip.setAttribute('content', 'Turn Audio On');
    el._applySkinLabels(host);
    expect(btn.dataset.label).toBe('Turn Audio On');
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
    const buttons = labelled(makeView('classic'));
    expect(buttons.length).toBeGreaterThan(3);
    for (const b of buttons) expect(b.hasAttribute('data-label')).toBe(false);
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
  it('labels render from data-label at 11/600 --ink-2', () => {
    const r = rule('.toggle-btn::before');
    expect(r).toContain('attr(data-label)');
    expect(r).toContain('var(--ink-2)');
    expect(r).toMatch(/font-size:\s*11px/);
    expect(r).toMatch(/font-weight:\s*600/);
  });
  it('the call stays dark: the tokens are scoped to the skin on the host', () => {
    expect(src).toMatch(/static styles = \[\s*resonanceSkinTokens/);
    expect(src).not.toMatch(/static styles = \[\s*resonanceTokens/);
  });
  it('skin rules do not draw on .toggle-btn::after (the intent badge owns it)', () => {
    expect(src).not.toMatch(/\[skin='resonance'\][^{]*\.toggle-btn::after/);
    expect(src).toMatch(/\.intent-badge::after \{/);
  });
  it('the off state has its own skin background, after the generic button rule', () => {
    const off = src.indexOf(":host([skin='resonance']) .toggle-btn.btn-off {");
    const generic = src.indexOf(":host([skin='resonance']) .toggle-btn {");
    expect(off).toBeGreaterThan(generic);
    expect(src.slice(off, src.indexOf('}', off))).toContain('var(--danger-bg)');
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
    return host.textContent!;
  }
  it('is hidden under the skin and shown in classic', () => {
    expect(settings('resonance')).not.toContain('View Shape');
    expect(settings('classic')).toContain('View Shape');
  });
});
