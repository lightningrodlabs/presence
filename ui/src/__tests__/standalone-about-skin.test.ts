// @vitest-environment jsdom
/**
 * The About box's look switch (`standalone-about.ts`): it shows the stored
 * skin, writes `presence:skin` and calls the injected reload seam (the page
 * reads the skin once per load). The reload is never jsdom's.
 */
import { describe, expect, it, vi } from 'vitest';
import '../standalone/standalone-about';
import type { StandaloneAbout } from '../standalone/standalone-about';
import { SKIN_KEY } from '../resonance/skin';
import { FakeKeyValueStore } from '../store-deps.testing';

async function mount(skin: string | null) {
  const store = new FakeKeyValueStore();
  if (skin !== null) store.setItem(SKIN_KEY, skin);
  const reload = vi.fn();
  const el = document.createElement('standalone-about') as StandaloneAbout;
  el.storage = store as unknown as Storage;
  // The page's look, as `<presence-root>` reads it once and passes down.
  el.skin = skin === 'resonance' ? 'resonance' : 'classic';
  el.reload = reload;
  document.body.appendChild(el);
  await el.updateComplete;
  const sel = el.shadowRoot!.querySelector('#about-look') as HTMLSelectElement;
  return { el, store, reload, sel };
}

describe('About look switch', () => {
  it('shows the page look (the stored value at page load)', async () => {
    expect((await mount('resonance')).sel.value).toBe('resonance');
    expect((await mount(null)).sel.value).toBe('classic');
    expect((await mount('bogus')).sel.value).toBe('classic');
  });
  it('writes presence:skin and reloads', async () => {
    const { store, reload, sel } = await mount(null);
    sel.value = 'resonance';
    sel.dispatchEvent(new Event('change'));
    expect(store.getItem(SKIN_KEY)).toBe('resonance');
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('switching back writes classic', async () => {
    const { store, reload, sel } = await mount('resonance');
    sel.value = 'classic';
    sel.dispatchEvent(new Event('change'));
    expect(store.getItem(SKIN_KEY)).toBe('classic');
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('reads the look once: a store change after load does not change the shown look or the no-op test', async () => {
    const { store, reload, sel, el } = await mount(null);
    store.setItem(SKIN_KEY, 'resonance'); // another window changed it
    el.requestUpdate();
    await el.updateComplete;
    expect(sel.value).toBe('classic');
    sel.value = 'resonance';
    sel.dispatchEvent(new Event('change'));
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('control: choosing the page look neither writes nor reloads', async () => {
    const { store, reload, sel } = await mount('resonance');
    sel.dispatchEvent(new Event('change'));
    expect(store.getItem(SKIN_KEY)).toBe('resonance');
    expect(reload).not.toHaveBeenCalled();
  });
});
