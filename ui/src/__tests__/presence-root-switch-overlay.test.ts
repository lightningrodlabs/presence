// @vitest-environment jsdom
/**
 * A space switch under the Resonance skin shows an "Opening ..." overlay
 * and a Resonance frame, never the bare "loading..." text; the classic
 * path (skin off) is unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LitElement } from 'lit';

vi.mock('../presence-app', () => ({}));
vi.mock('../standalone/standalone-home', () => ({}));
const moss = vi.hoisted(() => ({ on: false }));
vi.mock('../host/moss-host', () => ({
  inMossContext: () => moss.on,
  // Never resolves: the page stays on its loading view.
  connectMossHost: () => new Promise(() => {}),
}));
let releaseConnect: (() => void) | undefined;
const connectStandaloneHost = vi.fn(async (args: any): Promise<any> => {
  await new Promise<void>(r => (releaseConnect = r));
  return { kind: 'standalone', dispose: vi.fn(), switchSpace: args.switchSpace };
});
vi.mock('../host/standalone-host', async importOriginal => {
  const actual = await importOriginal<typeof import('../host/standalone-host')>();
  return {
    spacesApi: actual.spacesApi,
    connectStandaloneHost: (a: unknown) => connectStandaloneHost(a),
    tauriBridge: () => {
      const i = (window as any).__TAURI_INTERNALS__;
      return i ? { invoke: (c: string, a?: unknown) => i.invoke(c, a) } : undefined;
    },
  };
});
vi.mock('../host/media-engine-warmup', () => ({ warmMediaEngine: () => true }));

class StubApp extends LitElement {
  host: any;
  spaceKey = '';
  async leaveCurrentRoom() {}
}
class StubHome extends LitElement {}
customElements.define('presence-app', StubApp);
customElements.define('standalone-home', StubHome);
import '../presence-root';
import { setCachedSpaces, resetSpacesCacheMemory } from '../resonance/spaces-cache';
import { RZ_OPENING_MAX_MS } from '../resonance/skin';

const win = window as any;
const q = (root: Element, sel: string) => root.shadowRoot!.querySelector(sel) as any;
let openSpaceGate: (() => void) | undefined;

function bind(appId: string) {
  win.__HC_TAURI_HOLOCHAIN__ = { INSTALLED_APP_ID: appId };
  win.__TAURI_INTERNALS__ = {
    invoke: vi.fn(async (cmd: string) => {
      if (cmd === 'open_space') await new Promise<void>(r => (openSpaceGate = r));
      if (cmd === 'list_spaces')
        return [
          { app_id: 'presence-a', name: 'Alpha' },
          { app_id: 'presence-b', name: 'Beta' },
        ];
      return null;
    }),
  };
}

beforeEach(() => {
  resetSpacesCacheMemory();
  window.localStorage.clear();
  setCachedSpaces(window.localStorage, [
    { appId: 'presence-a', name: 'Alpha' },
    { appId: 'presence-b', name: 'Beta' },
  ]);
  releaseConnect = undefined;
  openSpaceGate = undefined;
  moss.on = false;
  connectStandaloneHost.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  delete win.__HC_TAURI_HOLOCHAIN__;
  delete win.__TAURI_INTERNALS__;
  document.body.innerHTML = '';
  window.localStorage.clear();
});

async function mountOnSpaceA() {
  bind('presence-a');
  const root = document.createElement('presence-root') as any;
  document.body.appendChild(root);
  await vi.waitFor(() => expect(releaseConnect).toBeDefined());
  releaseConnect!();
  await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
  releaseConnect = undefined;
  q(root, 'presence-app').dispatchEvent(new CustomEvent('presence-ready', { bubbles: true, composed: true }));
  await root.updateComplete;
  return root;
}

describe('space switch overlay', () => {
  it('skin on: the overlay appears at once, a frame replaces the bare loading text, and it ends on presence-ready', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    expect(q(root, 'rz-opening-overlay')).toBeNull();

    const switching = root.switchSpace('presence-b');
    await root.updateComplete;
    // before leave/open_space settled: over the current view
    expect(q(root, 'presence-app')).not.toBeNull();
    expect(q(root, 'rz-opening-overlay').label).toBe('Opening Beta…');

    await vi.waitFor(() => expect(openSpaceGate).toBeDefined());
    win.__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID = 'presence-b';
    openSpaceGate!();
    await switching;
    win.dispatchEvent(new CustomEvent('holochain-rebound', { detail: {} }));
    await vi.waitFor(() => expect(q(root, 'rz-switch-frame')).not.toBeNull());
    expect(q(root, '.notice')).toBeNull();
    expect(q(root, 'rz-switch-frame').current).toBe('presence-b');
    expect(q(root, 'rz-opening-overlay')).not.toBeNull();

    await vi.waitFor(() => expect(releaseConnect).toBeDefined());
    releaseConnect!();
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    expect(q(root, 'rz-opening-overlay')).not.toBeNull();
    q(root, 'presence-app').dispatchEvent(new CustomEvent('presence-ready', { bubbles: true, composed: true }));
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).toBeNull();
  });

  it('the skin is read once: removing the key after load keeps the overlay and the frame', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    window.localStorage.removeItem('presence:skin');
    void root.switchSpace('presence-b');
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).not.toBeNull();
  });

  it('a view that is not the switch target cannot end the overlay', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    void root.switchSpace('presence-b');
    await root.updateComplete;
    // The old view (space a) finishing a late render reports ready.
    q(root, 'presence-app').dispatchEvent(new CustomEvent('presence-ready', { bubbles: true, composed: true }));
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).not.toBeNull();
  });

  it('the overlay is bounded: after RZ_OPENING_MAX_MS it clears and the frame sidebar is clickable', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    void root.switchSpace('presence-b');
    root._view = { kind: 'loading' };
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).not.toBeNull();
    expect(q(root, 'rz-switch-frame').interactive).toBe(false);
    vi.advanceTimersByTime(RZ_OPENING_MAX_MS - 1);
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).not.toBeNull();
    vi.advanceTimersByTime(1);
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).toBeNull();
    expect(q(root, 'rz-switch-frame').interactive).toBe(true);
  });

  it('a space chosen in the frame sidebar after the bound starts a switch', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    root._view = { kind: 'loading' };
    root._openingTimedOut = true;
    const spy = vi.spyOn(root, 'switchSpace').mockResolvedValue(undefined);
    await root.updateComplete;
    q(root, 'rz-switch-frame').dispatchEvent(
      new CustomEvent('rz-open-space', { detail: { appId: 'presence-b' }, bubbles: true, composed: true }),
    );
    expect(spy).toHaveBeenCalledWith('presence-b');
  });

  it('in Moss the loading view is the bare text even when the origin holds the skin key', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    moss.on = true;
    const root = document.createElement('presence-root') as any;
    document.body.appendChild(root);
    await root.updateComplete;
    expect(q(root, 'rz-switch-frame')).toBeNull();
    expect(q(root, '.notice').textContent).toContain('loading...');
  });

  it('going home says "Opening your spaces…"', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    void root.switchSpace(null);
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay').label).toBe('Opening your spaces…');
  });

  it('a failed switch drops the overlay', async () => {
    window.localStorage.setItem('presence:skin', 'resonance');
    const root = await mountOnSpaceA();
    win.__TAURI_INTERNALS__.invoke = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(root.switchSpace('presence-b')).rejects.toThrow('boom');
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).toBeNull();
  });

  it('control, skin off: no overlay, the bare loading text still renders', async () => {
    const root = await mountOnSpaceA();
    void root.switchSpace('presence-b');
    await root.updateComplete;
    expect(q(root, 'rz-opening-overlay')).toBeNull();
    root._view = { kind: 'loading' };
    await root.updateComplete;
    expect(q(root, '.notice').textContent).toContain('loading...');
    expect(q(root, 'rz-switch-frame')).toBeNull();
  });
});
