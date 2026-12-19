// @vitest-environment jsdom
/**
 * The About box under the Resonance skin (`standalone-about.ts`): the
 * temporary mark and APP_NAME replace the Presence logo and title; classic
 * keeps the logo. The select keeps `appearance: none` in both skins.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { render } from 'lit';
import '../standalone/standalone-about';
import type { StandaloneAbout } from '../standalone/standalone-about';
import { APP_NAME } from '../resonance/skin';
import { rzLogo } from '../resonance/icon';
import { FakeKeyValueStore } from '../store-deps.testing';

async function mount(skin?: string) {
  const el = document.createElement('standalone-about') as StandaloneAbout;
  el.storage = new FakeKeyValueStore() as unknown as Storage;
  if (skin) el.skin = skin as 'resonance';
  document.body.appendChild(el);
  await el.updateComplete;
  return el;
}

describe('About box skin', () => {
  it('resonance shows APP_NAME, the mark and "Built on Presence", not the logo', async () => {
    const el = await mount('resonance');
    const r = el.shadowRoot!;
    expect(r.querySelector('#about-title')!.textContent).toBe(APP_NAME);
    expect(r.querySelector('svg.rz-logo')).not.toBeNull();
    expect(r.querySelector('img.logo')).toBeNull();
    expect(r.querySelector('#about-built-on')!.textContent).toBe('Built on Presence');
    expect(el.getAttribute('skin')).toBe('resonance');
  });
  it('control: classic shows the Presence logo and "presence"', async () => {
    const el = await mount();
    const r = el.shadowRoot!;
    expect(r.querySelector('#about-title')!.textContent).toBe('presence');
    expect(r.querySelector('img.logo')).not.toBeNull();
    expect(r.querySelector('svg.rz-logo')).toBeNull();
    expect(r.querySelector('#about-built-on')).toBeNull();
  });
  it('the mark is three arcs and a dot in the accent at stroke 1.8', () => {
    const d = document.createElement('div');
    render(rzLogo(32), d);
    const s = d.querySelector('svg')!;
    expect(s.getAttribute('width')).toBe('32');
    expect(s.getAttribute('stroke-width')).toBe('1.8');
    expect(s.getAttribute('stroke')).toContain('--accent');
    expect(s.querySelectorAll('path').length).toBe(3);
    expect(s.querySelectorAll('circle').length).toBe(1);
  });
  it('source pin: the select is appearance none in both skins', () => {
    const src = readFileSync(join(process.cwd(), 'src/standalone/standalone-about.ts'), 'utf8');
    expect(src).toMatch(/\n\s+select \{[^}]*\bappearance: none/);
    expect(src).toMatch(/:host\(\[skin='resonance'\]\) select \{[^}]*\bappearance: none/);
    // control: the pattern does not match a select block without it
    expect(/\n\s+select \{[^}]*\bappearance: none/.test('\n  select { color: red; }')).toBe(false);
  });
});
