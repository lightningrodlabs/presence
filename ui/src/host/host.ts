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
import type { ScreenAcquisition } from '../screen-share-crop';

/** The host seam for system audio (spec Section 4):
 *  `PresenceHost.captureAudioSources`, absent on hosts without the feature. */
export type CaptureAudioSourcesFn = (
  opts: CaptureAudioSourcesOptions,
) => Promise<AudioSourceCapture | null>;

/** What the host asked Presence to show at load. */
export type HostView =
  | { type: 'main' }
  | { type: 'room'; wal: WAL; autoEnter: boolean };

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
  requestClose?(): Promise<void>;
  assets?: HostAssets;
  /** The host's picker, then the capture of the chosen source. `area` is
   *  the part of it the user chose to share, null for all of it. */
  acquireScreen?(): Promise<ScreenAcquisition>;
  captureAudioSources?: CaptureAudioSourcesFn;
  localModels?: LocalModelsApi;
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
