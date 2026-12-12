# Stand-alone Presence App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Presence runs as a stand-alone Tauri app on Holochain, from the same UI code as the Moss Tool. Desktop comes first, with Android and iOS builds configured. The app joins a Moss group's rooms by share code and creates rooms with no group.

**Architecture:** All `WeaveClient` use moves behind one `PresenceHost` interface with two implementations, Moss and stand-alone. The stand-alone app is a new workspace `apps/standalone` on `tauri-plugin-holochain`. It installs the released happ one time per share code (a "space") and binds its one window to the chosen space. A pong carries a 32-bit hash of the sender's name and avatar. A peer fetches the profile with one message when the hash is new to it.

**Tech Stack:** Lit, TypeScript 4.9, vitest, `@holochain/client` ^0.21.1, Tauri 2, `tauri-plugin-holochain` (repository `holochain/runtime-tauri`, branch `main`, at or after `aa3964a`, which holds the Holochain 0.7.2 upgrade `e241736`), msgpack, `qrcode`.

**Spec:** `docs/superpowers/specs/2026-12-03-standalone-presence-roadmap-design.md`, Stage 2. Stage 1 (iroh message carrier) and Stage 3 (guests) are not in this plan.

## Scope

The spec says that each stage gets its own design before code. No Stage 2 design exists, so this plan makes the Stage 2 design calls. They are listed in "Design calls for the owner". The owner accepted all nine calls on 2026-12-07.

This plan has three parts. Each part ends with working software.

- Part A: host abstraction. A refactor with no behavior change. Branch `refactor/host-interface`.
- Part B: the stand-alone app on desktop. Branch `feat/standalone-app`, cut from Part A's merge.
- Part C: Android and iOS builds, permission declarations and a device probe. Branch `feat/standalone-mobile`.

Not in this plan, because each needs the Part C probe results first: a call that survives the background, audio routing, wake lock, phone layout, iOS startup time, and the zero-arc decision. They get a second plan.

## Pure-web access (a browser tab, no install)

It is possible, but not in this plan and not on Holochain. A browser cannot run a conductor, so a browser user cannot be a Holochain agent. A browser user is the Stage 3 guest: a peer with iroh and no Holochain. The spec lists "whether a guest can be a plain browser page" as open for the Stage 3 design.

What the browser has and does not have:

- WebRTC, `AudioWorklet` and the signals-media carriers work in Chromium (the package's Playwright gate). Media needs no new work.
- The missing part is the message path to the members. Stage 1 supplies it: every member speaks iroh.
- iroh compiles to WebAssembly for browsers. Every browser connection goes through a relay server, with end-to-end encryption, because a browser cannot send UDP (iroh documentation, "WebAssembly and Browsers", read 2026-12-07). Messages then cost relay traffic. Media still goes direct over WebRTC.
- iroh ships no npm package. The page needs a Rust wrapper crate built with `wasm-bindgen`, with iroh's default features off. The Stage 1 crate must then build for `wasm32-unknown-unknown`, or Stage 3 writes a second wrapper.
- Not tested here: a browser peer against a native peer on the iroh version that Stage 1 picks, and the message delay through a relay.
- The page needs a static web host, and the link is a Stage 3 ticket in the URL fragment. The share code of Task 6 is not that link, because it installs the happ.
- One member with iroh must be in the room to introduce the browser guest. A room where every peer is a browser works the same way, with all messages through the relay.

Two other routes, both rejected. The first is a server that runs a conductor for each browser user. It puts the user's key on a server and joins the DHT. That is the spec's anti-goal in hosted form. The Holochain HTTP gateway serves zome calls and carries no signals (not checked here).

A third route is the Holo Web Conductor (`../holo-web-conductor`, read 2026-12-07 at `0c39122`): a browser extension that runs the happ as a zero-arc agent through a linker server. The page gets a drop-in `AppClient`, so it fits behind `PresenceHost` as a third host. It gives a member web access. It is not the guest path, because the user becomes an agent in the group's network.

Owner's assumption (2026-12-07): the web conductor and the linker get an update to Holochain 0.7.2 with direct signals. That work is in their repositories, not in this plan. The web conductor host is a later item with its own design. It starts after that update ships and after Part A merges.

Owner's direction (2026-12-07): the conductor runs in the page, with no extension. The owner's reason: the extension is needed only to keep the source chain, and web access to a room is one visit. Data that must stay goes in the page's own storage. With this, the route is a no-install link.

What the web conductor's `ARCHITECTURE.md` says the extension does, beyond storage. The later design must replace or drop each:

- Zome host functions must return synchronously. In Chrome the extension does this with an offscreen document, `SharedArrayBuffer` and `Atomics`. In Firefox a worker does synchronous XHR and reads the key from IndexedDB itself. A page can start the same kind of worker, so the Firefox path is the model. Not tested in a plain page. If the design uses `SharedArrayBuffer`, the page host must send the cross-origin isolation headers.
- The key stays out of the web site's reach. In the page, the site's own code can read the key. For a one-visit key this is accepted. A key that lasts is a decision for the later design.
- The page's storage (IndexedDB, OPFS) does persist, but the browser can clear it, and it is per site.
- A fresh key per visit joins the network as a new agent each time, and runs the zome's `init` each time. This is the member route on a short-lived key. For a Moss group it is the spec's "throwaway install" anti-goal, so the later design must say which rooms it serves.

The untracked `packages/pouch-spike` and `packages/conductor` directories and the branch `feat/pouch-capacitor` in that repository are possibly related work. Not read.

State on 2026-12-07:

- It needs a Chrome or Firefox extension, so it is not a no-install link, and phone browsers are excluded. The owner's direction above removes this.
- Direct signals are out of scope in its Holochain 0.7 upgrade design, and it is on Holochain 0.7.0. Presence sends every `Message` as a 0.7.1 direct signal, and the room zome's `init` commits a direct-signal grant. Remote signals work, so the zome ping and pong can work. The assumed update closes this gap.
- `createCloneCell` throws. Only the provisioned room can open. The assumed update does not cover this. The later design decides: clone cells in the web conductor, or the provisioned room only.
- Each network needs a linker server that reaches it. Not checked: the linker against the iroh transport that Moss 0.16 groups use, and message delay for signals voice through the linker.
- The project states that it is alpha.

Order of work: Stage 1, then Stage 3 with the browser guest as its first open question. Stage 2 is not required for it.

This plan keeps the path open with three rules:

- Shared code in `ui/src` has no static import of `@tauri-apps/*`. The stand-alone host loads it with a dynamic import. `host-seam.test.ts` holds this.
- `decideHostKind` returns a tagged union, and every reader switches on it exhaustively. A later `web-guest` kind is then a compile error at each site that must handle it.
- `presence-app.ts` is the only file that reads `PresenceHost.appClient`. It republishes the client on `clientContext`. The lobby cards and `room-online-agents.ts` consume that context to construct a `RoomClient`. `room-view.ts` and `StreamsStore` do not read `appClient`. Stage 3 replaces `RoomClient` and `RoomStore` with a shim, and that boundary is where the shim enters.

Observed 2026-12-07 at the end of Part A: two readers reach the agent key by other routes. `ui/src/room/logs-graph.ts` consumes `clientContext` for `myPubKey`, and `ui/src/room/room-view.ts` reads `roomStore.client.client.myPubKey`. The Stage 3 shim must supply both.

## Global Constraints

- Cut every branch from `main-0.7`. Use a git worktree. The primary checkout holds uncommitted work on `feat/filmstrip-rate-ceiling`.
- Run every command that needs dependencies with `nix develop -c`. The gate is `nix develop -c npm run verify`.
- One intent per branch. Each part gets an adversarial review by a session that did not write it (working agreement 9).
- A decision is a pure function: plain object in, tagged union with a `reason` out, table-driven test, no mocks. `ui/src/transport/media-event-policy.ts` is the template.
- Every new threshold names the predicate it serves. If it is not a liveness predicate, the text says "NOT liveness" (working agreement 2).
- No DNA change. The bundled happ is byte-identical to the released happ of the same version (`npm run release:check`).
- No second copy of the room UI (spec anti-goal).
- No commit carries a Claude co-author line.
- Each part's last commit updates `CLAUDE.md` (the "True today" contract).
- When a part merges, mark each of its Stage 2 items in the spec as landed or not landed.

## Design calls for the owner

1. The share code carries the provisioned cell's DNA hash, not a happ hash. A Tool in Moss cannot read its own happ bundle. The DNA hash proves the same thing: after install with the seed, the app compares hashes and uninstalls on a mismatch. The spec says the same since its 2026-12-07 amendment.
2. The share code carries the bootstrap URL (`WeaveClient.bootstrapUrls` exists). The relay URL is optional, because no Moss API gives it to a Tool. A code with a different bootstrap URL than the app's is refused with a message. A network switch screen is not built.
3. A space is one installed app, with id `presence-` plus 16 hex characters of the seed's SHA-256. The one window rebinds between spaces (`rebind_window`).
4. The pong carries a 32-bit hash of the sender's profile, and no name or avatar. A peer that does not hold that hash asks the sender, and the sender answers with `{ nickname, avatar? }` in one direct signal. Limits: nickname 50 characters, avatar 4096 characters (a 64 px JPEG data URL). The spec says the same since its 2026-12-07 amendment.
5. A profile from the Moss group wins over a fetched profile. If the group has no profile for a key, a Moss member sees that user's fetched profile.
6. Screen share in the stand-alone app uses `getDisplayMedia` where the webview has it. Where it is absent, the button does not render.
7. Assets, pocket, attachments and shared WAL embeds are Moss-only. The stand-alone app does not render them.
8. Every stand-alone user can create shared rooms. The Steward check is Moss-only.
9. Phones run with the runtime's default arc until the second plan decides.

## Review Focus

1. A share code that is cut short, has extra whitespace, or is not a Presence code. The join screen shows one message that names the reason. Nothing is installed. (Task 6)
2. A share code from a group on another Presence release. The install is removed and the screen says that the versions differ. (Task 8)
3. A hostile profile: a 1 MB avatar, an avatar that is not `data:image/`, a nickname with markup, a hash that changes on every pong, an `ask` on every tick. The profile is dropped or cut to the limits. The asks and answers stay at one per peer per ping interval. The pong's other fields still apply. (Task 7)
4. The user switches space during a call. The call ends as on Leave: peers get `LeaveUi`, the logger is destroyed, and no timer stays armed. (Task 9)
5. A Moss-only control on a host with no assets. The control does not render, and no code path throws on an absent seam. (Task 3)

---

## File Structure

Part A:

- `ui/src/host/host.ts`: the `PresenceHost` interface, `HostAssets`, `ProfilesView`, the two Lit contexts.
- `ui/src/host/moss-host.ts`: the only file with a runtime import of `WeaveClient`.
- `ui/src/__tests__/host-seam.test.ts`: source pin on that rule.
- Modified: `ui/src/presence-app.ts`, `ui/src/types.ts`, `ui/src/store-deps.ts`, `ui/src/store-deps.testing.ts`, `ui/src/streams-store.ts`, `ui/src/room/room-container.ts`, `ui/src/room/room-view.ts`, `ui/src/room/logs-graph.ts`, `ui/src/lobby/shared-room-card.ts`, `ui/src/shared/wal-to-pocket-btn.ts`, `ui/src/room/elements/attachment-element.ts`, `ui/src/room/elements/shared-wal-embed.ts`, and the eight `profilesStoreContext` consumers.

Part B:

- `ui/src/share-code.ts`: encode, decode, and the join decision.
- `ui/src/peer-profile-policy.ts`: profile parse and limits.
- `ui/src/profile-exchange.ts`: the ask and answer for a peer's profile.
- `ui/src/room/modules/profile.ts`: routes the `profile` module data to the exchange.
- `ui/src/host/peer-profiles.ts`: cache of fetched profiles.
- `ui/src/host/peer-profiles-store.ts`: a `ProfilesView` over an optional group store plus the cache.
- `ui/src/host/standalone-host.ts`: the stand-alone `PresenceHost`.
- `ui/src/host/host-kind.ts`: `decideHostKind`.
- `ui/src/presence-root.ts`: the top element. It picks the host and renders the home screen or `<presence-app>`.
- `ui/src/standalone/standalone-home.ts`: spaces list, join, create, own profile.
- `ui/src/lobby/share-code-dialog.ts`: code, QR and copy button, in both hosts.
- `apps/standalone/package.json`, `apps/standalone/src-tauri/` (`Cargo.toml`, `tauri.conf.json`, `capabilities/default.json`, `src/lib.rs`, `src/main.rs`, `src/spaces.rs`).
- Modified: root `package.json` (workspace, scripts), `flake.nix` (Tauri shells), `ui/index.html`.

Part C:

- `apps/standalone/src-tauri/gen/android`, `gen/apple` (generated, then edited for permissions).
- `apps/standalone/MOBILE_PROBE.md`: the device record.

---

## Part A: host abstraction

### Task 1: `PresenceHost` and the Moss host

**Files:**
- Create: `ui/src/host/host.ts`, `ui/src/host/moss-host.ts`, `ui/src/__tests__/moss-host.test.ts`
- Modify: `ui/src/presence-app.ts` (lines 431-560, 648-670, and the three `createCloneCell` sites at 710, 762, 821, and `requestClose` at 1549 and 1582), `ui/src/lobby/shared-room-card.ts:136`

**Interfaces:**
- Produces, in `ui/src/host/host.ts`:

```ts
export type HostView =
  | { type: 'main' }
  | { type: 'room'; wal: WAL; autoEnter: boolean };

export interface PresenceHost {
  kind: 'moss' | 'standalone';
  appClient: AppClient;
  view: HostView;
  profiles: ProfilesView;
  createCloneCell(req: CreateCloneCellRequest, publicToGroup: boolean): Promise<ClonedCell>;
  /** Moss: Steward or Progenitor. Stand-alone: always true. */
  canCreateSharedRooms(): Promise<boolean>;
  /** Group name in Moss, the stored space name in the stand-alone app. */
  spaceName(): Promise<string | undefined>;
  bootstrapUrl(): Promise<string | undefined>;
  requestClose?(): Promise<void>;
  assets?: HostAssets;
  acquireScreen?(): Promise<MediaStream>;
  captureAudioSources?: CaptureAudioSourcesFn;
  localModels?: LocalModelsApi;
}

export type ProfilesView = Pick<ProfilesStore, 'profiles' | 'myProfile' | 'agentsProfiles'> & {
  config: Pick<ProfilesConfig, 'avatarMode'>;
  client: Pick<ProfilesClient, 'getAgentProfile'>;
};

export const presenceHostContext = createContext<PresenceHost>('presence_host');
export const profilesViewContext = createContext<ProfilesView>('presence_profiles_view');
```

- Produces, in `ui/src/host/moss-host.ts`: `connectMossHost(services: AppletServices): Promise<PresenceHost>` and the pure `mossHostView(renderInfo): HostView | { error: string }`.

- [ ] **Step 1: Write the failing test** for `mossHostView` in `moss-host.test.ts`, as a table:

| renderInfo | result |
|---|---|
| applet-view, view `main` | `{ type: 'main' }` |
| applet-view, view `asset`, `renderLocation: 'window'` | `{ type: 'room', wal, autoEnter: true }` |
| applet-view, view `asset`, `renderLocation` undefined | `autoEnter: false` |
| applet-view, view `asset`, any other location | `autoEnter: false` |
| applet-view, view `creatable` | `{ error: 'This Applet only implements the applet main and asset views.' }` |
| cross-group-view | the same error |

- [ ] **Step 2: Run** `nix develop -c npx vitest run src/__tests__/moss-host.test.ts` in `ui/`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `host.ts` and `moss-host.ts`. `connectMossHost` calls `WeaveClient.connect(services)`. Each member forwards to the same `WeaveClient` call that `presence-app.ts` makes today. `canCreateSharedRooms` holds the body of `checkPermission`'s accountability lookup (`presence-app.ts:648-665`), with its cache. `acquireScreen` is added in Task 4. Leave it out here.
- [ ] **Step 4: Change `presence-app.ts`** to hold `_host: PresenceHost` in place of `_weaveClient`, provide `presenceHostContext`, and read `this._host.view` where it reads `renderInfo`. `checkPermission` keeps its error copy and calls `canCreateSharedRooms()`. The `else` arm at line 507 (`AppWebsocket.connect()` with no host) is deleted. It dereferenced an unset `_weaveClient` two lines later and never worked.
- [ ] **Step 5: Run** `nix develop -c npm run verify`. Expected: PASS, with no test file changed except the new one.
- [ ] **Step 6: Commit** `refactor(host): PresenceHost interface and the Moss implementation`.

### Task 2: profiles through `ProfilesView`

**Files:**
- Modify: `ui/src/presence-app.ts:120-122`, `ui/src/lobby/agent-avatar.ts`, `ui/src/lobby/list-online-agents.ts`, `ui/src/room/elements/agent-connection-status-icon.ts`, `ui/src/room/elements/agent-connection-status.ts`, `ui/src/room/elements/avatar-with-nickname.ts`, `ui/src/room/room-view.ts:177`, `ui/src/room/transcripts/transcripts-button.ts`, `ui/src/room/transcripts/speaker-labels.ts`
- Test: the existing suites that provide a profiles store (`agent-avatar-registration.test.ts`, `view-teardown-symmetry.test.ts`, `relay-indicator-placement.test.ts`)

**Interfaces:**
- Consumes: `ProfilesView`, `profilesViewContext` from Task 1.

- [ ] **Step 1:** In each consumer, replace `profilesStoreContext` with `profilesViewContext` and the `ProfilesStore` annotation with `ProfilesView`. `presence-app.ts` provides `this._host.profiles` on the new context. The Moss host builds it as `new ProfilesStore(renderInfo.profilesClient)`.
- [ ] **Step 2:** Add to `host-seam.test.ts` (created here): no file under `ui/src` outside `ui/src/host/` contains the text `profilesStoreContext`.
- [ ] **Step 3: Run** `nix develop -c npm run verify`. Expected: PASS. A test that provided the library context now provides `profilesViewContext`. That is the only permitted test edit.
- [ ] **Step 4: Commit** `refactor(host): profile readers consume ProfilesView`.

### Task 3: assets and the remaining `WeaveClient` consumers

**Files:**
- Modify: `ui/src/room/room-view.ts` (1345-1400 and the attachment controls near 2738), `ui/src/room/elements/attachment-element.ts`, `ui/src/room/elements/shared-wal-embed.ts`, `ui/src/shared/wal-to-pocket-btn.ts`, `ui/src/room/logs-graph.ts:69-71`, `ui/src/types.ts:6`
- Test: `ui/src/__tests__/host-seam.test.ts`, `ui/src/__tests__/host-without-assets.test.ts`

**Interfaces:**
- Produces, in `host.ts`:

```ts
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
```

Take each return type from the `WeaveClient` member it forwards to.

- [ ] **Step 1: Write the failing tests.** `host-seam.test.ts`: no file under `ui/src` outside `ui/src/host/` contains `WeaveClient`, `weaveClientContext` or `isWeaveContext`. Type-only imports of other `@theweave/api` names stay legal. `host-without-assets.test.ts` (jsdom, the pattern of `view-teardown-symmetry.test.ts`): `<room-view>` with a host that has no `assets` mounts with no throw, renders no attachment control, and renders no `<wal-to-pocket-btn>`.
- [ ] **Step 2: Run both.** Expected: FAIL (the grep finds the consumers, and room-view throws on `undefined.assets`).
- [ ] **Step 3: Migrate** each consumer to `@consume({ context: presenceHostContext })` and `host.assets`. Each render site of an asset control gets a `host.assets ?` guard. `logs-graph.ts` uses its `weaveClient` field for nothing but the consume. Check with grep, then delete the field. Delete `weaveClientContext` from `types.ts`.
- [ ] **Step 4: Run** `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(host): asset consumers read the host seam`.

### Task 4: host media seams enter through `StreamsStoreDeps`

This fires the trigger in `CLAUDE.md` (transcription round, "Seam styles, declared").

**Files:**
- Modify: `ui/src/store-deps.ts:89-103`, `ui/src/store-deps.testing.ts`, `ui/src/streams-store.ts` (281, 473, 638-645, 1521-1560, 2207-2215), `ui/src/room/room-container.ts:86-98`, `ui/src/host/moss-host.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts` (the `StreamsStore.connect carries both host seams` block)

**Interfaces:**
- Produces: `StreamsStoreDeps` gains `acquireScreen?: () => Promise<MediaStream>` and `captureAudioSources?: CaptureAudioSourcesFn`.
- Produces: `StreamsStore.connect(roomStore: RoomStore, logger: PresenceLogger, host: Pick<PresenceHost, 'acquireScreen' | 'captureAudioSources' | 'localModels'>, roomKey: string)`. The constructor becomes `(deps, logger)`.
- Produces: `StreamsStore.canShareScreen: boolean`. If `deps.acquireScreen` exists, it is true.

- [ ] **Step 1: Change the wiring test first.** The block asserts `canCaptureAudioSources`, `localModels` and `transcripts.roomKey` after the production `connect`. Add: `canShareScreen` is true with a host that has `acquireScreen` and false without. Add a case to the screen-share block: `screenShareOn` awaits `deps.acquireScreen` and uses the stream it returns.
- [ ] **Step 2: Run it.** Expected: FAIL to compile.
- [ ] **Step 3: Implement.** Move the body at `streams-store.ts:2207-2215` (source id, then `getUserMedia` with `chromeMediaSource: 'desktop'`) verbatim into `moss-host.ts` as `acquireScreen`. The store calls `this._deps.acquireScreen()`. `screenShareOn` with no seam returns with no intent write, like `systemAudioOn` on `no-seam`.
- [ ] **Step 4:** In `room-view.ts`, if `canShareScreen` is false, do not render the screen-share button. Pin it in `intent-diff-surfaces.test.ts` beside the system-audio row pins.
- [ ] **Step 5: Run** `nix develop -c npm run verify` and `nix develop -c npm run test:harness -w ui`. Expected: PASS. The two Playwright specs that build the store change their construction calls with the signature.
- [ ] **Step 6: Commit** `refactor(store): screen and audio capture seams move into the deps record`.

### Task 5 (closes Part A): doc sync and review

- [ ] **Step 1:** Add a "Host abstraction" bullet to `CLAUDE.md` that names `ui/src/host/host.ts`, `moss-host.ts` and `host-seam.test.ts`. Correct the transcription bullet's "Seam styles" text and the Phase 6 bullet's constructor-argument text in place.
- [ ] **Step 2:** Request the adversarial review. The claim to attack: no behavior change in Moss.
- [ ] **Step 3:** Run Presence in Moss with two agents (`npm run start:moss`). Check: join, screen share, system audio, an attachment, a shared room created by a Steward and refused for a non-Steward.

---

## Part B: the stand-alone app on desktop

### Task 6: share code

**Files:**
- Create: `ui/src/share-code.ts`, `ui/src/__tests__/share-code.test.ts`

**Interfaces:**
- Produces:

```ts
export type ShareCodeV1 = {
  v: 1;
  seed: string;        // network seed of the provisioned cell
  dnaHash: string;     // DnaHashB64 of the provisioned cell
  name: string;        // space name, at most 80 characters
  bootstrapUrl: string;
  relayUrl?: string;
};
export const SHARE_CODE_PREFIX = 'presence:';
export const SHARE_CODE_MAX_CHARS = 2048;
export function encodeShareCode(code: ShareCodeV1): string; // prefix + base64url(msgpack)
export function decodeShareCode(text: string):
  | { ok: true; code: ShareCodeV1 }
  | { ok: false; reason: 'empty' | 'too-long' | 'not-a-presence-code' | 'unreadable' | 'wrong-shape' | 'unsupported-version' };
// Amended in execution, 2026-12-08: appId is a third parameter (await spaceAppId(code.seed) at the call site), so decideJoin stays synchronous and pure.
export function decideJoin(code: ShareCodeV1, app: { bootstrapUrl: string; relayUrl: string; spaces: string[] }, appId: string):
  | { action: 'install'; appId: string }
  | { action: 'open'; appId: string; reason: 'already-joined' }
  | { action: 'refuse'; reason: 'other-bootstrap' | 'other-relay' };
export function spaceAppId(seed: string): Promise<string>; // 'presence-' + 16 hex of SHA-256
export function describeJoinRefusal(reason: string): string; // the ONE home of the copy
```

`SHARE_CODE_MAX_CHARS` bounds user input. It is NOT liveness.

- [x] **Step 1: Write the failing table tests.** Round trip of a full code. `decodeShareCode` trims whitespace and line breaks. One row per `reason`: `''`, 2049 characters, `'vines:AAAA'`, `'presence:!!!'`, a msgpack array, a map with `v: 2`, a map with `seed: 5`, a name of 81 characters (`wrong-shape`). `decideJoin`: a different bootstrap URL refuses, a trailing-slash difference does not, an absent `relayUrl` never refuses, a known `appId` opens. `spaceAppId('a')` is stable and matches `/^presence-[0-9a-f]{16}$/`.
- [x] **Step 2: Run.** Expected: FAIL, module not found.
- [x] **Step 3: Implement.** Use `@msgpack/msgpack` and `crypto.subtle`.
- [x] **Step 4: Run.** Expected: PASS.
- [x] **Step 5: Commit** `feat(share-code): encode, decode and the join decision`.

### Task 7: profile exchange

The pong carries a 32-bit hash of the sender's profile and nothing else about it. A peer that holds another hash, or none, asks the sender. The sender answers with the profile in one message. The next pong repairs a lost message, because the hash still differs.

**Files:**
- Create: `ui/src/peer-profile-policy.ts`, `ui/src/profile-exchange.ts`, `ui/src/room/modules/profile.ts`, `ui/src/host/peer-profiles.ts`, `ui/src/host/peer-profiles-store.ts`, and a test file for each of the first, second, fourth and fifth under `ui/src/__tests__/`
- Modify: `ui/src/types.ts:166` (`PongMetaDataV1`), `ui/src/transport/wire-contract.ts`, `fixtures/wire-contract.json`, `ui/src/store-deps.ts`, `ui/src/streams-store.ts` (the two pong-meta build sites near 3933 and 4361), `ui/src/presence-loop.ts` (`_applyPongRoster`, near 345), `ui/src/peer-record.ts`, `ui/src/room/modules/index.ts`, `ui/src/host/moss-host.ts`, `ui/src/__tests__/no-ambient-clock.test.ts`

**Interfaces:**
- Produces:

```ts
// peer-profile-policy.ts
export type PeerProfileV1 = { nickname: string; avatar?: string };
export const PROFILE_NICKNAME_MAX_CHARS = 50;
export const PROFILE_AVATAR_MAX_CHARS = 4096;
export function parsePeerProfile(raw: unknown): PeerProfileV1 | undefined;
/** FNV-1a, 32 bit, over `nickname + '\0' + (avatar ?? '')`. Unsigned. */
export function profileHash(p: PeerProfileV1): number;
export type ProfileMessage =
  | { t: 'ask' }
  | { t: 'profile'; h: number; profile: PeerProfileV1 };
export function parseProfileMessage(chunk: string): ProfileMessage | undefined;
// Amended in execution, 2026-12-08: lastAskedAgoMs, minIntervalMs and the hold reason 'asked-this-interval' were added.
export function decideProfileAsk(s: { pongHash: number | undefined; heldHash: number | undefined; lastAskedAgoMs: number | undefined; minIntervalMs: number }):
  | { action: 'ask'; reason: 'none-held' | 'hash-differs' }
  | { action: 'hold'; reason: 'no-hash-in-pong' | 'held-is-current' | 'asked-this-interval' };
// Added in execution, 2026-12-08: one accepted profile write per peer per minIntervalMs.
export function decideProfileStore(s: { heldHash: number | undefined; messageHash: number; lastStoredAgoMs: number | undefined; minIntervalMs: number }):
  | { action: 'store' }
  | { action: 'hold'; reason: 'held-is-current' | 'stored-this-interval' };
export function decideProfileAnswer(s: { own: PeerProfileV1 | undefined; lastSentAgoMs: number | undefined; minIntervalMs: number }):
  | { action: 'send' }
  | { action: 'hold'; reason: 'no-own-profile' | 'sent-this-interval' };

// profile-exchange.ts
export const PROFILE_MODULE_ID = 'profile';
export class ProfileExchange {
  constructor(bindings: {
    clock: Clock;
    ownProfile: () => PeerProfileV1 | undefined;
    peerProfiles: PeerProfiles;
    send: (peer: AgentPubKeyB64, chunk: string) => Promise<void>; // sendModuleData(PROFILE_MODULE_ID, chunk, [peer])
    peerRecord: (peer: AgentPubKeyB64) => PeerRecord | undefined;
    ensurePeerRecord: (peer: AgentPubKeyB64) => PeerRecord;
  });
  ownHash(): number | undefined;                          // for the pong
  onPong(peer: AgentPubKeyB64, pongHash: number | undefined): void;
  onData(peer: AgentPubKeyB64, chunk: string): void;
}

// peer-profiles.ts
export class PeerProfiles {
  constructor(storage: Storage, selfB64: AgentPubKeyB64);
  get(agent: AgentPubKeyB64): { profile: PeerProfileV1; hash: number } | undefined;
  set(agent: AgentPubKeyB64, profile: PeerProfileV1, hash: number): void; // no write and no notify when the hash is equal
  subscribe(agent: AgentPubKeyB64, fn: (p: PeerProfileV1 | undefined) => void): () => void;
}
export const PEER_PROFILES_MAX_ENTRIES = 200;

// peer-profiles-store.ts
export function peerProfilesStore(args: {
  group?: ProfilesView;        // Moss: the group's store
  cache: PeerProfiles;
  myPubKey: AgentPubKey;
  ownProfile: () => PeerProfileV1 | undefined; // stand-alone: the stored one
  onOwnProfileChange?: (fn: () => void) => () => void; // added in Task 9 (amended in execution, 2026-12-08)
}): ProfilesView;
```

- `StreamsStoreDeps` gains `ownProfile?: () => PeerProfileV1 | undefined` and `peerProfiles?: PeerProfiles`. With either absent, the store builds no `ProfileExchange`.
- `PongMetaDataV1` gains `profileHash?: number` (additive).
- `PeerRecord` gains `profileSentAt`, `profileAskedAt` and `profileStoredAt`, each `number | undefined`. They are session survivors: no `resetPeerRecord` arm wipes them, because a leave is the peer's own message (amended in execution, 2026-12-08, twice: first wiped by the `media-leave-residue` arm, then kept after the final review found that a leave reset the limits).
- The messages ride the existing `ModuleData` signal type with module id `profile`. No new signal type and no capability. An older build registers no such module and ignores them.

Rules:

- The receiver stores a profile under the `h` that came with it and does not compute the hash again. A receiver that cuts a long profile then does not ask forever.
- The ask has no timer. A pong with a hash that differs causes it. The limit is one ask per peer per `PING_INTERVAL` (`decideProfileAsk`, `profileAskedAt`) (amended in execution, 2026-12-08).
- The answer is limited to one per peer per `PING_INTERVAL` on the store clock (`decideProfileAnswer`, `minIntervalMs = PING_INTERVAL`). It reuses the ping clock and is NOT liveness: it bounds what one peer can make us send.
- An accepted profile write is limited to one per peer per `PING_INTERVAL` (`decideProfileStore`, `profileStoredAt`), because answers also arrive unasked. NOT liveness (amended in execution, 2026-12-08).
- The two length limits bound one message and the stored cache. They are NOT liveness. `PEER_PROFILES_MAX_ENTRIES` bounds `localStorage` use, oldest write dropped first.
- A 32-bit hash is enough. It only tells one peer's old profile from the same peer's new one.

- [x] **Step 1: Write the failing policy tables.** `parsePeerProfile`: a valid profile passes. A nickname of 51 characters is cut to 50. A nickname that is empty after trim gives `undefined`. A nickname with `<script>` stays plain text (Lit escapes it, and the test asserts that the string is unchanged). An avatar of 4097 characters is dropped and the nickname is kept. An avatar that does not start with `data:image/` is dropped. `null`, a number and an array give `undefined`. Keys `__proto__` and `constructor` on the raw object are ignored. `profileHash`: equal profiles give equal numbers, a changed nickname or avatar gives another number, the result is an integer from 0 to 2^32 - 1, and `{nickname:'ab'}` differs from `{nickname:'a', avatar:'b'}`. `parseProfileMessage`: both shapes pass, a `profile` message with a bad profile or a non-integer `h` gives `undefined`, and text that is not JSON gives `undefined`. `decideProfileAsk` and `decideProfileAnswer`: one row per reason.
- [x] **Step 2: Write the failing `PeerProfiles` test.** `set` then `get`. A subscriber fires on a new hash and not on an equal one. A new instance over the same storage reads the old entries. Entry 201 drops the oldest. A storage that throws on `setItem` does not throw out of `set`.
- [x] **Step 3: Write the failing `peerProfilesStore` test.** With a group store that has a profile for A, `profiles.get(A)` yields the group's and ignores the cache. With no group profile, it yields the cached one as `{ entry: { nickname, fields: { avatar } } }`. A cache write after the first read reaches the subscriber. This is the negative control for the library store, which sets a peer's profile one time and never again (`node_modules/@holochain-open-dev/profiles/dist/profiles-store.js`, the `profiles` map). `client.getAgentProfile` follows the same order. `agentsProfiles([A, B])` yields the same two entries that `profiles.get` yields (build it with `sliceAndJoin` over `profiles`, as the library does). `config.avatarMode` is the group store's value, or `'avatar-optional'` with no group store.
- [x] **Step 4: Write the failing `ProfileExchange` test** with a fake clock and a recording `send`: `onPong` with an unknown hash sends one `ask`. With the held hash it sends nothing. With no hash it sends nothing. `onData` with `ask` sends the own profile with `h = ownHash()`. A second `ask` inside `PING_INTERVAL` sends nothing, and one after it sends again. `onData` with `profile` writes the cache under the message's `h`. A `profile` message with a 1 MB avatar writes the nickname only, under the message's `h`. A bad chunk does nothing and does not throw.
- [x] **Step 5: Write the failing wiring tests** in `streams-store-wiring.test.ts`, block `profile exchange`: a pong built by the store carries `profileHash` equal to `profileHash(deps.ownProfile())` and no other profile field. Two stores on one bus: after one ping round each holds the other's profile, and a later round sends no `profile` module data. A changed own profile changes the next pong's hash and the peer fetches it again. With no `ownProfile` dep, the pong has no `profileHash` key, and an `ask` gets no answer. A pong with a hash still applies its roster merge when the ask's `send` rejects.
- [x] **Step 6: Run all five.** Expected: FAIL.
- [x] **Step 7: Implement.** Stamp `profileHash` at both pong-meta build sites. Call `ProfileExchange.onPong` from `PresenceLoop._applyPongRoster` through a new binding. `ui/src/room/modules/profile.ts` registers the module `profile` with an `onData` hook only, the way `voice-rx` is registered in `ui/src/room/modules/voice.ts`, and routes to `ProfileExchange.onData` through a new third argument `store` of `ModuleDefinition.onData` (amended in execution, 2026-12-08). Add `profileSentAt` to `PeerRecord` and to the full-record pins in `peer-record.test.ts`. Declare the pong field in `wire-contract.ts` and regenerate `fixtures/wire-contract.json` the way its test names. Add `profile-exchange.ts` and `peer-profile-policy.ts` to `no-ambient-clock.test.ts`.
- [x] **Step 8: Moss host.** `profiles` becomes `peerProfilesStore({ group: new ProfilesStore(...), cache, ... })`. `ownProfile` reads the group's `myProfile` and shrinks the avatar one time per change with a canvas to 64 px JPEG (`ui/src/host/own-profile.ts`, subscribed on first read) (amended in execution, 2026-12-08). The shrink is browser-only and not covered by the node suite. Declare that in the file header.
- [x] **Step 9: Run** `nix develop -c npm run verify`. Expected: PASS.
- [x] **Step 10: Commit** `feat(profile): peers fetch name and avatar by a hash in pong data`.

### Task 8: the Tauri workspace and space commands

**Files:**
- Create: `apps/standalone/package.json`, `apps/standalone/src-tauri/Cargo.toml`, `build.rs`, `tauri.conf.json`, `capabilities/default.json`, `src/main.rs`, `src/lib.rs`, `src/spaces.rs`
- Modify: root `package.json`, `flake.nix`, root `Cargo.toml` (add `exclude = ["apps/standalone/src-tauri"]`)

**Interfaces:**
- Produces Tauri commands, invoked from the page as `invoke('<name>', args)`:

```rust
#[tauri::command] async fn list_spaces(app) -> Result<Vec<Space>, String>;
#[tauri::command] async fn join_space(app, app_id: String, seed: String, expected_dna_hash: String, name: String) -> Result<Space, JoinError>;
#[tauri::command] async fn open_space(app, app_id: Option<String>) -> Result<(), String>; // None = home screen
#[tauri::command] async fn remove_space(app, app_id: String) -> Result<(), String>;

#[derive(Serialize)] struct Space { app_id: String, name: String, dna_hash: String, seed: String }
#[derive(Serialize)] #[serde(tag = "reason")] enum JoinError { HappMismatch { installed: String, expected: String }, Install { detail: String } }
```

- Produces the pure `fn join_outcome(installed_dna_hash: &str, expected: &str) -> Result<(), JoinError>` in `spaces.rs`.

- [x] **Step 1:** Read the commit to pin: `git ls-remote https://github.com/holochain/runtime-tauri main`. Make sure that the Holochain 0.7.2 upgrade is an ancestor of it (`git -C ../runtime-tauri merge-base --is-ancestor e241736 <commit>` after a fetch). If it is not, stop and tell the owner. A path dependency on `../runtime-tauri` is not committed.
- [x] **Step 2:** `flake.nix`: add the input `runtime-tauri.url = "github:holochain/runtime-tauri"`. `flake.lock` pins it to the commit that Step 1 printed (`nix flake update runtime-tauri`). Add the shells `tauri` and `tauriAndroid` with `inputsFrom` of that flake's `tauriDev` and `tauriAndroidDev` plus the default shell. The `tauri` shell also puts the GStreamer bad, libav and pipewire plugins on `GST_PLUGIN_PATH_1_0` (amended in execution, 2026-12-08). The pattern is in the runtime's `flake.nix` near line 154.
- [x] **Step 3:** `Cargo.toml`: `tauri-plugin-holochain` as a git dependency pinned by `rev` to the commit that Step 1 printed, and the `[profile.dev.package."*"]` block from the plugin README. `tauri.conf.json`: identifier `org.lightningrodlabs.presence`, `frontendDist: "../../../ui/dist"`, `beforeBuildCommand: "npm run ui:build -w presence-standalone"` (amended in execution, 2026-12-08), `devUrl` on port 1420 (amended in execution, 2026-12-08), and the CSP from the runtime example with `connect-src` extended by the TURN credential host that `ui/src/cloudflare-turn.ts` fetches from. The `ui:build` script builds the packages, then the ui, then runs `scripts/check-ui-bundle.mjs`. The dev port is not 8888, because the plugin's dev bootstrap URL takes that port. The CSP also allows `https://cdn.jsdelivr.net` in `connect-src` for the emoji picker and keeps `style-src` out of the nonce rewrite (amended in execution, 2026-12-08). `ui/vite.config.ts` sets `build.assetsInlineLimit: 0`, so the voice worklet is a file that `script-src 'self'` allows (amended in execution, 2026-12-08).
- [x] **Step 4: Write the failing Rust test** for `join_outcome`: equal hashes give `Ok`, different hashes give `HappMismatch` with both values.
- [x] **Step 5: Run** `nix develop .#tauri -c cargo test --manifest-path apps/standalone/src-tauri/Cargo.toml`. Expected: FAIL to compile.
- [x] **Step 6: Implement `lib.rs`** on the README's startup helpers: `app_paths`, `UserNetworkConfigPath`, `init`, `on_ready`. On ready, open the window `main` with `main_window_builder("main", None, ..)`. No app is installed at startup. The dev build uses `dev_network_config`.
- [x] **Step 7: Implement `spaces.rs`.** `HAPP_BUNDLE` is `include_bytes!("../../../../workdir/presence.happ")`. `join_space` refuses an app id without the `presence-` prefix (amended in execution, 2026-12-08). It installs with `installed_app_id: app_id` and `network_seed: Some(seed)`. It reads the provisioned cell's DNA hash from the returned `AppInfo` and runs `join_outcome`. It enables the app only after the hashes matched (amended in execution, 2026-12-08). On `HappMismatch` it uninstalls before it returns. For an id that is already installed, `plan_join` decides: a matching install is used or enabled, and a mismatched one is refused and kept (amended in execution, 2026-12-08). The space name is kept in a JSON file beside the user network configuration file. `open_space` refuses an app id without the `presence-` prefix (amended in execution, 2026-12-08) and calls `rebind_window("main", app_id)`.
- [x] **Step 8:** Capability file: `core:default`, `holochain:default`, the four commands, and `network_in_use` (amended in execution, 2026-12-08).
- [x] **Step 9: Run** the cargo test and `nix develop .#tauri -c npm run tauri build -w apps/standalone -- --debug`. Expected: tests pass and a binary is built.
- [x] **Step 10:** Root `package.json`: add the workspace and the scripts `start:standalone` (`nix develop -c npm run build:happ && npm run tauri dev -w apps/standalone`, because the `tauri` shell cannot build the zomes) (amended in execution, 2026-12-08; amended again 2026-12-09 by the owner: the script is `npm run tauri dev -w apps/standalone` with no `nix develop`, and the happ is built first with `npm run build:happ` in the default shell) and `build:standalone`. Add a step to `docs/RELEASING.md`: build the stand-alone app only after `npm run release:check` passes, so the bundled happ is the released one.
- [x] **Step 11: Commit** `feat(standalone): Tauri workspace with space install and window binding`.

### Task 9: stand-alone host, root element and home screen

**Files:**
- Create: `ui/src/host/host-kind.ts`, `ui/src/host/standalone-host.ts`, `ui/src/presence-root.ts`, `ui/src/standalone/standalone-home.ts`, tests `host-kind.test.ts`, `standalone-host.test.ts`, `standalone-home.test.ts`, `presence-root.test.ts`
- Modify: `ui/index.html` (the body element becomes `<presence-root>`), `ui/src/presence-app.ts` (takes `.host` as a property and no longer connects one itself)

**Interfaces:**
- Consumes: Task 8's commands, Task 6's `decodeShareCode`, `decideJoin`, `spaceAppId`, `describeJoinRefusal`, Task 7's `PeerProfiles`, `peerProfilesStore`.
- Produces:

```ts
// host-kind.ts
export function decideHostKind(env: { weaveContext: boolean; tauriEnv: { INSTALLED_APP_ID: string } | undefined }):
  | { kind: 'moss' } | { kind: 'standalone-home' } | { kind: 'standalone-space'; appId: string } | { kind: 'unsupported'; reason: 'no-host' };

// standalone-host.ts
export type StandaloneBridge = { invoke(cmd: string, args?: unknown): Promise<unknown> };
// Amended in execution, 2026-12-08: switchSpace (PresenceRoot.switchSpace) gives the host its leaveSpace.
export function connectStandaloneHost(args: { bridge: StandaloneBridge; storage: Storage; mediaDevices: MediaDevices; switchSpace?: (appId: string | null) => Promise<void> }): Promise<PresenceHost>;
export const OWN_PROFILE_KEY = 'standaloneProfile';
```

- [x] **Step 1: Write the failing `decideHostKind` table**: weave context wins. A Tauri environment with an empty id is `standalone-home`. With an id it is `standalone-space`. Neither is `unsupported`.
- [x] **Step 2: Write the failing `standalone-host` test** with a fake bridge and a fake `AppClient`: `kind` is `'standalone'`. `view` is `{ type: 'main' }`. `assets`, `requestClose`, `captureAudioSources` and `localModels` are undefined. `canCreateSharedRooms()` is true. `createCloneCell(req, anyFlag)` calls `appClient.createCloneCell(req)` one time. `acquireScreen` exists only when `mediaDevices.getDisplayMedia` is a function, and it calls `getDisplayMedia({ video: true })`. `profiles.myProfile` yields the stored own profile.
- [x] **Step 3: Write the failing `standalone-home` render test** (jsdom): the spaces from `list_spaces` render as rows. A pasted bad code shows `describeJoinRefusal`'s text for that reason and calls no command. A good code calls `join_space` with `spaceAppId(seed)`, then `open_space`. A `HappMismatch` result shows the version message. "New space" calls `join_space` with a fresh random seed and an empty `expected_dna_hash`. With no stored own profile, the name field shows first and the space rows do not.
- [x] **Step 4: Write the failing `presence-root` test**: on the DOM event `holochain-rebound` with a new app id, the old `<presence-app>` is removed and a new one is created (Lit `keyed` on the app id). With a null id the home screen renders. Add to `view-teardown-symmetry.test.ts`: removing a `<presence-app>` that is in a room disconnects its store, and the fake clock's `pendingTimerCount` is zero after it.
- [x] **Step 5: Run.** Expected: FAIL.
- [x] **Step 6: Implement.** `join_space` with an empty `expected_dna_hash` skips the comparison. Add that row to Task 8's Rust test. `presence-root` builds the host from `decideHostKind` and passes it down. In a space, the lobby header gets a back control that calls `PresenceHost.leaveSpace`, which is `PresenceRoot.switchSpace(null)`. `switchSpace` is the page's one path to `open_space`: it runs the room's Leave first and waits until the `LeaveUi` send settled, bounded by `QUIT_FINALIZE_MAX_MS`, before it rebinds the window. A new Rust command, `network_in_use` (`apps/standalone/src-tauri/src/network.rs`), reports the network URLs the conductor runs with. `decideJoin` and the share code use them, so a dev seat sees the dev network (amended in execution, 2026-12-08).
- [x] **Step 7: Run** `nix develop -c npm run verify`. Expected: PASS.
- [x] **Step 8: Commit** `feat(standalone): host, root element and home screen`.

### Task 10: share code dialog

**Files:**
- Create: `ui/src/lobby/share-code-dialog.ts`, `ui/src/__tests__/share-code-dialog.test.ts`, `ui/src/build-share-code.ts`, `ui/src/__tests__/build-share-code.test.ts` (amended in execution, 2026-12-08)
- Modify: `ui/src/presence-app.ts` (lobby header), `ui/package.json` (add `qrcode`)

**Interfaces:**
- Consumes: `encodeShareCode`, `PresenceHost.spaceName`, `PresenceHost.bootstrapUrl`, `appClient.appInfo()`.

- [x] **Step 1: Write the failing test**: with a fake host, the dialog's text decodes with `decodeShareCode` to the provisioned cell's seed and DNA hash, the host's space name and bootstrap URL. With `bootstrapUrl()` undefined, the dialog shows "This host does not report its network address" and no code. The copy button writes the code to the clipboard seam. A code longer than `SHARE_CODE_MAX_CHARS` is not shown: `buildShareCode` refuses it as `code-too-long`, because `decodeShareCode` refuses a code of that length (amended in execution, 2026-12-08).
- [x] **Step 2: Run.** Expected: FAIL.
- [x] **Step 3: Implement.** The Moss host's `bootstrapUrl` returns `weaveClient.bootstrapUrls(groupHash)[0]`. The stand-alone host's calls `network_in_use` (amended in execution, 2026-12-08). The entry in the lobby header is "Invite to the stand-alone app".
- [x] **Step 4: Run** `nix develop -c npm run verify`. Expected: PASS.
- [x] **Step 5: Commit** `feat(lobby): share code and QR for the stand-alone app`.

### Task 11 (closes Part B): two-seat run, doc sync, review

- [ ] **Step 1:** Run two desktop instances on the dev network (`npm run start:standalone` two times, with `kitsune2-bootstrap-srv` from the `tauri` shell). Record in the PR: create a space on A, join by code on B, both names show, voice and video over WebRTC, a private room, a shared room, screen share, leave and rejoin, switch space during a call.
- [ ] **Step 2:** Run one Moss seat and one stand-alone seat on the same bootstrap server. Record: the code from Moss joins, both seats see each other in the main room, names show both ways. If the stand-alone seat's DNA hash differs, the cause is a happ that is not the released one. Stop and report.
- [ ] **Step 3:** Linux only: the call runs on signals, because WebKitGTK has no WebRTC. Record that voice and video arrive.
- [ ] **Step 4:** `CLAUDE.md`: a "Stand-alone app" bullet with the files, tests and declared effects (new agent key per install, Moss-only assets, profile exchange, no direct-signal test in the runtime). Mark the spec's Stage 2 desktop items landed.
- [ ] **Step 5:** Request the adversarial review.

---

## Part C: mobile builds and the device probe

### Task 12: Android and iOS projects with media permissions

**Files:**
- Create: `apps/standalone/src-tauri/gen/android/**`, `gen/apple/**` (from `tauri android init` and `tauri ios init`)
- Modify: `gen/android/app/src/main/AndroidManifest.xml`, `gen/apple/*_iOS/Info.plist`, `apps/standalone/src-tauri/Cargo.toml`, `capabilities/mobile.json`, `ui/src/standalone/standalone-home.ts`

- [ ] **Step 1:** Run `nix develop .#tauriAndroid -c npm run tauri android init -w apps/standalone`. Run the iOS init on a macOS host.
- [ ] **Step 2:** Android manifest: `CAMERA`, `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `INTERNET`. iOS plist: `NSCameraUsageDescription` "Presence uses the camera for video calls." and `NSMicrophoneUsageDescription` "Presence uses the microphone for calls."
- [ ] **Step 3:** Make sure that the Android webview grants capture. Tauri's Android `WebChromeClient` asks for the runtime permission only when the manifest declares it. If the first `getUserMedia` rejects on the device, record the error text in `MOBILE_PROBE.md` and stop. Do not patch around it.
- [ ] **Step 4:** Add `tauri-plugin-barcode-scanner` for mobile targets only. The home screen shows "Scan code" when the plugin is present, and the scan result goes through the same `decodeShareCode` path. Extend `standalone-home.test.ts`: a scanned bad code shows the same refusal text.
- [ ] **Step 5:** Build: `npm run tauri android build -w apps/standalone -- --debug`. Expected: an APK. Check the permissions with `aapt dump permissions`.
- [ ] **Step 6: Commit** `feat(standalone): Android and iOS projects with camera and microphone declarations`.

### Task 13: device probe

**Files:**
- Create: `apps/standalone/MOBILE_PROBE.md`

- [ ] **Step 1:** On one Android device and one iPhone, with a desktop seat in the same space, record each line as observed or failed, with the date, device and OS version:
  - the conductor boots, and the time from launch to the home screen
  - join by scanned code
  - `RTCPeerConnection` exists, and a WebRTC call connects
  - `AudioWorklet` loads the voice worklet from its file (the bundle emits it as `assets/voice-capture-worklet-*.js`, not a `data:` URL), and the audio context runs at 48 kHz (amended in execution, 2026-12-08)
  - signals voice and video with WebRTC switched off
  - what happens to the call when the app goes to the background for 30 s, and after return
  - audio output route (earpiece, speaker, headset)
  - a direct signal arrives (the runtime has no test for this)
- [ ] **Step 2:** Mark the spec's Stage 2 mobile items observed or open. Write the second plan (background survival, audio routing, wake lock, phone layout, iOS startup, zero arc) from this record.
- [ ] **Step 3: Commit** `docs(standalone): mobile device probe record`.
