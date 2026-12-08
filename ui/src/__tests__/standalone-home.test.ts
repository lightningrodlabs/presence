// @vitest-environment jsdom
/**
 * The stand-alone home screen (`ui/src/standalone/standalone-home.ts`)
 * over a recording fake bridge. Pins the join order (decode, refuse or
 * open or install-then-open), that a refused or unreadable code calls no
 * command, the version message on a `HappMismatch`, the new-space seed,
 * the remove confirmation, and that the name comes first.
 */
import { describe, expect, it, vi } from 'vitest';
import '../standalone/standalone-home';
import type { StandaloneHome } from '../standalone/standalone-home';
import type { StandaloneBridge } from '../host/standalone-host';
import { OWN_PROFILE_KEY } from '../host/standalone-host';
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

function fakeBridge(
  opts: { spaces?: Space[]; join?: (args: any) => unknown; open?: (args: any) => unknown } = {}
) {
  const calls: Call[] = [];
  let spaces = [...(opts.spaces ?? [])];
  const bridge: StandaloneBridge = {
    async invoke(cmd, args: any) {
      calls.push({ cmd, args });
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
  /** The calls that change something (network and list reads left out). */
  const actions = () => calls.filter(c => c.cmd !== 'list_spaces' && !NETWORK_CMDS.includes(c.cmd));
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

  it('New space calls join_space with a fresh random seed and an empty expected hash, then opens it', async () => {
    const f = fakeBridge();
    const el = await mount(f.bridge, storage());
    expect(($(el, '#new-name-input') as HTMLInputElement).value).toBe('My space');
    type(el, '#new-name-input', 'Book club');
    $(el, '#create-btn')!.click();
    await vi.waitFor(() => expect(f.actions()).toHaveLength(2));
    const [join, open] = f.actions();
    expect(join.cmd).toBe('join_space');
    expect(join.args.seed).toMatch(/^[0-9a-f]{64}$/);
    expect(join.args.appId).toBe(await spaceAppId(join.args.seed));
    expect(join.args.expectedDnaHash).toBe('');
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
});
