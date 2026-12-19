// @vitest-environment jsdom
/**
 * The stand-alone home screen (`ui/src/standalone/standalone-home.ts`)
 * over a recording fake bridge. Pins the join order (decode, refuse or
 * open or install-then-open), that a refused or unreadable code calls no
 * command, the version message on a `HappMismatch`, the new-space seed,
 * the remove confirmation, and that the name comes first. The "Scan code"
 * block pins that the button shows only where the scanner plugin answers
 * (the mobile builds), and that a scanned code takes the typed code's path.
 */
import { describe, expect, it, vi } from 'vitest';
import '../standalone/standalone-home';
import { SCAN_CAMERA_REFUSED_COPY, type StandaloneHome } from '../standalone/standalone-home';
import type { StandaloneBridge } from '../host/standalone-host';
import { ISSUES_URL, OWN_PROFILE_KEY } from '../host/standalone-host';
import { COPYRIGHT_COPY, describeBuild } from '../standalone/standalone-about';
import { FakeKeyValueStore } from '../store-deps.testing';
import {
  decodeShareCode,
  describeJoinFailure,
  describeJoinRefusal,
  encodeShareCode,
  spaceAppId,
  type ShareCodeV1,
} from '../share-code';

const BOOTSTRAP = 'https://bootstrap.example';
const RELAY = 'https://relay.example';

type Space = { app_id: string; name: string; dna_hash: string; seed: string };
type Call = { cmd: string; args?: any };

const NETWORK_CMDS = ['network_in_use'];
const SCANNER = 'plugin:barcode-scanner|';

function fakeBridge(
  opts: {
    spaces?: Space[];
    join?: (args: any) => unknown;
    open?: (args: any) => unknown;
    /** The scanner plugin. Absent, as on desktop, its commands reject. */
    scanner?: { camera?: string; scan: () => Promise<unknown> };
  } = {}
) {
  const calls: Call[] = [];
  let spaces = [...(opts.spaces ?? [])];
  const bridge: StandaloneBridge = {
    async invoke(cmd, args: any) {
      calls.push({ cmd, args });
      if (cmd.startsWith(SCANNER)) {
        if (!opts.scanner) throw `Plugin barcode-scanner not found`;
        const camera = opts.scanner.camera ?? 'granted';
        switch (cmd.slice(SCANNER.length)) {
          case 'check_permissions':
            return { camera: 'prompt' };
          case 'request_permissions':
            return { camera };
          case 'scan':
            return opts.scanner.scan();
          default:
            return null;
        }
      }
      switch (cmd) {
        case 'list_spaces':
          return spaces;
        case 'network_in_use':
          return { bootstrap_url: BOOTSTRAP, relay_url: RELAY };
        case 'open_space':
          return opts.open ? opts.open(args) : null;
        case 'join_space': {
          if (opts.join) return opts.join(args);
          const space = { app_id: args.appId, name: args.name, dna_hash: 'uhC0kNEW', seed: args.seed };
          spaces = [...spaces, space];
          return space;
        }
        case 'remove_space':
          spaces = spaces.filter(s => s.app_id !== args.appId);
          return null;
        default:
          return null;
      }
    },
  };
  /** The space calls that change something (network and list reads, and
   *  the scanner's own commands, left out). */
  const actions = () =>
    calls.filter(
      c => c.cmd !== 'list_spaces' && !NETWORK_CMDS.includes(c.cmd) && !c.cmd.startsWith(SCANNER)
    );
  return { bridge, calls, actions };
}

function storage(nickname: string | null = 'Ana'): Storage {
  const s = new FakeKeyValueStore();
  if (nickname) s.setItem(OWN_PROFILE_KEY, JSON.stringify({ nickname }));
  return s as unknown as Storage;
}

async function mount(bridge: StandaloneBridge, store: Storage): Promise<StandaloneHome> {
  const el = document.createElement('standalone-home') as StandaloneHome;
  el.bridge = bridge;
  el.storage = store;
  // What presence-root passes: its switchSpace, which (with no call to
  // leave on this screen) is the open_space invoke.
  el.switchSpace = appId => bridge.invoke('open_space', { appId }).then(() => {});
  document.body.appendChild(el);
  await vi.waitFor(() => expect((el as any)._loaded).toBe(true));
  await vi.waitFor(() => expect((el as any)._canScan).not.toBeUndefined());
  await el.updateComplete;
  return el;
}

const $ = (el: Element, sel: string) => el.shadowRoot!.querySelector(sel) as HTMLElement | null;
const $$ = (el: Element, sel: string) => Array.from(el.shadowRoot!.querySelectorAll(sel)) as HTMLElement[];

function type(el: Element, sel: string, value: string) {
  const input = $(el, sel) as HTMLInputElement | HTMLTextAreaElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

const message = (el: Element) => $(el, '.message')?.textContent?.trim();

const CODE: ShareCodeV1 = {
  v: 1,
  seed: 'seed-of-the-team',
  dnaHash: 'uhC0kTEAM',
  name: 'Team',
  bootstrapUrl: BOOTSTRAP,
  relayUrl: RELAY,
};

describe('standalone-home', () => {
  it('renders the spaces from list_spaces as rows', async () => {
    const { bridge } = fakeBridge({
      spaces: [
        { app_id: 'presence-1', name: 'Team', dna_hash: 'uhC0k1', seed: 'a' },
        { app_id: 'presence-2', name: 'Family', dna_hash: 'uhC0k2', seed: 'b' },
      ],
    });
    const el = await mount(bridge, storage());
    const rows = $$(el, '.space-row');
    expect(rows.map(r => r.querySelector('.space-name')!.textContent!.trim())).toEqual(['Team', 'Family']);
    el.remove();
  });

  it('opening a listed space calls open_space with its id', async () => {
    const f = fakeBridge({ spaces: [{ app_id: 'presence-1', name: 'Team', dna_hash: 'uhC0k1', seed: 'a' }] });
    const el = await mount(f.bridge, storage());
    $(el, '.space-row .open-btn')!.click();
    await vi.waitFor(() => expect(f.actions()).toEqual([{ cmd: 'open_space', args: { appId: 'presence-1' } }]));
    el.remove();
  });

  it.each([
    ['not a code at all', 'hello'],
    ['a damaged code', 'presence:@@@'],
  ])('%s shows the refusal text for its reason and calls no command', async (_name, text) => {
    const f = fakeBridge();
    const el = await mount(f.bridge, storage());
    type(el, '#code-input', text);
    $(el, '#join-btn')!.click();
    const decoded = decodeShareCode(text);
    if (decoded.ok) throw new Error('fixture must not decode');
    await vi.waitFor(() => expect(message(el)).toBe(describeJoinRefusal(decoded.reason)));
    expect(f.actions()).toEqual([]);
    el.remove();
  });

  it('a code for another network shows the refusal and calls no command', async () => {
    const f = fakeBridge();
    const el = await mount(f.bridge, storage());
    type(el, '#code-input', encodeShareCode({ ...CODE, bootstrapUrl: 'https://elsewhere' }));
    $(el, '#join-btn')!.click();
    await vi.waitFor(() => expect(message(el)).toBe(describeJoinRefusal('other-bootstrap')));
    expect(f.actions()).toEqual([]);
    el.remove();
  });

  it('a good code calls join_space with spaceAppId(seed), then open_space', async () => {
    const f = fakeBridge();
    const el = await mount(f.bridge, storage());
    type(el, '#code-input', encodeShareCode(CODE));
    $(el, '#join-btn')!.click();
    const appId = await spaceAppId(CODE.seed);
    await vi.waitFor(() =>
      expect(f.actions()).toEqual([
        { cmd: 'join_space', args: { appId, seed: CODE.seed, expectedDnaHash: CODE.dnaHash, name: CODE.name } },
        { cmd: 'open_space', args: { appId } },
      ])
    );
    el.remove();
  });

  it('a code for a space already joined only opens it', async () => {
    const appId = await spaceAppId(CODE.seed);
    const f = fakeBridge({ spaces: [{ app_id: appId, name: 'Team', dna_hash: CODE.dnaHash, seed: CODE.seed }] });
    const el = await mount(f.bridge, storage());
    type(el, '#code-input', encodeShareCode(CODE));
    $(el, '#join-btn')!.click();
    await vi.waitFor(() => expect(f.actions()).toEqual([{ cmd: 'open_space', args: { appId } }]));
    el.remove();
  });

  it('a HappMismatch shows the version message and opens nothing', async () => {
    const mismatch = { reason: 'HappMismatch', installed: 'uhC0kOURS', expected: CODE.dnaHash };
    const f = fakeBridge({ join: () => Promise.reject(mismatch) });
    const el = await mount(f.bridge, storage());
    type(el, '#code-input', encodeShareCode(CODE));
    $(el, '#join-btn')!.click();
    await vi.waitFor(() =>
      expect(message(el)).toBe(describeJoinFailure({ reason: 'HappMismatch', installed: 'uhC0kOURS', expected: CODE.dnaHash }))
    );
    expect(message(el)).toMatch(/different version of Presence/);
    expect(f.actions().map(c => c.cmd)).toEqual(['join_space']);
    el.remove();
  });

  it('New space calls join_space with a fresh random seed and no expected hash, then opens it', async () => {
    const f = fakeBridge();
    const el = await mount(f.bridge, storage());
    // The default name is a hint, not text the user must delete.
    const nameInput = $(el, '#new-name-input') as HTMLInputElement;
    expect(nameInput.value).toBe('');
    expect(nameInput.placeholder).toBe('My space');
    type(el, '#new-name-input', 'Book club');
    $(el, '#create-btn')!.click();
    await vi.waitFor(() => expect(f.actions()).toHaveLength(2));
    const [join, open] = f.actions();
    expect(join.cmd).toBe('join_space');
    expect(join.args.seed).toMatch(/^[0-9a-f]{64}$/);
    expect(join.args.appId).toBe(await spaceAppId(join.args.seed));
    expect(join.args.expectedDnaHash).toBeNull();
    expect(join.args.name).toBe('Book club');
    expect(open).toEqual({ cmd: 'open_space', args: { appId: join.args.appId } });

    await vi.waitFor(() => expect(($(el, '#create-btn') as HTMLButtonElement).disabled).toBe(false));
    $(el, '#create-btn')!.click();
    await vi.waitFor(() => expect(f.actions()).toHaveLength(4));
    expect(f.actions()[2].args.seed).not.toBe(join.args.seed);
    el.remove();
  });

  it('with no stored own profile, the name field shows first and the space rows do not', async () => {
    const f = fakeBridge({ spaces: [{ app_id: 'presence-1', name: 'Team', dna_hash: 'uhC0k1', seed: 'a' }] });
    const s = storage(null);
    const el = await mount(f.bridge, s);
    const name = $(el, '#name-input') as HTMLInputElement;
    expect(name).not.toBeNull();
    expect(name.maxLength).toBe(50);
    expect($(el, '.name-limit')!.textContent).toMatch(/50/);
    expect($$(el, '.space-row')).toHaveLength(0);
    expect($(el, '#code-input')).toBeNull();

    type(el, '#name-input', '  Ana  ');
    $(el, '#save-name')!.click();
    await el.updateComplete;
    expect(JSON.parse(s.getItem(OWN_PROFILE_KEY)!)).toEqual({ nickname: 'Ana' });
    expect($$(el, '.space-row')).toHaveLength(1);
    el.remove();
  });

  it('an empty name is refused and the rows stay hidden', async () => {
    const f = fakeBridge({ spaces: [{ app_id: 'presence-1', name: 'Team', dna_hash: 'uhC0k1', seed: 'a' }] });
    const s = storage(null);
    const el = await mount(f.bridge, s);
    type(el, '#name-input', '   ');
    $(el, '#save-name')!.click();
    await el.updateComplete;
    expect(s.getItem(OWN_PROFILE_KEY)).toBeNull();
    expect($$(el, '.space-row')).toHaveLength(0);
    el.remove();
  });

  it('remove asks for confirmation before it calls remove_space', async () => {
    const f = fakeBridge({ spaces: [{ app_id: 'presence-1', name: 'Team', dna_hash: 'uhC0k1', seed: 'a' }] });
    const el = await mount(f.bridge, storage());
    $(el, '.space-row .remove-btn')!.click();
    await el.updateComplete;
    expect(f.actions()).toEqual([]);
    expect($(el, '.confirm-remove')).not.toBeNull();

    $(el, '.cancel-remove-btn')!.click();
    await el.updateComplete;
    expect($(el, '.confirm-remove')).toBeNull();
    expect(f.actions()).toEqual([]);

    $(el, '.space-row .remove-btn')!.click();
    await el.updateComplete;
    $(el, '.confirm-remove-btn')!.click();
    await vi.waitFor(() => expect(f.actions()).toEqual([{ cmd: 'remove_space', args: { appId: 'presence-1' } }]));
    await vi.waitFor(() => expect($$(el, '.space-row')).toHaveLength(0));
    el.remove();
  });

  it('a join whose open fails reads the list again and shows the failure', async () => {
    const f = fakeBridge({ open: () => Promise.reject(new Error('could not bind the window')) });
    const el = await mount(f.bridge, storage());
    type(el, '#code-input', encodeShareCode(CODE));
    $(el, '#join-btn')!.click();
    await vi.waitFor(() => expect(message(el)).toBe('could not bind the window'));
    expect($$(el, '.space-row').map(r => r.querySelector('.space-name')!.textContent!.trim())).toEqual(['Team']);
    el.remove();
  });

  describe('Scan code (the mobile builds)', () => {
    const scanned = (content: string) => ({ scan: async () => ({ content, format: 'QR_CODE' }) });
    const scannerCalls = (f: ReturnType<typeof fakeBridge>) =>
      f.calls.filter(c => c.cmd.startsWith(SCANNER)).map(c => c.cmd.slice(SCANNER.length));

    it('without the scanner plugin (desktop) there is no Scan code button', async () => {
      const f = fakeBridge();
      const el = await mount(f.bridge, storage());
      expect($(el, '#join-btn')).not.toBeNull();
      expect($(el, '#scan-btn')).toBeNull();
      el.remove();
    });

    it('a scanned bad code shows the same refusal as a typed one and calls no command', async () => {
      const bad = encodeShareCode({ ...CODE, bootstrapUrl: 'https://elsewhere' });
      const f = fakeBridge({ scanner: scanned(bad) });
      const el = await mount(f.bridge, storage());
      $(el, '#scan-btn')!.click();
      await vi.waitFor(() => expect(message(el)).toBe(describeJoinRefusal('other-bootstrap')));
      expect(f.actions()).toEqual([]);
      el.remove();
    });

    it('a scan that is not a Presence code shows the same refusal as typing it', async () => {
      const f = fakeBridge({ scanner: scanned('https://example.com/') });
      const el = await mount(f.bridge, storage());
      $(el, '#scan-btn')!.click();
      const decoded = decodeShareCode('https://example.com/');
      if (decoded.ok) throw new Error('the fixture must be a refused code');
      await vi.waitFor(() => expect(message(el)).toBe(describeJoinRefusal(decoded.reason)));
      expect(f.actions()).toEqual([]);
      el.remove();
    });

    it('a scanned good code calls join_space, then open_space', async () => {
      const f = fakeBridge({ scanner: scanned(encodeShareCode(CODE)) });
      const el = await mount(f.bridge, storage());
      $(el, '#scan-btn')!.click();
      const appId = await spaceAppId(CODE.seed);
      await vi.waitFor(() => expect(f.actions().map(c => c.cmd)).toEqual(['join_space', 'open_space']));
      expect(f.actions()[0].args).toEqual({
        appId,
        seed: CODE.seed,
        expectedDnaHash: CODE.dnaHash,
        name: CODE.name,
      });
      // The scan asks for the camera first, and reads QR codes in windowed
      // mode (the page stays in front, so its Cancel button can be pressed).
      expect(scannerCalls(f)).toEqual(['check_permissions', 'request_permissions', 'scan']);
      expect(f.calls.find(c => c.cmd === `${SCANNER}scan`)!.args).toEqual({
        windowed: true,
        formats: ['QR_CODE'],
      });
      el.remove();
    });

    it('a refused camera shows a message and starts no scan', async () => {
      const f = fakeBridge({ scanner: { camera: 'denied', scan: async () => ({ content: 'x' }) } });
      const el = await mount(f.bridge, storage());
      $(el, '#scan-btn')!.click();
      await vi.waitFor(() => expect(message(el)).toBe(SCAN_CAMERA_REFUSED_COPY));
      expect(scannerCalls(f)).not.toContain('scan');
      el.remove();
    });

    it('Cancel during a scan calls the plugin cancel, shows no message and makes the page opaque again', async () => {
      let rejectScan: (e: unknown) => void = () => {};
      const f = fakeBridge({
        scanner: { scan: () => new Promise((_, reject) => (rejectScan = reject)) },
      });
      const el = await mount(f.bridge, storage());
      $(el, '#scan-btn')!.click();
      await vi.waitFor(() => expect($(el, '#scan-cancel')).not.toBeNull());
      // While the camera shows behind the page, the page lets it through.
      expect(document.body.style.background).toBe('transparent');
      expect($(el, '#join-btn')).toBeNull();
      $(el, '#scan-cancel')!.click();
      await vi.waitFor(() => expect(scannerCalls(f)).toContain('cancel'));
      rejectScan('cancelled');
      await vi.waitFor(() => expect($(el, '#scan-btn')).not.toBeNull());
      expect(message(el)).toBeUndefined();
      expect(document.body.style.background).toBe('');
      expect(f.actions()).toEqual([]);
      el.remove();
    });

    it('a home screen removed during a scan leaves the page opaque (review of PR #40)', async () => {
      let rejectScan: (e: unknown) => void = () => {};
      const f = fakeBridge({
        scanner: { scan: () => new Promise((_, reject) => (rejectScan = reject)) },
      });
      const wrapper = document.createElement('div');
      document.body.appendChild(wrapper);
      const el = await mount(f.bridge, storage());
      wrapper.appendChild(el);
      $(el, '#scan-btn')!.click();
      await vi.waitFor(() => expect($(el, '#scan-cancel')).not.toBeNull());
      expect(wrapper.style.background).toBe('transparent');
      el.remove();
      rejectScan('cancelled');
      await new Promise(r => setTimeout(r, 0));
      expect(wrapper.style.background).toBe('');
      expect(document.body.style.background).toBe('');
      expect(document.documentElement.style.background).toBe('');
      wrapper.remove();
    });

    it('a scan that fails shows the failure and makes the page opaque again', async () => {
      const f = fakeBridge({ scanner: { scan: () => Promise.reject('No camera found') } });
      const el = await mount(f.bridge, storage());
      $(el, '#scan-btn')!.click();
      await vi.waitFor(() => expect(message(el)).toBe('Could not scan: No camera found'));
      expect(document.body.style.background).toBe('');
      el.remove();
    });
  });
});

describe('About (logo and title)', () => {
  const about = (el: Element) => $(el, 'standalone-about') as (HTMLElement & { updateComplete: Promise<unknown> }) | null;
  const inAbout = (el: Element, sel: string) => about(el)!.shadowRoot!.querySelector(sel) as HTMLElement | null;

  it('opens a dialog with the version and build, and closes on Close and Escape', async () => {
    const { bridge } = fakeBridge();
    const el = await mount(bridge, storage());
    expect(about(el)).toBeNull();
    $(el, '#about-btn')!.click();
    await el.updateComplete;
    await about(el)!.updateComplete;
    expect(inAbout(el, '[role="dialog"]')).not.toBeNull();
    // vitest.config.ts defines __APP_VERSION__ 'test' and __APP_BUILD__ ''.
    expect(inAbout(el, '#about-version')!.textContent!.trim()).toBe(describeBuild('test', ''));
    expect(inAbout(el, '[role="dialog"]')!.textContent).toContain(COPYRIGHT_COPY);
    inAbout(el, '#about-close')!.click();
    await el.updateComplete;
    expect(about(el)).toBeNull();

    $(el, '#about-btn')!.click();
    await el.updateComplete;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await el.updateComplete;
    expect(about(el)).toBeNull();
    el.remove();
  });

  it('makes the home content inert while open, and gives focus back to the button on close', async () => {
    const { bridge } = fakeBridge();
    const el = await mount(bridge, storage());
    const home = () => $(el, '.home')!;
    expect(home().hasAttribute('inert')).toBe(false);
    $(el, '#about-btn')!.click();
    await el.updateComplete;
    await about(el)!.updateComplete;
    // The dialog is outside the inert content, so it stays usable.
    expect(home().hasAttribute('inert')).toBe(true);
    expect(home().contains(about(el))).toBe(false);
    expect(inAbout(el, '[role="dialog"]')!.getAttribute('aria-label')).toBe('About Presence');
    inAbout(el, '#about-close')!.click();
    await vi.waitFor(() => expect(el.shadowRoot!.activeElement).toBe($(el, '#about-btn')));
    expect(home().hasAttribute('inert')).toBe(false);
    el.remove();
  });

  it('the issues link opens the tracker through the opener plugin and does not navigate the page', async () => {
    const { bridge, calls } = fakeBridge();
    const el = await mount(bridge, storage());
    $(el, '#about-btn')!.click();
    await el.updateComplete;
    await about(el)!.updateComplete;
    const link = inAbout(el, '#about-issues') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(ISSUES_URL);
    // The click must not also navigate the app's own webview to GitHub: on a
    // phone there is no way back into Presence from there.
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
    expect(link.dispatchEvent(click)).toBe(false);
    await vi.waitFor(() =>
      expect(calls.filter(c => c.cmd === 'plugin:opener|open_url')).toEqual([
        { cmd: 'plugin:opener|open_url', args: { url: ISSUES_URL } },
      ])
    );
    el.remove();
  });
});

describe('describeBuild', () => {
  it('names the CI build number, or a local build', () => {
    expect(describeBuild('0.17.6', '110')).toBe('Version 0.17.6 (build 110)');
    expect(describeBuild('0.17.6', '')).toBe('Version 0.17.6 (local build)');
  });
});
