/**
 * The Moss host: `PresenceHost` over `@theweave/api`'s `WeaveClient`. Each
 * member forwards to the `WeaveClient` call Presence made before the seam;
 * `acquireScreen` is the screen acquisition `StreamsStore.screenShareOn`
 * ran before it, moved here whole. `StreamsStore.connect` takes this host
 * and copies its media seams into the store's deps record.
 *
 * Profiles: the view is `peerProfilesStore` over the group's
 * `ProfilesStore` and the profiles peers told us (`PeerProfiles`, kept in
 * `localStorage`); a profile from the group wins. `ownProfile` is the
 * group's `myProfile` with the avatar shrunk to a small JPEG
 * (`own-profile.ts`). The shrink is browser-only and not covered by the
 * node suite; where it cannot run, peers get the nickname alone.
 */
import { encodeHashToBase64, type AgentPubKey } from '@holochain/client';
import {
  AppletServices,
  MossAccountability,
  RenderInfo,
  WeaveClient,
  isWeaveContext,
} from '@theweave/api';
import { ProfilesStore } from '@holochain-open-dev/profiles';
import type { HostAssets, HostView, PresenceHost } from './host';
import { revealOf } from '../room/transcripts/reveal';
import { PeerProfiles } from './peer-profiles';
import { peerProfilesStore } from './peer-profiles-store';
import { followOwnProfile } from './own-profile';
import { browserScreenCropDeps } from '../screen-share-crop';
import type { ShareArea } from '../screen-share-crop';
import { isOpenableLink } from '../hearth/elements/hearth-text';

/** How long a Blob URL lives after the click, since the download reads it after the click returns. A revocation delay, NOT liveness. */
const BLOB_URL_REVOKE_DELAY_MS = 60_000;

/** What the host's screen picker returned: a capture source, and the part
 *  of it to share (null = all of it). Same shape as `@theweave/api`'s
 *  `ScreenSelection`. */
export interface ScreenSelection {
  sourceId: string;
  area: ShareArea | null;
}

/** The two picker members of `WeaveClient`. */
export interface ScreenPickerHost {
  userSelectScreen: () => Promise<string>;
  userSelectScreenArea?: () => Promise<ScreenSelection>;
}

/**
 * The ONE choice of host picker. A host with `userSelectScreenArea` offers
 * "Portion of screen" in its own picker, before the share starts; it is used
 * only when this browser can crop (`canCrop`), so the user is never offered
 * an area the share would then refuse. Otherwise the plain picker, whose
 * selection always shares the whole source.
 */
export function screenSelectionFor(
  host: ScreenPickerHost,
  canCrop: boolean,
): () => Promise<ScreenSelection> {
  const selectArea = host.userSelectScreenArea;
  if (canCrop && selectArea) return () => selectArea.call(host);
  return async () => ({ sourceId: await host.userSelectScreen(), area: null });
}

/** Whether Presence is running inside Moss (`@theweave/api`'s
 *  `isWeaveContext`). */
export function inMossContext(): boolean {
  return isWeaveContext();
}

const NOT_IMPLEMENTED_VIEW =
  'This Applet only implements the applet main and asset views.';

/**
 * What Moss asked Presence to show. A room asset auto-enters only in its own
 * window: embedded inline, in the side panel, or on a host too old to report
 * a location (`renderLocation` undefined before @theweave/api 0.6.8), the
 * enter pane is shown instead.
 */
export function mossHostView(
  renderInfo: RenderInfo
): HostView | { error: string } {
  if (renderInfo.type !== 'applet-view') return { error: NOT_IMPLEMENTED_VIEW };
  const view = renderInfo.view;
  switch (view.type) {
    case 'main':
      return { type: 'main' };
    case 'asset': {
      // A transcript search hit opens the room's page at the transcript and
      // never joins the call, even in its own window.
      const transcript = revealOf(view.wal.context);
      if (transcript) return { type: 'room', wal: view.wal, autoEnter: false, transcript };
      return {
        type: 'room',
        wal: view.wal,
        autoEnter: renderInfo.renderLocation === 'window',
      };
    }
    case 'creatable':
    default:
      return { error: NOT_IMPLEMENTED_VIEW };
  }
}

export async function connectMossHost(
  services: AppletServices
): Promise<PresenceHost> {
  const weaveClient = await WeaveClient.connect(services);
  const renderInfo = weaveClient.renderInfo;
  const view = mossHostView(renderInfo);
  if ('error' in view) throw new Error(view.error);
  // Unreachable (mossHostView already rejected every other type); it is
  // here only to narrow `renderInfo` to the applet view for TypeScript.
  if (renderInfo.type !== 'applet-view') throw new Error(NOT_IMPLEMENTED_VIEW);

  const groupHash = renderInfo.groupHash;
  let myAccountabilities: MossAccountability[] | undefined;

  const assets: HostAssets = {
    assetInfo: wal => weaveClient.assets.assetInfo(wal),
    openAsset: (wal, mode) => weaveClient.openAsset(wal, mode),
    userSelectAsset: () => weaveClient.assets.userSelectAsset(),
    addAssetRelation: (src, dst) =>
      weaveClient.assets.addAssetRelation(src, dst),
    removeAssetRelation: relationHash =>
      weaveClient.assets.removeAssetRelation(relationHash),
    assetToPocket: wal => weaveClient.assets.assetToPocket(wal),
    assetStore: wal => weaveClient.assets.assetStore(wal),
    appletInfo: appletHash => weaveClient.appletInfo(appletHash),
    groupProfile: hash => weaveClient.groupProfile(hash),
  };

  // Both optional seams are read once, here: `WeaveClient.connect`
  // attaches `captureAudioSources` only when the host offers it, and
  // `localModels` reads through to the host API the iframe set up before
  // `connect` resolved. A host without either yields an absent seam.
  const captureAudioSources = weaveClient.captureAudioSources;
  const localModels = weaveClient.localModels;

  // The same key the group store reads its own profile with.
  const group = new ProfilesStore(renderInfo.profilesClient as any);
  const myPubKey: AgentPubKey = group.client.client.myPubKey;
  const peerProfiles = new PeerProfiles(window.localStorage, encodeHashToBase64(myPubKey));
  const ownProfile = followOwnProfile(group.myProfile);

  return {
    kind: 'moss',
    appClient: renderInfo.appletClient as any,
    view,
    profiles: peerProfilesStore({ group, cache: peerProfiles, myPubKey, ownProfile }),
    ownProfile,
    peerProfiles,
    createCloneCell: (req, publicToGroup) =>
      weaveClient.createCloneCell(req, publicToGroup),
    async canCreateSharedRooms() {
      let accountabilities: MossAccountability[] = myAccountabilities || [];
      if (!myAccountabilities) {
        const accountabilitiesPerGroup =
          await weaveClient.myAccountabilitiesPerGroup();
        if (groupHash) {
          const groupHashB64 = encodeHashToBase64(groupHash);
          const maybeAccountabilities = accountabilitiesPerGroup.find(
            ([hash]) => encodeHashToBase64(hash) === groupHashB64
          );
          if (maybeAccountabilities) {
            accountabilities = maybeAccountabilities[1];
            myAccountabilities = accountabilities;
          }
        }
      }
      return accountabilities.some(
        acc => acc.role.name === 'Steward' || acc.role.name === 'Progenitor'
      );
    },
    async spaceName() {
      if (!groupHash) return undefined;
      const profile = await weaveClient.groupProfile(groupHash);
      return profile?.name;
    },
    async bootstrapUrl() {
      const urls = await weaveClient.bootstrapUrls(groupHash ?? undefined);
      return urls[0];
    },
    requestClose: () => weaveClient.requestClose(),
    // A Blob URL and a click on `<a download>`, as `downloadJson` does (the
    // anchor is in the document for the click). The browser's download is out
    // of our sight, so the answer is `handed-off`, never `saved`.
    async saveFile(filename, bytes) {
      const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), BLOB_URL_REVOKE_DELAY_MS);
      return { result: 'handed-off' };
    },
    // Moss lets an applet open a new window for a link: only http and https.
    openExternal(url) {
      if (isOpenableLink(url)) window.open(url, '_blank', 'noopener');
    },
    assets,
    // The screen source the user picks in Moss's picker, captured with
    // Electron's desktop source constraints, and the part of it to share
    // (`screenSelectionFor`: Moss's "Portion of screen" only where this
    // browser can crop). A canceled picker rejects with 'Selection
    // canceled by user', which the store tells apart from a failure.
    async acquireScreen() {
      const select = screenSelectionFor(weaveClient, browserScreenCropDeps() !== null);
      const { sourceId, area } = await select();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
          },
        } as any,
      });
      return { kind: 'stream' as const, stream, area };
    },
    captureAudioSources: captureAudioSources
      ? opts => weaveClient.captureAudioSources!(opts)
      : undefined,
    localModels,
  };
}
