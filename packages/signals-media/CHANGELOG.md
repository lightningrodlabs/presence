# Changelog

All notable changes to `@lightningrodlabs/signals-media`.

## Unreleased

### Fixed

- On WebKitGTK, filmstrip capture no longer fails on a working camera.
  `FilmstripSampler` put the camera track in a muted `<video>` outside the
  page. WebKitGTK 2.52 suspends a muted video that is not in the viewport.
  Then `play()` never settled, and capture stopped after
  `FILMSTRIP_PLAY_TIMEOUT_MS`. Before `play()`, the sampler now puts its
  element in the page as one transparent fixed pixel with no pointer
  events. When the sampler stops, it removes the element. The Presence stand-alone
  app showed the defect on 2026-12-11. Why the testbed page did not get the
  suspension is not known.

## 0.2.2 — 2026-12-02

Found by the Presence adoption round (2026-12-02), in which Presence deleted
its own copies of this code and became a host of the package. No API change
and no wire change.

### Fixed

- The voice mute gate reads the track the capture graph pulls from, not the
  track `acquireMic` returned. A host that swaps its output and reports it
  through `onTrackChanged` (a device change, or a mix that is built or torn
  down) kept being judged by the old track's `enabled` flag: muting the
  microphone during a mix silenced the mix too. This was the "voice mute
  gate reads the acquire-time track" limitation listed under 0.2.0.
- A track swap reported while `startCapture` was still building the capture
  graph is applied once the graph exists. Before, the swap found no node to
  rebind and the graph stayed on the acquire-time track.

- A track that has ended is not encoded. The capture graph keeps delivering
  blocks of silence after its track ends (29 blocks in 600 ms after
  `track.stop()` in Chromium), so the carrier sent silent voice from a dead
  microphone until capture was stopped.
- `startCapture` resolves `false` and releases the microphone when the rebind
  to a swapped track throws. Before, it rejected with the handle held.

### Added

- `src/__tests__/no-ambient-clock.test.ts` pins that the pure policy files
  read no clock and arm no timer. Presence held this pin until it deleted its
  copies.

## 0.2.1 — 2026-12-02

Fixes found by running the 0.2.0 testbed on Linux WebKitGTK, and a split of
the README. 0.2.0 was published on 2026-12-02 from the commit before these
changes, so they are a new version.

### Breaking

- `SamplerTimers`, the type of the optional `timers` argument of the exported
  `FilmstripSampler.start`, `setPeriod` and `stop`, gains `setTimeout` and
  `clearTimeout`. A caller that passes `{ setInterval, clearInterval }` no
  longer compiles.

The package is pre-1.0 and no known caller passes its own `timers`, so this
ships in a patch release.

### Fixed

- `FilmstripCarrier.startCapture` no longer hangs when the camera opens and
  never delivers a frame. `FilmstripSampler.start` waits
  `FILMSTRIP_PLAY_TIMEOUT_MS` (5 s, new export) for its `<video>` to start
  playing, then releases the element and resolves `false`, and `startCapture`
  releases the camera and resolves `false`. WebKitGTK 2.52 leaves `play()`
  pending for ever with some V4L2 cameras (`testbed/README.md`, "Cameras
  WebKitGTK cannot read"). The same code was in 0.1.0.
- A `stopCapture()` or a second `startCapture()` during that wait is handled.
  A stopped start resolves `false` and releases nothing a later start
  acquired, and a second `startCapture()` resolves with the first one's
  result. Before, the stopped start's failure arm released the later capture's
  camera and worker, and a `play()` that resolved after a stop armed the
  sampler on a capture already torn down.

### Documentation

- `README.md` is now a summary. Its integration sections (Carrier switching
  to Opus backends, and Testbed) moved unchanged to the new `GUIDE.md`, which
  ships in the package. The capture-path paragraph and the WebKitGTK embedder
  requirements moved to the guide's new "Platform requirements" section. Links of the form
  `README.md#carrier-switching` become `GUIDE.md#carrier-switching`.
- `skills/signals-media/SKILL.md` ships in the package: an agent skill for
  embedding it.

### Known issues

- WebKitGTK 2.52 cannot read some V4L2 cameras (a Logitech C920, and
  v4l2loopback devices such as the OBS virtual camera). The camera opens and
  no frame arrives. This is WebKit bug 319781
  (https://bugs.webkit.org/show_bug.cgi?id=319781), open as of 2026-12-02.
  With the fix above such a camera makes `startCapture` resolve `false` after
  5 s. Voice is not affected. Details in `testbed/README.md`, "Cameras
  WebKitGTK cannot read".

### Platform status

Chromium Playwright gate green 2026-12-02: 7 tests, steady-state room video 6
fps in both directions. It runs in CI on every push and pull request since
that day. Linux WebKitGTK 2.52.5 (GStreamer 1.26.11) green 2026-12-02 on a
laptop with a built-in camera: the default selftest, the inline selftest and
the two-instance room (98 frames painted in 20 s each way, 5.83 fps over the
last 6 s, voice loss 0%). The selftest's video bars changed that day: the
0.1.0 whole-run count failed on a real camera (27 frames in 8 s, 30 needed)
during the acknowledgement window's ramp. Android: still pending a device.
macOS, iOS and Windows: unchanged from 0.1.0. Details in `testbed/README.md`.

## 0.2.0 — 2026-11-30

Published 2026-12-02 from `0fa61f7` (registry shasum
`19d7141deb7e54b7afad1829b5664d693285b47b`). Ports the signals
fixes Presence made in November 2026 (Presence 0.17.2, `dfb7458`). Pre-1.0, so
this minor release carries breaking changes; each is listed under "Breaking".

### Provenance

The changed and new files are copied from Presence at `dfb7458`. Each file
header says which Presence file it came from and what differs. Presence keeps
its own copy until its adoption round; the two copies are a declared parallel
path. The capture path is not ported: voice still captures through the
AudioWorklet and video through the detached `<video>` sampler. Presence's
`MediaStreamTrackProcessor` changes, its `encodingTrack` mute gate and its
`filmstrip-sampling-policy.ts` were left out (see "Known issues").

### Breaking

- `MediaKind` gains `'voice-ack'` and `'filmstrip-feedback'`. A host that
  switches on `kind` must route both to the sender's carrier (see "Added").
  The 0.1.0 `examples/minimal-host.ts` routed with `else filmstrip.receiveFrame`
  as its last branch. A host copied from it sends the new kinds to
  `receiveFrame`, which drops them as invalid clip geometry with a warning once
  per peer. Replace the catch-all with one branch per kind.
- `FilmstripCarrier` loses `setFps`, `getFps`, `setCaptureSide` and
  `getCaptureSide`. Use `setRateMode` and `getRateMode`; `getSendingRate`
  reports the fps and size in use. `FILMSTRIP_RX_LOG_INTERVAL_MS` is removed
  with the `FilmstripRx` log line it paced.
- `FILMSTRIP_FPS_OPTIONS` is now `[1, 2, 3, 4, 5, 6, 8, 10, 12, 15]` (7 is
  gone, 8 to 15 are new). `FILMSTRIP_CAPTURE_SIZES` is now
  `[48, 64, 96, 128, 160, 192, 256, 320, 384]`. The `FilmstripFps` and
  `FilmstripCaptureSize` types follow.
- `QueuedFrame.height` is a new required field. A frame built by hand without
  it no longer compiles. `QueuedFrame.image?`, `FilmstripPlaybackSinks.decode?`
  and the `DecodedImage` type are new and optional.
- `VoiceCarrier.bind` and `FilmstripCarrier.bind` on a bound carrier now call
  `unbind()` first. Before, the second host replaced the first and left its
  timers armed.
- `FilmstripCarrier.receiveFrame` ignores clips while the carrier is unbound.
- `SignalsMediaCadence` has a new reason, `'peers-silent'`, with mode
  `'voice-only'`.
- The filmstrip receive path no longer writes the per-peer `console.log` line
  or the `FilmstripRx` line, and the capture path no longer writes the
  `[filmstrip tx]` stats line. `host.log` now carries `VoiceStaleSkipped`,
  `VoiceSendWindow` (hold start and end) and `FilmstripRateChange` lines.

### Interop with 0.1.0 and with Presence 0.17.1 and earlier

- A 0.2.0 sender emits no `red` block. A 0.1.0 receiver has no reorder window,
  so it drops every frame that arrives after a later one. On Holochain direct
  signals that was about 15% of frames in the 2026-11-24 field logs. A 0.2.0
  receiver still reads `red`.
- A 0.2.0 listener sends `'voice-ack'` and `'filmstrip-feedback'` to the
  sender. A 0.1.0 listener sends none. A 0.1.0 sender's host either drops them
  (the 0.1.0 Holochain example) or, with the 0.1.0 `minimal-host` routing,
  passes them to `filmstrip.receiveFrame`, which warns once per peer. Toward
  such a peer, a 0.2.0 sender has no window and no rate feedback: voice is sent
  without a send window (the sender waits for a first ack that never comes and
  keeps sending), and video never rises above its start of 6 fps at 192 px.
  The video side also stalls every target: while a target that sends no
  feedback is inside `FILMSTRIP_ACK_GRACE_MS` (10 s), its unacknowledged bytes
  fill the initial window and `decideClipAdmission` holds each clip for all
  targets. This happens at each capture start and each time such a target
  joins, because a target that left loses its ledger and a returning one gets a
  new grace period.
- A 0.2.0 receiver refuses a clip numbered at or below a stop for
  `FILMSTRIP_STOP_REORDER_MS` (2 s) after the stop. A 0.1.0 sender restarts
  its clip numbers at a capture start, so the first 2 s of its video after the
  camera comes back on are not shown.
- A 0.1.0 clock has only `now()`. `timersOf` gives it the platform timers, so
  every 0.2.0 timer still fires.

### Added

- `voice-reorder.ts`: `VOICE_REORDER_HOLD_MS` (120), `holdFrames`,
  `drainReorder`. A frame ahead of a gap waits up to the hold for the gap to
  fill. A gap is declared only when the oldest waiting frame has waited the
  full hold.
- `voice-send-window.ts`: the voice send window. The sender tracks unacked
  packets per target and holds or probes when a target reports its audio late
  or goes silent (`decideVoiceSend`, `recordVoiceSent`, `recordVoiceAck`,
  `VoiceSendLedger`, the receiver-side floor and transit helpers, and their
  constants). `VoiceCarrier.receiveAck(peer, payload)` takes the acks the host
  routes on kind `'voice-ack'`.
- `voice-quality.ts`: gap counting, receive counters, `silenceInsertedMs`,
  `latenessPercentiles`.
- `filmstrip-rate-policy.ts`: `decideFilmstripRate` and its constants. Auto is
  the default send rate (start 6 fps at 192 px, maximums 15 fps and 384 px).
  `FilmstripCarrier.setRateMode` / `getRateMode` choose Auto or Fixed.
- `filmstrip-feedback-policy.ts`: receivers report once a second to the sender
  of a clip, on kind `'filmstrip-feedback'`. `FilmstripCarrier.receiveFeedback`
  takes those reports.
- `filmstrip-ack-window.ts`: the sender holds a clip back while a target has
  more unacknowledged bytes than its window.
- `send-timing.ts`: `SendTimings`, one home for send timings.
  `MediaHost.sendTimings?()` lets both carriers share one; without it each
  keeps its own.
- `timers.ts`: `timersOf`. `MediaClock` gains optional `setTimeout` and
  `clearTimeout`.
- `MediaHost.heardFromAgoMs?(peer)`: time since anything arrived from a peer.
  `decideSignalsMediaCadence` takes `quietestMs` and `prevReason` and sheds
  video once nothing was heard from any target for `SIGNALS_SILENCE_VIDEO_MS`
  (2.5 s).
- Frames discarded at a mute or a cadence pause give their sequence numbers
  back, so the receiver sees no gap that cannot fill.
- A filmstrip clip that arrives after a newer one is not shown, but it is
  counted (`getLateClips`) and acknowledged.
- `FilmstripPlayback` can decode on arrival (`decode` sink). A clip whose
  decode rejects is skipped.
- Read-only counters for a stats log. Voice: `getReceiveQuality`,
  `getReceiveCounters`, `takeReceivePeaks`, `getSendCounters`,
  `takeSendPeakQueueMs`, `getFramesPaused`, `getSendQuality`, `getSendStats`,
  `takeSendSpread`. Filmstrip: `getSendingRate`, `getSendKbps`,
  `getSendLogState`, `getAckState`, `getLateClips`.
- The Holochain example (`examples/holochain-host.ts`,
  `examples/holochain-zome.rs`, GUIDE.md "Wiring the channel") rides Holochain
  0.7.1 direct signals: `AppWebsocket.sendDirectSignal` with a msgpack
  `{ msg_type, payload }` body, received as `SignalType.AppDirect` with the
  conductor-stamped `from_agent`. The zome half is one
  `CapGrant::new_direct_signal_grant` in `init`. Library code is unchanged.
  The examples and the testbed route the two new kinds.
- Wire fixture cases `voiceAckV1` and `filmstripFeedbackV1`.

### Fixed

- The filmstrip worker counted every sent clip as 0 bytes: it read
  `byteLength` after the buffer was transferred. It now reads it before.
### Changed from Presence

These are the differences from Presence `dfb7458` that go beyond the host
seam and the capture path. The adoption round carries each back to Presence.

- `recordVoiceAck` (`voice-send-window.ts`): an ack whose seq is below the last
  acknowledged one carries no report. Presence applies the report, which can
  end a hold or restart the path-shift watch on a reordered ack.
- `filmstrip-ack-window.ts`: `isOlderReport` drops a report older than the
  newest in-range report, and `recordReport` clamps a report's seq to the
  highest seq sent, so nothing never sent is acknowledged. Cost of the clamp: a
  receiver that still holds a previous session's high-water mark sends
  out-of-range reports until its receive window resets (a stop, or 5 s without
  a clip). During that time the window bounds only the bytes sent between two
  reports, and the reorder guard is off for that target. Two reports with the
  same seq that arrive out of order cannot be ordered.
- Clip geometry is validated on receive (carried over from 0.1.0).

### Known issues

- The voice mute gate reads the track from the `acquireMic` handle. After a
  host device change (`onTrackChanged`) the check can read a stale track.
  Presence fixed this with `encodingTrack`; that change touches its capture
  path and was not ported.
- Without a host `sendTimings`, a carrier sees only its own sends. Then the
  filmstrip rate policy has no voice send samples, so the voice-slow step-down
  and the 60 ms voice clip budget never apply. Give both carriers one shared
  `SendTimings` through `MediaHost.sendTimings`.
- The `decode` sink: completion order is not preserved (as in Presence).
- Presence's `filmstrip-sampling-policy.ts` is not ported. The package sampler
  is timer-driven, and the arrival-scheduling defect that policy fixes cannot
  occur there.
- Toward a target that sends no `'filmstrip-feedback'` (a 0.1.0 listener, or a
  0.2.0 host whose routing still sends the new kinds to `receiveFrame`), the
  filmstrip rate never rises above its start. Every target is affected, not only
  that one: for `FILMSTRIP_ACK_GRACE_MS` after each capture start, and after
  each time such a target joins the target set, clips are held to the initial
  window of `FILMSTRIP_INITIAL_WINDOW_BYTES` for all targets, so video to the
  others freezes until the grace ends.
- Without `MediaHost.heardFromAgoMs`, the voice send window treats the age of
  the oldest unacknowledged packet as the silence. The `acks-delayed` arm is
  then unreachable past 1 s, and any ack delay over 5 s cuts voice to probes
  even when the forward path is fine. A target that leaves and returns keeps
  its send ledger and comes back probe-only until an ack lands.
- `decode`: the package never closes an `ImageBitmap` it gets from `decode`. It
  drops its references on `clear()`, on queue trimming, after a frame is drawn
  and for a decode that finishes after `clear()`, and leaves them to garbage
  collection. A host that needs prompt release returns an `HTMLImageElement`
  or manages its bitmaps itself.
- No AEC beyond `getUserMedia`'s, no PLC, no FEC (the sender no longer emits
  redundant frames), no per-peer subscription.
- Senders that omit `ep` (pre-2026-08-26 builds) keep the pre-epoch restart
  deafness on a capture restart.
- The capture path still writes `console.log('[filmstrip tx] track settings')`
  and failure paths use `console.error` and `console.warn`.
- In a source checkout `createInlineFilmstripWorker()` and
  `voiceWorkletModuleUrl()` produce empty sources. `npm run build` writes the
  generated strings into `dist/`.

### Wire compatibility

The two new payloads, `voiceAckV1` and `filmstripFeedbackV1`, are recorded in
`src/__tests__/fixtures/wire.json` from Presence `dfb7458`. The sender emits no
`red`; the fixture still records it because receivers parse it. As in 0.1.0, no
suite runs a package peer against a Presence peer, so interop with Presence is
an inference from the fixture, the sender assertions in `wire-fixture.test.ts`
and the root drift alarm.

### Platform status

Chromium Playwright gate green 2026-11-30: 7 tests. Voice restart cost
53–79 ms across five runs (0.1.0: 54–75 ms). Steady-state video in the room
test measured 5.98 fps in both directions after the ack window's ramp.
WebKitGTK: the build succeeded, but on 2026-11-30 the selftest hung at camera
acquisition and the room was not run. That machine's camera is a Logitech C920,
which WebKitGTK 2.52 cannot read (an earlier text here said the machine had no
camera, which was wrong). WebKitGTK was not green for 0.2.0 as published; see
0.2.1. Android: still
pending a device. macOS, iOS and Windows: unchanged from 0.1.0. Details in
`testbed/README.md`.

## 0.1.0 — 2026-09-10

Initial release. Opus voice and low-fps JPEG filmstrip video between peers over
a host-supplied message channel, with no WebRTC.

### Provenance

Copied from Presence (`lightningrodlabs/presence`) at `ab90584` — the shipping
`ui/src/room/modules/voice.ts` and `video-filmstrip.ts` controllers, the pure
helpers beside them (`voice-playout`, `voice-admission`, `av-sync`,
`signals-cadence-policy`), and the receive-side pacing lifted out of the
`peer-filmstrip` Lit element. Presence keeps its own copy until its adoption
round; the two copies are a declared parallel path with a named sunset, not an
accident.

### Added

- `VoiceCarrier` and `FilmstripCarrier` over injected `VoiceHost` /
  `FilmstripHost` bindings (`bind`/`unbind`, `startCapture`/`stopCapture`,
  `receiveFrame`). The host owns the channel, the devices, the clock, the log
  sink, the target set and the cadence verdict; the library owns encode,
  decode, pacing and admission.
- `FilmstripPlayback` — framework-free receive-side pacing (queue, burst
  pacing, buffer cap, first-clip start, underrun resume, depth reporting).
- Pure decision helpers, exported: `decidePlayout`, `decideVoiceAdmission` /
  `nextVoiceEpoch`, `estimatePlayoutSenderTimeMs` / `framePaceMs`,
  `packVoiceFrames` / `unpackVoicePayload`, `decideSignalsMediaCadence`,
  `bytesToBase64` / `base64ToBytes`.
- An Opus codec seam with two backends: `webCodecsOpus()` (default where
  `AudioEncoder`/`AudioDecoder` exist) and `wasmOpus()` behind the
  `./opus-wasm` subpath, wrapping `libopus-wasm` as an **optional**
  dependency so hosts that never target pre-Safari-26 WebKit pay nothing.
  `createEncoder`/`createDecoder` are synchronous on both; the WASM backend
  returns bounded queueing facades (`WASM_PENDING_MAX`) that drain in order
  once the module resolves. The two backends interoperate on the wire.
- Worker and worklet shipped as `dist/filmstrip-worker.js` and
  `dist/voice-capture-worklet.js`, resolved by `new URL(…, import.meta.url)`,
  with Blob-URL fallbacks (`createInlineFilmstripWorker`,
  `voiceWorkletModuleUrl`) for bundlers that neither emit nor inline them.
- Docs: `API.md` (one section per exported symbol, kept honest by
  `src/__tests__/api-doc.test.ts`), `AGENTS.md` (invariants, gates, platform
  plumbing, what not to do) and `examples/` (a minimal generic-transport host
  and a full Holochain one, both typechecked by `tsconfig.examples.json`, with
  the coordinator-zome half beside them).
- A Tauri 2 testbed (`testbed/`, excluded from the npm tarball) with a
  WebSocket relay, a self-asserting `selftest` mode and an N-instance `room`
  mode; the same page is the package's Playwright Chromium gate.

### Changed from Presence

- **Capture path replaced, declared.** Presence captures through
  `MediaStreamTrackProcessor`, which WebKit does not implement for audio. This
  package captures audio through an `AudioWorkletProcessor` (20 ms, 960-sample,
  48 kHz blocks) and video through a detached `<video>` element sampled with
  `createImageBitmap`. Both paths were exercised on WebKitGTK and Chromium.
  Consequence: AudioWorklet capture adds up to one 128-frame block (~2.7 ms) of
  latency over the `MediaStreamTrackProcessor` path, and the capture
  `AudioContext` must run at 48 kHz.
- Presence's store coupling, room-module registration, `@mdi/js` icons and
  `@holochain-open-dev/stores` dependencies are gone; the store members the
  controllers reached into are the `MediaHost` seam.
- **Clip geometry is validated on receive — a declared divergence from
  Presence's `video-filmstrip.ts` receive path** (design spec decision 8,
  ruling R20). `FilmstripCarrier.receiveFrame` drops a clip whose frame count
  `n` is not an integer in `1..MAX_CLIP_FRAMES` (exported; 64) or whose
  playback period `p` is not finite and positive, before any per-peer state is
  touched, and warns once per peer. Presence passed both straight through to
  its playback loop, where a hostile or corrupt sender could bound a loop or
  pace a timer chain with them; a library taking remote input from arbitrary
  hosts cannot. Honest senders are unaffected — this package sends `n: 1`, and
  the legacy batching senders the receive path still accepts stayed far below
  64. The adoption round carries this divergence into Presence.
- **Host callbacks that throw are contained, not propagated.** A rejecting
  `acquireMic`/`acquireCamera` (a denied permission prompt reaching the carrier
  as a rejection rather than a resolved `null`) now resolves `startCapture()`
  to `false` and logs, matching the documented boolean contract instead of
  rejecting out of it. A `VoiceHost.codec()` that throws on probe reads as "no
  codec": `openPeer` drops the frame and logs once per peer, `startCapture()`
  returns `false`. `codec()` is also now asked once per bind rather than once
  per peer (the resolved backend is cached until `unbind`).

### Wire compatibility

Intended to be byte-identical to **Presence 0.15.6**. What is tested:
`src/__tests__/fixtures/wire.json` records the four payload shapes (voice
per-frame with RED, voice `{ v: 2, frames }` batch, filmstrip clip, filmstrip
stop), derived by reading Presence's construction sites at `ab90584`, and
`wire-fixture.test.ts` drives this package's carriers through a fake host and
asserts the emitted payloads carry exactly those keys in that order, plus
`packVoiceFrames` byte-equality and `unpackVoicePayload` round-trips. No suite
runs a package peer against a Presence peer, so package↔Presence interop is an
inference from those checks, not a tested property. Chromium↔WebKitGTK interop
is likewise inferred; what the testbed did exercise for real is the cross-backend
Opus pair (WASM sender → WebCodecs receiver and the reverse) under Chromium.

### Known limitations

- No AEC beyond `getUserMedia`'s, no PLC, no FEC beyond the 2-frame RED
  redundancy, no per-peer subscription — a send is a broadcast to the target
  set.
- Senders that omit `ep` (pre-2026-08-26 builds) keep the pre-epoch restart
  deafness on a capture restart.
- The filmstrip receive path writes a per-peer `console.log` line about once a
  second, and the capture path logs track settings and a periodic tx stats
  line. Console-only, carried over verbatim; routing them through `host.log` or
  a debug flag is a later decision.
- In a source checkout `createInlineFilmstripWorker()` and
  `voiceWorkletModuleUrl()` produce empty sources — the generated strings are
  written into `dist/` by `npm run build`.

### Platform status at release

Linux WebKitGTK 2.52.5 (GStreamer 1.26.11, Tauri 2.11.5 / wry 0.55.1) and the
Chromium Playwright gate both green 2026-09-10. Android: debug APK built and its
permissions verified 2026-09-10, on-device run pending a device. macOS, iOS and
Windows: configured with their permission plumbing and a run procedure, runs
pending hardware. Details in `testbed/README.md`.
