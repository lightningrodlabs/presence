/**
 * The stand-alone host (`ui/src/host/standalone-host.ts`) over a fake
 * bridge (the Tauri `invoke`) and a fake `AppClient`. `AppWebsocket.connect`
 * is the one thing mocked: in the app it reads the plugin's injected
 * environment and reaches the conductor over Tauri IPC, which the node
 * suite does not have.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeHashToBase64 } from '@holochain/client';
import type { AgentPubKey } from '@holochain/client';
import { ManualClock } from '../../clock.testing';
import { FakeKeyValueStore } from '../../store-deps.testing';
import { ProfileExchange } from '../../profile-exchange';
import { PeerProfiles } from '../peer-profiles';
import { profileHash, PROFILE_NICKNAME_MAX_CHARS } from '../../peer-profile-policy';

const myPubKey = new Uint8Array(39).fill(7) as AgentPubKey;
const fakeAppClient = {
  myPubKey,
  installedAppId: 'presence-0011223344556677',
  createCloneCell: vi.fn(async (_req: unknown) => ({ clone_id: 'presence.0' })),
};

vi.mock('@holochain/client', async importOriginal => {
  const actual = await importOriginal<typeof import('@holochain/client')>();
  return {
    ...actual,
    AppWebsocket: { connect: vi.fn(async () => fakeAppClient) },
  };
});

import {
  connectStandaloneHost,
  OWN_PROFILE_KEY,
  parseJoinError,
  spacesApi,
  standaloneOwnProfile,
  type StandaloneBridge,
} from '../standalone-host';

type Call = { cmd: string; args?: unknown; options?: unknown };

function fakeBridge(answers: Record<string, (args: unknown) => unknown> = {}) {
  const calls: Call[] = [];
  const bridge: StandaloneBridge = {
    async invoke(cmd, args, options) {
      calls.push({ cmd, args, ...(options ? { options } : {}) });
      const answer = answers[cmd];
      return answer ? answer(args) : undefined;
    },
  };
  return { bridge, calls };
}

const asStorage = (s: FakeKeyValueStore) => s as unknown as Storage;

function storageWithProfile(nickname?: string): Storage {
  const s = new FakeKeyValueStore();
  if (nickname !== undefined) s.setItem(OWN_PROFILE_KEY, JSON.stringify({ nickname }));
  return asStorage(s);
}

const noScreen = {} as MediaDevices;

function latest<T>(store: { subscribe(fn: (v: T) => void): () => void }) {
  let v!: T;
  const unsub = store.subscribe(x => (v = x));
  return { value: () => v, unsub };
}

afterEach(() => {
  fakeAppClient.createCloneCell.mockClear();
});

describe('connectStandaloneHost', () => {
  it('is the stand-alone kind with the main view and no Moss-only seams', async () => {
    const { bridge } = fakeBridge();
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(host.kind).toBe('standalone');
    expect(host.view).toEqual({ type: 'main' });
    expect(host.appClient).toBe(fakeAppClient);
    expect(host.assets).toBeUndefined();
    expect(host.requestClose).toBeUndefined();
    expect(host.captureAudioSources).toBeUndefined();
    expect(await host.canCreateSharedRooms()).toBe(true);
  });

  it('transcribes with its own engine: localModels and the speech model list go to the asr_* commands', async () => {
    const status = { model: 'base.en-q5_1', latency_tier: 'ok', languages: ['en'], state: 'idle' };
    const { bridge, calls } = fakeBridge({ asr_status: () => status, asr_models: () => [] });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect((await host.localModels!.capabilities()).asr).toMatchObject({ available: true, model: 'base.en-q5_1' });
    expect(await host.speechModels!.list()).toEqual([]);
    await host.speechModels!.download('tiny-q5_1');
    // connectStandaloneHost also asks can_save_files at connect (PR #40).
    const asr = calls.filter(c => c.cmd.startsWith('asr_'));
    expect(asr.map(c => c.cmd)).toEqual(['asr_status', 'asr_models', 'asr_download_model']);
    expect(asr[2].args).toEqual({ id: 'tiny-q5_1' });
  });

  it('saveTextFile saves with the save_text_file command and returns its path', async () => {
    const { bridge, calls } = fakeBridge({ save_text_file: () => '/d/a.json' });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(await host.saveTextFile!('a.json', 'text')).toBe('/d/a.json');
    expect(calls).toContainEqual({ cmd: 'save_text_file', args: { filename: 'a.json', text: 'text' } });
  });

  it('saveFile sends the bytes raw with the name in a percent-encoded header, and returns the path the user picked', async () => {
    const { bridge, calls } = fakeBridge({ can_save_files: () => true, save_file: () => '/d/a b.bin' });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await host.saveFile!('a b/é.bin', bytes)).toEqual({ result: 'saved', where: '/d/a b.bin' });
    const call = calls.find(c => c.cmd === 'save_file') as Call & { options?: unknown };
    expect(call.args).toBe(bytes);
    expect(call.options).toEqual({ headers: { 'x-file-name': 'a%20b%2F%C3%A9.bin' } });
  });

  it('has no saveFile where can_save_files says false (Android and iOS), nor when it fails', async () => {
    for (const answer of [() => false, () => { throw new Error('no such command'); }]) {
      const { bridge } = fakeBridge({ can_save_files: answer });
      const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
      expect(host.saveFile).toBeUndefined();
    }
  });

  it('has no openExternal: the app has no opener command yet (final review C2)', async () => {
    const { bridge } = fakeBridge();
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(host.openExternal).toBeUndefined();
  });

  it('saveFile resolves cancelled when the command answers null (the user cancelled)', async () => {
    const { bridge } = fakeBridge({ can_save_files: () => true, save_file: () => null });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(await host.saveFile!('a.bin', new Uint8Array(1))).toEqual({ result: 'cancelled' });
  });

  it('createCloneCell calls appClient.createCloneCell once with the request, whatever the flag', async () => {
    const { bridge } = fakeBridge();
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    const req = { role_name: 'presence', modifiers: { network_seed: 's' }, name: 'r' } as any;
    await host.createCloneCell(req, true);
    expect(fakeAppClient.createCloneCell).toHaveBeenCalledTimes(1);
    expect(fakeAppClient.createCloneCell).toHaveBeenCalledWith(req);
    await host.createCloneCell(req, false);
    expect(fakeAppClient.createCloneCell).toHaveBeenCalledTimes(2);
  });

  it('acquireScreen exists only when getDisplayMedia is a function, and asks for video', async () => {
    const { bridge } = fakeBridge();
    const none = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(none.acquireScreen).toBeUndefined();

    const stream = { id: 'screen' } as unknown as MediaStream;
    const getDisplayMedia = vi.fn(async (_c: unknown) => stream);
    const withScreen = await connectStandaloneHost({
      bridge,
      storage: storageWithProfile(),
      mediaDevices: { getDisplayMedia } as unknown as MediaDevices,
    });
    // No area picker here: the whole source is shared (`ScreenAcquisition`).
    expect(await withScreen.acquireScreen!()).toEqual({ kind: 'stream', stream, area: null });
    expect(getDisplayMedia).toHaveBeenCalledWith({ video: true });
  });

  it('screen_capture_available picks native, none or getDisplayMedia', async () => {
    const stream = { id: 'screen' } as unknown as MediaStream;
    const getDisplayMedia = vi.fn(async (_c: unknown) => stream);
    const md = { getDisplayMedia } as unknown as MediaDevices;
    let frames = 0;
    const connect = async (answer?: () => unknown) => {
      const { bridge } = fakeBridge({
        ...(answer ? { screen_capture_available: answer } : {}),
        screen_capture_start: () => ({ id: 1, width: 10, height: 10, format: 'BGRx', sourceType: 'monitor' }),
        screen_capture_next_frame: () => {
          frames += 1;
          if (frames > 1) return new Promise(() => {});
          const b = new Uint8Array([1, 0, 10, 0, 10, 0, 1, 0, 0, 0, 0x78]);
          return b.buffer;
        },
      });
      const b: StandaloneBridge = {
        invoke: (c, a, o) => (c === 'screen_capture_available' && answer ? Promise.resolve().then(answer) : bridge.invoke(c, a, o)),
      };
      return connectStandaloneHost({ bridge: b, storage: storageWithProfile(), mediaDevices: md });
    };
    const nat = await connect(() => 'native');
    expect(nat.acquireScreen).toBeTypeOf('function');
    // acquireScreen opens the native session through the bridge.
    const got = await nat.acquireScreen!();
    expect(got.kind).toBe('native');
    if (got.kind === 'native') got.source.close();

    expect(getDisplayMedia).not.toHaveBeenCalled();
    expect((await connect(() => 'unavailable')).acquireScreen).toBeUndefined();
    const na = await connect(() => 'not-applicable');
    expect(await na.acquireScreen!()).toEqual({ kind: 'stream', stream, area: null });
    const rej = await connect(() => { throw new Error('no such command'); });
    expect(await rej.acquireScreen!()).toEqual({ kind: 'stream', stream, area: null });
  });

  it('asks screen_capture_available and can_save_files at once, not one after the other (M5)', async () => {
    // Each probe answers only once the other was asked, so a serial connect
    // never resolves.
    let release: { screen?: () => void; save?: () => void } = {};
    const asked = new Set<string>();
    const bridge: StandaloneBridge = {
      async invoke(cmd) {
        if (cmd !== 'screen_capture_available' && cmd !== 'can_save_files') return undefined;
        asked.add(cmd);
        const mine = cmd === 'screen_capture_available' ? 'screen' : 'save';
        const other = mine === 'screen' ? 'save' : 'screen';
        await new Promise<void>(r => {
          release[mine] = r;
          release[other]?.();
          if (release[other]) r();
        });
        return cmd === 'screen_capture_available' ? 'unavailable' : true;
      },
    };
    const host = await Promise.race([
      connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen }),
      new Promise<'stuck'>(r => setTimeout(() => r('stuck'), 200)),
    ]);
    expect(host).not.toBe('stuck');
    expect([...asked].sort()).toEqual(['can_save_files', 'screen_capture_available']);
    // Each answer is read as before.
    const h = host as Awaited<ReturnType<typeof connectStandaloneHost>>;
    expect(h.acquireScreen).toBeUndefined();
    expect(h.saveFile).toBeTypeOf('function');
    release = {};
  });

  it('profiles.myProfile yields the stored own profile', async () => {
    const { bridge } = fakeBridge();
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile('Ana'), mediaDevices: noScreen });
    const mine = latest(host.profiles.myProfile);
    expect(mine.value()).toEqual({ status: 'complete', value: { entry: { nickname: 'Ana', fields: {} } } });
    expect(host.ownProfile!()).toEqual({ nickname: 'Ana' });
    mine.unsub();
  });

  it('after a name edit, myProfile subscribers and the pong profile hash both follow', async () => {
    const { bridge } = fakeBridge();
    const storage = storageWithProfile('Ana');
    const host = await connectStandaloneHost({ bridge, storage, mediaDevices: noScreen });
    const mine = latest(host.profiles.myProfile);
    const exchange = new ProfileExchange({
      clock: new ManualClock(0),
      ownProfile: host.ownProfile!,
      peerProfiles: new PeerProfiles(new FakeKeyValueStore(), encodeHashToBase64(myPubKey)),
      send: async () => {},
      peerRecord: () => undefined,
      ensurePeerRecord: () => ({}) as any,
    });
    expect(exchange.ownHash()).toBe(profileHash({ nickname: 'Ana' }));

    expect(standaloneOwnProfile(storage).setNickname('Bea')).toEqual({ nickname: 'Bea' });

    expect(mine.value()).toEqual({ status: 'complete', value: { entry: { nickname: 'Bea', fields: {} } } });
    expect(exchange.ownHash()).toBe(profileHash({ nickname: 'Bea' }));
    expect(JSON.parse(storage.getItem(OWN_PROFILE_KEY)!)).toEqual({ nickname: 'Bea' });
    mine.unsub();
  });

  it('spaceName is the listed name of the bound space', async () => {
    const { bridge } = fakeBridge({
      list_spaces: () => [
        { app_id: 'presence-ffff', name: 'Other', dna_hash: 'uhC0k1', seed: 'a' },
        { app_id: fakeAppClient.installedAppId, name: 'Team', dna_hash: 'uhC0k2', seed: 'b' },
      ],
    });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(await host.spaceName()).toBe('Team');
  });

  it('bootstrapUrl is the one the conductor runs with (network_in_use)', async () => {
    const { bridge, calls } = fakeBridge({
      network_in_use: () => ({ bootstrap_url: 'http://192.168.1.5:8888', relay_url: 'http://192.168.1.5:8888' }),
    });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(await host.bootstrapUrl()).toBe('http://192.168.1.5:8888');
    expect(calls.map(c => c.cmd).filter(c => c !== 'can_save_files' && c !== 'screen_capture_available')).toEqual(['network_in_use']);
  });

  it.each([
    ['the relay url the conductor runs with', 'http://r:3340', 'http://r:3340'],
    ['undefined when it is empty', '', undefined],
  ])('relayUrl is %s (network_in_use)', async (_n, relay, expected) => {
    const { bridge } = fakeBridge({
      network_in_use: () => ({ bootstrap_url: 'http://b', relay_url: relay }),
    });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(await host.relayUrl!()).toBe(expected);
  });

  it('leaveSpace goes through the switchSpace it was given, with a null id', async () => {
    const { bridge, calls } = fakeBridge();
    const switchSpace = vi.fn(async (_id: string | null) => {});
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen, switchSpace });
    await host.leaveSpace!();
    expect(switchSpace).toHaveBeenCalledWith(null);
    // The host itself never binds the window.
    expect(calls.filter(c => c.cmd === 'open_space')).toEqual([]);
  });

  it('without a switchSpace there is no leaveSpace', async () => {
    const { bridge } = fakeBridge();
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(host.leaveSpace).toBeUndefined();
  });

  it("dispose closes the client's transport (its signal subscription)", async () => {
    const { bridge } = fakeBridge();
    const close = vi.fn();
    (fakeAppClient as any).client = { close };
    try {
      const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
      expect(close).not.toHaveBeenCalled();
      host.dispose!();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      delete (fakeAppClient as any).client;
    }
  });
});

describe('standaloneOwnProfile', () => {
  it('is one instance per storage', () => {
    const s = storageWithProfile();
    expect(standaloneOwnProfile(s)).toBe(standaloneOwnProfile(s));
    expect(standaloneOwnProfile(s)).not.toBe(standaloneOwnProfile(storageWithProfile()));
  });

  it('refuses an empty name and stores nothing', () => {
    const s = storageWithProfile();
    expect(standaloneOwnProfile(s).setNickname('   ')).toBeUndefined();
    expect(s.getItem(OWN_PROFILE_KEY)).toBeNull();
    expect(standaloneOwnProfile(s).get()).toBeUndefined();
  });

  it(`cuts a name to ${PROFILE_NICKNAME_MAX_CHARS} characters, as peers would`, () => {
    const s = storageWithProfile();
    const long = 'x'.repeat(PROFILE_NICKNAME_MAX_CHARS + 10);
    expect(standaloneOwnProfile(s).setNickname(long)).toEqual({ nickname: 'x'.repeat(PROFILE_NICKNAME_MAX_CHARS) });
  });

  it('a stored value that does not parse reads as no profile', () => {
    const s = new FakeKeyValueStore();
    s.setItem(OWN_PROFILE_KEY, '{not json');
    expect(standaloneOwnProfile(asStorage(s)).get()).toBeUndefined();
  });
});

describe('spacesApi', () => {
  it('networkUrls reads network_in_use only', async () => {
    const { bridge, calls } = fakeBridge({
      network_in_use: () => ({ bootstrap_url: 'https://b', relay_url: 'https://r' }),
    });
    expect(await spacesApi(bridge).networkUrls()).toEqual({ bootstrapUrl: 'https://b', relayUrl: 'https://r' });
    expect(calls).toEqual([{ cmd: 'network_in_use', args: undefined }]);
  });

  it('passes the camelCase argument names Tauri maps to the Rust parameters', async () => {
    const { bridge, calls } = fakeBridge({
      join_space: () => ({ app_id: 'presence-1', name: 'N', dna_hash: 'uhC0k', seed: 's' }),
    });
    const api = spacesApi(bridge);
    expect(await api.joinSpace('presence-1', 's', 'uhC0k', 'N')).toEqual({
      ok: true,
      space: { app_id: 'presence-1', name: 'N', dna_hash: 'uhC0k', seed: 's' },
    });
    await api.openSpace('presence-1');
    await api.removeSpace('presence-1');
    expect(calls).toEqual([
      { cmd: 'join_space', args: { appId: 'presence-1', seed: 's', expectedDnaHash: 'uhC0k', name: 'N' } },
      { cmd: 'open_space', args: { appId: 'presence-1' } },
      { cmd: 'remove_space', args: { appId: 'presence-1' } },
    ]);
  });

  it('a new space passes expectedDnaHash null, which Tauri maps to None', async () => {
    const { bridge, calls } = fakeBridge({
      join_space: () => ({ app_id: 'presence-1', name: 'N', dna_hash: 'uhC0k', seed: 's' }),
    });
    await spacesApi(bridge).joinSpace('presence-1', 's', null, 'N');
    expect(calls).toEqual([
      { cmd: 'join_space', args: { appId: 'presence-1', seed: 's', expectedDnaHash: null, name: 'N' } },
    ]);
  });

  it('a rejected join returns the JoinError', async () => {
    const mismatch = { reason: 'HappMismatch', installed: 'uhC0kA', expected: 'uhC0kB' };
    const bridge: StandaloneBridge = { invoke: async () => Promise.reject(mismatch) };
    expect(await spacesApi(bridge).joinSpace('presence-1', 's', 'uhC0kB', 'N')).toEqual({ ok: false, error: mismatch });
  });
});

describe('parseJoinError', () => {
  it.each([
    [{ reason: 'HappMismatch', installed: 'a', expected: 'b' }, { reason: 'HappMismatch', installed: 'a', expected: 'b' }],
    [{ reason: 'Install', detail: 'disk full' }, { reason: 'Install', detail: 'disk full' }],
    ['plain text', { reason: 'Install', detail: 'plain text' }],
    [{ reason: 'HappMismatch' }, { reason: 'Install', detail: '{"reason":"HappMismatch"}' }],
  ])('%j', (raw, expected) => {
    expect(parseJoinError(raw)).toEqual(expected);
  });
});
