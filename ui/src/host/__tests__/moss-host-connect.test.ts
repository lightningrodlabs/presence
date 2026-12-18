// @vitest-environment jsdom
/**
 * Executes the production `connectMossHost` (`ui/src/host/moss-host.ts`)
 * and the real `WeaveClient` class from `@theweave/api` over stubbed
 * globals. Neither is mocked: what is stubbed is exactly what
 * `WeaveClient.connect` and its members read off `window` —
 * `__WEAVE_RENDER_INFO__` (present, so `connect` resolves at once instead
 * of waiting for `applet-iframe-ready`) and `__WEAVE_API__`, the host API
 * object every `WeaveClient` member forwards to. `connect` also writes
 * `__WEAVE_APPLET_SERVICES__`. All three are deleted after each test.
 * `navigator.mediaDevices` is stubbed for `acquireScreen` and restored.
 *
 * So each assertion below pins the whole path a Moss call takes:
 * `PresenceHost` member → `WeaveClient` member → host API.
 *
 * It lives under `ui/src/host/` because it names the Moss client and its
 * window globals, which `host-seam.test.ts` allows only there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppletServices } from '@theweave/api';
import type { RenderInfo, WAL } from '@theweave/api';
import { ProfilesStore } from '@holochain-open-dev/profiles';
import { encodeHashToBase64 } from '@holochain/client';
import { connectMossHost } from '../moss-host';

const NOT_IMPLEMENTED =
  'This Applet only implements the applet main and asset views.';

const hash = (fill: number) => new Uint8Array(39).fill(fill);
const THIS_GROUP = hash(1);
const OTHER_GROUP = hash(2);
const wal: WAL = { hrl: [hash(3), hash(4)] };

const win = window as unknown as Record<string, unknown>;

/** Recording fake of the host API (`window.__WEAVE_API__`). Each member the
 *  host seam reaches is a `vi.fn` returning a distinct sentinel. */
function fakeHostApi(extra: Record<string, unknown> = {}) {
  const assets = {
    assetInfo: vi.fn(async (..._args: unknown[]) => 'assetInfo-result'),
    userSelectAsset: vi.fn(async (..._args: unknown[]) => 'userSelectAsset-result'),
    addAssetRelation: vi.fn(async (..._args: unknown[]) => undefined),
    removeAssetRelation: vi.fn(async (..._args: unknown[]) => undefined),
    assetToPocket: vi.fn(async (..._args: unknown[]) => undefined),
    assetStore: vi.fn((..._args: unknown[]) => 'assetStore-result'),
  };
  return {
    assets,
    openAsset: vi.fn(async (..._args: unknown[]) => undefined),
    appletInfo: vi.fn(async (..._args: unknown[]) => 'appletInfo-result'),
    groupProfile: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ name: 'The Group' })),
    bootstrapUrls: vi.fn(async (..._args: unknown[]): Promise<string[]> => ['https://boot-a', 'https://boot-b']),
    createCloneCell: vi.fn(async (..._args: unknown[]) => 'cloned-cell'),
    requestClose: vi.fn(async (..._args: unknown[]) => undefined),
    userSelectScreen: vi.fn(async (..._args: unknown[]) => 'screen:42'),
    myAccountabilitiesPerGroup: vi.fn(
      async (..._args: unknown[]): Promise<Array<[Uint8Array, Array<{ role: { name: string } }>]>> => []
    ),
    ...extra,
  };
}

const appletClient = { tag: 'applet-client' };
/** The agent the stub group store has a profile for. */
const GROUP_AGENT = hash(10);
const groupRecord = { entry: { nickname: 'from the group', fields: {} } };
const profilesClient = {
  tag: 'profiles-client',
  client: { myPubKey: hash(9) },
  getAgentProfile: vi.fn(async (agent: Uint8Array) =>
    agent.toString() === GROUP_AGENT.toString() ? groupRecord : undefined
  ),
};

function appletView(
  view: unknown,
  opts: { renderLocation?: string; groupHash?: Uint8Array | null } = {}
): RenderInfo {
  return {
    type: 'applet-view',
    view,
    appletClient,
    profilesClient,
    peerStatusStore: {},
    appletHash: hash(5),
    groupProfiles: [],
    groupHash: opts.groupHash === undefined ? THIS_GROUP : opts.groupHash,
    renderLocation: opts.renderLocation,
  } as unknown as RenderInfo;
}

function install(renderInfo: unknown, api: unknown) {
  win.__WEAVE_RENDER_INFO__ = renderInfo;
  win.__WEAVE_API__ = api;
}

async function connect(
  renderInfo: RenderInfo = appletView({ type: 'main' }),
  api = fakeHostApi()
) {
  install(renderInfo, api);
  const host = await connectMossHost(new AppletServices());
  return { host, api };
}

const navigatorHadMediaDevices = Object.prototype.hasOwnProperty.call(
  navigator,
  'mediaDevices'
);
const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  'mediaDevices'
);

function stubGetUserMedia(impl: (c: unknown) => Promise<unknown>) {
  const getUserMedia = vi.fn(impl);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  });
  return getUserMedia;
}

beforeEach(() => {
  delete win.__WEAVE_RENDER_INFO__;
  delete win.__WEAVE_API__;
  delete win.__WEAVE_APPLET_SERVICES__;
});

afterEach(() => {
  delete win.__WEAVE_RENDER_INFO__;
  delete win.__WEAVE_API__;
  delete win.__WEAVE_APPLET_SERVICES__;
  if (navigatorHadMediaDevices && originalMediaDevices) {
    Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
  } else {
    delete (navigator as unknown as Record<string, unknown>).mediaDevices;
  }
});

describe('connectMossHost over the real WeaveClient', () => {
  it('negative control: the stub reaches WeaveClient (connect stores the services)', async () => {
    const services = new AppletServices();
    install(appletView({ type: 'main' }), fakeHostApi());
    await connectMossHost(services);
    expect(win.__WEAVE_APPLET_SERVICES__).toBe(services);
  });

  describe('view', () => {
    it('main view', async () => {
      const { host } = await connect(appletView({ type: 'main' }));
      expect(host.kind).toBe('moss');
      expect(host.view).toEqual({ type: 'main' });
    });

    it.each([
      ['window', true],
      ['embedded', false],
      ['side', false],
      ['main', false],
      [undefined, false],
    ])('asset view, renderLocation %s → autoEnter %s', async (loc, auto) => {
      const { host } = await connect(
        appletView({ type: 'asset', wal }, { renderLocation: loc })
      );
      expect(host.view).toEqual({ type: 'room', wal, autoEnter: auto });
    });

    it('a creatable view fails with the pre-seam error text', async () => {
      install(appletView({ type: 'creatable', name: 'x' }), fakeHostApi());
      await expect(connectMossHost(new AppletServices())).rejects.toThrow(
        new Error(NOT_IMPLEMENTED)
      );
    });

    it('a cross-group view fails with the pre-seam error text', async () => {
      install(
        { type: 'cross-group-view', view: { type: 'main' }, applets: new Map() },
        fakeHostApi()
      );
      await expect(connectMossHost(new AppletServices())).rejects.toThrow(
        new Error(NOT_IMPLEMENTED)
      );
    });
  });

  it('appClient is the render info applet client', async () => {
    const { host } = await connect();
    expect(host.appClient).toBe(appletClient);
  });

  describe('profiles: the group store over the render info profiles client, then peers\' cached profiles', () => {
    beforeEach(() => {
      window.localStorage.clear();
      profilesClient.getAgentProfile.mockClear();
    });

    it('config.avatarMode is the group store\'s', async () => {
      const { host } = await connect();
      expect(host.profiles.config.avatarMode).toBe(
        new ProfilesStore(profilesClient as any).config.avatarMode
      );
    });

    it('client.getAgentProfile calls the profiles client and returns the group\'s profile', async () => {
      const { host } = await connect();
      await expect(host.profiles.client.getAgentProfile(GROUP_AGENT)).resolves.toBe(groupRecord);
      expect(profilesClient.getAgentProfile.mock.calls[0][0]).toBe(GROUP_AGENT);
    });

    it('with a group profile and a cached one for the same agent, the group\'s wins', async () => {
      const { host } = await connect();
      host.peerProfiles!.set(encodeHashToBase64(GROUP_AGENT), { nickname: 'cached' }, 1);
      await expect(host.profiles.client.getAgentProfile(GROUP_AGENT)).resolves.toBe(groupRecord);
    });

    it('with no group profile and a cached one, the cached one is returned', async () => {
      const { host } = await connect();
      const other = hash(11);
      host.peerProfiles!.set(encodeHashToBase64(other), { nickname: 'cached' }, 1);
      await expect(host.profiles.client.getAgentProfile(other)).resolves.toEqual({
        entry: { nickname: 'cached', fields: {} },
      });
      expect(profilesClient.getAgentProfile).toHaveBeenCalledTimes(1);
    });
  });

  it('createCloneCell forwards both arguments unchanged', async () => {
    const { host, api } = await connect();
    const req = { role_name: 'presence', modifiers: {} } as any;
    await expect(host.createCloneCell(req, true)).resolves.toBe('cloned-cell');
    await host.createCloneCell(req, false);
    expect(api.createCloneCell.mock.calls).toEqual([
      [req, true],
      [req, false],
    ]);
    expect(api.createCloneCell.mock.calls[0][0]).toBe(req);
  });

  it('requestClose forwards', async () => {
    const { host, api } = await connect();
    await host.requestClose!();
    expect(api.requestClose).toHaveBeenCalledTimes(1);
  });

  it('openExternal opens http and https links in a new window, and nothing else (final review C2)', async () => {
    const { host } = await connect();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      host.openExternal!('https://example.org/x');
      host.openExternal!('http://example.org');
      host.openExternal!('javascript:alert(1)');
      host.openExternal!('file:///etc/passwd');
      expect(open.mock.calls).toEqual([
        ['https://example.org/x', '_blank', 'noopener'],
        ['http://example.org', '_blank', 'noopener'],
      ]);
    } finally {
      open.mockRestore();
    }
  });

  it('saveFile downloads the bytes under the given name through an <a download> click', async () => {
    const { host } = await connect();
    const created: Blob[] = [];
    const urls = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
    URL.createObjectURL = ((b: Blob) => (created.push(b), 'blob:x')) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.isConnected).toBe(true);
      expect(this.download).toBe('plan.pdf');
      expect(this.href).toBe('blob:x');
    });
    try {
      expect(await host.saveFile!('plan.pdf', new Uint8Array([1, 2, 3]))).toEqual({ result: 'handed-off' });
      expect(document.querySelector('a[download]')).toBeNull();
      expect(click).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(1);
      expect(created[0].size).toBe(3);
    } finally {
      click.mockRestore();
      Object.assign(URL, urls);
    }
  });

  describe('canCreateSharedRooms', () => {
    const roles = (...names: string[]) => names.map(name => ({ role: { name } }));
    const ROWS: Array<[
      name: string,
      groupHash: Uint8Array | null,
      perGroup: Array<[Uint8Array, Array<{ role: { name: string } }>]>,
      expected: boolean,
    ]> = [
      ['Steward of this group', THIS_GROUP, [[hash(1), roles('Steward')]], true],
      ['Progenitor of this group', THIS_GROUP, [[hash(1), roles('Progenitor')]], true],
      ['plain member of this group', THIS_GROUP, [[hash(1), roles('Member')]], false],
      ['no accountabilities in this group', THIS_GROUP, [[hash(1), []]], false],
      [
        'Steward of ANOTHER group only',
        THIS_GROUP,
        [[OTHER_GROUP, roles('Steward')], [hash(1), roles('Member')]],
        false,
      ],
      ['Steward of another group, this group absent', THIS_GROUP, [[OTHER_GROUP, roles('Steward', 'Progenitor')]], false],
      ['no group hash', null, [[hash(1), roles('Steward')]], false],
    ];

    it.each(ROWS)('%s', async (_n, groupHash, perGroup, expected) => {
      const api = fakeHostApi();
      api.myAccountabilitiesPerGroup.mockResolvedValue(perGroup);
      const { host } = await connect(appletView({ type: 'main' }, { groupHash }), api);
      expect(await host.canCreateSharedRooms()).toBe(expected);
    });

    it('a second call after a true result does not call the host lookup again', async () => {
      const api = fakeHostApi();
      api.myAccountabilitiesPerGroup.mockResolvedValue([[hash(1), roles('Steward')]]);
      const { host } = await connect(appletView({ type: 'main' }), api);
      expect(await host.canCreateSharedRooms()).toBe(true);
      expect(await host.canCreateSharedRooms()).toBe(true);
      expect(api.myAccountabilitiesPerGroup).toHaveBeenCalledTimes(1);
    });

    // The cache (`myAccountabilities`) is written whenever this group's
    // entry is found, whatever its roles, so a false answer from a found
    // entry is cached too. A lookup that does not find this group (or a
    // render info with no group hash) writes nothing, and the next call
    // looks up again. This is the pre-seam code's caching, unchanged.
    it('a second call after a false result from a found group entry does not look up again', async () => {
      const api = fakeHostApi();
      api.myAccountabilitiesPerGroup.mockResolvedValue([[hash(1), roles('Member')]]);
      const { host } = await connect(appletView({ type: 'main' }), api);
      expect(await host.canCreateSharedRooms()).toBe(false);
      api.myAccountabilitiesPerGroup.mockResolvedValue([[hash(1), roles('Steward')]]);
      expect(await host.canCreateSharedRooms()).toBe(false);
      expect(api.myAccountabilitiesPerGroup).toHaveBeenCalledTimes(1);
    });

    it('a second call after a false result with this group absent looks up again', async () => {
      const api = fakeHostApi();
      api.myAccountabilitiesPerGroup.mockResolvedValue([[OTHER_GROUP, roles('Steward')]]);
      const { host } = await connect(appletView({ type: 'main' }), api);
      expect(await host.canCreateSharedRooms()).toBe(false);
      api.myAccountabilitiesPerGroup.mockResolvedValue([[hash(1), roles('Steward')]]);
      expect(await host.canCreateSharedRooms()).toBe(true);
      expect(api.myAccountabilitiesPerGroup).toHaveBeenCalledTimes(2);
    });

    it('with no group hash every call looks up again', async () => {
      const api = fakeHostApi();
      const { host } = await connect(appletView({ type: 'main' }, { groupHash: null }), api);
      await host.canCreateSharedRooms();
      await host.canCreateSharedRooms();
      expect(api.myAccountabilitiesPerGroup).toHaveBeenCalledTimes(2);
    });
  });

  describe('assets', () => {
    it('each member forwards through the WeaveClient member to the host API', async () => {
      const { host, api } = await connect();
      const a = host.assets!;
      const src: WAL = { hrl: [hash(10), hash(11)] };
      const dst: WAL = { hrl: [hash(12), hash(13)] };
      const relationHash = hash(14);
      const appletHash = hash(15);
      const groupHash = hash(16);

      await expect(a.assetInfo(wal)).resolves.toBe('assetInfo-result');
      expect(api.assets.assetInfo.mock.calls).toEqual([[wal]]);
      expect(api.assets.assetInfo.mock.calls[0][0]).toBe(wal);

      await a.openAsset(wal);
      await a.openAsset(wal, 'window');
      expect(api.openAsset.mock.calls).toEqual([
        [wal, undefined],
        [wal, 'window'],
      ]);
      expect(api.openAsset.mock.calls[1][0]).toBe(wal);

      await expect(a.userSelectAsset()).resolves.toBe('userSelectAsset-result');
      expect(api.assets.userSelectAsset.mock.calls).toEqual([[undefined]]);

      await a.addAssetRelation(src, dst);
      expect(api.assets.addAssetRelation.mock.calls).toEqual([[src, dst, undefined]]);
      expect(api.assets.addAssetRelation.mock.calls[0][0]).toBe(src);
      expect(api.assets.addAssetRelation.mock.calls[0][1]).toBe(dst);

      await a.removeAssetRelation(relationHash);
      expect(api.assets.removeAssetRelation.mock.calls[0][0]).toBe(relationHash);

      await a.assetToPocket(wal);
      expect(api.assets.assetToPocket.mock.calls[0][0]).toBe(wal);

      expect(a.assetStore(wal)).toBe('assetStore-result');
      expect(api.assets.assetStore.mock.calls[0][0]).toBe(wal);

      await expect(a.appletInfo(appletHash)).resolves.toBe('appletInfo-result');
      expect(api.appletInfo.mock.calls).toEqual([[appletHash]]);
      expect(api.appletInfo.mock.calls[0][0]).toBe(appletHash);

      await expect(a.groupProfile(groupHash)).resolves.toEqual({ name: 'The Group' });
      expect(api.groupProfile.mock.calls[0][0]).toBe(groupHash);
    });
  });

  describe('acquireScreen', () => {
    const EXPECTED_CONSTRAINTS = {
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: 'screen:42',
        },
      },
    };

    it('selects the source, then captures it with the desktop constraints, and returns that stream', async () => {
      const order: string[] = [];
      const stream = { tag: 'screen-stream' };
      const api = fakeHostApi();
      api.userSelectScreen.mockImplementation(async () => {
        order.push('select');
        return 'screen:42';
      });
      const getUserMedia = stubGetUserMedia(async () => {
        order.push('getUserMedia');
        return stream;
      });
      const { host } = await connect(undefined, api);
      await expect(host.acquireScreen!()).resolves.toEqual({ kind: 'stream', stream, area: null });
      expect(order).toEqual(['select', 'getUserMedia']);
      expect(getUserMedia.mock.calls).toEqual([[EXPECTED_CONSTRAINTS]]);
    });

    it('a rejected selection propagates unchanged and captures nothing', async () => {
      const err = new Error('Selection canceled by user');
      const api = fakeHostApi();
      api.userSelectScreen.mockRejectedValue(err);
      const getUserMedia = stubGetUserMedia(async () => ({}));
      const { host } = await connect(undefined, api);
      await expect(host.acquireScreen!()).rejects.toBe(err);
      expect(getUserMedia).not.toHaveBeenCalled();
    });

    it('a rejected capture propagates unchanged', async () => {
      const err = new Error('NotAllowedError');
      stubGetUserMedia(async () => {
        throw err;
      });
      const { host } = await connect();
      await expect(host.acquireScreen!()).rejects.toBe(err);
    });
  });

  describe('acquireScreen with the "Portion of screen" picker', () => {
    const AREA = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
    const withAreaPicker = () => {
      const userSelectScreenArea = vi.fn(async () => ({ sourceId: 'screen:7', area: AREA }));
      return { api: fakeHostApi({ userSelectScreenArea }), userSelectScreenArea };
    };
    const stubCrop = () => {
      vi.stubGlobal('MediaStreamTrackProcessor', class {});
      vi.stubGlobal('MediaStreamTrackGenerator', class {});
      vi.stubGlobal('VideoFrame', class {});
    };
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('where this browser can crop, captures the source the area picker chose and returns its area', async () => {
      stubCrop();
      const stream = { tag: 'screen-stream' };
      const getUserMedia = stubGetUserMedia(async () => stream);
      const { api, userSelectScreenArea } = withAreaPicker();
      const { host } = await connect(undefined, api);
      await expect(host.acquireScreen!()).resolves.toEqual({ kind: 'stream', stream, area: AREA });
      expect(userSelectScreenArea).toHaveBeenCalledTimes(1);
      expect(api.userSelectScreen).not.toHaveBeenCalled();
      expect((getUserMedia.mock.calls[0][0] as any).video.mandatory.chromeMediaSourceId).toBe('screen:7');
    });

    it('where this browser cannot crop, uses the plain picker and shares the whole source', async () => {
      const stream = { tag: 'screen-stream' };
      stubGetUserMedia(async () => stream);
      const { api, userSelectScreenArea } = withAreaPicker();
      const { host } = await connect(undefined, api);
      await expect(host.acquireScreen!()).resolves.toEqual({ kind: 'stream', stream, area: null });
      expect(userSelectScreenArea).not.toHaveBeenCalled();
      expect(api.userSelectScreen).toHaveBeenCalledTimes(1);
    });
  });

  describe('optional seams', () => {
    it('captureAudioSources is present and forwards when the host API has it', async () => {
      const capture = { tag: 'capture' };
      const hostCapture = vi.fn(async (..._args: unknown[]) => capture);
      const { host } = await connect(
        undefined,
        fakeHostApi({ captureAudioSources: hostCapture })
      );
      expect(host.captureAudioSources).toBeTypeOf('function');
      const opts = { audioContext: undefined } as any;
      await expect(host.captureAudioSources!(opts)).resolves.toBe(capture);
      expect(hostCapture.mock.calls).toEqual([[opts]]);
      expect(hostCapture.mock.calls[0][0]).toBe(opts);
    });

    it('captureAudioSources is undefined when the host API lacks it', async () => {
      const { host } = await connect();
      expect(host.captureAudioSources).toBeUndefined();
    });

    it('localModels is the host API surface when it has one', async () => {
      const localModels = { asr: { tag: 'asr' } };
      const { host } = await connect(undefined, fakeHostApi({ localModels }));
      expect(host.localModels).toBe(localModels);
    });

    it('localModels is undefined when the host API lacks it', async () => {
      const { host } = await connect();
      expect(host.localModels).toBeUndefined();
    });
  });

  describe('spaceName', () => {
    it("is this group's profile name", async () => {
      const { host, api } = await connect();
      await expect(host.spaceName()).resolves.toBe('The Group');
      expect(api.groupProfile.mock.calls[0][0]).toBe(THIS_GROUP);
    });

    it('is undefined when the group has no profile', async () => {
      const api = fakeHostApi();
      api.groupProfile.mockResolvedValue(undefined);
      const { host } = await connect(undefined, api);
      await expect(host.spaceName()).resolves.toBeUndefined();
    });

    it('is undefined with no group hash, and asks the host nothing', async () => {
      const { host, api } = await connect(appletView({ type: 'main' }, { groupHash: null }));
      await expect(host.spaceName()).resolves.toBeUndefined();
      expect(api.groupProfile).not.toHaveBeenCalled();
    });
  });

  describe('bootstrapUrl', () => {
    it("is the first of this group's bootstrap URLs", async () => {
      const { host, api } = await connect();
      await expect(host.bootstrapUrl()).resolves.toBe('https://boot-a');
      expect(api.bootstrapUrls.mock.calls[0][0]).toBe(THIS_GROUP);
    });

    it('asks with no group when the render info has none', async () => {
      const { host, api } = await connect(appletView({ type: 'main' }, { groupHash: null }));
      await host.bootstrapUrl();
      expect(api.bootstrapUrls.mock.calls).toEqual([[undefined]]);
    });

    it('is undefined when the host returns no URLs', async () => {
      const api = fakeHostApi();
      api.bootstrapUrls.mockResolvedValue([]);
      const { host } = await connect(undefined, api);
      await expect(host.bootstrapUrl()).resolves.toBeUndefined();
    });
  });
});
