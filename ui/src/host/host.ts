/**
 * The one seam between Presence and the program that hosts it. Every host
 * capability the UI uses is a member here; `moss-host.ts` implements it over
 * `@theweave/api`'s `WeaveClient`. A second host (the stand-alone app)
 * implements the same interface.
 */
import { createContext } from '@lit/context';
import type { LiveMediaApi } from './live-media.js';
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
  assets?: HostAssets;
  /** The host's picker, then the capture of the chosen source. `area` is
   *  the part of it the user chose to share, null for all of it. */
  acquireScreen?(): Promise<ScreenAcquisition>;
  captureAudioSources?: CaptureAudioSourcesFn;
  localModels?: LocalModelsApi;
  /** Our own profile as peers should see it, for the profile exchange
   *  (`profile-exchange.ts`). Absent on a host that does not take part. */
  ownProfile?: () => PeerProfileV1 | undefined;
  /** The profiles peers told us. Absent with `ownProfile`. */
  peerProfiles?: PeerProfiles;
  /** The iroh-live carrier (`live-media.ts`). Absent on a host without it. */
  liveMedia?: LiveMediaApi;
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
