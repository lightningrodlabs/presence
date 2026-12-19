// @vitest-environment jsdom
/**
 * The Resonance home (`<standalone-home skin="resonance">`): the same
 * state and actions as the classic screen, rendered as the design's
 * Home-desktop. Each case has a classic control.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resonanceScopedTokens } from '../tokens';
import '../../standalone/standalone-home';
import type { StandaloneHome } from '../../standalone/standalone-home';
import type { StandaloneBridge } from '../../host/standalone-host';
import { OWN_PROFILE_KEY } from '../../host/standalone-host';
import { FakeKeyValueStore } from '../../store-deps.testing';
import { APP_NAME, APPEARANCE_KEY } from '../skin';
import { encodeShareCode, spaceAppId } from '../../share-code';

const BOOTSTRAP = 'https://bootstrap.example';
const RELAY = 'https://relay.example';

function fakeBridge() {
  const calls: { cmd: string; args?: any }[] = [];
  let spaces = [
    { app_id: 'presence-1', name: 'Riverside Co-op', dna_hash: 'h1', seed: 'a' },
    { app_id: 'presence-2', name: 'Garden allotment', dna_hash: 'h2', seed: 'b' },
  ];
  const bridge: StandaloneBridge = {
    async invoke(cmd, args: any) {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'list_spaces':
          return spaces;
        case 'network_in_use':
          return { bootstrap_url: BOOTSTRAP, relay_url: RELAY };
        case 'join_space': {
          const sp = { app_id: args.appId, name: args.name, dna_hash: 'hn', seed: args.seed };
          spaces = [...spaces, sp];
          return sp;
        }
        default:
          if (cmd.startsWith('plugin:barcode-scanner|')) throw 'no plugin';
          return null;
      }
    },
  };
  return { bridge, calls };
}

async function mount(skin: 'classic' | 'resonance', nickname: string | null = 'Cameron', appearance?: string) {
  const store = new FakeKeyValueStore();
  if (nickname) store.setItem(OWN_PROFILE_KEY, JSON.stringify({ nickname }));
  if (appearance) store.setItem(APPEARANCE_KEY, appearance);
  const { bridge, calls } = fakeBridge();
  const switchSpace = vi.fn(async (_id: string | null) => {});
  const el = document.createElement('standalone-home') as StandaloneHome;
  el.bridge = bridge;
  el.storage = store as unknown as Storage;
  el.switchSpace = switchSpace;
  el.skin = skin;
  document.body.appendChild(el);
  await vi.waitFor(() => expect((el as any)._loaded).toBe(true));
  await vi.waitFor(() => expect((el as any)._canScan).not.toBeUndefined());
  await el.updateComplete;
  return { el, calls, switchSpace, store };
}

const $ = (el: Element, sel: string) => el.shadowRoot!.querySelector(sel) as HTMLElement | null;
const list = (el: Element) => $(el, 'rz-space-list') as any;
const inList = (el: Element, sel: string) => list(el).shadowRoot.querySelector(sel) as HTMLElement | null;

describe('Resonance home', () => {
  it('renders the Resonance sidebar and placeholder, not the classic screen', async () => {
    const { el } = await mount('resonance');
    expect(list(el)).not.toBeNull();
    expect(inList(el, 'h1')!.textContent).toBe(APP_NAME);
    expect(inList(el, 'h1 svg.rz-logo')).not.toBeNull();
    expect($(el, '.rz-placeholder')!.textContent).toContain('Pick a space, or start one with the + button.');
    expect($(el, '.home')).toBeNull();
    expect($(el, '#create-btn')).toBeNull();
  });
  it('control: classic renders the classic screen', async () => {
    const { el } = await mount('classic');
    expect(list(el)).toBeNull();
    expect($(el, '.home')).not.toBeNull();
    expect($(el, '.rz-placeholder')).toBeNull();
  });
  it('lists the spaces and the search filters them by name', async () => {
    const { el } = await mount('resonance');
    const names = () => Array.from(list(el).shadowRoot.querySelectorAll('.space-row .name')).map((n: any) => n.textContent);
    expect(names()).toEqual(['Riverside Co-op', 'Garden allotment']);
    const input = inList(el, '.search input') as HTMLInputElement;
    input.value = 'garden';
    input.dispatchEvent(new Event('input'));
    await list(el).updateComplete;
    expect(names()).toEqual(['Garden allotment']);
  });
  it('clicking a space calls switchSpace with its app id', async () => {
    const { el, switchSpace } = await mount('resonance');
    (list(el).shadowRoot.querySelectorAll('.space-row')[1] as HTMLElement).click();
    await vi.waitFor(() => expect(switchSpace).toHaveBeenCalledWith('presence-2'));
  });
  it('the footer shows the user name; the gear opens About; the name opens the editor', async () => {
    const { el, store } = await mount('resonance');
    expect(inList(el, '.me')!.textContent!.trim()).toBe('Cameron');
    inList(el, '.about-btn')!.click();
    await el.updateComplete;
    expect($(el, 'standalone-about')).not.toBeNull();
    $(el, 'standalone-about')!.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
    await el.updateComplete;
    expect($(el, 'standalone-about')).toBeNull();

    inList(el, '.me-btn')!.click();
    await el.updateComplete;
    const input = $(el, '#name-input') as HTMLInputElement;
    input.value = 'Cam';
    input.dispatchEvent(new Event('input'));
    $(el, '#save-name')!.click();
    await el.updateComplete;
    expect(JSON.parse(store.getItem(OWN_PROFILE_KEY)!).nickname).toBe('Cam');
    expect(inList(el, '.me')!.textContent!.trim()).toBe('Cam');
  });
  it('the + button opens new space and join forms; create takes the classic path', async () => {
    const { el, calls, switchSpace } = await mount('resonance');
    expect($(el, '#create-btn')).toBeNull();
    inList(el, '.new-space')!.click();
    await el.updateComplete;
    expect($(el, '#join-btn')).not.toBeNull();
    expect(($(el, '#new-name-input') as HTMLInputElement).value).toBe('');
    $(el, '#create-btn')!.click();
    await vi.waitFor(() => expect(switchSpace).toHaveBeenCalledTimes(1));
    const join = calls.find(c => c.cmd === 'join_space')!;
    // The field was left empty: the hint's name is used.
    expect(join.args.name).toBe('My space');
    expect(join.args.expectedDnaHash).toBeNull();
    expect(switchSpace).toHaveBeenCalledWith(await spaceAppId(join.args.seed));
  });
  it('joining by pasted code takes the classic path', async () => {
    const { el, calls, switchSpace } = await mount('resonance');
    inList(el, '.new-space')!.click();
    await el.updateComplete;
    const code = encodeShareCode({ v: 1, seed: 'seed-t', dnaHash: 'uhC0kT', name: 'Team', bootstrapUrl: BOOTSTRAP, relayUrl: RELAY });
    const ta = $(el, '#code-input') as HTMLTextAreaElement;
    ta.value = code;
    ta.dispatchEvent(new Event('input'));
    $(el, '#join-btn')!.click();
    await vi.waitFor(() => expect(switchSpace).toHaveBeenCalled());
    expect(calls.some(c => c.cmd === 'join_space' && c.args.name === 'Team')).toBe(true);
  });
  it('a refused code shows the classic refusal message', async () => {
    const { el } = await mount('resonance');
    inList(el, '.new-space')!.click();
    await el.updateComplete;
    const ta = $(el, '#code-input') as HTMLTextAreaElement;
    ta.value = 'garbage';
    ta.dispatchEvent(new Event('input'));
    $(el, '#join-btn')!.click();
    await vi.waitFor(() => expect($(el, '.message')).not.toBeNull());
  });
  it('Scan code shows only where the scanner answers (control: absent here)', async () => {
    const { el } = await mount('resonance');
    inList(el, '.new-space')!.click();
    await el.updateComplete;
    expect($(el, '#scan-btn')).toBeNull();
  });
  it('without a stored name, the name form comes first', async () => {
    const { el } = await mount('resonance', null);
    expect($(el, '#name-input')).not.toBeNull();
  });
  it('the theme follows presence:appearance', async () => {
    expect((await mount('resonance', 'Cameron', 'light')).el.getAttribute('data-theme')).toBe('light');
    expect((await mount('resonance', 'Cameron', 'dark')).el.getAttribute('data-theme')).toBe('dark');
  });
  it('the tokens are scoped to the skin (classic does not carry them)', () => {
    const src = readFileSync(join(__dirname, '../tokens.ts'), 'utf8');
    expect(src).toContain('resonanceScopedTokens');
    expect(resonanceScopedTokens.cssText).toContain(":host([skin='resonance']) {");
    expect(resonanceScopedTokens.cssText).toContain(":host([skin='resonance'][data-theme='light'])");
    expect(resonanceScopedTokens.cssText).not.toMatch(/^\s*:host \{/m);
  });
});

describe('Resonance home on a phone', () => {
  const setWidth = (w: number) => {
    (window as any).innerWidth = w;
    window.dispatchEvent(new Event('resize'));
  };
  it('the spaces list fills the width and the placeholder pane is hidden', async () => {
    setWidth(390);
    try {
      const { el } = await mount('resonance');
      expect(($(el, '.rz-main') as HTMLElement).hidden).toBe(true);
      expect(list(el).getAttribute('layout')).toBe('phone');
    } finally {
      setWidth(1024);
    }
  });
  it('control: on a desktop width the pane shows', async () => {
    const { el } = await mount('resonance');
    expect(($(el, '.rz-main') as HTMLElement).hidden).toBe(false);
  });
});

describe('Escape on the add-space modal', () => {
  it('closes it; control: with it closed (or the key not Escape) nothing changes', async () => {
    const { el } = await mount('resonance');
    const home = el as any;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(home._addOpen).toBe(false);
    home._addOpen = true;
    await el.updateComplete;
    expect($(el, '.rz-modal')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(home._addOpen).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await el.updateComplete;
    expect(home._addOpen).toBe(false);
    expect($(el, '.rz-modal')).toBeNull();
  });

  it('is released when the home is removed', async () => {
    const { el } = await mount('resonance');
    const home = el as any;
    el.remove();
    home._addOpen = true;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(home._addOpen).toBe(true);
  });
});

describe('the classic home renders About through _renderAbout', () => {
  it('opening the logo shows one standalone-about with the home skin', async () => {
    const { el } = await mount('classic');
    $(el, '#about-btn')!.click();
    await el.updateComplete;
    const abouts = el.shadowRoot!.querySelectorAll('standalone-about');
    expect(abouts.length).toBe(1);
    const src = readFileSync(join(__dirname, '../../standalone/standalone-home.ts'), 'utf8');
    expect(src.match(/<standalone-about/g)!.length).toBe(1);
  });
});
