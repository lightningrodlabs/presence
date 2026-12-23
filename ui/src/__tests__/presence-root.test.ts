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
// Hot reload only works inside a weave dev context. `hotReload.run` is
// what the Moss iframe script does when it is evaluated.
const hotReload = { run: vi.fn(async (): Promise<void> => {}) };
vi.mock('@theweave/api', async importOriginal => ({
  ...(await importOriginal<typeof import('@theweave/api')>()),
  initializeHotReload: () => hotReload.run(),
}));
const moss = {
  inMoss: false,
  connect: vi.fn(async (_services: unknown): Promise<unknown> => ({ kind: 'moss', view: { type: 'main' } })),
};
vi.mock('../host/moss-host', () => ({
  inMossContext: () => moss.inMoss,
  connectMossHost: (services: unknown) => moss.connect(services),
}));
const connectStandaloneHost = vi.fn(async (args: any): Promise<any> => ({
  kind: 'standalone',
  appId: (window as any).__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID,
  dispose: vi.fn(),
  switchSpace: args.switchSpace,
}));
vi.mock('../host/standalone-host', async importOriginal => {
  const actual = await importOriginal<typeof import('../host/standalone-host')>();
  return {
    spacesApi: actual.spacesApi,
    connectStandaloneHost: (args: unknown) => connectStandaloneHost(args),
    tauriBridge: () => {
      const internals = (window as any).__TAURI_INTERNALS__;
      return internals ? { invoke: (cmd: string, args?: unknown) => internals.invoke(cmd, args) } : undefined;
    },
  };
});

const warm = vi.fn(() => true);
vi.mock('../host/media-engine-warmup', () => ({ warmMediaEngine: () => warm() }));

/** Order of what the page did, across the stub app and the bridge. */
const trail: string[] = [];

class StubApp extends LitElement {
  host: any;
  async leaveCurrentRoom() {
    trail.push('leave-start');
    await new Promise(r => setTimeout(r, 0));
    trail.push('leave-done');
  }
}
class StubHome extends LitElement {
  bridge: any;
  storage: any;
  switchSpace: any;
}
customElements.define('presence-app', StubApp);
customElements.define('standalone-home', StubHome);

import '../presence-root';

const win = window as any;

function bind(appId: string) {
  win.__HC_TAURI_HOLOCHAIN__ = { INSTALLED_APP_ID: appId };
  win.__TAURI_INTERNALS__ = {
    invoke: vi.fn(async (cmd: string, args?: any) => {
      trail.push(`${cmd}:${args?.appId ?? ''}`);
      return null;
    }),
  };
}

function rebind(appId: string | null) {
  win.__HC_TAURI_HOLOCHAIN__.INSTALLED_APP_ID = appId ?? '';
  window.dispatchEvent(new CustomEvent('holochain-rebound', { detail: { installedAppId: appId } }));
}

const q = (root: Element, sel: string) => root.shadowRoot!.querySelector(sel) as any;

beforeEach(() => {
  connectStandaloneHost.mockClear();
  moss.connect.mockClear();
  warm.mockClear();
  moss.inMoss = false;
  hotReload.run.mockReset();
  hotReload.run.mockImplementation(async () => {});
  trail.length = 0;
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
  it('the stand-alone app warms the media engine on the home screen and in a space; Moss does not', async () => {
    bind('');
    const home = await mount();
    await vi.waitFor(() => expect(q(home, 'standalone-home')).not.toBeNull());
    expect(warm).toHaveBeenCalled();
    document.body.innerHTML = '';
    warm.mockClear();

    bind('presence-a');
    const space = await mount();
    await vi.waitFor(() => expect(q(space, 'presence-app')).not.toBeNull());
    expect(warm).toHaveBeenCalled();
    document.body.innerHTML = '';
    delete win.__HC_TAURI_HOLOCHAIN__;
    delete win.__TAURI_INTERNALS__;
    warm.mockClear();

    moss.inMoss = true;
    const inMoss = await mount();
    await vi.waitFor(() => expect(q(inMoss, 'presence-app')).not.toBeNull());
    expect(warm).not.toHaveBeenCalled();
  });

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

  it('the home screen gets skin="resonance" only when presence:skin says so', async () => {
    bind('');
    window.localStorage.setItem('presence:skin', 'resonance');
    try {
      const on = await mount();
      await vi.waitFor(() => expect(q(on, 'standalone-home')).not.toBeNull());
      expect(q(on, 'standalone-home').getAttribute('skin')).toBe('resonance');
      document.body.innerHTML = '';
      window.localStorage.removeItem('presence:skin');
      const off = await mount();
      await vi.waitFor(() => expect(q(off, 'standalone-home')).not.toBeNull());
      expect(q(off, 'standalone-home').getAttribute('skin')).toBe('classic');
    } finally {
      window.localStorage.removeItem('presence:skin');
    }
  });

  it('an unbound window starts on the home screen', async () => {
    bind('');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'standalone-home')).not.toBeNull());
    expect(connectStandaloneHost).not.toHaveBeenCalled();
  });

  it('a dev build in Moss (served from localhost) loads the Moss API before it decides', async () => {
    // `npm run start:moss`: no `applet:` protocol and no Moss API until
    // the iframe script ran, so the Moss check is false at first.
    hotReload.run.mockImplementation(async () => {
      moss.inMoss = true;
    });
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')?.host?.kind).toBe('moss'));
    expect(q(root, '.unsupported')).toBeNull();
    expect(hotReload.run).toHaveBeenCalledTimes(1);
  });

  it('the stand-alone app and a page already in Moss do not ask for the Moss iframe script', async () => {
    bind('presence-a');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    expect(hotReload.run).not.toHaveBeenCalled();
    root.remove();
    delete win.__HC_TAURI_HOLOCHAIN__;
    delete win.__TAURI_INTERNALS__;

    moss.inMoss = true;
    const inMoss = await mount();
    await vi.waitFor(() => expect(q(inMoss, 'presence-app')?.host?.kind).toBe('moss'));
    expect(hotReload.run).not.toHaveBeenCalled();
  });

  it('a hot reload that fails (no Moss around the page) still ends in the notice', async () => {
    hotReload.run.mockRejectedValue(new Error('no iframe kind'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const root = await mount();
      await vi.waitFor(() => expect(q(root, '.unsupported')).not.toBeNull());
    } finally {
      warn.mockRestore();
    }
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

  it('disposes each dropped host exactly once', async () => {
    bind('presence-a');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')?.host?.appId).toBe('presence-a'));
    const hostA = q(root, 'presence-app').host;

    rebind('presence-b');
    await vi.waitFor(() => expect(q(root, 'presence-app')?.host?.appId).toBe('presence-b'));
    const hostB = q(root, 'presence-app').host;
    expect(hostA.dispose).toHaveBeenCalledTimes(1);
    expect(hostB.dispose).not.toHaveBeenCalled();

    rebind(null);
    await vi.waitFor(() => expect(q(root, 'standalone-home')).not.toBeNull());
    expect(hostB.dispose).toHaveBeenCalledTimes(1);

    rebind('presence-c');
    await vi.waitFor(() => expect(q(root, 'presence-app')?.host?.appId).toBe('presence-c'));
    const hostC = q(root, 'presence-app').host;
    root.remove();
    expect(hostC.dispose).toHaveBeenCalledTimes(1);
    expect(hostA.dispose).toHaveBeenCalledTimes(1);
    expect(hostB.dispose).toHaveBeenCalledTimes(1);
  });

  it('a host whose connect resolves after a newer decision is disposed, not shown', async () => {
    bind('presence-a');
    let release!: () => void;
    const late = { kind: 'standalone', appId: 'presence-a', dispose: vi.fn() };
    connectStandaloneHost.mockImplementationOnce(
      () => new Promise(resolve => (release = () => resolve(late)))
    );
    const root = await mount();
    await vi.waitFor(() => expect(connectStandaloneHost).toHaveBeenCalledTimes(1));
    rebind(null);
    await vi.waitFor(() => expect(q(root, 'standalone-home')).not.toBeNull());
    release();
    await new Promise(r => setTimeout(r, 0));
    expect(late.dispose).toHaveBeenCalledTimes(1);
    expect(q(root, 'presence-app')).toBeNull();
  });

  it("switchSpace awaits the app's leave before it invokes open_space", async () => {
    bind('presence-a');
    const root = (await mount()) as any;
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    await root.switchSpace('presence-b');
    expect(trail).toEqual(['leave-start', 'leave-done', 'open_space:presence-b']);
  });

  it('a second switchSpace while one runs gets the first promise and opens nothing more', async () => {
    bind('presence-a');
    const root = (await mount()) as any;
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    const first = root.switchSpace('presence-b');
    const second = root.switchSpace('presence-c');
    expect(second).toBe(first);
    await first;
    expect(trail).toEqual(['leave-start', 'leave-done', 'open_space:presence-b']);
    // Once it settled, a new call runs again.
    await root.switchSpace('presence-c');
    expect(trail.slice(3)).toEqual(['leave-start', 'leave-done', 'open_space:presence-c']);
  });

  it("the host's leaveSpace is switchSpace(null)", async () => {
    bind('presence-a');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'presence-app')).not.toBeNull());
    await q(root, 'presence-app').host.switchSpace(null);
    expect(trail).toEqual(['leave-start', 'leave-done', 'open_space:']);
    expect(win.__TAURI_INTERNALS__.invoke).toHaveBeenCalledWith('open_space', { appId: null });
  });

  it('the home screen gets switchSpace, which invokes open_space', async () => {
    bind('');
    const root = await mount();
    await vi.waitFor(() => expect(q(root, 'standalone-home')).not.toBeNull());
    await q(root, 'standalone-home').switchSpace('presence-a');
    expect(trail).toEqual(['open_space:presence-a']);
  });

  it('a failed stand-alone connect shows the error and a way back to the spaces', async () => {
    bind('presence-a');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    connectStandaloneHost.mockImplementationOnce(async () => {
      throw new Error('AppNotFound');
    });
    const root = await mount();
    await vi.waitFor(() => expect(q(root, '.error')).not.toBeNull());
    expect(q(root, '.error-message').textContent).toBe('AppNotFound');
    q(root, '.home-btn').click();
    await vi.waitFor(() => expect(trail).toEqual(['open_space:']));
  });

  describe('in Moss', () => {
    it('renders <presence-app> with the Moss host', async () => {
      moss.inMoss = true;
      const host = { kind: 'moss', view: { type: 'main' } };
      moss.connect.mockResolvedValueOnce(host);
      const root = await mount();
      await vi.waitFor(() => expect(q(root, 'presence-app')?.host).toBe(host));
      expect(moss.connect).toHaveBeenCalledTimes(1);
      expect(connectStandaloneHost).not.toHaveBeenCalled();
    });

    it('a rejected connect renders its error text, with no way back to spaces', async () => {
      moss.inMoss = true;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      moss.connect.mockRejectedValueOnce(new Error('Moss went away'));
      const root = await mount();
      await vi.waitFor(() => expect(q(root, '.error')).not.toBeNull());
      expect(q(root, '.error-message').textContent).toBe('Moss went away');
      expect(q(root, '.home-btn')).toBeNull();
    });

    it("an unsupported Moss view renders connectMossHost's text", async () => {
      moss.inMoss = true;
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // What connectMossHost throws for a view other than main or asset
      // (mossHostView, ui/src/host/moss-host.ts).
      moss.connect.mockRejectedValueOnce(
        new Error('This Applet only implements the applet main and asset views.')
      );
      const root = await mount();
      await vi.waitFor(() =>
        expect(q(root, '.error-message')?.textContent).toBe(
          'This Applet only implements the applet main and asset views.'
        )
      );
      expect(q(root, 'presence-app')).toBeNull();
    });
  });
});
