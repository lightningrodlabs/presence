# Speaker View, Video-off Strip and Minimized Call Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a speaker view and a video-off strip to the call (both hosts), and a minimized call with a leave-to-join confirmation (stand-alone app only).

**Architecture:** A pure decision (`speaker-policy.ts`) runs on a 100 ms store sampler and yields one `speaker` store. Pure layout functions in `room/layout.ts` turn the speaker, the hand-maximized tile and the settings into what `room-view` lays out. `presence-app` keeps `room-container` mounted in one fixed layer while a call is open and only changes its class between full and minimized.

**Tech Stack:** Lit, svelte/store, vitest (node + jsdom), TypeScript strict.

**Spec:** `docs/superpowers/specs/2026-12-19-speaker-view-design.md`

## Global Constraints

- Branch `feat/speaker-view` off `main-0.7`. Worktree `../presence-speaker-view`. There is no Resonance skin on this branch.
- Gate: run `nix develop -c npm run verify` from the repo root. If nix fails on a read-only cache (seen in the command sandbox), run `npm run verify` directly.
- `SPEAKER_START_MS = 1000`, `SPEAKER_QUIET_MS = 3000`, `SPEAKER_GAP_MS = 300`, `SPEAKER_SAMPLE_INTERVAL_MS = 100`. Each doc comment says it serves the speaker view's display and is NOT liveness.
- Every new non-view file goes in `PINNED_FILES` of `ui/src/__tests__/no-ambient-clock.test.ts` with `FULL_PATTERNS`. Timers only through `StreamsStore.clock`.
- Device settings: `presence:speakerView` and `presence:videoOffStrip`, booleans, default false, read and written with `readLocalStorage`/`writeLocalStorage` like `presence:selfView`.
- Logs carry no names: the switch line is `SpeakerSwitch reason=<reason> heldMs=<n> quietMs=<n>`.
- The minimized call and the confirmation exist only when `host.kind === 'standalone'` and `externalWindow` is false.
- Commits: no co-author footer. Stage files by name.

## Review Focus

1. A peer who mutes mid-sentence while holding the floor: the mute counts as quiet, so the floor passes after 3 s if someone else talks. Test in Task 1.
2. The holder is blocked mid-call: blocked agents leave `_presentPeers`, so the floor passes at once. Test in Task 2.
3. The hand-maximized peer leaves: the existing clear (room-view line ~1555) runs and the speaker view resumes. Test in Task 3.
4. Leave pressed in the minimized frame: the same `quit-room` path as the toolbar, the layer goes away, and the lobby stays. Test in Task 6.
5. Entering the room that is already open while minimized: it expands, no dialog, no second `_enterRoom`. Test in Task 7.

---

### Task 1: The speaker decision

**Files:**
- Create: `ui/src/speaker-policy.ts`
- Test: `ui/src/__tests__/speaker-policy.test.ts`
- Modify: `ui/src/__tests__/no-ambient-clock.test.ts` (add the file)

**Interfaces:**
- Produces:
  ```ts
  export const SPEAKER_LEVEL_THRESHOLD: number;
  export const SPEAKER_START_MS = 1000;
  export const SPEAKER_QUIET_MS = 3000;
  export const SPEAKER_GAP_MS = 300;
  export const SPEAKER_SAMPLE_INTERVAL_MS = 100;
  export type SpeakerSample = { now: number; peers: Record<AgentPubKeyB64, { level: number; muted: boolean }> };
  export type SpeakerState = {
    runs: Record<AgentPubKeyB64, { runStart: number; lastSound: number; confidence: number }>;
    holder: AgentPubKeyB64 | undefined;
    heldSince: number | undefined;
  };
  export type SpeakerReason = 'no-one-yet' | 'held' | 'held-no-talker' | 'first-talker' | 'handover' | 'speaker-left';
  export type SpeakerDecision = {
    state: SpeakerState;
    speaker: AgentPubKeyB64 | undefined;
    confidence: Record<AgentPubKeyB64, number>;
    reason: SpeakerReason;
    switched: boolean; // holder changed in this step
  };
  export const initialSpeakerState: SpeakerState;
  export function decideSpeaker(prev: SpeakerState, sample: SpeakerSample): SpeakerDecision;
  ```

- [ ] **Step 1: Write the failing table test.** Helper `feed(seq: Array<[ms, Record<peer, [level, muted]>]>)` folds samples every 100 ms through `decideSpeaker` from `initialSpeakerState` and returns the last decision. `L = SPEAKER_LEVEL_THRESHOLD * 2`. Cases, each asserting `speaker` and `reason`:
  - Cough: A at `L` for 300 ms from an empty floor, then silence to 2000 ms: `speaker` undefined, `reason 'no-one-yet'`.
  - Loud cough: A at level 1.0 for 900 ms: undefined (1 s is a hard minimum).
  - First talker: A at `L` for 1000 ms: `speaker A`, `'first-talker'`, `confidence[A] === 1`.
  - Word gaps: A sounding with 200 ms silent gaps every 400 ms for 1500 ms: becomes speaker (gap under `SPEAKER_GAP_MS` keeps the run).
  - Backchannel: A holds. A silent for 2000 ms while B sounds 500 ms: still A, `'held'`.
  - Talk-over: A holds and keeps sounding. B sounds 10 s: still A.
  - Handover: A holds, A silent 3000 ms while B sounded for over 1 s: `speaker B`, `'handover'`, `switched true` on that step only.
  - Nobody talking: A holds, everyone silent 10 s: still A, `'held-no-talker'`.
  - Earliest wins: A holds then goes silent. B starts sounding at t, C at t+200. at A's quiet 3 s: `speaker B`.
  - Muted loud: A at level 1.0 with `muted: true` for 5 s: undefined.
  - Muted holder: A holds, then A `muted: true` at level 1.0 while B talks. after 3 s: `speaker B` (Review Focus 1).
  - Holder leaves: A holds, next sample has no A, B talked for over 1 s: `speaker B`, `'speaker-left'`. with nobody talking: undefined, `'speaker-left'`.
  - Confidence: never decreases on a louder sample within a run. is in [0,1]. falls to 0 within `SPEAKER_QUIET_MS` after sound stops.
- [ ] **Step 2: Run** `npx vitest run src/__tests__/speaker-policy.test.ts` in `ui/`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `decideSpeaker`.** A sample has sound when `!muted && level >= SPEAKER_LEVEL_THRESHOLD`. A run starts at the first sound after a gap of `SPEAKER_GAP_MS` or more. Confidence: `min(1, elapsedInRun / SPEAKER_START_MS)` scaled by a level factor in [0.5, 1], capped below 1 until `elapsedInRun >= SPEAKER_START_MS`. after sound stops it decays linearly to 0 over `SPEAKER_QUIET_MS`. Talking = confidence 1. Pick `SPEAKER_LEVEL_THRESHOLD` from the `audioLevelFor` range (0.0 to 1.0, same scale as the tile meter) and state the value and the reason in its doc comment. Peers absent from the sample drop out of `runs`.
- [ ] **Step 4: Run the test.** Expected: PASS. Add the file to `no-ambient-clock.test.ts` and run it: PASS.
- [ ] **Step 5: Commit** `feat(speaker): the speaker decision`.

### Task 2: The speaker sampler in the store

**Files:**
- Modify: `ui/src/streams-store.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts` (new describe `the speaker sampler`)

**Interfaces:**
- Consumes: Task 1.
- Produces on `StreamsStore`:
  ```ts
  readonly speaker: Readable<{ speaker: AgentPubKeyB64 | undefined; confidence: Record<AgentPubKeyB64, number> }>;
  setSpeakerTracking(who: 'speaker-view' | 'minimized', on: boolean): void;
  ```
  The sampler runs while any `who` is on. Off for all: interval cleared, state reset to `initialSpeakerState`, `speaker` set to `{ speaker: undefined, confidence: {} }`.

- [ ] **Step 1: Write failing wiring tests.** Use `makeStarted()`, make peers present, drive levels with `voiceController.peerAudioLevels.set(peer, v)` and `voiceController.peerLastRecvMs.set(peer, clock.now())` each 100 ms (signals path of `audioLevelFor`), mute through the peer's conversation module state. Cases:
  - Tracking off: no interval armed by the sampler (compare `clock.pendingTimerCount` before and after `setSpeakerTracking('speaker-view', true)`), `speaker` undefined after 2 s of A talking.
  - On: A talks 1.2 s, `get(store.speaker).speaker === peerA`. logger got one custom line matching `/^SpeakerSwitch reason=first-talker heldMs=\d+ quietMs=\d+$/` and containing no pubkey.
  - Two wanters: on for both, off for one, still sampling. off for both, timer disarmed.
  - Blocked holder: A holds, `store.blockAgent(peerA)`, B talking: next sample speaker is B (Review Focus 2).
  - `disconnect()` with tracking on: the disconnect-symmetry assertion `clock.pendingTimerCount === 0` still holds (extend the existing symmetry test to turn tracking on first).
- [ ] **Step 2: Run** the new describe. Expected: FAIL (`setSpeakerTracking` not a function).
- [ ] **Step 3: Implement.** The sample reads `get(this._presentPeers)` (already excludes self and blocked), `this.audioLevelFor(peer)`, and `micMuted` through `parseConversationPayload(get(this._peerModuleStates)[peer]?.['conversation'])`. Log on `switched` through `this.logger.logCustomMessage`. Clear the interval in `_teardownTimers`.
- [ ] **Step 4: Run** the describe and `npx vitest run src/__tests__/streams-store-wiring.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(speaker): sample the speaker in the store`.

### Task 3: The speaker view setting

**Files:**
- Modify: `ui/src/room/layout.ts`, `ui/src/room/room-view.ts`
- Test: `ui/src/__tests__/speaker-layout.test.ts` (new), `ui/src/__tests__/speaker-view-render.test.ts` (new, jsdom)

**Interfaces:**
- Consumes: Task 2 (`speaker`, `setSpeakerTracking`).
- Produces in `room/layout.ts`:
  ```ts
  export type LayoutMaximized = { id: string | undefined; source: 'hand' | 'speaker' | 'compact-fallback' | 'none' };
  export function decideLayoutMaximized(input: {
    hand: string | undefined;          // room-view._maximizedVideo
    speakerViewOn: boolean;
    compact: boolean;                  // Task 5; false until then
    speaker: AgentPubKeyB64 | undefined;
    visibleShareCount: number;
    firstTile: AgentPubKeyB64 | undefined; // first of _orderedTiles()
  }): LayoutMaximized;
  ```
  `selfTilePlacement` gains `speakerViewActive: boolean`: when true, `'grid'` becomes `'thumbnail'`.
- Produces on `RoomView`: `_speakerViewOn` (state, from `presence:speakerView`), `_layoutMaximized(): string | undefined`.

- [ ] **Step 1: Failing table test for `decideLayoutMaximized`.** Rows: hand set wins in every case (`source 'hand'`). speaker view on, no share, speaker A: `{id: A, source: 'speaker'}`. speaker view on, a visible share: `{undefined,'none'}`. speaker view on, no speaker, not compact: none. off: none. compact with speaker: speaker (even with `speakerViewOn` false). compact, no speaker, firstTile P: `{P,'compact-fallback'}`. compact, no speaker, no firstTile: `{'my-own-stream','compact-fallback'}`. Rows for `selfTilePlacement` with `speakerViewActive`.
- [ ] **Step 2: Run.** FAIL.
- [ ] **Step 3: Implement both functions.**
- [ ] **Step 4: Failing render test** (jsdom, pattern of `__tests__/tile-fill.test.ts` and `phone-toolbar.test.ts`): the view settings menu (`_renderViewSettingsMenu`) has a row `.speaker-view-option` that toggles `presence:speakerView` and calls `setSpeakerTracking('speaker-view', on)`. with the setting on and `speaker` set to A, `idToLayout(A) === 'maximized'` and `idToLayout(B) === 'hidden'`. with a hand-maximized B, B is maximized. un-maximizing B returns A to maximized. B leaving while hand-maximized clears the hand and A is maximized again (Review Focus 3). `disconnectedCallback` calls `setSpeakerTracking('speaker-view', false)`.
- [ ] **Step 5: Run.** FAIL.
- [ ] **Step 6: Implement in room-view.** Every layout read of `this._maximizedVideo` (`idToLayout`, `_updateGrid`, `render`'s `splitMode`/`autoGrid`, the maximized-share pass at line ~4097) reads `this._layoutMaximized()` instead. The maximize buttons' title and icon, `_toggleMaximize` and the clears keep reading `_maximizedVideo` (the hand). Subscribe to `streamsStore.speaker` with a `StoreSubscriber`. Turn tracking on in `connectedCallback`/`firstUpdated` when the setting is on, and off on disconnect. Pass `speakerViewActive: this._layoutMaximized() !== undefined && source !== 'hand'` to `selfTilePlacement`.
- [ ] **Step 7: Run** both new tests and the existing `tile-fill`, `view-count-authorities`, `phone-toolbar`, `view-teardown-symmetry` suites. PASS.
- [ ] **Step 8: Commit** `feat(room): the speaker view setting`.

### Task 4: The video-off strip

**Files:**
- Modify: `ui/src/room/layout.ts`, `ui/src/room/room-view.ts`
- Test: `ui/src/__tests__/video-off-strip.test.ts` (new. pure table plus jsdom render)

**Interfaces:**
- Consumes: Task 3 (`_layoutMaximized`).
- Produces in `room/layout.ts`:
  ```ts
  export function partitionVideoOff(input: {
    tiles: AgentPubKeyB64[];                        // ordered grid peers, self excluded
    cameraMayBeOn: Record<AgentPubKeyB64, boolean>; // peerCameraMayBeOn per peer
    stripOn: boolean;
    speaker: AgentPubKeyB64 | undefined;            // the layout-maximized peer, if from the speaker view
  }): { grid: AgentPubKeyB64[]; strip: AgentPubKeyB64[] };
  ```
  `gridTileCount` takes `visiblePeerCount` from `grid` only.

- [ ] **Step 1: Failing table test.** Strip off: all in grid. On, A video, B off: grid [A], strip [B]. On, nobody has video: all in grid, strip empty. On, speaker B with camera off: grid [B] first, strip the other camera-off peers. Unknown `cameraOn` (`peerCameraMayBeOn` true) stays in grid. Order inside each list follows `tiles`.
- [ ] **Step 2: Run.** FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Failing render test.** With the setting on (`presence:videoOffStrip`, row `.video-off-strip-option` in the view settings menu), the strip `.video-off-strip` renders under `.videos-container` with one `agent-avatar` per strip peer, its mute icon, and an `audio-level-meter`. the grid renders tiles only for `grid`. `_tileCount()` equals the grid count. the own tile never appears in the strip.
- [ ] **Step 5: Run.** FAIL.
- [ ] **Step 6: Implement.** `cameraMayBeOn` comes from the same read the tile uses (`peerCameraMayBeOn`, `peer-tile-policy.ts`, over the peer's conversation payload and `receiveVideo`). The strip's height is reserved like the toolbar (`--toolbar-reserve` plus the strip height), so the grid does not run under it.
- [ ] **Step 7: Run** the new test and `view-count-authorities`, `tile-fill`, `view-teardown-symmetry`. PASS.
- [ ] **Step 8: Commit** `feat(room): the video-off strip`.

### Task 5: The compact room view

**Files:**
- Modify: `ui/src/room/room-view.ts`, `ui/src/room/room-container.ts` (pass the property through)
- Test: `ui/src/__tests__/room-view-compact.test.ts` (new, jsdom)

**Interfaces:**
- Consumes: Task 3 (`decideLayoutMaximized` with `compact`).
- Produces: `RoomView.compact: boolean` and `RoomContainer.compact: boolean` (Lit properties, reflected as attribute `compact`). Events from room-view, bubbling and composed: `minimize-call` and `expand-call` (no detail). `RoomView` always renders a minimize button `.minimize-call` in the toolbar when the property `canMinimize` (boolean, passed down like `compact`) is true.

- [ ] **Step 1: Failing render test.** With `compact`: the layout-maximized tile is the speaker even with `presence:speakerView` false. with no speaker it is the first tile, or the own tile when alone. the toolbar, side panel, room name, banners and transcription pane do not render. three buttons render: `.compact-mute` (calls the existing mic toggle), `.compact-expand` (fires `expand-call`), `.compact-leave` (calls `quitRoom`). a share started while compact renders `.compact-share-badge` and does not change the tile. `setSpeakerTracking('minimized', true)` is called when `compact` turns on and `false` when it turns off. With `canMinimize` and not compact, `.minimize-call` renders and fires `minimize-call`. without `canMinimize` it does not render.
- [ ] **Step 2: Run.** FAIL.
- [ ] **Step 3: Implement.** In `willUpdate`, on `compact` changes close the side panel and remember whether it was open, and restore it when `compact` turns off. CSS under `:host([compact])` fills the host and hides the rest.
- [ ] **Step 4: Run** the new test and `view-teardown-symmetry`, `phone-toolbar`. PASS.
- [ ] **Step 5: Commit** `feat(room): a compact room view for the minimized call`.

### Task 6: The minimized call in presence-app

**Files:**
- Modify: `ui/src/presence-app.ts`
- Test: `ui/src/__tests__/minimized-call.test.ts` (new, jsdom. follow the host and store stubs of `__tests__/space-switch-leave.test.ts`)

**Interfaces:**
- Consumes: Task 5 (`compact`, `canMinimize`, `minimize-call`, `expand-call`).
- Produces on `PresenceApp`: `_callOpen: boolean` (state), `_callView: 'full' | 'minimized'` (state), `get _canMinimize(): boolean` (`host.kind === 'standalone' && !externalWindow`). `_pageView` keeps its meaning as "which page". a call open behind the lobby is `_pageView === PageView.Home && _callOpen`.

- [ ] **Step 1: Failing test.** Enter a room (stand-alone host stub), fire `minimize-call` from the room-container: the lobby renders, the `room-container` element is the SAME instance as before (`toBe`), it has the `compact` attribute and the class `call-layer minimized`, and its store's `disconnect` was not called. `expand-call`: same instance, no `compact`, `_pageView === PageView.Room`. Leave from the compact frame (`quit-room`): the layer is gone, `_callOpen` false, the lobby stays (Review Focus 4). `leaveCurrentRoom()` while minimized calls the container's `leave()`. With a Moss host stub, `canMinimize` is false and no `.minimize-call` renders.
- [ ] **Step 2: Run.** FAIL.
- [ ] **Step 3: Implement.** Render: the page switch as today, except that while `_callOpen` the `room-container` is rendered once, after the switch's output, in a `div.call-layer` whose class is `full` or `minimized`. the `PageView.Room` case renders nothing of its own when `_callOpen`. Set `_callOpen` where `_pageView = PageView.Room` is set for a joined room, clear it in the `quit-room` handler. `leaveCurrentRoom` tests `_callOpen`, not `_pageView`. The minimized layer is `position: fixed`, bottom-right, 320×180 by default, inside the safe-area insets, and drags with `startTileDrag` (`room/tile-drag.ts`), its position kept under `presence:minimizedCallPos` like `presence:selfThumbnailPos`.
- [ ] **Step 4: Run** the new test, `space-switch-leave`, `presence-root`, `view-teardown-symmetry`. PASS.
- [ ] **Step 5: Commit** `feat(app): minimize the call over the lobby (stand-alone)`.

### Task 7: Leave-to-join confirmation

**Files:**
- Modify: `ui/src/presence-app.ts`
- Test: `ui/src/__tests__/minimized-call.test.ts` (new describe)

**Interfaces:**
- Consumes: Task 6 (`_callOpen`).
- Produces: `private async _confirmLeaveCall(target: { kind: 'room' | 'space'; name: string }): Promise<boolean>` showing an `sl-dialog.leave-call-confirm` with text `Leave ${current} to join ${name}?` (room) or `Leave ${current} to open ${name}?` (space), buttons `.confirm-leave` and `.cancel-leave`. All copy through `msg()`.

- [ ] **Step 1: Failing test.** With a call open and minimized: entering another room opens the dialog. cancel leaves the call open and does not call `_enterRoom`. confirm runs the container's `leave()` and then enters the new room. Entering the room already open: no dialog, `_callView` becomes `'full'`, `_enterRoom` not called again (Review Focus 5). The lobby back control (`_leaveSpace`) with a call open asks with the space text, and confirm calls `leaveCurrentRoom` before `host.leaveSpace`. With no call open, no dialog anywhere.
- [ ] **Step 2: Run.** FAIL.
- [ ] **Step 3: Implement.** One guard at the top of `_enterRoom` (before `_roomOwnership.acquire`) and one in `_leaveSpace`. The guard does nothing when `!this._canMinimize`.
- [ ] **Step 4: Run** the describe and the Task 6 tests. PASS.
- [ ] **Step 5: Commit** `feat(app): ask before leaving a call to join another room`.

### Task 8: Gate and doc sync

**Files:**
- Modify: `CLAUDE.md` (one fact bullet, written as the other round bullets: dated, landed state, the authorities and their pins, declared changes, not verified), `docs/superpowers/specs/2026-12-19-speaker-view-design.md` (mark each section landed or not)

- [ ] **Step 1: Run** `npm run verify` from the repo root. Expected: exit 0.
- [ ] **Step 2: Run** `npx vitest run src/__tests__/claude-md-drift.test.ts` in `ui/` after editing CLAUDE.md. Expected: PASS.
- [ ] **Step 3: Commit** `docs: speaker view round`.
