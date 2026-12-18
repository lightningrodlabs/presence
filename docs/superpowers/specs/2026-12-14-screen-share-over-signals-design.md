# Screen share over the signals carrier: design

Date: 2026-12-14. Branch `feat/screen-share-signals`, worktree `presence-screen-share-signals`, off `main-0.7` at `ff04e4d` (v0.17.5). Status: approved by the owner 2026-12-14. Landed on `feat/screen-share-signals` 2026-12-15 (commits `5bc6e80..18525fa` after the plan commit `0862e0f`), stacked on the unmerged `fix/standalone-webkit-fixes`; not merged at this writing. The whole-branch adversarial review ran 2026-12-15 (one Critical, three Important); its fix wave, after `f87e260`, fixed them and the triaged minors red-first and is recorded in the markers below; the wave was not re-reviewed at this writing. `@lightningrodlabs/signals-media` 0.4.0 is prepared in the workspace and NOT published. Each numbered decision below carries a landed, landed-with-amendment or not-landed marker. The implementation plan is `docs/superpowers/plans/2026-12-14-screen-share-over-signals.md`. Whether the branch has reached a given line is checked with `git merge-base --is-ancestor <branch tip> <line>`, never trusted from this line.

Sources read for this document: the Presence code at `ff04e4d`, and `packages/signals-media` 0.3.0 at the same commit. Also the unmerged branch `fix/standalone-webkit-fixes` (commit `6283dd1`). Also the iroh-live design `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md` and `packages/signals-media/docs/webkitgtk-probe/FINDINGS.md`.

Terms. The signals carrier is the Holochain direct-signal message channel. A filmstrip is low-rate JPEG video sent over that channel. A target is a peer we send media to.

## 1. Intent

Screen share runs only on WebRTC today. `ScreenShareLinks.ensureOutgoingScreenShare` (`ui/src/screen-share-links.ts`) opens a connection only toward a peer that holds the `sdp-fsm-screen` capability. Nothing else carries the screen. WebKitGTK has no `RTCPeerConnection`. So the stand-alone app on Linux cannot share a screen or see one, although its host offers `acquireScreen`.

The owner gave three reasons on 2026-12-14. WebKit has no WebRTC, and Presence has to work on Tauri. The two candidates for that are this round and the iroh-live carrier. And every carrier is to carry every feature in general, so this round is worth doing for Moss too.

After this round, a sharer sends the screen to every present peer that does not receive it over WebRTC. The screen goes as paced JPEG frames over the message channel, through a second instance of the package's `FilmstripCarrier`. A viewer sees it in the same share frame that a WebRTC share uses.

## 2. Goals

- G1. A sharer on any host sends the screen to every present peer whose incoming WebRTC screen link is not connected. The hosts are Moss and the stand-alone app on Linux, macOS and Windows.
- G2. A viewer sees the share in the share frame with maximize, hide, the header and annotations, whichever carrier delivers the pixels.
- G3. Screen frames add no more than a bounded delay to our outgoing voice on the shared ordered stream (D4).
- G4. Each target is paced on its own with the package's existing per-target rate control. One slow viewer does not set the rate for the others.
- G5. Every new decision is a pure function with a table test (working agreement 4).

## 3. Non-goals

- N1. Audio in the share. Where a platform offers an audio track with the capture, it is not sent. Trigger to revisit: a field request.
- N2. Screen share over iroh-live. That carrier is at Stage 0 (two Rust spikes), and its own design names screen share a non-goal.
- N3. Interop with 0.17.x receivers. Such a receiver registers no module for the new data and ignores it. The capability gate (D5) means it is never sent the frames.
- N4. A settings row for the screen rate. The screen carrier runs in Auto mode only. Trigger: a field report that Auto chose wrong.
- N5. Sending only the changed region of a frame. Trigger: measurements after landing show that a static screen still costs most of a slow link.
- N6. An area choice in the stand-alone app. Its host has no area picker, so the whole source is shared, as today.

## 4. Anti-goals

- A second implementation of sampling, encoding, pacing or playback beside the package's. The package is the one home (working agreement 1).
- A second owner of the screen stream. `StreamsStore.screenShareStream` stays the one owner. The carrier borrows its track.
- A new presence or liveness predicate. Screen frames feed the existing media-flowing input of `computePresentPeers` and nothing else.
- A design that works only where WebRTC is absent. A Moss peer whose screen WebRTC link fails gets the same path.

## 5. Constraints

- C1. Every direct signal from one seat to one peer rides one ordered QUIC stream (kitsune2 `transport_iroh`). A large frame queued ahead of a voice batch delays that voice by the frame's own transmit time. The filmstrip backpressure and rate ceiling rounds were built against this constraint. It is why the package caps clips at `FILMSTRIP_CLIP_DELAY_BUDGET_MS` (60 ms) of transmit time while voice is sent.
- C2. A readable screen frame is about ten times a camera clip. Measured camera clips are 6.4 KB at 192 px. A 960 px long-edge JPEG of a text screen at quality 0.6 is in the tens of kilobytes. No frame of that size fits C1 whole.
- C3. The package is a separate published library. Its changes are additive to the public API, except one rename (D3). They ship as 0.4.0 through the tag workflow.
- C4. The unmerged branch `fix/standalone-webkit-fixes` adds `StreamsStoreDeps.webrtcSupported`. It drops the two `sdp-fsm` capabilities from a WebKit seat's first conversation payload. It also makes `canShareScreen` false without WebRTC. This round needs the first two changes and reverses the third. Section 9 says how the branches relate.
- C5. On WebKitGTK the probe recorded `getDisplayMedia` as present and untested. Whether it returns frames is unknown. Stage 0 (section 8) settles it before the package work starts.
- C6. Repository rules: replace or declare, no threshold without a named predicate and its clock, decisions in pure functions, one authority per concept, adversarial review per task.

## 6. Approaches

Three were put to the owner on 2026-12-14. The owner picked the first.

- A. A second `FilmstripCarrier` instance for the screen. The package gains a profile that keeps the capture's aspect ratio and uses larger sizes and lower frame rates. The profile also splits a frame into chunks for the stream. The host hands it the share track instead of the camera. The viewer side of the screen-share module paints clips on a canvas through `FilmstripPlayback`. All per-target pacing, feedback and acknowledgements come along. Cost: a package change with a version bump, and two carrier instances on one upload, which needs a declared priority rule (D7). Picked.
- B. One carrier with two streams under one upload budget and one per-target ledger. This has the cleanest bandwidth story. The carrier is 1,400 lines whose ledgers are per target, and the refactor is several times the size of A. Not picked.
- C. A small slideshow module in the ui with no package change. This is a parallel copy of the filmstrip pipeline with none of its backpressure. That is the failure the backpressure spec documents. Rejected.

## 7. Design

### D1. The package gains a filmstrip profile

`FilmstripCarrier` takes a `FilmstripProfile` at construction. The default is `CAMERA_FILMSTRIP_PROFILE`, which reproduces the 0.3.0 behavior exactly, so Presence's camera carrier does not change. `SCREEN_FILMSTRIP_PROFILE` is the second profile.

A profile holds these members.

- `geometry`: `'square'` or `'fit'`. Square is today's worker: a center crop to `side` by `side`. Fit scales the whole frame so that its long edge is `side`, keeps the aspect ratio, and rounds each edge down to even.
- `sides`: the size ladder for Auto mode, in long-edge pixels. Camera: `FILMSTRIP_AUTO_SIDES`, as today. Screen: `[480, 640, 800, 960, 1280]`.
- `fpsSteps` and `start`: the frame-rate ladder and the start level. Camera: as today. Screen: `[0.5, 1, 2, 3, 5]` and `{ fps: 1, side: 800 }`.
- `maxFps` and `maxSide` for Auto. Screen: 5 and 1280.
- `bytesModel`: the reference `{ side, bytes, exponent }` that `clipBytesModel` uses before a measurement. Camera: today's 6400 bytes at 192 px with exponent 1.32. Screen: a value measured in Stage 0 on a text screen. The task that lands the profile writes the value in and records the measurement in the profile's comment.
- `jpegQuality`: 0.6 for both at landing.
- `contentHint`: `'motion'` for the camera (today), `'detail'` for the screen.
- `chunkBytes`: `null` for the camera (whole clips, today's wire), `SCREEN_CHUNK_BYTES` for the screen (D4).

`FilmstripFps` and `FilmstripCaptureSize` stay the camera's literal unions for the Fixed menu. The rate policy and the encode level chooser take their ladders from the profile instead of the module constants, typed as `number`. `largestAtMost`, `chooseEncodeLevel` and `decideFilmstripRate` read the profile. Pinned: the existing policy tests pass unchanged with the camera profile, and a new table runs the same cases with the screen profile.

`_applyRate` computes the period as `Math.round(1000 / fps)`, so 0.5 fps is a 2000 ms period. Three sites assume `fps >= 1` today, and the task changes each. `feedbackStaleMs` (`filmstrip-feedback-policy.ts`) clamps the fps at 1, which makes a 0.5 fps sender's stale window 5 s against a 2 s period. It takes the profile's lowest fps step as its floor instead. `setRateMode`'s auto branch falls back to `1`, and it falls back to the profile's `start.fps` instead. `FilmstripRateMode` types fps on the camera's literal union, and the carrier's own state and `setRateMode` take `number`. The literal unions stay only on the camera's Fixed menu in Presence.

The profile also carries the level preference. `prefer` is `'fps'` for the camera and `'size'` for the screen. With `'fps'`, `chooseEncodeLevel` keeps today's rules, including `FILMSTRIP_SIZE_DOWN_FPS`, `FILMSTRIP_SIZE_UP_FPS` and `FILMSTRIP_PREFERRED_MIN_FPS`. Those three thresholds all exceed the screen profile's `maxFps`, so they do not apply to it. With `'size'`, the chooser first picks the largest side whose lowest fps step fits the allowed rate. Then it picks the highest fps step that fits at that side. The per-target link parameters `startBps` and `minBps` (`TargetLinkParams`, `filmstrip-target-link.ts`) are derived from the profile's `start` level and `bytesModel`. Today they are module constants derived from the camera's start level, and the carrier passes none.

For a profile with `chunkBytes`, the transmit-time budgets measure the chunk, not the clip. That covers `chooseByEstimate`'s `FILMSTRIP_CLIP_DELAY_BUDGET_MS` and the `over-budget` arm of `decideFilmstripRate`, and rule 1 of `chooseEncodeLevel` (`FILMSTRIP_CLIP_BLOCK_MAX_MS` at each target's ceiling). The chunk is what voice waits behind (C1), so the chunk is the unit the budgets exist for. A whole frame's cost reaches the policy through the allowed rate per target, which bounds fps times size. Without this change, both rules pick the smallest side on every link, and the screen ladder is dead.

**Marker D1: landed with amendment** (`5bc6e80`, `38567c4`, `897e57c`). `FilmstripProfile`, `CAMERA_FILMSTRIP_PROFILE`, `SCREEN_FILMSTRIP_PROFILE` and `budgetUnitBytes` live in `packages/signals-media/src/filmstrip-profile.ts`, and `targetLinkParamsFor` in `packages/signals-media/src/filmstrip-target-link.ts`; pinned in `packages/signals-media/src/__tests__/filmstrip-profile.test.ts` and `filmstrip-profile-carrier.test.ts`. What changed against the text above, and why:

- The budget unit is `budgetUnitBytes(profile, clipBytes)`, which is `min(clipBytes, chunkBytes)` in wire characters, because the rate policy measures the base64 body's length, not JPEG bytes. The plan's Interfaces block said `chunkBytes * 3 / 4` JPEG bytes, which measured a different quantity than the policy; `38567c4` corrected it. A clip under one chunk is sent whole and is its own budget unit.
- `setRateMode`'s Auto fallback is `profile.fpsSteps[0]`, not `profile.start.fps` (a plan deviation). It equals the previous literal `1` for the camera, so the camera does not change, and it is the screen ladder's floor. The camera's `start.fps` is 6, in a branch the camera cannot reach.
- Under `prefer: 'size'`, a step UP in side keeps the `FILMSTRIP_SIZE_CHANGE_MIN_MS` hold when no target is searching, as the fps-preferring chooser does (a plan deviation), so a rate near a size limit does not move the size on every report.
- `targetLinkParamsFor(profile)` reaches `tickTargets` and `applyReport` as well as `syncTargets`, because every per-target rule reads the profile's parameters (a ruling during Task 3). Pinned by the fix wave in `filmstrip-targets.test.ts` (the pure functions) and `filmstrip-profile-carrier.test.ts` (through the carrier's `_linkParams`).
- The two exported profiles are frozen with their arrays and objects (`Readonly<FilmstripProfile>`; fix wave, deferred item 36), so a caller cannot change the constants every carrier reads.
- `bytesModel`: at this round's landing it carried the spec C2 estimate `{ side: 960, bytes: 40_000, exponent: 1.32 }`. The Stage 0 measurement of 2026-12-17 (section 8) replaced it with `{ side: 960, bytes: 78_600, exponent: 1.6 }`, in wire characters. Tests that depend on the model use their own test profile, so the change moved no test.

### D2. The worker and the sampler handle `fit`

The frame message to the worker carries `geometry` beside `captureSide`. In `fit`, the worker computes the target width and height from the bitmap's own dimensions and `side`. It sizes its `OffscreenCanvas` to them, draws the whole bitmap, and reports the real `w` and `h` in the clip message. The clip payload already carries `w` and `h` on the wire, and the receiver already reads them. So a non-square clip is legal today. The sampler is unchanged. It samples whatever track it is given.

**Marker D2: landed** (`e5abdc6`). `fitDimensions` (`packages/signals-media/src/filmstrip-worker.ts`), pinned in `packages/signals-media/src/__tests__/filmstrip-worker-geometry.test.ts` (1600 by 900 at side 800 gives 800 by 450). Amended by the fix wave (final review I2): `fit` never scales a source up (a source no larger than the side keeps its size, even-aligned; in the Stage 4 harness a 640 by 360 source had gone out as 1280 by 720 clips), and a scaled-down long edge is exactly the side rather than the floor of a floating-point product (798 for 800 before). The rate policy needs no change: `updateEstimate` learns the real clip sizes.

### D3. `FilmstripHost.acquireCamera` becomes `acquireVideo`

The host seam member names the camera, but the screen host returns the share stream's video track. The package renames the member to `acquireVideo(onTrackChanged)` with the same signature. One name, no alias (one authority). Presence's camera host, the package's testbed and the examples update in the same task. The changelog gets a row under 0.4.0 as a breaking rename.

The screen host's `acquireVideo` returns `{ track, release }`. `track` is `screenShareStream.getVideoTracks()[0]`. `release` is a no-op, because the store owns the stream. `onTrackChanged` is never called. A share's sent track does not change for its life, whether it is the cropper's generator track or the capture's own.

**Marker D3: landed** (`cb6d9f6`). The member is `FilmstripHost.acquireVideo` (`packages/signals-media/src/types.ts`); Presence's camera host (`ui/src/room/modules/video-filmstrip.ts`), the testbed, the two examples, `API.md` and `GUIDE.md` use the new name, and the changelog's 0.4.0 section lists the rename as breaking. Not updated: `packages/signals-media/docs/design.md`, the package's copy of the extraction spec, still names `acquireCamera`.

### D4. A screen frame is sent in chunks

This is the one new mechanism. It is what makes a readable frame compatible with C1.

Wire. `FilmstripClipPayload` gains two optional members, `part` (0-based) and `parts` (count). A payload without them is a whole clip, which is today's wire. The camera profile never emits them. A chunk carries the clip's `seq`, `ts`, `w`, `h`, `n`, `p` and `t0` on every part. `data` holds that part's slice of the base64 JPEG. The package's wire fixture gains a `filmstripChunk` case, and `wire-fixture.test.ts` pins it.

Sender. `chunkClip(body, chunkBytes)` (pure, in `packages/signals-media/src/filmstrip-chunking.ts`) splits one clip's base64 into parts of at most `chunkBytes` characters. The carrier sends the parts in order, one in flight, through the existing in-flight cap. So a voice batch can be written to the stream between any two parts. A frame is admitted per target as one unit by its whole byte count. The admission goes through the existing `decideTargetAdmission` and the acknowledgement ledger keyed by `seq`. The per-target window and the feedback are unchanged. While a frame's parts are still being sent, the carrier posts no new sample to the worker. The skipped sample is not counted as a drop. Today's cap counts a drop as congestion (`_droppedThisWindow`, the `congested-drops` arm). At 1 fps a frame of six parts fills most of the period. If those skips counted, every window read as congested, and the upload cap walked to its floor. For a chunked profile, congestion is read from the per-target feedback and the measured send cost only. The bitrate that the rate policy measures is the sum of the parts.

`SCREEN_CHUNK_BYTES` is 8192 characters of base64, which is about 6 KB of JPEG, or 64 kbit on the wire. At 1 Mbps a part takes 64 ms, which is the camera clip budget. At 300 kbps it takes about 210 ms. The constant serves our outgoing voice delay on the send-await clock (C1) and is declared NOT liveness (working agreement 2). It is a constant and not a measured budget, because the chunk size is the voice delay bound and must not move with the link.

Receiver. `assembleChunks` (same file, pure over a per-peer, per-`seq` map) collects parts. When all `parts` arrived, the clip is complete. Its `data` is the parts joined in order, and it then enters `receiveFrame`'s existing path at the geometry check. An incomplete clip is dropped after `FILMSTRIP_ASSEMBLY_TTL_MS` (10 s). When a newer `seq` completes, the incomplete clip is dropped too. That constant is display, NOT liveness. It bounds the memory an incomplete frame holds. At most `FILMSTRIP_ASSEMBLY_MAX_CLIPS` (4) incomplete clips are held per peer, oldest dropped first. Limits on remote input, in `receiveFrame`'s existing check: `parts` in `1..FILMSTRIP_MAX_PARTS` (64), `part < parts`, and `w` and `h` each at most `FILMSTRIP_MAX_EDGE` (2048). A payload that fails is dropped before any state is touched, as today.

**Marker D4: landed with amendment** (`9027467`, `e61b63c`). `chunkClip`, `assembleChunks`, `validEdges` and the constants live in `packages/signals-media/src/filmstrip-chunking.ts`; pinned in `packages/signals-media/src/__tests__/filmstrip-chunking.test.ts`, `filmstrip-chunk-carrier.test.ts` and the `filmstripChunk` case of `__tests__/fixtures/wire.json` (read by `wire-fixture.test.ts`). What changed against the text above, and why:

- An incomplete clip's part records its bytes and transit for the receiver's feedback but no `seq`; the clip's `seq` is recorded only when its last part arrives. The plan passed `payload.seq` with every part, which advanced the acknowledged seq before the frame was complete; `e61b63c` corrected it.
- The plan's limits row for `part 0` of `parts 2` called it invalid. It is valid. The pinned rows are `[1, 1]` invalid, `[0, 2.5]` invalid and `[0, 2]` valid.
- For a chunked profile the skip rule covers any frame in flight, including a single-part one (a declared ruling during Task 5).
- The limit on `w` and `h` (`FILMSTRIP_MAX_EDGE`) applies to every clip, chunked or whole (a plan deviation). The camera's largest side is 384, so an honest camera clip is never refused.
- Amended by the fix wave (final review I1): each part the assembly takes, of a frame newer than the one shown, re-arms a running receive inactivity TTL; the held-frame reset (`_resetPeerReceiveState`) keeps the assembly, which only `_clearPeerDisplay` empties; and an assembled frame is judged stale by when its first part arrived. Before, a frame taking 5 s or more to cross was thrown away by the TTL, and one whose parts took over `FILMSTRIP_STALE_DISPLAY_MS` was judged stale against its own first part, so on such a link no frame was shown after the first. Pinned in the `a frame whose parts span the inactivity TTL` block of `filmstrip-chunk-carrier.test.ts`.
- Declared gap: a multi-part frame stamps the carrier's `peerLastRecvMs` only when it completes, not on each part.

Why not one frame per message with a small frame: at 300 kbps a 60 ms budget is 2.2 KB per frame, which is unreadable for a screen. Why not raise the per-clip budget for the screen profile: a 40 KB frame at 300 kbps holds voice for over a second, which the backpressure round measured as the failure to avoid.

### D5. Targets, capability and the carrier complement

`computeScreenSignalsTargets` (`ui/src/transport/carrier-coverage.ts`, beside `computeSignalsTargets`, table-pinned) returns the screen targets. A screen target is a present peer whose outgoing screen-share slot in `_screenShareConnectionsOutgoing` is not `connected` and whose capabilities include `CAP_SCREEN_FILMSTRIP`. The store derives `_screenSignalsTargets` from `_presentPeers`, `_screenShareConnectionsOutgoing` and `_peerModuleStates`, the same way `_signalsTargets` is derived.

`CAP_SCREEN_FILMSTRIP` is `'screen-filmstrip-v1'`. It is added to `WIRE_CAPS` in `ui/src/transport/wire-contract.ts`, and so to `fixtures/wire-contract.json` and the compat corpus. It gates the target set, not the parse. A receiver parses the module data whether or not it declared the capability. The gate exists for the sender's link, not for the old build. Without it, a 0.17.x peer on a slow link is sent frames that it discards.

Not connected means the complement of WebRTC carrying the screen, the same rule the media carrier uses (`carrierFor`). During WebRTC establishment a Moss peer receives a few frames over signals. When the link connects, the peer leaves the set. That is the existing camera behavior, and it is intended.

`ScreenShareLinks.ensureOutgoingScreenShare` gains one conjunct. When `webrtcGloballyDisabled` is true, it returns at once. Today nothing stops a WebKit sharer from calling `ensureConnection` toward a Moss viewer that holds the screen capability. With `fix/standalone-webkit-fixes` the WebKit seat's own payload lacks the capability, so a Moss sharer never offers toward it. The reverse direction had no guard. Pinned in the wiring suite.

**Marker D5: landed with amendment** (`8f4134c`, `d93b7ef`). `computeScreenSignalsTargets` is in `ui/src/transport/carrier-coverage.ts`, table-pinned in `ui/src/transport/__tests__/carrier-coverage.test.ts`; `CAP_SCREEN_FILMSTRIP` is in `WIRE_CAPS` (`ui/src/transport/wire-contract.ts`) and `fixtures/wire-contract.json`. The guard in `ScreenShareLinks.ensureOutgoingScreenShare` reads `webrtcGloballyDisabled`, so it covers a seat with the WebRTC kill switch on as well as a seat without WebRTC: such a seat no longer offers a WebRTC screen link (a declared behavior change; before, screen share ignored the kill switch). Pinned in the `a build without RTCPeerConnection` block of `streams-store-wiring.test.ts`, with a negative control. Amended 2026-12-17 after the owner's Moss run, where a sharer offered toward a viewer that had chosen Signals and a switch during a share left the WebRTC link up: `ScreenShareLinks.webrtcRefused` reads both seats' choice (our switch, or WebRTC with that peer off by either side), `ensureOutgoingScreenShare` and `handleSdpFsmScreen` refuse on it at both ends, and `closeRefusedLinks` closes refused links on every presence tick and in `setCarrierMode('signals')`. Pinned in the `screen share honors both seats' WebRTC choice` block of the same file. Declared interop: a viewer that chose Signals refuses a 0.17.6 or earlier sharer's WebRTC screen offer, and that sharer has no signals screen carrier, so the viewer sees nothing of its share. Not landed: the per-release compat corpus (`fixtures/compat/`) gains the capability at the next release ceremony; `0.17.5.json` predates it.

### D6. The screen carrier, its host and its reconciler

`ui/src/room/modules/screen-filmstrip.ts` exports `screenFilmstripController = new FilmstripCarrier(SCREEN_FILMSTRIP_PROFILE)` and `screenFilmstripHostFor(store)`. It registers two receive-only modules, `screen-filmstrip` and `screen-filmstrip-rx`, that route data to the carrier. `MODULE_ID_BY_KIND` (`signals-media-host.ts`) stays the one mapping for the camera and voice kinds. The screen host maps the same two package kinds to the screen module ids in its own `send`. The kinds are the package's, and the module ids are Presence's. The host record:

- `targets`: `_screenSignalsTargets`.
- `cadence`: `signalsCadence().mode`, as the camera. `voice-only` and `paused` stop screen frames too. When voice is at risk, the screen gives way, like the camera.
- `send`: `sendModuleData` on the screen module ids.
- `acquireVideo`: D3.
- `videoExpected(peer)`: true for a present peer with an active `screen-share` module state and an incoming screen slot that is not connected.
- `sendTimings`: D7.
- `clock`, `log` and `heardFromAgoMs`: as the camera host.

The store binds the carrier in `_startMediaControllers` and unbinds it in `_teardownEncoders`, beside the camera carrier. When `localIntent.screenShare.wanted` is true, `screenShareStream` is set and the target set is not empty, `_reconcileSignalsScreen()` starts capture. Otherwise it stops capture. Three sites call it. The `_signalsTargets` subscription calls it on every presence tick, which is the encoder retry cadence. `screenShareOn` calls it after the module activates. `screenShareOff` calls it. Its running flag follows the camera reconciler's failure contract: reset on a resolved false or a rejection.

Presence. `computePresentPeers` gains the input `lastScreenMs`, the screen carrier's `peerLastRecvMs`. The media-flowing predicate reads it with the same `MEDIA_LIVE_WINDOW_MS`. A peer whose screen frames arrive is present. No new window.

**Marker D6: landed** (`efbf5a8`, `9aa339c`). `ui/src/room/modules/screen-filmstrip.ts` holds the carrier, `screenFilmstripHostFor` and the two module registrations; `StreamsStore._screenSignalsTargets`, `_reconcileSignalsScreen` and `screenFilmstripVideoExpected` are in `ui/src/streams-store.ts`; `lastScreenMs` is an input of `computePresentPeers` (`ui/src/presence-policy.ts`, pinned in `ui/src/presence-policy.test.ts`). Pinned in the `screen share over signals (spec 2026-12-14)` block of `streams-store-wiring.test.ts`. Declared gap: `cadence` is computed over the camera's `_signalsTargets`, as written above. With every media link on WebRTC and only the screen on signals, that set is empty and the cadence stays `full`, so the screen targets' round trip and silence never pace the screen; only the per-target rate control does.

### D7. Priority between camera and screen, and the shared send timings

Two filmstrip carriers share one upload and one `SendTimings`. Two rules follow.

Priority. The user's rate setting has one record today, `FilmstripCarrier._rateMode`, written only by `setRateMode` and rendered by the settings row from `getRateMode()`. The priority must not overwrite it, so the package gains a ceiling beside it (Stage 1): `FilmstripCarrier.setLevelCeiling(level | null)`. The effective level is the user's mode capped at the ceiling, in Auto and in Fixed, and `getRateMode()` still returns the user's mode. `decideSignalsVideoPriority` (`ui/src/transport/signals-video-priority.ts`, pure, table-pinned) returns the camera carrier's ceiling. When the screen carrier is capturing, the ceiling is the camera ladder's lowest level (1 fps, 128 px). Otherwise it is `null`. The store applies the result in `_reconcileSignalsScreen` through `filmstripController.setLevelCeiling`. The settings row is unchanged. It shows the user's mode, and an edit during a share writes the user's mode as today, under the same ceiling. Reason for the rule: the screen is what the user chose to show. The face is secondary while the screen shows.

Timings. `SendTimings.drain()` is destructive. If two carriers drain one record, each loses the other's samples. The voice samples that the rate policy reads then go to whichever carrier drained first. The package adds `teeSendTimings(...records)`, a `SendTimings` whose `timeSend` records into every record and whose `drain` throws, because it is a write-side object. The voice host's `sendTimings` returns the tee over the camera record and the screen record. Each filmstrip host returns its own record. Each filmstrip carrier then sees its own clips and every voice send, and never the other carrier's clips. The other carrier's clips appear as per-send cost and capacity in its own estimate. That is the correct model, because they are foreign load on the same link.

**Marker D7: landed with amendment** (`0ce3d83`, `748c151`). `setLevelCeiling` and `teeSendTimings` are in the package (pinned in `packages/signals-media/src/__tests__/filmstrip-level-ceiling.test.ts` and `send-timing-tee.test.ts`); `decideSignalsVideoPriority` and `CAMERA_LOW_LEVEL` are in `ui/src/transport/signals-video-priority.ts` (pinned in `ui/src/transport/__tests__/signals-video-priority.test.ts`); the voice host's timings are the tee over `signalsSendTimings` and `screenSendTimings` (`ui/src/room/modules/voice.ts`). Amendment: the store writes the ceiling through `_applyCameraCeiling`, which `_reconcileSignalsScreen` calls and which the two start-failure handlers (resolved false and rejection) also call, so a failed screen start frees the camera at once rather than on the next tick (a ruling during Task 12). Declared gap: a stale start's failure handler can free the camera for up to one presence tick while a newer start runs.

### D8. The viewer

The `screen-share` module's `renderShare` for a peer keeps the peer `<video>` mounted at all times, as today. Room-view binds the WebRTC stream to it by element id on `peer-screen-share-stream`, which fires before `connected`, and nothing binds again on connect. So the `<video>` cannot be conditional. It stays `display: none` until the incoming screen slot is `connected`, as today. Beside it, the module renders `<peer-screen-filmstrip>` only while the slot is not `connected`. That is a new element in `ui/src/room/elements/` built like `peer-filmstrip.ts` over the screen carrier. The element holds a `FilmstripPlayback` with `decode`, `paint` and `depth` sinks, and a `<canvas class="share-canvas">` whose pixel size is the frame's. The element renders into the light DOM (no shadow root), so the annotations overlay can find the canvas. The canvas CSS is `max-width: 100%; max-height: 100%; object-fit: contain`. A held frame is dimmed. There is no size slider. The "establishing connection..." line shows until the first painted frame or the WebRTC connect, whichever comes first. The sharer's own tile is unchanged.

**Marker D8, the element: landed with amendment** (`d41d82d`, `c54fa81`). `<peer-screen-filmstrip>` is `ui/src/room/elements/peer-screen-filmstrip.ts`, pinned in `ui/src/__tests__/peer-screen-filmstrip.test.ts`; the module's element choice by slot state is pinned in `ui/src/__tests__/screen-share-render.test.ts`, and the element's teardown in the `PeerScreenFilmstrip teardown` block of `view-teardown-symmetry.test.ts`. What changed against the text above, and why:

- The establishing line is the element's, not the module's: it shows until the `painted` attribute is set.
- The canvas's hide rule (`:not([painted])`) carries the `.video-container.screen-share` prefix in `room-view.ts`. The plan's CSS let the `display: block` rule (specificity 0,3,0) beat the hide rule (0,2,1). The element is a bounded flex box (`flex: 1; min-height: 0`) so the canvas fits the share body. Both are source-pinned in `screen-share-render.test.ts`, and the fit was checked in Chromium by the Stage 4 spec.
- Amended by the fix wave (final review C1): the canvas has `width: 100%; height: 100%; object-fit: contain`, as `.video-el` does. With `max-width`/`max-height` only, a clip smaller than the frame rendered at its own size, centred, while the overlay's `surfaceBox('contained-video', ...)` assumed it filled the frame, so strokes landed at the wrong share pixels. Source-pinned in `screen-share-render.test.ts`, and checked in Chromium by the Stage 4 spec's signals case with a 1600 by 800 frame of the real share-frame classes (within 1 px; 32 px off with the old rule).
- `frame-size` fires on the first paint and on a same-size restart after a stop, not only on a size change, and `painted` is set synchronously before the dispatch.
- Declared gap: `held` uses `>` where `peer-tile-policy.ts` uses `>=` at the boundary of `FILMSTRIP_HELD_NOTICE_MS`.

Annotations. The overlay (`ui/src/room/modules/annotations.ts`) finds the surface once, in `connectedCallback`, with `parentElement.querySelector('video')`. The overlay stays mounted across a carrier handover, because the share frame is `repeat()`-keyed, so a reference taken once goes stale. It now queries the surface at each measure, and it queries `'video, canvas.share-canvas'`. The visible one of the two is the surface. It reads a canvas's `width` and `height` where it reads a video's `videoWidth` and `videoHeight`. When the canvas size changes, the overlay measures again. The element dispatches a `frame-size` event on resize, and the overlay listens for it beside the video's `loadedmetadata` and `resize`. `surfaceBox('contained-video', ...)` is unchanged. Strokes land on the same share pixels on a WebRTC viewer and on a signals viewer. Pinned in `annotation-geometry.test.ts` (no change) and a render pin for the canvas lookup.

**Marker D8, annotations: landed with amendment** (`3cb7af3`, `0f4958e`). The overlay's `_surfaceElement` (`ui/src/room/modules/annotations.ts`) queries `'video, canvas.share-canvas'` at each measure; pinned in `ui/src/__tests__/annotations-overlay-render.test.ts`. Amendment: the `frame-size` listener's target is stored at connect (`_frameTarget`) and released from that reference on disconnect, because a removed element's `parentElement` is already null when `disconnectedCallback` runs.

Carrier handover for a viewer. When WebRTC connects, the sharer's target set drops the peer and frames stop. The viewer's `<video>` shows at once because the slot is `connected`, and the render unmounts the canvas element. When a WebRTC screen link closes, the render shows the canvas, and frames resume within a presence tick when the sharer's set regains the peer.

### D9. What the sharer sees

`StreamsStore.canShareScreen` is `deps.acquireScreen !== undefined` again. This round removes the webkit branch's `webrtcSupported` conjunct, so the button renders on WebKit. `screenShareOn` keeps its acquisition, intent and activation order, and it calls `_reconcileSignalsScreen()` after `activateModule`. `screenShareOff` calls it after clearing the stream, which stops the capture and sends the carrier's stop payload to the last targets. The stats record gains a `stx` and `srx` part only while the screen carrier is capturing or receiving. In the common case the part is absent, so the diagnostic budget is unchanged.

**Marker D9: landed with amendment** (`d93b7ef`, `17331d2`, `aef661a`). `canShareScreen` reads `deps.acquireScreen` alone (`ui/src/streams-store.ts`). The record parts are formatted in `ui/src/carrier-stats-log.ts`, documented on the type in `ui/src/logging.ts` and pinned in `ui/src/__tests__/carrier-stats-log.test.ts`. Amendment: `stx` is gated on the screen carrier running (`_screenFilmstripRunning`) alone, not on the peer's media carrier being `signals`; the first cut dropped `stx` for a peer with media on WebRTC and the screen on signals. Amended by the fix wave (final review I3): `srx` is not gated on the media carrier either (pinned in the `the periodic stats record` block of `streams-store-wiring.test.ts`); and while a screen goes over signals in the room (we share over signals, or a screen reaches us over signals) `carrierStatsLogIntervalMs` counts each peer as two, because with both parts on every record the export reached about 0.9 of its budget against the 0.75 the budget test holds. The interval is a reporting cadence, declared NOT-liveness; pinned in `carrier-stats-log.test.ts` with a negative control on the camera-only interval.

### D10. Logging

The screen carrier logs through the same host `log`. Its `FilmstripRateChange` and `FilmstripTarget` lines appear in exports. The host prefixes them with `screen ` so that the two carriers' lines are told apart. No new taxonomy event is added. The existing custom lines are enough.

**Marker D10: landed** (`efbf5a8`). The screen host's `log` prefixes `screen ` (`screenFilmstripHostFor`, `ui/src/room/modules/screen-filmstrip.ts`); pinned in the host test of the `screen share over signals (spec 2026-12-14)` block of `streams-store-wiring.test.ts`.

## 8. Stages and order

- Stage 0, the WebKitGTK check (owner-run, before any package work). In the stand-alone dev build on Linux, open the web inspector and run `navigator.mediaDevices.getDisplayMedia({ video: true })`. Attach the stream to a `<video>` and make sure that frames arrive. Also measure one JPEG of a text screen at 960 px long edge and quality 0.6 through `createImageBitmap` and `convertToBlob`, for D1's `bytesModel`. Stop rule: if `getDisplayMedia` is absent or returns no frames on WebKitGTK, the Linux motivation fails. The round still serves Moss peers without a screen WebRTC link, and the owner decides whether to continue.
- Stage 1, package 0.4.0: D1, D2, D3, D4, and D7's tee and level ceiling. Unit tests, the fixture case, a link simulation with the screen profile, and the changelog.
- Stage 2, Presence: D5, D6, D7's rule, D9 and D10. Wiring tests.
- Stage 3, the viewer: D8. Render pins and the annotation pin.
- Stage 4, validation. A Chromium Playwright spec under `ui/harness/`. It builds two real stores over the fake bus, with `webrtcSupported: false` on the sharer. A canvas `captureStream` track is the screen. The spec asserts that frames arrive and paint on the viewer. Then a two-seat run in Moss, and a Linux stand-alone seat against a Moss seat, in both directions.
- Stage 5, publish 0.4.0 and the doc sync.

Stage status at the doc sync (2026-12-15):

- Stage 0: run 2026-12-17 on the owner's Linux machine (GNOME on X11). The capture fails there. `getDisplayMedia` exists in WebKitGTK 2.50 (system, through a WebKitGTK window with the testbed's media settings) and 2.52 (the stand-alone dev build), it must be called from a user gesture, and it resolves with a live track after the GNOME portal dialog. No frame reaches the page: `play()` never settles and the video stays at 0 by 0. The PipeWire log names the cause: WebKit's capture accepts only BGRA in a DMA-BUF with a linear modifier, GNOME's X11 screen cast offers only BGRx in shared memory, the link fails with "no more input formats", and GNOME ends the session. Same day, GNOME on Wayland (GNOME Shell 46, Mutter's screen cast through `xdg-desktop-portal-gnome`, AMD Radeon 780M), the same probe page in a WebKitGTK window with only the `ScreenCapture` feature turned on. Mutter's node offers BGRx and BGRA, each as DMA-BUF (AMD modifiers, LINEAR among them) and in shared memory (read with `pw-dump`). With the system WebKitGTK 2.52.6 and Ubuntu 24.04's PipeWire GStreamer plugin 1.0.5 the capture fails as on X11, but the cause differs: that plugin has no `DMA_DRM` support (its library holds no such string), so it cannot turn WebKit's `DMA_DRM`/`AR24` request into a PipeWire format, although Mutter offers one. With nix's WebKitGTK 2.52.5 and 2.54.3 (the second is the `tauri` shell's) and nix's PipeWire 1.6.6 plugin the capture works: linear BGRA DMA-BUF is negotiated, `play()` settles, and the video is 2560 by 1600. Reading a frame does not work in either: `createImageBitmap(video)` and a canvas `drawImage(video)` both return a fully transparent frame, because WebKit's frame converter (`video-frame-converter-dmabuf`) cannot upload the DMA-BUF (`glupload`: "could not transform … in anything we support", then `not-negotiated`). The filmstrip sampler reads frames with `createImageBitmap`, so a share from the stand-alone app would send blank frames. The probe's first frame count read every 50 ms poll as a frame because `currentTime` is `NaN` with no data; the X11 count above has the same flaw, and its 0 by 0 and unsettled `play()` stand. Capture outside WebKit works on the same machine: the ScreenCast portal plus `pipewiresrc ! videoconvert ! jpegenc` delivered 220 frames in 8 s at 2560 by 1600, negotiated as shared-memory BGRx. Upstream: WebKit bug 332846 (the capture accepts only linear BGRA DMA-BUF, so a compositor that offers none sends no frames; fixed 2026-11-25 as 327752@main by appending system-memory caps, in no release at this writing). The readback failure has no upstream bug that we found. By the stop rule the Linux motivation fails through WebKit's own capture on GNOME, X11 and Wayland alike; the next step is native capture in the stand-alone app; the round still serves Moss peers without a WebRTC screen link. The JPEG size was measured in Chromium instead (it does not depend on WebKit): 1920 by 1080 text screens at quality 0.6 gave 46,477 (dark code editor), 58,934 (mixed web page) and 93,518 (light document) bytes at 960 px, with exponents 1.53 to 1.64 between 640 and 1280 px. `SCREEN_FILMSTRIP_PROFILE.bytesModel` is the web page in wire characters, `{ side: 960, bytes: 78_600, exponent: 1.6 }` (D1 marker).
- Stage 1: landed. The link simulation of the screen profile (`packages/signals-media/src/__tests__/filmstrip-screen-link-sim.test.ts`) measured, on a steady 1 Mbps link, 78% of the link taken, a peak delay of 1544 ms, and 1280 px from the first second at 0.5 to 3 fps. On a steady 300 kbps link it measured 39% of the link (the wanted 50% is a `test.fails` case; the passing bound is 35%), a peak delay of 1559 ms, 1280 px at 0.5 fps for the whole run, and the target never left `search`. That is a declared limit and a question for the owner: `prefer: 'size'` gives one 1280 px frame (a clip of about 58 KB) admitted about every 4 s at 300 kbps.
- Stages 2 and 3: landed.
- Stage 4: the Chromium spec landed (`18525fa`, `ui/harness/screen-share-signals.spec.ts`, in `test:harness`). Measured over two runs on one machine: the first frame painted on the viewer 1117 and 1127 ms after `screenShareOn()`, then 2.1 to 2.2 clips per second, one frame each, from a 10 fps 640 by 360 source on loopback, sent as 1280 by 720. After the fix wave's `fit` change, one run: first paint 1116 ms, 4.0 clips per second, 640 by 360 clips. The positive case runs inside the command sandbox; the negative control (WebRTC on both seats) needs loopback ICE and ran outside it, by hand. The owner-run two-seat Moss run and the Linux stand-alone seat against a Moss seat: not observed at this writing.
- Stage 5: the doc sync landed; 0.4.0 is not published.

## 9. The branch and `fix/standalone-webkit-fixes`

This round needs `webrtcSupported` and the capability filter from that branch (C4). The owner decided on 2026-12-14 that this branch stacks on that branch's tip (`ac4bad1` at the decision). This branch merges after that one. The design is written against that tip as the base.

## 10. Testing and enforcement

- Package: table tests for the profile-driven ladders, with the camera cases unchanged and the screen cases added. Tables for `prefer: 'size'`, for the chunk as the budget unit, and for `setLevelCeiling` in Auto and in Fixed. A `fit` geometry test in the worker that feeds a 1600 by 900 bitmap and asserts 800 by 450 at side 800. `chunkClip` and `assembleChunks` tables that cover out-of-order parts, a missing part, the TTL, the per-peer cap and the limits. The fixture case. `teeSendTimings`. A screen-profile run of the target-link simulation with the chunked send, so that the per-target window is checked against parts.
- Presence: a `computeScreenSignalsTargets` table, and wiring tests for each of these. The derived set from real slot writes and capability payloads. The reconciler's start and stop on intent and targets. The priority rule applied and restored. `ensureOutgoingScreenShare`'s new guard, with a WebKit sharer toward a capable viewer as the negative control. `canShareScreen` on a host with `acquireScreen` and no WebRTC. The presence input. The stop payload on `screenShareOff`.
- Viewer: the module's element choice by slot state, the canvas lookup in the annotations overlay, and teardown symmetry for the new element's subscription.
- Browser: Stage 4's spec in `test:harness`.
- Pins to extend: both `no-ambient-clock.test.ts` lists (the new policy files), `wire-contract.json` and the compat corpus for the capability. `intent-write-sites.test.ts` is unchanged, because there is no new `_applyIntent` site.

## 11. Decisions for the owner

- Base branch: decided 2026-12-14, stack on `fix/standalone-webkit-fixes` (section 9). No open decision remains.

## 12. The builder's calls

- The exact shape of the frame message to the worker, and how the worker reports `w` and `h`.
- The `<peer-screen-filmstrip>` element's internals, within D8.
- The `stx` and `srx` record format, within the diagnostic budget test.
- The screen profile's `bytesModel` numbers, from Stage 0's measurement. (Not done: Stage 0 was not run; see the D1 marker.)

## 13. Declared behavior changes

- A screen share reaches peers that have no WebRTC screen link, over signals, at a low frame rate.
- While a screen share goes over signals, the sharer's camera filmstrip runs at its lowest level.
- The conversation payload declares one more capability.
- The screen-share button renders on a host with `acquireScreen` and no WebRTC.
- A peer's screen frames count as media flowing for presence.
- `@lightningrodlabs/signals-media` 0.4.0 renames `FilmstripHost.acquireCamera` to `acquireVideo`. The clip payload gains optional `part` and `parts`. `FilmstripCarrier` gains a profile argument and `setLevelCeiling`.
- Added at landing (D5 marker): a seat with the WebRTC kill switch on no longer offers a WebRTC screen link.
- Added at landing (D4 marker): every received clip, chunked or whole, must have `w` and `h` integers in 1 to `FILMSTRIP_MAX_EDGE`.
- Added by the final review: a sharer with the WebRTC kill switch on used to reach 0.17.x viewers over WebRTC. Such viewers do not declare `screen-filmstrip-v1`, so they now get nothing from that sharer and show "establishing connection..." until the share ends.
- Added by the final review: the screen carrier sets `contentHint = 'detail'` on the share track it borrows (`FilmstripCarrier.startCapture`), which is also the track the WebRTC screen sender sends. Not measured; Chromium already treats a screencast track as detail.
- Added by the fix wave (D9 marker): while a screen goes over signals in the room, the stats record interval counts each peer as two, so in a room of three or more peers the records come less often (half as often up to four peers).

## 14. Definition of done

Stages 1 to 4 landed and reviewed per task (working agreement 9). The Playwright spec is green in Chromium. A Linux stand-alone seat showed a Moss seat's screen, and the reverse. 0.4.0 is published and checked against the registry the way 0.3.0 was. This document marks each item landed or not. The CLAUDE.md facts bullet is written in the doc sync.

At the doc sync (2026-12-15) the round is NOT done by this definition: the owner-run Stage 4 runs are not observed, and 0.4.0 is not published.
