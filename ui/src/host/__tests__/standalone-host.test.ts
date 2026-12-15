/**
 * The stand-alone host (`ui/src/host/standalone-host.ts`) over a fake
 * bridge (the Tauri `invoke`) and a fake `AppClient`. `AppWebsocket.connect`
 * is the one thing mocked: in the app it reads the plugin's injected
 * environment and reaches the conductor over Tauri IPC, which the node
 * suite does not have.
 */
import { FakeLiveSocket } from '../live-media.testing';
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

type Call = { cmd: string; args?: unknown };

function fakeBridge(answers: Record<string, (args: unknown) => unknown> = {}) {
  const calls: Call[] = [];
  const bridge: StandaloneBridge = {
    async invoke(cmd, args) {
      calls.push({ cmd, args });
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
    expect(host.localModels).toBeUndefined();
    expect(await host.canCreateSharedRooms()).toBe(true);
  });

  it('saveTextFile saves with the save_text_file command and returns its path', async () => {
    const { bridge, calls } = fakeBridge({ save_text_file: () => '/d/a.json' });
    const host = await connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen });
    expect(await host.saveTextFile!('a.json', 'text')).toBe('/d/a.json');
    expect(calls).toContainEqual({ cmd: 'save_text_file', args: { filename: 'a.json', text: 'text' } });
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
    expect(await withScreen.acquireScreen!()).toEqual({ stream, area: null });
    expect(getDisplayMedia).toHaveBeenCalledWith({ video: true });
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
    // The connect asks live_endpoint once; bootstrapUrl itself reads network_in_use only.
    expect(calls.map(c => c.cmd)).toEqual(['live_endpoint', 'network_in_use']);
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

describe('connectStandaloneHost: liveMedia', () => {
  const connect = (bridge: StandaloneBridge, openSocket?: (url: string) => FakeLiveSocket) =>
    connectStandaloneHost({ bridge, storage: storageWithProfile(), mediaDevices: noScreen, openSocket });

  it('a live_endpoint gives a host whose liveMedia opens a socket to it and says hello with its token', async () => {
    const { bridge, calls } = fakeBridge({ live_endpoint: () => ({ url: 'ws://127.0.0.1:4567', token: 'secret' }) });
    const sockets: FakeLiveSocket[] = [];
    const urls: string[] = [];
    const host = await connect(bridge, url => {
      urls.push(url);
      sockets.push(new FakeLiveSocket());
      return sockets[sockets.length - 1];
    });
    expect(host.liveMedia).toBeDefined();
    expect(calls.filter(c => c.cmd === 'live_endpoint')).toHaveLength(1);
    // No socket until a session is asked for.
    expect(sockets).toEqual([]);
    void host.liveMedia!.open({ roomKey: 'r', video: { width: 640, height: 360, fps: 15 } }).catch(() => {});
    expect(urls).toEqual(['ws://127.0.0.1:4567']);
    sockets[0].deliverOpen();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sockets[0].last('hello')).toMatchObject({ token: 'secret' });
  });

  it.each([
    ['null (a build without the feature)', () => null],
    ['nothing', () => undefined],
    ['an endpoint with no token', () => ({ url: 'ws://127.0.0.1:4567' })],
    ['an endpoint that is not on this machine', () => ({ url: 'ws://example.com:4567', token: 'secret' })],
  ])('a live_endpoint that answers %s gives a host without liveMedia', async (_name, answer) => {
    const { bridge } = fakeBridge({ live_endpoint: answer });
    expect((await connect(bridge)).liveMedia).toBeUndefined();
  });

  it('a live_endpoint that rejects (an app without the command) gives a host without liveMedia, and no error', async () => {
    const { bridge } = fakeBridge({ live_endpoint: () => Promise.reject('command live_endpoint not found') });
    const host = await connect(bridge);
    expect(host.liveMedia).toBeUndefined();
    expect(host.kind).toBe('standalone');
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
