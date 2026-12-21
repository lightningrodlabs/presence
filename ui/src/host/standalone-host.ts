/**
 * The stand-alone host: `PresenceHost` for the Tauri app
 * (`apps/standalone`), where the window is bound to one installed space at
 * a time. The app client is `AppWebsocket.connect()`, which the plugin's
 * injected environment routes over Tauri IPC to the bound app.
 *
 * Everything the page asks of the app goes through `StandaloneBridge`, the
 * Tauri `invoke`. Production builds it from `window.__TAURI_INTERNALS__`
 * (`tauriBridge`), so no file imports `@tauri-apps/*`; tests pass a fake.
 * The four space commands are `apps/standalone/src-tauri/src/spaces.rs`;
 * Tauri maps their snake_case Rust parameters to camelCase keys
 * (`app_id` → `appId`), which `spacesApi` is the one place to spell.
 *
 * Profiles: there is no group profile store. Our own profile is the name
 * the user set on the home screen, kept in `localStorage` under
 * `OWN_PROFILE_KEY` and held by `StandaloneOwnProfile` (one per storage, so
 * the home screen and every host over the same storage share it). Peers'
 * profiles arrive by the profile exchange (`PeerProfiles`).
 *
 * Transcription: `localModels` and `speechModels` come from
 * `standalone-asr.ts`, over whisper.cpp linked into the app.
 */
import { AppWebsocket, encodeHashToBase64 } from '@holochain/client';
import { parsePeerProfile, type PeerProfileV1 } from '../peer-profile-policy';
import type { JoinFailure } from '../share-code';
import { systemClock, type Clock } from '../clock';
import type { PresenceHost } from './host';
import { standaloneAsr } from './standalone-asr';
import { PeerProfiles } from './peer-profiles';
import { peerProfilesStore } from './peer-profiles-store';

/** `options.headers` go with a raw (`Uint8Array`) payload, where the payload has no room for named arguments. */
export type StandaloneBridge = {
  invoke(cmd: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<unknown>;
};

/** Where the stand-alone app keeps our own profile, as `{ nickname }`. */
export const OWN_PROFILE_KEY = 'standaloneProfile';

/** The Tauri `invoke` of this window, or undefined outside the app. */
export function tauriBridge(): StandaloneBridge | undefined {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals) return undefined;
  // The client's type declares two parameters; Tauri's `invoke` takes the
  // request options (headers) as a third.
  const invoke = internals.invoke as (
    cmd: string,
    args?: unknown,
    options?: { headers?: Record<string, string> },
  ) => Promise<unknown>;
  return { invoke: (cmd, args, options) => invoke(cmd, args, options) };
}

/** A space as `list_spaces` and `join_space` serialize it. */
export type Space = { app_id: string; name: string; dna_hash: string; seed: string };

/** A `join_space` rejection as a `JoinFailure`. Anything that is not one
 *  (the runtime's own errors are strings) is an install failure. */
export function parseJoinError(raw: unknown): JoinFailure {
  if (typeof raw === 'object' && raw !== null) {
    const e = raw as Record<string, unknown>;
    if (e.reason === 'HappMismatch' && typeof e.installed === 'string' && typeof e.expected === 'string')
      return { reason: 'HappMismatch', installed: e.installed, expected: e.expected };
    if (e.reason === 'Install' && typeof e.detail === 'string')
      return { reason: 'Install', detail: e.detail };
  }
  return { reason: 'Install', detail: typeof raw === 'string' ? raw : JSON.stringify(raw) };
}

/** The space commands and the plugin's network settings, over a bridge. */
export function spacesApi(bridge: StandaloneBridge) {
  return {
    async listSpaces(): Promise<Space[]> {
      return ((await bridge.invoke('list_spaces')) as Space[] | null) ?? [];
    },
    /** `expectedDnaHash` null creates a new space (no comparison; the
     *  Rust side's `Option<String>`). */
    async joinSpace(
      appId: string,
      seed: string,
      expectedDnaHash: string | null,
      name: string
    ): Promise<{ ok: true; space: Space } | { ok: false; error: JoinFailure }> {
      try {
        const space = (await bridge.invoke('join_space', { appId, seed, expectedDnaHash, name })) as Space;
        return { ok: true, space };
      } catch (e) {
        return { ok: false, error: parseJoinError(e) };
      }
    },
    /** Bind the window to a space; `null` unbinds it (the home screen). */
    async openSpace(appId: string | null): Promise<void> {
      await bridge.invoke('open_space', { appId });
    },
    async removeSpace(appId: string): Promise<void> {
      await bridge.invoke('remove_space', { appId });
    },
    /**
     * The bootstrap and relay URLs the conductor was started with
     * (`network_in_use`, `apps/standalone/src-tauri/src/network.rs`): the
     * dev network in `tauri dev`, else the saved settings over the defaults.
     */
    async networkUrls(): Promise<{ bootstrapUrl: string; relayUrl: string }> {
      const inUse = (await bridge.invoke('network_in_use')) as {
        bootstrap_url: string;
        relay_url: string;
      };
      return { bootstrapUrl: inUse.bootstrap_url, relayUrl: inUse.relay_url };
    },
  };
}

/** What a scan ended with. `cancelled` is the user's own Cancel. */
export type ScanResult =
  | { outcome: 'scanned'; content: string }
  | { outcome: 'camera-refused' }
  | { outcome: 'cancelled' }
  | { outcome: 'failed'; detail: string };

/** The project's issue tracker, linked from the About dialog. The opener
 *  capability (`apps/standalone/src-tauri/capabilities/default.json`)
 *  allows this URL and nothing else. */
export const ISSUES_URL = 'https://github.com/lightningrodlabs/presence/issues';

/**
 * Opens a URL in the system browser through `tauri-plugin-opener`
 * (registered in `apps/standalone/src-tauri/src/lib.rs`), invoked by name.
 * The plugin refuses a URL outside the capability's scope.
 */
export function openUrl(bridge: StandaloneBridge, url: string): Promise<void> {
  return bridge.invoke('plugin:opener|open_url', { url }).then(() => undefined);
}

/**
 * The background audio test's switch (`apps/standalone/src-tauri/src/throttling.rs`):
 * what this launch's window was built with, arming the next launch, and the
 * restart. A field probe's seam, not a product setting.
 */
export interface BackgroundThrottlingControl {
  mode(): Promise<{ disabled: boolean; supported: boolean }>;
  /** The next launch, and only that one, runs with background throttling off. */
  armNextLaunch(): Promise<void>;
  /** Restarts the app. Resolves false where the user must close and reopen it. */
  restart(): Promise<boolean>;
}

export function backgroundThrottlingControl(bridge: StandaloneBridge): BackgroundThrottlingControl {
  return {
    mode: async () => (await bridge.invoke('background_throttling_mode')) as { disabled: boolean; supported: boolean },
    armNextLaunch: () => bridge.invoke('arm_background_throttling_off').then(() => undefined),
    restart: async () => (await bridge.invoke('restart_app')) === true,
  };
}

/**
 * The QR scanner of the mobile builds (`tauri-plugin-barcode-scanner`,
 * registered under `cfg(mobile)` in `apps/standalone/src-tauri/src/lib.rs`),
 * over a bridge. The plugin's commands are invoked by name, as its own
 * JavaScript package does, so no file imports `@tauri-apps/*`.
 */
export function codeScanner(bridge: StandaloneBridge) {
  const plugin = (cmd: string, args?: unknown) => bridge.invoke(`plugin:barcode-scanner|${cmd}`, args);
  return {
    /** True where the plugin answers: a desktop build has no such plugin,
     *  and its command rejects. */
    async available(): Promise<boolean> {
      try {
        await plugin('check_permissions');
        return true;
      } catch {
        return false;
      }
    },
    /**
     * Ask for the camera, then scan one QR code. Windowed: the plugin puts
     * the camera view behind the webview and makes the webview see-through,
     * so the page stays in front and must show the way to cancel.
     */
    async scan(): Promise<ScanResult> {
      try {
        const permission = (await plugin('request_permissions')) as { camera?: string } | null;
        if (permission?.camera !== 'granted') return { outcome: 'camera-refused' };
        const scanned = (await plugin('scan', { windowed: true, formats: ['QR_CODE'] })) as {
          content?: unknown;
        } | null;
        if (typeof scanned?.content !== 'string') return { outcome: 'failed', detail: 'no code read' };
        return { outcome: 'scanned', content: scanned.content };
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        // The plugin rejects a cancelled scan with this text on both platforms.
        if (detail === 'cancelled') return { outcome: 'cancelled' };
        return { outcome: 'failed', detail };
      }
    },
    async cancel(): Promise<void> {
      await plugin('cancel');
    },
  };
}

/**
 * Our own profile in the stand-alone app. `get` is what peers are told
 * (`PresenceHost.ownProfile`); `setNickname` validates through
 * `parsePeerProfile`, as a receiver would, and stores `{ nickname }`.
 */
export class StandaloneOwnProfile {
  private value: PeerProfileV1 | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'>) {
    let raw: unknown;
    try {
      raw = JSON.parse(storage.getItem(OWN_PROFILE_KEY) ?? 'null');
    } catch {
      raw = undefined;
    }
    this.value = parsePeerProfile(raw);
  }

  get(): PeerProfileV1 | undefined {
    return this.value;
  }

  /** The stored profile, or undefined when the name is refused (empty
   *  after trimming); a refused name changes nothing. */
  setNickname(nickname: string): PeerProfileV1 | undefined {
    const profile = parsePeerProfile({ nickname });
    if (!profile) return undefined;
    this.value = { nickname: profile.nickname };
    try {
      this.storage.setItem(OWN_PROFILE_KEY, JSON.stringify(this.value));
    } catch {
      // A refusing storage keeps the name for this page only.
    }
    for (const fn of [...this.listeners]) fn();
    return this.value;
  }

  /** Called after each change. Not called on subscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

const ownProfiles = new WeakMap<object, StandaloneOwnProfile>();

/** The one `StandaloneOwnProfile` over `storage`. */
export function standaloneOwnProfile(storage: Storage): StandaloneOwnProfile {
  let own = ownProfiles.get(storage);
  if (!own) ownProfiles.set(storage, (own = new StandaloneOwnProfile(storage)));
  return own;
}

export async function connectStandaloneHost(args: {
  bridge: StandaloneBridge;
  storage: Storage;
  mediaDevices: MediaDevices;
  /** The page's one way to bind the window to another space, or to none
   *  (`PresenceRoot.switchSpace`): it leaves the call first. Without it
   *  the host has no `leaveSpace`. */
  switchSpace?: (appId: string | null) => Promise<void>;
  /** The clock of the speech model's idle unload; tests pass a fake. */
  clock?: Clock;
}): Promise<PresenceHost> {
  const { bridge, storage, mediaDevices, switchSpace } = args;
  // Local speech-to-text: whisper.cpp inside the app (`standalone-asr.ts`).
  const asr = standaloneAsr({ bridge, clock: args.clock ?? systemClock });
  const api = spacesApi(bridge);
  const appClient = await AppWebsocket.connect();
  const myPubKey = appClient.myPubKey;
  const peerProfiles = new PeerProfiles(storage, encodeHashToBase64(myPubKey));
  const own = standaloneOwnProfile(storage);
  const ownProfile = () => own.get();
  // False on Android and iOS: Android passes no raw IPC body and neither
  // has a save dialog (`can_save_files`, files.rs). With no `saveFile` the
  // Hearth disables Accept and says why.
  const canSaveFiles = (await bridge.invoke('can_save_files').catch(() => false)) === true;

  return {
    kind: 'standalone',
    appClient,
    view: { type: 'main' },
    profiles: peerProfilesStore({
      cache: peerProfiles,
      myPubKey,
      ownProfile,
      onOwnProfileChange: fn => own.subscribe(fn),
    }),
    ownProfile,
    peerProfiles,
    // No groups and no roles: everyone in a space may share a room. The
    // flag has no meaning without a group.
    createCloneCell: req => appClient.createCloneCell(req),
    canCreateSharedRooms: async () => true,
    async spaceName() {
      const spaces = await api.listSpaces();
      return spaces.find(s => s.app_id === appClient.installedAppId)?.name;
    },
    async bootstrapUrl() {
      return (await api.networkUrls()).bootstrapUrl || undefined;
    },
    async relayUrl() {
      return (await api.networkUrls()).relayUrl || undefined;
    },
    leaveSpace: switchSpace ? () => switchSpace(null) : undefined,
    // The Resonance skin's spaces list. Opening goes through the page's
    // `switchSpace`, which leaves the call first; `null` is the home screen.
    spaces: switchSpace
      ? {
          list: async () => (await api.listSpaces()).map(s => ({ appId: s.app_id, name: s.name })),
          current: appClient.installedAppId,
          open: appId => switchSpace(appId),
        }
      : undefined,
    localModels: asr.localModels,
    speechModels: asr.speechModels,
    saveTextFile: async (filename, text) =>
      (await bridge.invoke('save_text_file', { filename, text })) as string,
    // The bytes go as the raw request body (a `Uint8Array`), so a 100 MB file
    // crosses the IPC once, as bytes, not as a JSON array or base64 text. The
    // name rides in a header, percent-encoded, because headers are ASCII.
    saveFile: !canSaveFiles ? undefined : async (filename, bytes) => {
      const where = (await bridge.invoke('save_file', bytes, {
        headers: { 'x-file-name': encodeURIComponent(filename) },
      })) as string | null;
      return where ? { result: 'saved', where } : { result: 'cancelled' };
    },
    // Desktop only, as saving is: a phone has no file manager to open.
    openLogFolder: !canSaveFiles ? undefined : async () => {
      await bridge.invoke('open_log_folder');
    },
    // Stops the client's signal subscription (the plugin's
    // `holochain://signal` listener). The window's signals follow the
    // window's binding, so without this a dropped client keeps receiving
    // the next space's signals. `AppWebsocket` has no close of its own;
    // its transport here is `TauriAppTransport`, whose `close()` is that
    // unsubscribe.
    dispose: () => {
      asr.dispose();
      (appClient.client as { close?: () => void }).close?.();
    },
    // `navigator.mediaDevices` is undefined outside a secure context (and
    // under jsdom), so it is read with `?.`. The browser's own picker offers
    // no area, so the whole source is shared (`area: null`).
    acquireScreen:
      typeof mediaDevices?.getDisplayMedia === 'function'
        ? async () => ({ stream: await mediaDevices.getDisplayMedia({ video: true }), area: null })
        : undefined,
  };
}
