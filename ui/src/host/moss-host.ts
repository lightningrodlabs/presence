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
import { PeerProfiles } from './peer-profiles';
import { peerProfilesStore } from './peer-profiles-store';
import { followOwnProfile } from './own-profile';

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
    case 'asset':
      return {
        type: 'room',
        wal: view.wal,
        autoEnter: renderInfo.renderLocation === 'window',
      };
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
    assets,
    // The screen source the user picks in Moss's picker, captured with
    // Electron's desktop source constraints. A canceled picker rejects
    // with 'Selection canceled by user', which the store tells apart from
    // a failure.
    async acquireScreen() {
      const screenSource = await weaveClient.userSelectScreen();
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: screenSource,
          },
        } as any,
      });
    },
    captureAudioSources: captureAudioSources
      ? opts => weaveClient.captureAudioSources!(opts)
      : undefined,
    localModels,
  };
}
