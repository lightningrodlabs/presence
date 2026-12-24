/**
 * The one seam between Presence and the program that hosts it. Every host
 * capability the UI uses is a member here; `moss-host.ts` implements it over
 * `@theweave/api`'s `WeaveClient`. A second host (the stand-alone app)
 * implements the same interface.
 */
import { createContext } from '@lit/context';
import type {
  AppClient,
  ClonedCell,
  CreateCloneCellRequest,
  DnaHash,
  EntryHash,
} from '@holochain/client';
import type {
  AppletInfo,
  AssetLocationAndInfo,
  AssetStore,
  AudioSourceCapture,
  CaptureAudioSourcesOptions,
  GroupProfile,
  LocalModelsApi,
  OpenAssetMode,
  WAL,
} from '@theweave/api';
import type {
  ProfilesClient,
  ProfilesConfig,
  ProfilesStore,
} from '@holochain-open-dev/profiles';
import type { PeerProfileV1 } from '../peer-profile-policy';
import type { PeerProfiles } from './peer-profiles';
import type { ScreenAcquisition } from '../screen-share-crop';
import type { TranscriptReveal } from '../room/transcripts/reveal';

/** The host seam for system audio (spec Section 4):
 *  `PresenceHost.captureAudioSources`, absent on hosts without the feature. */
export type CaptureAudioSourcesFn = (
  opts: CaptureAudioSourcesOptions,
) => Promise<AudioSourceCapture | null>;

/** What the host asked Presence to show at load. */
export type HostView =
  | { type: 'main' }
  | {
      type: 'room';
      wal: WAL;
      autoEnter: boolean;
      /** Open the room's transcripts dialog at this transcript (a Moss
       *  search hit). Never set together with `autoEnter`. */
      transcript?: TranscriptReveal;
    };

export type SaveFileResult =
  | { result: 'saved'; where: string }
  | { result: 'handed-off' }
  | { result: 'cancelled' };

/** One place the host can play the app's sound. */
export interface HostAudioOutput {
  id: string;
  label: string;
  isDefault: boolean;
}

export interface HostAudioOutputs {
  list(): Promise<HostAudioOutput[]>;
  /** Play on output `id`; undefined is the system default. */
  select(id: string | undefined): Promise<void>;
}

export interface PresenceHost {
  kind: 'moss' | 'standalone';
  appClient: AppClient;
  view: HostView;
  profiles: ProfilesView;
  createCloneCell(
    req: CreateCloneCellRequest,
    publicToGroup: boolean
  ): Promise<ClonedCell>;
  /** Moss: Steward or Progenitor. Stand-alone: always true. */
  canCreateSharedRooms(): Promise<boolean>;
  /** Group name in Moss, the stored space name in the stand-alone app. */
  spaceName(): Promise<string | undefined>;
  bootstrapUrl(): Promise<string | undefined>;
  /** The relay URL of the network, for the share code. Only the stand-alone
   *  host knows it; absent in Moss. */
  relayUrl?(): Promise<string | undefined>;
  requestClose?(): Promise<void>;
  /** Leave the space this window shows, back to the host's list of
   *  spaces. Stand-alone: unbinds the window. Absent in Moss, which has
   *  its own group navigation; the lobby renders its back control iff
   *  this is present. */
  leaveSpace?(): Promise<void>;
  /** Release what the host holds once its page tree is gone. Called once,
   *  by `<presence-root>`, when it drops the host. */
  dispose?(): void;
  /** Save a text file the page produced (log exports) and return where it
   *  went. Stand-alone only: Tauri refuses the `data:` navigation a browser
   *  download uses. Absent in Moss, where `saveJsonFile` (`utils.ts`)
   *  downloads through the page. */
  saveTextFile?(filename: string, text: string): Promise<string>;
  /** Save a file a member sent (a Hearth download). `filename` is already
   *  cleaned; an implementation cleans it again and lets the user pick the
   *  place, or keeps it inside its own target folder.
   *  The answer says what the host knows: `saved` (the file is on disk, at
   *  `where`), `cancelled` (the user declined; nothing was written) or
   *  `handed-off` (the host gave the bytes to something it cannot watch, such
   *  as a browser download, so it cannot say whether the file was kept).
   *  Only `saved` lets the caller release the bytes. Absent: the Hearth does
   *  not offer to download. */
  saveFile?(filename: string, bytes: Uint8Array): Promise<SaveFileResult>;
  /** Opens the folder that holds the app's own log files (the conductor's
   *  log, which the in-app log export does not include) in the system's
   *  file manager, so a user can attach a file to a report. Only the
   *  stand-alone app on desktop has one (`open_log_folder`, `logging.rs`);
   *  absent elsewhere. */
  openLogFolder?(): Promise<void>;
  /** Open an http or https link outside the app (any other scheme is
   *  ignored). Absent: the host has no way to, and a Hearth link is plain
   *  text (the stand-alone app until it has an opener command). */
  openExternal?(url: string): void;
  /** Where the app's sound plays, on a host that routes it itself. Present
   *  only in the stand-alone app on Linux (`audio_output.rs`), where the
   *  webview cannot choose an output. Absent: the page does it with
   *  `setSinkId` where the engine has it (`audio-sink.ts`). */
  audioOutputs?: HostAudioOutputs;
  assets?: HostAssets;
  /** The host's picker, then the capture of the chosen source. `area` is
   *  the part of it the user chose to share, null for all of it. */
  acquireScreen?(): Promise<ScreenAcquisition>;
  captureAudioSources?: CaptureAudioSourcesFn;
  localModels?: LocalModelsApi;
  /** The speech models `localModels` can run, for the user to download and
   *  choose. Stand-alone only (`standalone-asr.ts`): Moss manages its
   *  models in its own settings, so this is absent there. */
  speechModels?: SpeechModelsApi;
  /** Our own profile as peers should see it, for the profile exchange
   *  (`profile-exchange.ts`). Absent on a host that does not take part. */
  ownProfile?: () => PeerProfileV1 | undefined;
  /** The profiles peers told us. Absent with `ownProfile`. */
  peerProfiles?: PeerProfiles;
}

/** One speech model the host can download and run. */
export interface SpeechModel {
  /** whisper.cpp's name for it, such as `base.en-q5_1`. */
  id: string;
  sizeBytes: number;
  latencyTier: 'fast' | 'ok' | 'slow';
  englishOnly: boolean;
  installed: boolean;
  /** The one `localModels` transcribes with. At most one model is active. */
  active: boolean;
  /** Bytes received, while a download runs. */
  downloading?: number;
  /** Why the last download failed, until the next one starts. */
  downloadError?: string;
}

export interface SpeechModelsApi {
  list(): Promise<SpeechModel[]>;
  /** Resolves when the model is stored; `list()` shows progress meanwhile.
   *  The first model stored becomes the active one. */
  download(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  /** `null` leaves no model active, which turns transcription off. */
  setActive(id: string | null): Promise<void>;
}

/** Asset services. Absent on a host with no asset system. */
export interface HostAssets {
  assetInfo(wal: WAL): Promise<AssetLocationAndInfo | undefined>;
  openAsset(wal: WAL, mode?: OpenAssetMode): Promise<void>;
  userSelectAsset(): Promise<WAL | undefined>;
  addAssetRelation(src: WAL, dst: WAL): Promise<void>;
  removeAssetRelation(relationHash: EntryHash): Promise<void>;
  assetToPocket(wal: WAL): Promise<void>;
  assetStore(wal: WAL): AssetStore;
  appletInfo(appletHash: EntryHash): Promise<AppletInfo | undefined>;
  groupProfile(groupHash: DnaHash): Promise<GroupProfile | undefined>;
}

export type ProfilesView = Pick<
  ProfilesStore,
  'profiles' | 'myProfile' | 'agentsProfiles'
> & {
  config: Pick<ProfilesConfig, 'avatarMode'>;
  client: Pick<ProfilesClient, 'getAgentProfile'>;
};

export const presenceHostContext = createContext<PresenceHost>('presence_host');
export const profilesViewContext = createContext<ProfilesView>(
  'presence_profiles_view'
);
