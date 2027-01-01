import type { LocalModelsApi } from '@theweave/api';
import type { CaptureAudioSourcesFn, HostAudioOutputs } from './host/host';
import type { TranscriptStore } from './room/transcripts/store';
import type { PeerProfileV1 } from './peer-profile-policy';
import type { BuildIdentity } from './build-identity';
import type { PeerProfiles } from './host/peer-profiles';
import type { ScreenAcquisition, ScreenCropDeps } from './screen-share-crop';
/**
 * StreamsStoreDeps — the ambient world `StreamsStore` runs against, as one
 * injected record (Phase 6 item 1).
 *
 * The record changes no behavior; its entire value is that it is the
 * minimal change that makes `start()` executable under vitest in node.
 * `static connect` builds the production record from the browser globals
 * and the RoomClient; the wiring tests build it from fakes
 * (`store-deps.testing.ts`). Nothing else may construct one — a second
 * production construction site would be a second wiring authority.
 *
 * Slot semantics (pinned by the wiring tests, do not change silently):
 *  - `clock` is Phase 2's single time authority, moved into the record.
 *  - `storage` keeps LIVE-READ semantics: every getter that consulted
 *    `window.localStorage` on each access still does, through this seam,
 *    so a Settings edit takes effect on the next read without a reload.
 *    Which knobs are live reads versus construction-time snapshots is
 *    production behavior the wiring tests pin (e.g. `dtlsStallTimeoutMs`
 *    is snapshotted at transport construction; `iceServers`/`trickleICE`
 *    are live closures).
 *  - `bus` is the signal fabric: who I am, how signals arrive, how
 *    messages leave. It is the only path wire traffic takes, which is
 *    what lets a node test assert actual outgoing sends.
 *  - `transportFactory` returns `PeerTransport` — the Phase 4 annotation
 *    is what makes an impl-specific reach-in on the result a compile
 *    error. Production yields `FsmTransport`; tests yield a scriptable
 *    fake that can do the nasty things (vanish with no event, replace an
 *    FSM in place, emit duplicate `closed`).
 *  - `mediaDevices` exists so `start()` does not throw on `navigator`;
 *    near-zero assertion value. `MicSource`/`CameraSource` keep their own
 *    ambient media-API reads — they need a real browser and are covered by
 *    the harness, not by node wiring tests (declared out of Phase 6's
 *    scope).
 *  - `acquireScreen`, `captureAudioSources`, `localModels`, `ownProfile`
 *    and `peerProfiles` are the host
 *    seams (`PresenceHost`, `host/host.ts`), copied in by `static connect`.
 *    Each is absent on a host without the feature. Screen acquisition is
 *    the host's: the Moss host's `getUserMedia` call lives in
 *    `host/moss-host.ts`.
 */
import type { AgentPubKey } from '@holochain/client';
import type { Clock } from './clock';
import type { RoomSignal } from './types';
import type { SignalMsgType } from './transport/wire-contract';
import type { PeerTransport, FsmTransportOptions } from './transport';
import type { NetworkSource } from './network-stats';

/** The subset of the Web Storage API the store uses. */
export type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type StorageDep = {
  /** `window.localStorage` in production — survives reloads; holds the
   *  Settings-panel knobs (TURN, trickle, kill switch, debug overrides). */
  local: KeyValueStore;
  /** `window.sessionStorage` in production — per-tab; holds `blockedAgents`. */
  session: KeyValueStore;
};

/**
 * The Holochain signal fabric, reduced to what the store actually uses.
 * Production adapts `RoomClient`; `myPubKey` is the one identity read
 * (the store derives `myPubKeyB64` from it once, in the constructor).
 */
export type SignalBus = {
  myPubKey: AgentPubKey;
  /** Subscribe to incoming room signals. Returns the unsubscribe. */
  onSignal(handler: (signal: RoomSignal) => void | Promise<void>): () => void;
  /** Send a message signal to the given agents (fire-and-forget wire
   *  semantics; the promise rejects on the local conductor refusing the
   *  direct-signal request, not on non-delivery). */
  sendMessage(
    toAgents: AgentPubKey[],
    msgType: SignalMsgType,
    payload?: string
  ): Promise<void>;
};

/** Which of the store's three transports is being constructed. Production
 *  ignores it (all three are FsmTransport); test fakes use it to route
 *  scripted events to the right instance. */
export type TransportPurpose = 'media' | 'screen-share-out' | 'screen-share-in';

export type TransportFactory = (
  purpose: TransportPurpose,
  options: FsmTransportOptions
) => PeerTransport;

/** `navigator.mediaDevices` in production. Only what `start()` and
 *  `static connect` touch — device-change listener and enumeration. */
export type MediaDevicesDep = Pick<
  MediaDevices,
  'enumerateDevices' | 'ondevicechange'
>;

export type StreamsStoreDeps = {
  clock: Clock;
  storage: StorageDep;
  bus: SignalBus;
  transportFactory: TransportFactory;
  mediaDevices: MediaDevicesDep;
  /** The host's screen acquisition (`PresenceHost.acquireScreen`): the
   *  host's picker, then the capture of the chosen source, and the part of
   *  it the user chose to share (null = all of it). Absent on a host that
   *  cannot share a screen; `StreamsStore.canShareScreen` reads it. */
  acquireScreen?: () => Promise<ScreenAcquisition>;
  /** The host's system-audio capture (`PresenceHost.captureAudioSources`,
   *  spec Section 4). Absent on a host without the feature;
   *  `StreamsStore.canCaptureAudioSources` reads it. */
  captureAudioSources?: CaptureAudioSourcesFn;
  /** The host's own output routing (`PresenceHost.audioOutputs`). With it,
   *  `MediaSettings` lists and selects outputs through the host and not
   *  through the engine. */
  audioOutputs?: HostAudioOutputs;
  /** Whether this browser has `RTCPeerConnection`. False in WebKitGTK (the
   *  stand-alone app on Linux), where every link is signals only. Absent
   *  reads as true; `StreamsStore.connect` sets it. */
  webrtcSupported?: boolean;
  /** The host's local-model surface (`PresenceHost.localModels`), when the
   *  host provides one. Consumed only by the transcription controller. */
  localModels?: LocalModelsApi;
  /** Our own profile as peers should see it (`PresenceHost.ownProfile`).
   *  With `peerProfiles`, the store builds a `ProfileExchange`
   *  (`profile-exchange.ts`); with either absent it builds none. */
  ownProfile?: () => PeerProfileV1 | undefined;
  /** The profiles peers told us (`PresenceHost.peerProfiles`). */
  peerProfiles?: PeerProfiles;
  /** This device's build (`build-identity.ts`): written into our logs and,
   *  while we share diagnostics (`diagnostic-sharing.ts`, whose default
   *  reads `host` from it), sent to peers in the profile answer. */
  buildIdentity: BuildIdentity;
  /** Where this room's transcripts are kept and the key they are filed
   *  under. Absent in tests that do not exercise transcripts. */
  transcripts?: { store: TranscriptStore; roomKey: string };
  /** The browser crop seam for a share of a screen area
   *  (`browserScreenCropDeps()`, `screen-share-crop.ts`). Null or absent
   *  means a share of an area is refused (`screenShareOn`); the test fakes
   *  omit it unless a test injects them. */
  screenCrop?: ScreenCropDeps | null;
  /** The conductor's own view of its connections, read for the log only
   *  (`network-stats.ts`). Absent in tests that do not exercise it. */
  network?: NetworkSource;
};
