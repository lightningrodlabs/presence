// @vitest-environment jsdom
/**
 * `<presence-root>` (`ui/src/presence-root.ts`): which element it renders
 * for each host kind, and that a rebind of the window to another space
 * replaces `<presence-app>` (keyed on the app id) instead of reusing it.
 * `<presence-app>` and `<standalone-home>` are stand-ins here (their own
 * suites cover them); the stand-alone host's connect is stubbed, since it
 * reaches the conductor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LitElement } from 'lit';

vi.mock('../presence-app', () => ({}));
vi.mock('../standalone/standalone-home', () => ({}));
vi.mock('../host/moss-host', () => ({
  inMossContext: () => false,
  connectMossHost: vi.fn(),
}));
const connectStandaloneHost = vi.fn(async (_args: unknown) => ({
  kind: 'standalone',
  appId: (window as any).__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID,
}));
vi.mock('../host/standalone-host', () => ({
  connectStandaloneHost: (args: unknown) => connectStandaloneHost(args),
  tauriBridge: () => ({ invoke: async () => null }),
}));

class StubApp extends LitElement {
  host: any;
}
class StubHome extends LitElement {
  bridge: any;
  storage: any;
}
customElements.define('presence-app', StubApp);
customElements.define('standalone-home', StubHome);

import '../presence-root';

const win = window as any;

function bind(appId: string) {
  win.__HC_TAURI_HOLOCHAIN__ = { INSTALLED_APP_ID: appId };
  win.__TAURI_INTERNALS__ = { invoke: async () => null };
}

function rebind(appId: string | null) {
  win.__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID = appId ?? '';
  window.dispatchEvent(new CustomEvent('holochain-rebound', { detail: { installedAppId: appId } }));
}

const q = (root: Element, sel: string) => root.shadowRoot!.querySelector(sel) as any;

beforeEach(() => {
  connectStandaloneHost.mockClear();
});

afterEach(() => {
  delete win.__HC_TAURI_HOLOCHAIN__;
  delete win.__TAURI_INTERNALS__;
  document.body.innerHTML = '';
});

async function mount() {
  const el = document.createElement('presence-root');
  document.body.appendChild(el);
  return el;
}

describe('presence-root', () => {
  it('a rebind to another space removes the old <presence-app> and creates a new one', async () => {
    bind('presence-a');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')?.host?.appId).toBe('presence-a'));
    const first = q(root, 'presence-app');

    rebind('presence-b');
    await vi.waitFor(() => expect(q(root, 'presence-app')?.host?.appId).toBe('presence-b'));
    const second = q(root, 'presence-app');
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(connectStandaloneHost).toHaveBeenCalledTimes(2);
  });

  it('<presence-app> is keyed on the app id: a new id never reuses the element', async () => {
    // The rebind path above passes through 'loading', which removes the
    // element on its own; this drives app -> app directly, so it fails
    // without `keyed` (Lit would reuse the element and only set .host).
    bind('presence-a');
    const root = (await mount()) as any;
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    const first = q(root, 'presence-app');
    root._view = { kind: 'app', key: 'presence-b', host: { appId: 'presence-b' } };
    await root.updateComplete;
    expect(q(root, 'presence-app')).not.toBe(first);
    expect(first.isConnected).toBe(false);
    root._view = { kind: 'app', key: 'presence-b', host: { appId: 'presence-b', again: true } };
    const second = q(root, 'presence-app');
    await root.updateComplete;
    expect(q(root, 'presence-app')).toBe(second);
  });

  it('a rebind with a null id renders the home screen', async () => {
    bind('presence-a');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    const app = q(root, 'presence-app');

    rebind(null);
    await vi.waitFor(() => expect(q(root, 'standalone-home')).not.toBeNull());
    expect(q(root, 'presence-app')).toBeNull();
    expect(app.isConnected).toBe(false);
    expect(q(root, 'standalone-home').bridge).toBeDefined();
    expect(q(root, 'standalone-home').storage).toBe(window.localStorage);
  });

  it('an unbound window starts on the home screen', async () => {
    bind('');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'standalone-home')).not.toBeNull());
    expect(connectStandaloneHost).not.toHaveBeenCalled();
  });

  it('with neither Moss nor the app, it says what Presence needs', async () => {
    const root = await mount();
    await vi.waitFor(() => expect(q(root, '.unsupported')).not.toBeNull());
    expect(q(root, '.unsupported').textContent).toMatch(/Presence needs Moss or the Presence app/);
    expect(q(root, 'presence-app')).toBeNull();
  });

  it('stops following rebinds once removed', async () => {
    bind('presence-a');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    root.remove();
    rebind('presence-b');
    await new Promise(r => setTimeout(r, 0));
    expect(connectStandaloneHost).toHaveBeenCalledTimes(1);
  });
});
