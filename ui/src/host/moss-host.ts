/**
 * The Moss host: `PresenceHost` over `@theweave/api`'s `WeaveClient`. Each
 * member forwards to the `WeaveClient` call Presence made before the seam.
 */
import { encodeHashToBase64 } from '@holochain/client';
import {
  AppletServices,
  MossAccountability,
  RenderInfo,
  WeaveClient,
} from '@theweave/api';
import { ProfilesStore } from '@holochain-open-dev/profiles';
import type { HostAssets, HostView, PresenceHost } from './host';

/**
 * Transitional: `weaveClient` is for the consumers not yet on the seam
 * (`weaveClientContext` readers, `room-container`'s `StreamsStore.connect`
 * arguments). Task 4 of the stand-alone plan deletes it. `profiles` is
 * narrowed to the library store because `presence-app` still provides
 * `profilesStoreContext` until profile readers move to `ProfilesView`.
 */
export type MossPresenceHost = PresenceHost & {
  readonly weaveClient: WeaveClient;
  readonly profiles: ProfilesStore;
};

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
): Promise<MossPresenceHost> {
  const weaveClient = await WeaveClient.connect(services);
  const renderInfo = weaveClient.renderInfo;
  const view = mossHostView(renderInfo);
  if ('error' in view) throw new Error(view.error);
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

  const captureAudioSources = weaveClient.captureAudioSources;

  return {
    kind: 'moss',
    weaveClient,
    appClient: renderInfo.appletClient as any,
    view,
    profiles: new ProfilesStore(renderInfo.profilesClient as any),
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
    captureAudioSources: captureAudioSources
      ? opts => weaveClient.captureAudioSources!(opts)
      : undefined,
    get localModels() {
      return weaveClient.localModels;
    },
  };
}
