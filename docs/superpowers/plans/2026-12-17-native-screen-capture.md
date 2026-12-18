# Native screen capture (Linux stand-alone app) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Linux stand-alone app captures the screen in Rust through the ScreenCast portal and sends it to peers over the signals screen carrier.

**Architecture:** A Rust module in the Tauri crate owns the portal session (`ashpd`) and a GStreamer pipeline that produces JPEG frames at the rate and size the page asks for; the page pulls frames with `invoke`. `signals-media` gains a `ClipSource` the `FilmstripCarrier` uses in place of its sampler and worker. The stand-alone host wraps the commands as a `NativeScreenSource`, which feeds the carrier and the sharer's own tile.

**Tech Stack:** Rust (`ashpd` 0.14, `gstreamer` + `gstreamer-app` crates, Tauri 2), TypeScript (Lit, vitest), GStreamer 1.20 floor.

**Spec:** `docs/superpowers/specs/2026-12-17-native-screen-capture-design.md` (read it first; section numbers below refer to it).

## Global Constraints

- Branch `feat/native-screen-capture`, cut from the tip that holds `7d1a33e` and the screen-share review fixes. One intent per branch.
- Commit messages carry no `Co-Authored-By` or other attribution line (repo and user rule).
- Every command that needs dependencies runs under nix: `nix develop -c …` for npm, `nix develop .#tauri -c …` for cargo in `apps/standalone/src-tauri`.
- R0: only GStreamer elements and properties present in GStreamer 1.20 and the PipeWire 0.3.x `pipewiresrc`. No `gstreamer` crate feature above `v1_20`. No reliance on `keepalive-time` or on `max-framerate` caps.
- New Rust dependencies go under `[target.'cfg(all(target_os = "linux", not(target_os = "android")))'.dependencies]`. Android, iOS, macOS and Windows builds must not change.
- The page reaches the app only through `StandaloneBridge.invoke`. No `@tauri-apps/*` import, no channel, no event listener (`host-seam.test.ts`).
- No new threshold without a named predicate and a "NOT liveness" declaration in its doc comment. New non-view TypeScript files go into the matching `no-ambient-clock.test.ts` list.
- Logs carry no window title and no source name (they reach peers in `DiagnosticResponse`).
- A1: no path may send a frame when capture produced none. A3: no `getDisplayMedia` on a Linux desktop build.
- The gate is `nix develop -c npm run verify`. It must pass at every commit after Task 1.

## Review Focus

1. The portal dialog is still open when the user leaves the room or the store disconnects: the start that resolves afterwards must stop its session, share nothing and write no intent. (Task 6)
2. A shared window is resized or reports an odd or huge size mid-share: every frame's `w` and `h` are even, at least 2, at most `FILMSTRIP_MAX_EDGE`, and the carrier drops a clip outside that instead of sending it. (Tasks 2 and 4)
3. The page is reloaded or rebound to another space while a session runs: the Rust session must not keep capturing with nobody pulling. A session with no `next_frame` call for `SESSION_IDLE_STOP_MS` stops itself, and a new `screen_capture_start` replaces a session whose page is gone. (Task 3)
4. A second click on the share button while the first dialog is open: one dialog, one session, the second call resolves with the first's outcome or is ignored. (Task 6)
5. PipeWire ends the stream mid-share (compositor restart, monitor unplugged): the open `next_frame` rejects with `ended`, the share ends once, and the intent write happens once. (Tasks 3, 5, 6)

---

### Task 1: The G6 spike (throwaway, gates everything after it)

**Files:**
- Create: `spikes/screen-capture-g6/Cargo.toml`, `spikes/screen-capture-g6/src/main.rs`
- Create: `.github/workflows/spike-screen-capture.yaml`
- Create: `spikes/screen-capture-g6/RESULTS.md`

**Interfaces:**
- Produces: a measured answer to spec section 6, and the pipeline string Task 3 uses.

- [ ] **Step 1: Write the spike binary.** `main.rs`: the portal flow with `ashpd` (`Screencast::new`, `create_session`, `select_sources` with `MONITOR | WINDOW`, `multiple=false`, `PersistMode::DoNot`, cursor `EMBEDDED` if `available_cursor_modes` has it; `start`; `open_pipe_wire_remote`), then a `gstreamer` pipeline built with `parse::launch` from `pipewiresrc fd=<fd> path=<node> do-timestamp=true ! videorate drop-only=true max-rate=<N> ! videoconvert ! videoscale ! video/x-raw,width=<w>,height=<h> ! jpegenc quality=60 ! appsink name=sink sync=false max-buffers=1 drop=true`. Arguments: `--fps N` (default 5), `--side S` (default 1280), `--seconds T` (default 10). It prints `SRC CAPS <caps>`, `FRAMES <n>`, `JPEG_MEDIAN <bytes>`, `CPU_PERCENT <process cpu / wall>` and writes `first.jpg`. No `gstreamer` feature above `v1_20`.
- [ ] **Step 2: Run it locally.** `nix develop .#tauri -c cargo run --manifest-path spikes/screen-capture-g6/Cargo.toml -- --fps 5`. If `pkg-config` cannot find `gstreamer-1.0`, add GStreamer's dev outputs to `devShells.tauri` in `flake.nix` (`rpkgs.gst_all_1.gstreamer.dev`, `rpkgs.gst_all_1.gst-plugins-base.dev` through `packages` or `PKG_CONFIG_PATH`) in this step; that flake change is kept. Expected: `FRAMES` at least 40 over 10 s with a moving screen.
- [ ] **Step 3: Build it the way the packages are built.** `spike-screen-capture.yaml`: `workflow_dispatch` only, `runs-on: ubuntu-22.04`. Install `libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-pipewire libpipewire-0.3-dev libfuse2 file`, `cargo build --release`, then make an AppImage with `linuxdeploy` and `linuxdeploy-plugin-gstreamer` (the tools Tauri's bundler uses for `bundleMediaFramework`), and upload both the bare binary and the AppImage as artifacts.
- [ ] **Step 4: The owner runs both artifacts** on GNOME Wayland and GNOME X11: a moving screen (a full-screen video) and a still one, `--fps 5 --side 1280`. Record each run's four output lines in `RESULTS.md`, with the session type and which artifact.
- [ ] **Step 5: Gate.** Pass: in all four session-and-artifact combinations `FRAMES` is at least 40 with a moving screen, `first.jpg` shows the screen, and `CPU_PERCENT` is under 100 during the video. A still screen may give 1 frame (R2 is our code, Task 3). On a fail, STOP: report to the owner with `RESULTS.md`; the spec changes before any further task.
- [ ] **Step 6: Commit** the spike, the workflow, `RESULTS.md` and any `flake.nix` change: `spike(screen-capture): portal and pipeline on the packaged GStreamer`.

### Task 2: Rust pure parts: size rule, frame header, frame slot

**Files:**
- Create: `apps/standalone/src-tauri/src/screen/mod.rs` (module declarations only in this task), `screen/size.rs`, `screen/frame.rs`
- Create: `packages/signals-media/src/__tests__/fixtures/fit-dimensions.json`
- Modify: `packages/signals-media/src/__tests__/filmstrip-worker-geometry.test.ts`, `apps/standalone/src-tauri/src/lib.rs` (`mod screen;`, Linux desktop only)

**Interfaces:**
- Produces (Rust): `size::fit_dimensions(bw: u32, bh: u32, side: u32) -> (u32, u32)`; `frame::HEADER_LEN: usize = 10`; `frame::encode(w: u16, h: u16, seq: u32, repeat: bool, jpeg: &[u8]) -> Vec<u8>`; `frame::FrameSlot` with `put(&self, w, h, jpeg: Vec<u8>)`, `repeat(&self) -> bool` (re-issues the held frame with a new seq and the repeat flag; false when empty), `async next(&self, after_seq: u32) -> Result<Vec<u8>, Ended>`, `end(&self)`.
- Header layout, version 1, little-endian: byte 0 = `1`; byte 1 = flags, bit 0 repeat; bytes 2-3 `w`; 4-5 `h`; 6-9 `seq`. `seq` starts at 1.

- [ ] **Step 1: Write the fixture.** `fit-dimensions.json`: an array of `{ bw, bh, side, w, h }`. Cases: `2560,1600,1280 → 1280,800`; `1600,900,800 → 800,450`; `1920,1080,1280 → 1280,720`; `1080,1920,1280 → 720,1280`; `640,360,1280 → 640,360` (never scaled up); `641,361,1280 → 640,360`; `1367,769,1280 → 1280,720`; `3,3,1280 → 2,2`; `1,1,480 → 2,2`; `5000,100,1280 → 1280,24`.
- [ ] **Step 2: Hold the TypeScript rule to it.** In `filmstrip-worker-geometry.test.ts` add `it('fitDimensions agrees with the shared fixture')`, reading the JSON and asserting `fitDimensions(bw, bh, side)` equals `{ w, h }` for every row. Run `nix develop -c npm run test -w packages/signals-media -- filmstrip-worker-geometry`. Expected: PASS (the fixture describes today's rule; fix a row only if it misstates the rule).
- [ ] **Step 3: Write failing Rust tests** in `size.rs` and `frame.rs`: `fit_dimensions_agrees_with_the_shared_fixture` (`include_str!` of the JSON by relative path); `header_round_trips` (`encode(1280, 800, 7, true, b"xy")` gives bytes `[1, 1, 0x00, 0x05, 0x20, 0x03, 7, 0, 0, 0, b'x', b'y']`); `slot_keeps_only_the_newest` (two `put`s, `next(0)` returns seq 2); `next_waits_for_a_seq_above_after_seq`; `repeat_gets_a_new_seq_and_the_flag`; `repeat_on_an_empty_slot_is_false`; `end_rejects_open_and_later_calls`.
- [ ] **Step 4: Run** `nix develop .#tauri -c cargo test --manifest-path apps/standalone/src-tauri/Cargo.toml screen::`. Expected: FAIL (not defined).
- [ ] **Step 5: Implement** the three items. `FrameSlot` is a mutex over `{ frame: Option<Vec<u8>>, seq: u32, ended: bool }` plus a `tokio::sync::Notify`.
- [ ] **Step 6: Run the tests.** Expected: PASS.
- [ ] **Step 7: Commit** `feat(standalone): screen frame header, slot and the shared size rule`.

### Task 3: Rust session, pipeline and commands

**Files:**
- Create: `screen/portal.rs`, `screen/pipeline.rs`, `screen/commands.rs`, `screen/stub.rs` (non-Linux and mobile)
- Modify: `apps/standalone/src-tauri/Cargo.toml`, `build.rs`, `src/lib.rs`, `capabilities/default.json`, `.github/workflows/standalone-build-desktop.yaml` (Linux apt list: `libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev`), `flake.nix` if Task 1 did not already

**Interfaces:**
- Consumes: Task 2's `fit_dimensions`, `FrameSlot`, `encode`; Task 1's pipeline string.
- Produces (commands, all in `build.rs`, `generate_handler!` and `capabilities/default.json` as `allow-screen-capture-*`):
  - `screen_capture_available() -> "native" | "unavailable" | "not-applicable"`
  - `screen_capture_start(spec: Spec) -> { id: u32, width: u32, height: u32, format: string, sourceType: "monitor" | "window" }` (`format` is the negotiated raw format name, such as `BGRx`), rejecting with `{ reason: "cancelled" | "unavailable" | "failed", detail?: string }`
  - `screen_capture_next_frame(id: u32, afterSeq: u32) -> tauri::ipc::Response` (raw bytes), rejecting with `{ reason: "ended" }`
  - `screen_capture_set_spec(id: u32, spec: Spec)`, `screen_capture_stop(id: u32)`
  - `Spec { periodMs: u32, maxSide: u32, jpegQuality: f32 }` (serde camelCase; `jpegQuality` is 0 to 1, mapped to `jpegenc`'s 0 to 100).
- Rust interface for a later consumer (G4): `ScreenSession::open(parent) -> Result<ScreenSession, OpenError>`, `ScreenSession::frames(spec, slot)`, `set_spec`, `ended()`, `Drop` closes portal and pipeline.

- [ ] **Step 1: Write failing tests** for the pure decisions: `decide_availability(linux_desktop: bool, portal_has_screencast: bool, missing_elements: &[&str]) -> Availability` (table: not Linux desktop → `NotApplicable` whatever else; Linux with no portal → `Unavailable`; Linux with `["pipewiresrc"]` missing → `Unavailable`; all present → `Native`); `open_error_from_portal` (a portal `Cancelled` response → `Cancelled`; a missing interface or service → `Unavailable`; anything else → `Failed`); `quality_percent(0.6) == 60`, clamped to 1..=100; `capped_spec(spec)` clamps `periodMs` to 100..=10_000 and `maxSide` to 2..=2048 (`FILMSTRIP_MAX_EDGE`, `packages/signals-media/src/filmstrip-chunking.ts:36`; name the Rust constant after it with a comment citing that file).
- [ ] **Step 2: Run, expect FAIL. Implement the pure functions. Run, expect PASS.**
- [ ] **Step 3: Implement `portal.rs`** from the spike. Cursor mode per spec 5.1. Parent window: the Tauri window's identifier where `ashpd` can take it, none otherwise.
- [ ] **Step 4: Implement `pipeline.rs`.** R3: the caps after `pipewiresrc` name system-memory `BGRx` and `BGRA` only. R1: frames past the period are dropped before conversion (Task 1's measured choice). R2: a timer at the spec's period calls `slot.repeat()` when no new frame arrived in that period. R4: on each caps change read the source size and set the scaled caps from `fit_dimensions`. A bus `Error` or `Eos` calls `slot.end()`. `set_spec` changes rate, size and quality without rebuilding the portal session.
- [ ] **Step 5: Implement `commands.rs`.** One session at a time in app state. `screen_capture_start` while a session exists: if that session has had no `next_frame` call for `SESSION_IDLE_STOP_MS` (10 s; doc comment: serves releasing a capture whose page is gone, NOT liveness of any peer), stop it and start; otherwise reject `failed` with detail `busy`. A session with no `next_frame` call for `SESSION_IDLE_STOP_MS` stops itself (Review Focus 3). Tests for that timer on a paused tokio clock: `an_unpulled_session_stops_itself`, `a_pulled_session_stays`, `start_replaces_an_idle_session`, `start_refuses_while_a_session_is_pulled`.
- [ ] **Step 6: Implement `stub.rs`:** the five commands on other targets; `screen_capture_available` answers `not-applicable`, the others reject `unavailable`.
- [ ] **Step 7: One `#[ignore]` test** `captures_frames_from_a_real_portal` (opens the dialog, asserts 3 frames with valid headers, then `stop`).
- [ ] **Step 8: Verify.** `nix develop .#tauri -c cargo test --manifest-path apps/standalone/src-tauri/Cargo.toml` PASS; `nix develop .#tauri -c cargo check --manifest-path apps/standalone/src-tauri/Cargo.toml` clean; the owner or the builder runs the ignored test once on this machine and records the result in the commit message.
- [ ] **Step 9: Commit** `feat(standalone): screen capture session and commands (portal + GStreamer)`.

### Task 4: `signals-media`: `ClipSource`

**Files:**
- Modify: `packages/signals-media/src/types.ts`, `src/filmstrip-carrier.ts`, `src/index.ts`, `CHANGELOG.md` ("Unreleased"), `GUIDE.md` (host seam section)
- Create: `packages/signals-media/src/__tests__/filmstrip-clip-source.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ClipSourceSpec { periodMs: number; side: number; geometry: 'square' | 'fit'; jpegQuality: number }
  export interface SourceClip { bytes: ArrayBuffer; w: number; h: number }
  export interface ClipSource {
    start(spec: ClipSourceSpec, onClip: (clip: SourceClip) => void): Promise<boolean>;
    setRate(periodMs: number, side: number): void;
    stop(): void;
  }
  // on FilmstripHost:
  acquireClipSource?(): Promise<ClipSource | null>;
  ```
- Behavior: when `host.acquireClipSource` exists and resolves a source, `startCapture` uses it and calls neither `acquireVideo`, the sampler nor the worker. When it resolves null, the carrier falls back to `acquireVideo` as today.

- [ ] **Step 1: Write the failing tests** (a fake `ClipSource` recording calls, the package's fake clock and host):
  - `uses the clip source and never acquires a track`
  - `a clip takes the worker clip path`: one `onClip` of a 100-byte clip sends a payload with `n: 1`, `p` equal to the current capture period, and `t0` and `ts` equal to the host clock's `now()` at arrival
  - `a rate change reaches the source`: `setRate` called with the new period and side
  - `a clip with an edge above FILMSTRIP_MAX_EDGE, an odd edge or a zero edge is dropped and counted as skipped` (Review Focus 2)
  - `a clip that arrives while a chunked frame is going out is dropped and counted as skipped`
  - `the stats window runs on the host clock` (with no worker, `_onStatsWindow` fires once per 1000 ms of fake time while capturing)
  - `stopCapture calls stop on the source once`
  - `no contentHint is written` (no track exists; the fake host's `acquireVideo` throws if called)
  - `a source that delivers no clip makes startCapture resolve false` after `FILMSTRIP_PLAY_TIMEOUT_MS`, and `stop` was called. Negative control in the same test file: the same fake delivering one clip at 100 ms resolves true.
  - `a null clip source falls back to acquireVideo`
- [ ] **Step 2: Run** `nix develop -c npm run test -w packages/signals-media -- filmstrip-clip-source`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `_startCapture`, branch once on the source. Reuse `_handleClipFromWorker` for the send path; factor the clip-geometry check so both entry points share it. `startCapture` with a clip source resolves true on the first clip, false at the timeout.
- [ ] **Step 4: Run the package suite** `nix develop -c npm run test -w packages/signals-media` and `npm run typecheck -w packages/signals-media`. Expected: PASS.
- [ ] **Step 5: Changelog** ("Unreleased": the additive seam) and one paragraph in `GUIDE.md`.
- [ ] **Step 6: Commit** `feat(signals-media): a clip source for FilmstripCarrier`.

### Task 5: The stand-alone host: `NativeScreenSource`

**Files:**
- Create: `ui/src/host/native-screen-source.ts`, `ui/src/host/__tests__/native-screen-source.test.ts`
- Modify: `ui/src/screen-share-crop.ts` (`ScreenAcquisition`), `ui/src/host/host.ts`, `ui/src/host/moss-host.ts` (returns `kind: 'stream'`), `ui/src/host/standalone-host.ts`, their tests (`moss-host-connect.test.ts`, `standalone-host.test.ts`, `screen-selection.test.ts`), `ui/src/__tests__/no-ambient-clock.test.ts`

**Interfaces:**
- Consumes: Task 3's commands; Task 4's `ClipSource`, `ClipSourceSpec`, `SourceClip`.
- Produces:
  ```ts
  export type ScreenAcquisition =
    | { kind: 'stream'; stream: MediaStream; area: ShareArea | null }
    | { kind: 'native'; source: NativeScreenSource };

  export const NATIVE_PREVIEW_PERIOD_MS = 1000;  // paint cadence of the own tile, NOT liveness
  export const NATIVE_PREVIEW_SIDE = 640;
  export interface NativeSpec { periodMs: number; maxSide: number; jpegQuality: number }
  export function effectiveSpec(preview: NativeSpec, carrier: NativeSpec | null): NativeSpec;
  export function parseFrameHeader(bytes: ArrayBuffer): { w: number; h: number; seq: number; repeat: boolean; jpeg: ArrayBuffer } | null;
  export class NativeScreenSource implements ClipSource {
    static open(bridge: StandaloneBridge, clock: Clock): Promise<NativeScreenSource>;  // resolves on the first frame; rejects { reason: 'cancelled' | 'unavailable' | 'failed' }
    readonly sourceType: 'monitor' | 'window';
    readonly width: number; readonly height: number; readonly format: string;
    subscribe(fn: (clip: SourceClip & { repeat: boolean }) => void): () => void;  // the own tile
    latest(): (SourceClip & { repeat: boolean }) | null;
    onEnded: (() => void) | null;
    close(): void;  // ends the session; idempotent
    // ClipSource: start / setRate / stop set or clear the carrier's spec only
  }
  ```
- `standalone-host.ts`: `screen_capture_available` asked once in `connectStandaloneHost`. `'native'` → `acquireScreen = async () => ({ kind: 'native', source: await NativeScreenSource.open(bridge, clock) })`; `'unavailable'` → no `acquireScreen`; `'not-applicable'` or a rejected call → today's `getDisplayMedia` arm, now with `kind: 'stream'`.

- [ ] **Step 1: Write the failing tests** over a fake bridge:
  - `effectiveSpec` table: carrier null → preview; carrier set → carrier, unchanged
  - `parseFrameHeader`: the 12 bytes of Task 2's `header_round_trips` parse to `{ w: 1280, h: 800, seq: 7, repeat: true }`; version byte 2 → null; fewer than 10 bytes → null
  - `open starts a session at the preview spec`, and a `cancelled` rejection passes through as `{ reason: 'cancelled' }`
  - `open with no frame within FILMSTRIP_PLAY_TIMEOUT_MS stops the session and rejects failed` (spec 5.6, A1; the constant is imported from the package and the wait runs on the injected clock). Negative control: a frame at 100 ms resolves.
  - `frames reach the carrier's onClip and the tile subscriber`, with each `next_frame` call passing the last seq as `afterSeq` and at most one call open
  - `set_spec is called only when the effective spec changes` (carrier `start`, `setRate`, `stop`)
  - `a carrier stop does not stop the session` (no `screen_capture_stop` call; negative control: `close()` makes exactly one)
  - `ended fires onEnded once and stops the loop` (Review Focus 5)
  - `a frame with a bad header is skipped, not delivered`
  - `standalone-host`: the three availability answers, and a bridge that rejects the command, give native / no `acquireScreen` / `getDisplayMedia` / `getDisplayMedia`
- [ ] **Step 2: Run** `nix develop -c npm run test -w ui -- native-screen-source standalone-host`. Expected: FAIL.
- [ ] **Step 3: Implement.** `jpegQuality` in the preview spec is the screen profile's (`SCREEN_FILMSTRIP_PROFILE.jpegQuality`).
- [ ] **Step 4: Update every `ScreenAcquisition` producer and consumer to the union** (the compiler lists them); behavior of `kind: 'stream'` is unchanged. Run `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(host): native screen source for the stand-alone app`.

### Task 6: The store: a native share

**Files:**
- Modify: `ui/src/streams-store.ts` (`screenShareOn`, `screenShareOff`, `_reconcileSignalsScreen`, `_teardownCaptureAndSignals` or the phase that ends shares, a new `screenShareActive` getter and `nativeScreenSource` field), `ui/src/screen-share-links.ts` (`ensureOutgoingScreenShare`), `ui/src/room/modules/screen-filmstrip.ts` (`screenFilmstripHostFor`), `ui/src/logging.ts` if a taxonomy row is needed
- Modify tests: `ui/src/__tests__/streams-store-wiring.test.ts`, `ui/src/store-deps.testing.ts` (a `FakeNativeScreenSource`)

**Interfaces:**
- Consumes: Task 5's `ScreenAcquisition`, `NativeScreenSource`.
- Produces: `StreamsStore.nativeScreenSource: NativeScreenSource | null`; `StreamsStore.screenShareActive: boolean` (true iff `screenShareStream` or `nativeScreenSource` is set), the ONE read of "a share of ours is running"; `screenFilmstripHostFor(store).acquireClipSource` resolving the native source or null.

- [ ] **Step 1: Write the failing wiring tests** in a block `a native screen share (spec 2026-12-17)`:
  - `starts the share`: `acquireScreen` resolving `{ kind: 'native', source }` leaves `screenShareActive` true, `screenShareStream` null, intent `screenShare.wanted` true, the `screen-share` module active, and `my-screen-share-on` emitted
  - `the screen carrier uses the clip source`: with one signals screen target, the carrier calls the fake source's `start`; with none, it does not
  - `no WebRTC screen link is opened for a native share`, on a store whose deps say `webrtcSupported: true` (negative control: the same peer with a `kind: 'stream'` share does get an offer)
  - `screenShareOff closes the source once and clears the share`
  - `the source ending writes screen-share-track-ended once and stops the share` (Review Focus 5)
  - `a cancelled picker writes no intent and emits no error`; `unavailable` and `failed` emit the `error` event and write no intent
  - `a start that resolves after disconnect closes its source and shares nothing` (Review Focus 1); the same for a `screenShareOff` called while the dialog is open
  - `a second screenShareOn while the first is pending calls acquireScreen once` (Review Focus 4)
  - `disconnect closes a running native source`
  - `one ScreenCapture log line at start and one at end`, each with `source=monitor|window`, the size and the format, and no other text from the source
- [ ] **Step 2: Run** `nix develop -c npm run test -w ui -- streams-store-wiring`. Expected: the new block FAILS.
- [ ] **Step 3: Implement.** In `screenShareOn`, branch on `kind`. The native branch sets `source.onEnded` inside `screenShareOn` to the same two statements the display track's `onended` runs, so `intent-write-sites.test.ts` stays unmodified. A pending-start guard (a promise field) serves Review Focus 4; a generation counter bumped by `screenShareOff` and `disconnect` serves Review Focus 1. Replace each read of `screenShareStream` that means "a share is running" with `screenShareActive`; reads that need the stream itself stay. `ensureOutgoingScreenShare` returns at once when `nativeScreenSource` is set.
- [ ] **Step 4: Run** `nix develop -c npm run verify`. Expected: PASS, with `intent-write-sites.test.ts` byte-identical (`git diff --stat` shows no change to it).
- [ ] **Step 5: Commit** `feat(screen-share): a native share over the signals screen carrier`.

### Task 7: The sharer's own tile

**Files:**
- Create: `ui/src/room/elements/own-screen-preview.ts` (or a mode of `peer-screen-filmstrip.ts`; the builder's call)
- Modify: `ui/src/room/modules/screen-share.ts` (`renderShare`, the `isMe` arm), `ui/src/room/room-view.ts` only if the own-screen `<video>` binding needs a guard
- Tests: `ui/src/__tests__/screen-share-render.test.ts`, `view-teardown-symmetry.test.ts`, `annotations-overlay-render.test.ts`

**Interfaces:**
- Consumes: `StreamsStore.nativeScreenSource`, `NativeScreenSource.subscribe` and `latest`.
- Produces: for our own native share, an element in light DOM that holds `canvas.share-canvas`, paints each clip (decoded with `createImageBitmap` from a JPEG `Blob`), paints `latest()` on connect, and dispatches a bubbling `frame-size` event when the painted size changes.

- [ ] **Step 1: Write the failing tests:** `our own native share renders the canvas element and no my-own-screen video` (negative control: a stream share still renders the `<video>`); `the element paints latest() on connect and each later clip`; `frame-size fires when the size changes and not otherwise`; `the annotations overlay finds the surface on our own native share`; teardown: `the subscription is released on disconnect and retaken on reconnect` (a `repeat()` DOM move).
- [ ] **Step 2: Run** `nix develop -c npm run test -w ui -- screen-share-render view-teardown-symmetry annotations-overlay-render`. Expected: FAIL.
- [ ] **Step 3: Implement.** The element subscribes in `connectedCallback` and releases in `disconnectedCallback` (no `StoreSubscriber`).
- [ ] **Step 4: Run** `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(screen-share): the sharer's own tile paints a native share`.

### Task 8: Field run, doc sync, spike removal

**Files:**
- Modify: `docs/superpowers/specs/2026-12-17-native-screen-capture-design.md` (a landed or not-landed marker on each goal, requirement and declared change; status header), `CLAUDE.md` (one facts bullet, per that file's own contract), `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md` (Stage 0 line: native capture landed), `apps/standalone/MOBILE.md` only if it lists desktop commands
- Delete: `spikes/screen-capture-g6/`, `.github/workflows/spike-screen-capture.yaml` (keep `RESULTS.md`'s numbers by moving them into the spec's section 6)

- [ ] **Step 1: Build the packages.** Run the stand-alone release workflow's desktop build for this branch (pull-request build, artifacts only).
- [ ] **Step 2: The owner's runs** (spec section 7), on the installed AppImage and `.deb`, GNOME Wayland and GNOME X11: share to a Moss seat and to a second stand-alone seat; a still screen stays undimmed for 60 s; a window share follows a resize; GNOME's stop control ends the share in Presence; a full-screen video at the top rate stays under one core; reload the page mid-share and confirm GNOME's sharing indicator goes away within about 10 s. Record each as observed or not run.
- [ ] **Step 3: Adversarial review** of the whole branch by a session that did not write it (working agreement 9). Fix findings red-first.
- [ ] **Step 4: Doc sync** as listed under Files, stating what was observed and what was not. Delete the spike.
- [ ] **Step 5: Run** `nix develop -c npm run verify` and `nix develop .#tauri -c cargo test --manifest-path apps/standalone/src-tauri/Cargo.toml`. Expected: PASS.
- [ ] **Step 6: Commit** `docs: native screen capture round`.
