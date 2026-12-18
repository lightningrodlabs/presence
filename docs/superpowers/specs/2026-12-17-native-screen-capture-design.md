# Native screen capture in the Linux stand-alone app: design

Date: 2026-12-17. Status: draft for the owner's review; the owner's answers of 2026-12-17 are folded in (library, seam scope, G6), and so are the findings of a review against the code the same day (timestamps, the pull seam, the three-way availability answer, one spec authority, the G6 spike first). Base: `main-0.7` with the screen-share-over-signals round (`7d1a33e`) and its review fixes.

## 1. Why

Screen share in the Linux stand-alone app reaches peers only over signals, because WebKitGTK has no WebRTC. The signals sender needs pixels. WebKitGTK cannot give it any (Stage 0, recorded in `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`, section 8):

- With Ubuntu 24.04's PipeWire GStreamer plugin (1.0.5) `getDisplayMedia` returns a live track and no frame ever arrives: the plugin has no `DMA_DRM` support, so WebKit's DMA-BUF-only request cannot be negotiated. On GNOME X11 the compositor offers no DMA-BUF at all (WebKit bug 332846, fixed upstream 2026-11-25, in no release).
- With a newer plugin (nix, PipeWire 1.6.6, WebKitGTK 2.52.5 and 2.54.3) the video plays, but `createImageBitmap(video)` and canvas `drawImage(video)` return a fully transparent frame: WebKit's frame converter cannot upload the DMA-BUF. `FilmstripSampler` reads frames exactly that way, so a share would send blank frames.
- Shipped builds would not get even the second case: the AppImage bundles Ubuntu 22.04's GStreamer and PipeWire plugin, and the `.deb` uses whatever WebKitGTK the user's distribution ships.

Capture outside WebKit works on the same machine: the ScreenCast portal plus `pipewiresrc ! videoconvert ! jpegenc` delivered 220 frames in 8 s at 2560 by 1600 (Stage 0 record). So the Linux app captures the screen itself, in Rust, and hands the page encoded frames.

## 2. Goals, non-goals, anti-goals

Goals:

- G1. A seat in the Linux stand-alone app shares a monitor or a window, and peers see it, on GNOME Wayland, GNOME X11 and KDE Plasma (any desktop whose `xdg-desktop-portal` backend implements ScreenCast).
- G2. The sharer sees their own share in their tile, with the annotation overlay working on it as it does today.
- G3. Stopping the share from the desktop (GNOME's "stop sharing" indicator, a closed window) ends it in Presence exactly as a platform-ended track does today.
- G4. The capture sits behind a Rust interface another consumer can use later. The named future consumer is an iroh-live screen share (iroh-live spec N1, not in this round).
- G5. The screen carrier's rate control (fps, size, JPEG quality, per-target pacing, chunking) is unchanged: the native source obeys it.
- G6. It works in the packages as shipped today: the AppImage built on `ubuntu-22.04` (which bundles that runner's GStreamer 1.20 and PipeWire 0.3.x plugin) and the `.deb` on Ubuntu 22.04 and later. Decided by the owner 2026-12-17 over moving the build to `ubuntu-24.04` (raises the AppImage's glibc floor) and over shipping to dev builds first.

Non-goals (each with its trigger to revisit):

- N1. Other platforms. macOS and Windows stand-alone builds keep `getDisplayMedia`. Whether WKWebView offers it at all is not checked; trigger: the first macOS stand-alone screen-share attempt.
- N2. Restore tokens (skipping the portal dialog on later shares). Trigger: owner or field asks.
- N3. Choosing an area of the screen (the Moss area picker). The portal offers monitor or window only.
- N4. Sharing system audio with the screen.
- N5. iroh-live consuming the source. Only the interface shape is in this round.
- N6. Android and iOS.

Anti-goals (would make this a failure even if it works):

- A1. Ever sending a blank frame as if it were the screen. A capture that cannot produce frames ends the share with an error rather than sending black. (A frozen screen, such as a locked session or a minimized window, keeps showing its last frame, as a frozen browser track does today; see R2.)
- A2. Capture cost scaling with screen activity instead of the sending rate. Mutter delivers a frame on every screen change, up to the refresh rate (165 Hz on the test laptop); converting and encoding each one would burn a core during a video.
- A3. A second picker or a second capture path on Linux. `getDisplayMedia` is not offered in the Linux stand-alone app once this lands, because on Linux it sends no frames or blank ones (section 1).

## 3. Constraints

- The capture library is `ashpd` (portal) plus `gstreamer`/`gstreamer-app` (the pipeline). Chosen by the owner 2026-12-17 over `xcap` (Linux Wayland recording marked not supported, docs builds failing since 0.5), `pinray` (0.2, changing fast), `scap` (does not compile against PipeWire 1.6) and `lamco-*` (Wayland only, no compositor tests).
- GStreamer is already a runtime dependency (WebKitGTK plays media through it). The AppImage bundles it (`bundleMediaFramework`), and CI's Linux job installs `gstreamer1.0-pipewire` and the dev packages through `libwebkit2gtk-4.1-dev`. The Rust bindings link the system GStreamer, so the nix `tauri` shell must expose GStreamer's dev outputs to `pkg-config` (today `pkg-config gstreamer-1.0` fails in that shell; observed 2026-12-17).
- The new Rust dependencies are Linux-desktop-only (`[target.'cfg(all(target_os = "linux", not(target_os = "android")))'.dependencies]`), so the Android, iOS, macOS and Windows builds do not change.
- `@lightningrodlabs/signals-media` 0.4.0 is prepared and not published. The package change below goes into whichever version is next unpublished; the owner decides whether it joins 0.4.0.
- Working agreements: one authority per concept, pure decisions with table tests, every important fake with a negative control, prose cites the file or test that enforces it.

## 4. Approaches

Library choice (decided by the owner, 2026-12-17):

1. `ashpd` + `gstreamer-rs`, pipeline `pipewiresrc ! … ! jpegenc ! appsink`. Chosen. It is the pipeline proven in Stage 0, it works through the portal on GNOME and KDE in both session types, GStreamer is already shipped, and scaling and JPEG come from GStreamer.
2. `ashpd` + `pipewire-rs` + the `image` crate. No GStreamer in our code, but we would own buffer formats, strides, DMA-BUF versus shared memory, scaling and encoding. Rejected.
3. `pinray`. Closest to a drop-in and cross-platform, but 0.2 with a small user base, for a feature only Linux needs. Rejected.

Seam between Rust and the page (my call, open to the owner):

1. Rust sends encoded JPEG clips, at the size and rate the carrier asks for. Chosen: a frame at 1280 px is 50 to 90 KB, about 1000 times less than raw, and it is what the carrier sends anyway. The carrier skips its sampler and its JPEG worker for this source.
2. Rust sends raw frames, the page builds an `ImageBitmap` and the existing worker encodes. Rejected: 1280 by 800 RGBA is 4 MB per frame across IPC to redo work GStreamer already did.
3. Rust feeds a canvas, and the page makes a `MediaStream` with `captureStream()` so everything downstream is unchanged. Rejected: reading that track back goes through the same WebKit video path that failed, which is untested.

## 5. Design

### 5.1 The frame source (Rust, `apps/standalone/src-tauri/src/screen/`)

One module owns the portal session and the pipeline. Its interface is what a later iroh-live consumer uses (G4):

- `ScreenSource::open(parent: WindowIdentifier) -> Result<ScreenSession, OpenError>`: runs the portal flow (`CreateSession`, `SelectSources` with `MONITOR | WINDOW`, `multiple: false`, cursor mode `EMBEDDED` so viewers see the pointer where the portal's `AvailableCursorModes` has it and hidden otherwise, `persist_mode: DoNot`; then `Start` and `OpenPipeWireRemote`). The parent is the app window, so the dialog is modal to it. `OpenError` distinguishes `Cancelled` (the user closed the picker), `Unavailable` (no portal or no ScreenCast backend) and `Failed`.
- `ScreenSession::frames(spec: FrameSpec, sink) -> FrameStream`: builds the pipeline and calls `sink` with each encoded frame. `FrameSpec { period_ms, max_side, format }` (the geometry is always `fit`, the only one the screen profile uses; see R4), where `format` is `Jpeg { quality }` in this round (an `I420` variant is the iroh-live case, not built). `FrameStream::set_spec(spec)` changes rate, size and quality in place.
- `ScreenSession::ended` fires once when the portal session closes or the PipeWire stream ends.
- Dropping the session closes the portal session and the pipeline.

Pipeline requirements (the element list is the builder's):

- R0, plugin floor. The pipeline works with GStreamer 1.20 and the PipeWire 0.3.x `pipewiresrc` that the shipped packages carry (G6), so it uses only elements and properties those versions have. Pacing (R1) and repeats (R2) are our own code, not plugin features.
- R1, capture cost bounded by the send rate (A2). Frames past the period are dropped before conversion, scaling or encoding (a drop-only rate step right after `pipewiresrc`, or the appsink's newest-buffer-only mode with conversion done on demand; the builder measures which keeps a full-screen video under one core). Asking the compositor to pace itself through caps is an optimization where the plugin supports it, never the guarantee.
- R2, a frame every period even on a still screen. Mutter sends nothing while the screen does not change, and the receiver dims a share after `FILMSTRIP_HELD_NOTICE_MS` without frames. Our own timer re-sends the last encoded frame when no new frame arrived in the period (not `pipewiresrc`'s `keepalive-time`, which R0 does not rely on). A repeat is a new frame for timing: it gets a new sequence number and is stamped when it is re-sent, never with the original capture time, because receivers measure transit from the clip's `t0` and an old stamp would read as a growing delay and cut the rate on a still screen (5.3). This matches the browser sampler, which samples whatever frame is showing. The frame header says whether a frame is a repeat, so the carrier's log and stats can tell a still screen from a moving one; a repeat is not an error and does not end the share (my call: viewers see the last frame for as long as the session is open, as with a frozen browser track). A stream that the PipeWire side reports as errored or ended ends the share through `ScreenSession::ended`.
- R3, shared memory. The pipeline accepts system-memory BGRx/BGRA (what `videoconvert` takes), so the portal negotiates shared memory on every compositor. No DMA-BUF path in this round.
- R4, size. The output size follows one rule with the page's: `fitDimensions` (`packages/signals-media/src/filmstrip-worker.ts`): long edge at `max_side`, never scaled up, each edge even and at least 2. A shared table fixture holds the Rust and TypeScript implementations to the same answers, as `clean_file_name` and `cleanFileName` are held today. A window that is resized mid-share changes the output size; each frame carries its own `w` and `h`.
- R5, no queue. The session keeps at most one encoded frame; a frame the page has not taken yet is replaced, never queued. The pull seam of 5.2 reads that one slot.

### 5.2 The Tauri commands

The page reaches the app only through `StandaloneBridge`, which is `invoke` and nothing else (`ui/src/host/standalone-host.ts`): no channels and no event listener. So the seam is pull, over `invoke`, and needs no new bridge member:

- `screen_capture_available() -> 'native' | 'unavailable' | 'not-applicable'`. Registered on every platform, as `can_save_files` is. `native`: a Linux desktop build where the portal exposes ScreenCast and GStreamer has the elements the pipeline needs (`pipewiresrc`, `jpegenc` and the others the builder's pipeline names). `unavailable`: a Linux desktop build where one of those is missing. `not-applicable`: every other platform. The page has no platform check of its own, so the three answers are what tells "no share button" from "use `getDisplayMedia`" (5.4).
- `screen_capture_start(spec) -> { id, width, height, sourceType }`: opens the portal (the dialog) and starts the pipeline. Rejects with a typed reason: `cancelled`, `unavailable`, `failed`.
- `screen_capture_next_frame(id, afterSeq) -> raw bytes`: resolves with the held frame as soon as its sequence number is above `afterSeq`, waiting for one if needed. The body is a small fixed binary header (format version, `w`, `h`, sequence number, a repeat flag) followed by the JPEG bytes. It rejects with `ended` when the session has closed, from the app or from outside (the desktop's stop control, a closed window, a PipeWire error), so frames and the end arrive on one ordered path. At most one call is open per session.
- `screen_capture_set_spec(id, spec)`.
- `screen_capture_stop(id)`.

The header carries no capture time. The page stamps each frame when it arrives (5.3): the wire's `t0` is the sender's wall clock in ms, and a Rust monotonic stamp would be a third clock to convert. The cost is the IPC delay inside `t0`, a few ms, constant, and receivers only read changes in transit.

One session at a time; a second start while one runs is refused.

### 5.3 The package: a clip source for `FilmstripCarrier`

`packages/signals-media` gains an optional host member, `FilmstripHost.acquireClipSource?()`, which resolves a `ClipSource` or null. When the host supplies it, `FilmstripCarrier.startCapture` uses it instead of `acquireVideo`, `FilmstripSampler` and the JPEG worker:

- `ClipSource.start({ periodMs, side, geometry, jpegQuality }, onClip)` resolves true or false; `setRate(periodMs, side)`; `stop()`. A source that cannot honor the geometry resolves false. `stop()` ends the carrier's use of the source, not the source: who owns the capture's lifetime is the host's business (5.4).
- `onClip({ bytes, w, h })` enters the same path as a worker clip (`_handleClipFromWorker`). The carrier fills the rest of what the worker sends today: `n: 1`, `p` as the current capture period, and `t0` and `capturedAt` from the host clock at arrival (the wall-clock ms the wire's `t0` is defined in, `filmstrip-carrier.ts`, `FilmstripClipPayload.t0`). Then, as for a worker clip: validation of `w`/`h` against `FILMSTRIP_MAX_EDGE`, cadence gate, admission, chunking and send timings. A clip that arrives while a chunked frame is still going out is dropped and counted as skipped, as a sample is today.
- `_applyRate` calls `setRate` on the source.
- The carrier sets `contentHint` on the track it borrows today; with a clip source there is no track and it writes nothing.
- The worker's stats message drives the carrier's stats window today. With a clip source the carrier runs that window itself on its clock, counting the clips it received.

The decision "sampler and worker, or clip source" is made once per capture start. The package does not know about Tauri. Pinned with a fake `ClipSource` that has a negative control: a source that emits nothing must make `startCapture` resolve false within `FILMSTRIP_PLAY_TIMEOUT_MS` (A1).

### 5.4 The stand-alone host and the store

- `ScreenAcquisition` (`ui/src/screen-share-crop.ts`) becomes a tagged union: `{ kind: 'stream', stream, area }` as today, or `{ kind: 'native', source: NativeScreenSource }`. `NativeScreenSource` (in `ui/src/host/`) wraps the Tauri commands: it runs the one `screen_capture_next_frame` loop, hands each frame to its subscribers (the carrier's `onClip` and the own tile), and has `onEnded`, fired once when the loop is rejected with `ended`. It is the one owner of the capture spec: `effectiveSpec(preview, carrierSpec | null)`, a pure function with a table test, returns the carrier's spec while the carrier holds the source and the preview spec otherwise, and `screen_capture_set_spec` is called only when its answer changes. As a `ClipSource`, its `start` and `setRate` set the carrier's spec and its `stop` clears it; none of them starts or ends the session. Only `screenShareOff`, `onEnded` and `disconnect()` end it.
- The stand-alone host asks `screen_capture_available` once, at host connect. `native`: `acquireScreen` returns the native kind. `unavailable`: the host has no `acquireScreen`, so `canShareScreen` is false and the share button does not render (my call, A1 and A3: `getDisplayMedia` on Linux sends nothing usable). `not-applicable`, or a build with no such command: `acquireScreen` stays `getDisplayMedia` where the webview has it, as today. Moss is unchanged.
- `StreamsStore.screenShareOn` holds either a stream or a native source. Everything that reads `screenShareStream` today gets one read of "is a share running" that covers both; the builder finds each reader (WebRTC out transport, `_reconcileSignalsScreen`, the own tile, `stopScreenShare`). The WebRTC screen sender receives nothing from a native source, and a native share refuses outgoing WebRTC screen links explicitly rather than relying on `webrtcSupported: false` (my call): WebRTC is checked as compiled out only in the nixpkgs and Ubuntu 24.04 WebKitGTK, and a distribution whose WebKitGTK has `RTCPeerConnection` would otherwise open screen links with no track, which `computeScreenSignalsTargets` then excludes from signals, so those viewers would see nothing.
- The native source's `onEnded` calls the same handler as a platform-ended display track: `_applyIntent({ type: 'screen-share-track-ended' })` then `stopScreenShare()`, inside `screenShareOn`, so `intent-write-sites.test.ts` keeps finding the call site where it lists it.
- The screen carrier host (`ui/src/room/modules/screen-filmstrip.ts`) supplies `acquireClipSource` when the share is native and `acquireVideo` when it is a stream.
- The native source starts with the share, before any peer is a target, at a preview spec of 1 fps and 640 px, so the own tile shows the share at once (G2). While the carrier holds the source, the carrier's spec replaces the preview spec, and when the carrier lets go (no targets left) the preview spec comes back: `effectiveSpec`, above.

### 5.5 The own tile

`screen-share.ts`'s `renderShare` renders, for a native share of our own, a canvas element that paints the source's latest clip, in light DOM with `canvas.share-canvas` and the `frame-size` event, the same contract `<peer-screen-filmstrip>` gives the annotations overlay. So the overlay works with no change. The sharer sees what peers receive, at the sending rate: as slow as one frame per 2 s at the screen profile's lowest rate, where a browser share's own tile is live video (declared, section 9). Whether this is a mode of `<peer-screen-filmstrip>` or a sibling element is the builder's call.

### 5.6 Errors and logs

- `cancelled`: as today's cancelled picker, nothing is shared and no intent is written.
- `unavailable` or `failed`: the existing `error` event with a reason, and no share.
- No frame within `FILMSTRIP_PLAY_TIMEOUT_MS` of start: the share ends with an error (A1).
- One `ScreenCapture` custom log line per session start and end, with the negotiated size, format and source type (monitor or window). No window titles, because logs reach peers in `DiagnosticResponse` (the same rule as `SystemAudioEnded`).

## 6. Order: the G6 spike first

G6 is the least proven claim here. Stage 0 ran the pipeline with PipeWire 1.6.6 (nix) and 1.0.5 (Ubuntu 24.04); nothing has run on GStreamer 1.20 with the 0.3.x plugin that the packages carry. So the first task is a throwaway binary, before any product code: the portal flow through `ashpd`, the pipeline through `gstreamer-rs`, a count of frames and one JPEG written to disk. It is built by the `ubuntu-22.04` runner as an AppImage (and run from a `.deb`-like install against that runner's libraries where practical), then run on the owner's laptop on GNOME Wayland and GNOME X11. Pass: frames arrive in both sessions, a still screen and a moving one, and the frame drop of R1 keeps a full-screen video under one core. If it fails, this design changes (the fallbacks are approach 2 of section 4, or moving the build runner, which the owner declined once) before anything else is written. The spike is deleted when the round lands.

## 7. Testing and enforcement

- Rust: `#[cfg(test)]` for the pure parts: the size rule against the shared fixture, the frame header encode and decode, the repeat rule (a repeat gets a new sequence number and the flag), the one-slot frame holder with `afterSeq`, the three availability answers, and the `OpenError` mapping from portal responses. One `#[ignore]` test that runs a real portal session for a manual run.
- Package: `ClipSource` carrier tests (start, rate changes reach the source, clips take the worker clip path, chunk-busy drop, stats window, `t0` stamped from the host clock at arrival, `n` and `p` filled, no `contentHint` write, the no-frame timeout with its negative control).
- Presence: wiring tests with a fake native source in `streams-store-wiring.test.ts` (start, the preview spec and the carrier spec, `onEnded` writes the gesture-equivalent intent once, `screenShareOff` stops the source, cancelled writes nothing); the `effectiveSpec` table and the `NativeScreenSource` loop over a fake bridge (frames reach both subscribers, `ended` fires `onEnded` once, a carrier `stop` does not stop the session); `standalone-host.test.ts` for the three availability answers and a build without the command; a render pin for the own tile's canvas and the annotations surface.
- Manual, by the owner, on installed packages (the AppImage and the `.deb` from the desktop workflow), not only `tauri dev`: two seats, the Linux stand-alone app sharing to a Moss seat and to a second stand-alone seat, on GNOME Wayland and GNOME X11; KDE if a machine is available. A still screen stays undimmed; a window share follows a resize; GNOME's stop button ends the share in Presence; one core is not exceeded during a full-screen video at the top rate.

## 8. Left to the builder

- The pipeline's element list and how R1 and R2 are met, measured on GNOME Wayland and X11.
- Whether the Rust side runs the pipeline on its own thread or on Tauri's async runtime, the exact header layout (versioned), and the full list of GStreamer elements the availability answer checks.
- Whether the own tile reuses `<peer-screen-filmstrip>`.
- The exact name of the store's one "share running" read.

## 9. Declared changes

- The Linux stand-alone app captures the screen through the portal in Rust and no longer calls `getDisplayMedia` there.
- `@lightningrodlabs/signals-media` gains `FilmstripHost.acquireClipSource?` and `ClipSource` (additive).
- `ScreenAcquisition` becomes a tagged union (`ui/src/screen-share-crop.ts`, `PresenceHost.acquireScreen`).
- Viewers see the sharer's pointer where the portal can embed it.
- The sharer's own tile, for a native share, updates at the sending rate and not as live video (5.5).
- On a Linux desktop where the portal or the GStreamer elements are missing, the share button does not render.
- The stand-alone Linux build links GStreamer's Rust bindings, at a feature level no higher than GStreamer 1.20 (R0).
