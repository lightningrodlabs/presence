# Changelog

All notable changes to `@lightningrodlabs/signals-media`.

## 0.4.0 (prepared 2026-12-15, not published)

Screen share over the message channel: a second `FilmstripCarrier` with a
screen profile. Design: Presence
`docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`.
The camera profile keeps the 0.3.0 behavior and wire. Not field-tested at this
writing.

### Changed

- Breaking: `FilmstripHost.acquireCamera` is renamed `acquireVideo`. The member
  hands the carrier a video track, and a host may now return a screen share
  track through it. Rename the member in your host. Same signature and
  behavior. The carrier's error log reads `filmstrip: acquireVideo failed`.
- `FilmstripRateMode` is typed on `number`: `{ mode: 'auto'; maxFps: number;
  maxSide: number }` and `{ mode: 'fixed'; fps: number; side: number }`, so a
  profile's own ladders fit (the screen's 0.5 fps, its 1280 px side). The
  camera's `FilmstripFps`/`FilmstripCaptureSize` literals are still assignable.
- `VoiceHost.codec` can return null, which means that the backend is not ready
  yet. The carrier already treated a null answer that way. It falls back to
  WebCodecs, does not cache the answer, and asks again at the next received
  frame and capture start. The type now says so, so a host can load
  `wasmOpus()` lazily with no cast.
- `typesVersions` maps the `opus-wasm` subpath to its types, so a TypeScript
  consumer on `moduleResolution: node` can import it.

### Fixed

- A chunked clip counts as one clip in the send timings. `SendSample` gains an
  optional `part` (`{ clipBytes, last }`), which `SendTimings.timeSend` takes as
  a fifth argument, and `updateEstimate` reads the clip size from a clip's last
  part. Before, every part counted as a clip, so the measured clip size was
  about one part. The targets' maximum rate then held a 1280 px screen share
  at about one frame per second (seen in a Moss run on 2026-12-17).
- On WebKitGTK, filmstrip capture no longer fails on a working camera.
  `FilmstripSampler` put the camera track in a muted `<video>` outside the
  page. WebKitGTK 2.52 suspends a muted video that is not in the viewport.
  Then `play()` never settled, and capture stopped after
  `FILMSTRIP_PLAY_TIMEOUT_MS`. Before `play()`, the sampler now puts its
  element in the page as one transparent fixed pixel with no pointer
  events. When the sampler stops, it removes the element. The Presence stand-alone
  app showed the defect on 2026-12-11. Why the testbed page did not get the
  suspension is not known.
- A chunked frame whose parts take longer than the receive inactivity TTL
  (5 s) to cross now completes and is shown. Before, the TTL fired mid-frame
  and its reset threw the half-assembled frame away, and a frame whose parts
  took over `FILMSTRIP_STALE_DISPLAY_MS` (2 s) was judged stale against its
  own first part: on a link where one frame takes that long, no frame was
  shown after the first. Now each part the assembly takes re-arms the TTL,
  the held-frame reset keeps the assembly (its own TTL and cap bound it), and
  an assembled frame is judged stale by when its first part arrived. Pinned
  in `__tests__/filmstrip-chunk-carrier.test.ts`.

### Added

- Voice shape logging. `opusPacketDurationMs` reads a packet's audio length
  from its TOC byte. `takeReceivePeaks` returns `pktMs` (the lengths of the
  packets that arrived) and `decoded` (the decoded blocks as
  `frames@rate x channels`), and `takeSendSpread` returns `pktMs` (the lengths
  our encoder made). The decoder's `onPcm` gains an optional third argument,
  `DecodedShape`, which the WebCodecs backend fills from the `AudioData`. The
  carrier logs `VoiceCaptureStart codec= ctxRate= trackRate=` at each capture
  start and `VoicePlayoutOpen [peer] codec= ctxRate=` when a sender's voice
  first arrives. Log only: no wire change and no playout change. Added to find
  why a receiver's playout buffer stayed full while packets arrived on time
  (2026-12-19 call).

- `voiceCaptureWorkletUrl()`: the URL of the worklet module `VoiceCapture`
  needs, for a host that runs a `VoiceCapture` of its own. Presence uses it to
  read the microphone for transcription where the browser has no
  `MediaStreamTrackProcessor` (WebKit). `VoiceCarrier` loads the same URL as
  before.
- `VoiceCarrier.setPeerMuted(peer, muted)` and `isPeerMuted(peer)`: stop
  playing one peer's voice on this device. Receive, counters,
  acknowledgements and `peerAudioLevels` are unchanged. Cleared by `unbind()`.
  No wire change.
- `FilmstripProfile` (`filmstrip-profile.ts`): geometry, size and frame-rate
  ladders, start level, maximums, bytes model, JPEG quality, `contentHint`,
  `chunkBytes` and which of size or frame rate gives way first.
  `CAMERA_FILMSTRIP_PROFILE` holds the 0.3.0 values; `SCREEN_FILMSTRIP_PROFILE`
  is 480 to 1280 px at 0.5 to 5 fps, starting at 800 px and 1 fps.
  The screen profile's bytes model is an estimate (40 000 bytes at 960 px),
  not a measurement; a measured value would change no test.
  Both are frozen (`Readonly<FilmstripProfile>`, with their arrays and
  objects), so a caller cannot change the constants every carrier reads.
  `new FilmstripCarrier(profile?)` takes one (default the camera). The rate
  policy and `targetLinkParamsFor(profile)` read it. Pinned in
  `__tests__/filmstrip-profile.test.ts` and
  `__tests__/filmstrip-profile-carrier.test.ts`.
- `fit` geometry: the worker keeps the frame's aspect and puts its longer edge
  at the capture side (`fitDimensions`), and the clip's `w`/`h` report the real
  size. `square` is the camera's centre crop, as before. Pinned in
  `__tests__/filmstrip-worker-geometry.test.ts`.
  `fit` never scales a source up: a source smaller than the side keeps its
  own size (a 640 by 360 source had gone out as 1280 by 720 in the Presence
  harness), and when it scales down the long edge is exactly the side, not
  the product's floor (which gave 798 for 800). The rate policy learns the
  real clip sizes (`updateEstimate`), so it needs no change for a source
  smaller than the level's side.
- Chunked clips (`filmstrip-chunking.ts`): a profile with `chunkBytes` sends a
  clip larger than one part as parts of at most that many base64 characters
  (`SCREEN_CHUNK_BYTES`, 8192), one in flight, so voice can go out between two
  parts. Wire: each part carries `part` (0-based) and `parts` (count), repeats
  the header and holds its slice of `data`; a payload with neither is a whole
  clip, the 0.3.0 wire. The receiver assembles the parts
  (`FILMSTRIP_MAX_PARTS`, `FILMSTRIP_ASSEMBLY_TTL_MS`,
  `FILMSTRIP_ASSEMBLY_MAX_CLIPS` bound what it holds) and acknowledges a seq
  only when its last part arrives. The transmit-time budgets measure one part
  (`budgetUnitBytes`). Pinned in `__tests__/filmstrip-chunking.test.ts`,
  `__tests__/filmstrip-chunk-carrier.test.ts` and the `filmstripChunk` case of
  `__tests__/fixtures/wire.json`.
- While a chunked clip's parts are still going out, the carrier encodes no
  new sample, and a sample that meets them is skipped, not dropped: a drop
  counts as congestion, and at 1 fps a frame of several parts fills most of
  the period. `getSendLogState()` gains a `skipped` count beside `dropped`.
  A camera profile never skips. Pinned in
  `__tests__/filmstrip-chunk-carrier.test.ts`.
- The wire payload types `FilmstripClipPayload` and `FilmstripStopPayload` are
  exported from the package root.
- `FilmstripCarrier.setLevelCeiling(level | null)` and `getLevelCeiling()`: a
  host cap on the level, whatever the rate mode; `getRateMode()` still reads
  the user's mode, and `unbind()` clears it. Pinned in
  `__tests__/filmstrip-level-ceiling.test.ts`.
- `teeSendTimings(...records)` (`send-timing.ts`): one writer (the voice
  carrier) times its sends into several `SendTimings`, and each filmstrip
  carrier drains its own, so a camera and a screen carrier on one upload both
  see voice sends. Pinned in `__tests__/send-timing-tee.test.ts`.
- Declared receive change: every clip, chunked or whole, must have `w` and `h`
  integers in 1 to `FILMSTRIP_MAX_EDGE` (2048) (`validEdges`), or it is dropped
  with one warning per peer. An honest camera clip is never over 384.
- A link simulation of the screen profile
  (`__tests__/filmstrip-screen-link-sim.test.ts`; `__tests__/link-sim.ts`
  takes a `profile`). Its measured results are recorded in the Presence
  design spec (section 8, Stage 1).

### Interop

A 0.3.0 receiver knows no `part`/`parts`, and reads a chunked part as a whole
clip. Read against the `signals-media-v0.3.0` tag: every part repeats the
clip's `n` and `p`, so its geometry test passes; the first part of a seq to
arrive is painted as a broken image (it holds only a slice of the JPEG), and
the other parts of that seq are dropped as not newer. A camera carrier never sends parts, so camera video between
0.3.0 and 0.4.0 is unchanged. Presence keeps parts off such a peer with a
capability gate: a screen target must declare the screen-filmstrip capability
(spec D5).

## 0.3.0 — prepared 2026-12-03, not published

Filmstrip rate control per target.
Design: Presence `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`.
No wire change. Not field-tested at this writing.

Why: in a 2026-12-03 field call one slow seat set the video rate for the whole
room, and the sender's rate moved up and down in a sawtooth because it forgot
each failed step up. A clip also waited until every target had room for it.

The first cut of this version (2026-12-03 to 2026-12-07, never published) held
a ceiling per target in a state machine with phases `search`, `hold` and
`episode`. Its review found states it did not leave: after a drop by 8 the rate
stayed above the link, and the video was over 1 s behind for 473 of 481 s. The
policy below replaced it on 2026-12-07. It has two phases and no state that a
wrong reading can hold for long.

### Changed

- Each target has its own allowed rate (`decideTargetLink`,
  `filmstrip-target-link.ts`). A target starts in phase `search` and doubles its
  rate on each clean report. Two congested reports in a row cut the rate to
  0.85 times the mean rate received in them, and the phase is `track` from
  then on. One congested report alone, or a report with a delay rise and no
  shortfall, lowers the rate by 3%. In `track` a clean report raises the rate
  by 8%, or by 1.5% while the rate is between 0.9 and 1.2 times the rate the
  target received in its last congested report (`ceilingBps`).
- In `track` a delay rise with no shortfall does not lower the rate under 0.9
  times `ceilingBps`. A larger clip takes longer to cross, the receiver reads
  that as a delay rise, and without the floor the rate of a healthy 540 kbps
  target fell to 165 kbps in 50 s.
- A target that reported before and then leaves a clip unacknowledged for the
  stale bound is silent (`tickTargets`). Every silence gives up the
  unacknowledged clips, and the target then has one clip in flight until a
  report acknowledges a clip we hold. The first silence after a report does not change the rate.
  A second one with no report between halves it. A report for a clip
  already given up, from a target with one clip in flight, changes nothing
  (`applyReport`).
- Each clip is sent once, to the targets that admit it
  (`decideTargetAdmission`, `filmstrip-ack-window.ts`). A target admits a clip
  when its window of unacknowledged bytes has room and its byte allowance
  covers the clip. A slow target gets fewer clips and no longer holds back the
  others. A clip that no target admits uses no `seq` and is counted as held
  back.
- The window on unacknowledged bytes is the allowed rate times
  (report interval + acknowledgement lag + `FILMSTRIP_QUEUE_BUDGET_MS`). It
  replaces the window that doubled on each clean report.
- Before its first report a target has one clip in flight. The first report
  gives a first rate sample (the clip's size over its crossing time), and the
  start rate drops to twice that sample if it is lower.
- The one encode level follows the highest allowed rate over the targets
  (`chooseEncodeLevel`, `filmstrip-rate-policy.ts`). The frame rate absorbs
  rate changes, and the size changes at most once per 10 s. A target that
  is known to take too little to carry one clip in
  `FILMSTRIP_CLIP_BLOCK_MAX_MS` (250 ms) lowers the size for every target.
  What a target is known to take is its `ceilingBps`, or its allowed rate
  once that is higher. A slow first clip sets it from the first report.
  `ceilingBps` is never under `FILMSTRIP_MIN_TARGET_BPS`. A larger size is
  gained only when every such rate is 25% over that size's limit
  (`FILMSTRIP_CLIP_BLOCK_UP_FRACTION`), and after the 10 s size hold. Without
  both, a slow target near a limit moved the size for the room every 10 to
  20 s. The size hold also
  applies to a top target that sits at the maximum rate in `search`.
- `decideFilmstripRate` keeps its sender-upload half only: the drop, busy and
  voice rules, the clip transmit-time budget and the fixed mode. In fixed
  mode the carrier measures its clip size, and the targets' highest rate is
  the fixed level at that size. After a step
  down for one of those, the level stays capped and the cap rises one step
  after `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` clean windows. Its inputs changed:
  `RateWindow` has no `feedback` and no `heldBack`, `RateState` carries
  `uploadCap`, `uploadBackoff` and `lastSizeChangeAtMs`, and the call takes
  `demand` and `nowMs`.
- A target that sends no `'filmstrip-feedback'` has one clip in flight and
  gets one clip per `FILMSTRIP_ACK_STALL_MS` (10 s). It no longer stops video
  to the other targets. `FILMSTRIP_ACK_GRACE_MS` is removed: after it, such a
  target was sent the start rate with no window, also when the reason for
  its silence was a blocked link (384 KB unacknowledged toward a target whose
  ping was unanswered for 128 s, field log 2026-12-09). Interop: a 0.1.0
  receiver, which sends no feedback, now gets one clip per 10 s from this
  sender.
- `FilmstripCarrier.getAckState(peer)` also returns `allowedBps`, `ceilingBps`
  and `phase`.
- The log line `FilmstripRateChange` has no `held=` field. A new line,
  `FilmstripTarget [peer] from= to= phase= reason= ceil=`, is logged on each
  phase change of a target and on each change of its rate by 15% or more.
- A `'filmstrip-feedback'` report from a target that was sent no clip in this
  capture is ignored, and so is a report for a clip of an earlier capture.

### Added

- `FilmstripHost.videoExpected?(peer): boolean`. When no clip arrived for 5 s
  and the host answers true, the carrier keeps the last frame for that peer and
  asks again 5 s later. It resets the rest of that peer's receive state, so a
  sender that restarted its `seq` is shown. A host without the member, or one
  whose callback throws, gets the clear as before. A stop payload clears at
  once. A slow target receives a clip only now and then, and without the
  member its picture goes blank between two clips.
- `FilmstripCarrier.shownFrameAgeMs(peer)`: the age of the frame on screen on
  the host clock, or null.
- The target link policy and its constants (`filmstrip-target-link.ts`), the
  pacer and the rate-based window (`filmstrip-ack-window.ts`: `ackLagMs`,
  `queueExists`, `targetWindowBytes`, `TargetPacer`, `decideTargetAdmission`),
  the encode level choice (`chooseEncodeLevel`, `followDemand`, `TargetDemand`,
  `maxLevelBps`), and the target set composition (`filmstrip-targets.ts`).
  `API.md` lists every name.

### Removed

- `decideClipAdmission` and `ClipAdmission`. `decideTargetAdmission` replaces
  them.
- `combineFeedback` and `Feedback`. Each target's reports go to its own link
  policy state (`applyReport`).
- `FILMSTRIP_MAX_QUEUE_MS`, `FILMSTRIP_FEEDBACK_RX_RATIO_MIN`,
  `FILMSTRIP_PROBE_WATCH_WINDOWS` and `FILMSTRIP_SATURATED_RX_RATIO`, with the
  probe ladder and the doubling window they served.
- The reasons `congested-delay`, `congested-silence`, `congested-window`,
  `window-limited`, `probe-failed`, `unconfirmed`, `estimate-allows`,
  `probe-size` and `probe-fps` of `decideFilmstripRate`.
- `AckLedger.windowBytes`.
- `VideoSignalsStats.lossPercent` and the receiver's count of lost clips. A
  slow target now sees gaps in `seq` by design, so a gap is no loss.
  `getLateClips` stays.

### Interop

- A 0.2.x receiver's reports drive a 0.3.0 sender. A 0.2.x receiver reports
  the median transit of a window, and a 0.3.0 receiver the transit of the
  window's fastest clip. The median moves with delivery jitter, so toward a
  0.2.x receiver the sender reads more jitter as congestion. Not measured.
- A 0.2.x receiver that gets fewer clips shows them as `lossPercent` in its
  video statistics. No behavior reads that number.
- A 0.2.x sender gets the reports of a 0.3.0 receiver, whose delay rise is
  that of a window's fastest clip. It is lower than the median a 0.2.x
  receiver reports, so the 0.2.x sender steps down later. Not measured. The
  held frame applies to a 0.2.x sender's video as well.

### Known limits

Measured in `src/__tests__/filmstrip-target-link-sim.test.ts` (a clean link)
and `src/__tests__/filmstrip-target-link-robustness.test.ts` (noise, 20 seeds
per case). Each case asserts the share of the link a target got and how long
its video was behind. Each unmet bound is a `test.fails` case beside the
measured value. The noise models are not validated against a field log.

- The policy finds the limit of a link by passing it. On a steady link of
  300 kbps to 1 Mbps a clip is over 400 ms behind in 26% to 45% of the seconds
  (that time includes the clip's own transmit time, 128 ms for a 384 px clip
  at 1 Mbps), and never over 1 s. The target gets 97% to 99% of the link.
- Reports arrive once per second and a cut needs two of them. A link that
  halves queues up to 2.1 s of video and is under 1 s again within 4 s. The
  queue after a drop is in proportion to the drop: 5.2 s for a drop by 4 from
  2 Mbps, 11 s for a drop by 8, and under 1 s again within 15 s.
- Delivery jitter. At the jitter of the 2026-11-24 field logs a steady link
  keeps 96% to 98% of its rate in the median run and 93% in the worst of 20.
  At about twice that it keeps 85% to 91%, the worst run 77%. With delivery
  in clumps at a mean gap of 250 ms the median run uses 80% of the link.
- After a dip to 300 kbps for 20 s the rate is back within 29 s (1 Mbps) and
  45 s (5 Mbps) on a clean link, within 44 s and 63 s at the field jitter, at
  any time in a call.
- A link that alternates between 1 Mbps and 2 Mbps every 10 s gets 69% of
  what it could carry: the rate comes back at 8% and then 1.5% per report.
- Lost reports. The receiver sends no report while no clip arrives, so after
  a lost report a sender with a full window waits for the stale bound (3 s).
  It then sends one clip, and in full again after that clip's report. With
  10% of reports lost the median run uses 83% to 89% of the link. With 20%
  lost the median run uses 65% to 75%, and the worst of 20 runs at 1 Mbps
  uses 21%. No field log shows a lost signal.
- Late reports. A report rides the receiver's own upload. With reports 1 s
  late a target keeps 95% of its link. With reports 2 s late it gets 50% of a
  1 Mbps link and 76% of a 300 kbps link: the window counts at most 1 s of
  report delay (`FILMSTRIP_ACK_LAG_MAX_MS`), and the log shows `silence-cut`
  on a link whose forward path is fine. A clamp of 3 s met this case and
  made the queue after a large drop and on links of 20 to 30 kbps worse.
- Under 100 kbps. At 30 kbps, the lowest allowed rate, the median run uses
  70% of the link or more, and the video is over 1 s behind in up to 35% of
  the seconds and never over 3 s. A link under 30 kbps always has a queue (it stays under 5 s).
- A target that is known to take under about 0.5 Mbps lowers the clip size
  for every target (`FILMSTRIP_CLIP_BLOCK_MAX_MS`), and the room regains the
  top size only when that target takes about 0.64 Mbps. Under field jitter
  the size still changes up to 8 times in 210 s in such a room. A 100 kbps target beside
  fast ones puts everyone at 128 px.
- Two senders into one receiver each learn their own share of its downlink.
  Nothing coordinates them.
- A queue that stands for more than 60 s becomes the receiver's delay
  baseline (`FILMSTRIP_DELAY_BASELINE_MS`). The queue test on the sender's
  ledger takes a standing queue into its lag sooner, after about 10 reports
  (`FILMSTRIP_ACK_LAG_SAMPLES`).
- A target whose first clip or first report is lost gets no second clip for
  `FILMSTRIP_ACK_GRACE_MS` (10 s).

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
