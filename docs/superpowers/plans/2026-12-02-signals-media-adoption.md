# Presence adoption of signals-media: record

Written 2026-12-02. Branch `feat/signals-media-adoption`, cut from `main-0.7` at `073c45e`. This file is part 2 of the handover `docs/superpowers/plans/2026-11-30-signals-media-adoption-handover.md`. It records what the round changed, what it left, and what part 3 must do.

## What changed

Presence's signals voice and video run from `@lightningrodlabs/signals-media`. The in-tree copies are deleted.

| Item | State |
|---|---|
| `ui/src/room/modules/voice.ts` is an adapter over `VoiceCarrier` | Landed |
| `ui/src/room/modules/video-filmstrip.ts` is an adapter over `FilmstripCarrier` | Landed |
| `ui/src/room/modules/signals-media-host.ts` builds the shared host record from the store | Landed |
| `ui/src/room/elements/peer-filmstrip.ts` paces with the package's `FilmstripPlayback` | Landed |
| The twelve in-tree media modules, `transport/signals-cadence-policy.ts` and their tests are deleted | Landed |
| `scripts/check-signals-media-drift.mjs` is deleted and removed from `verify` | Landed |
| Resolution guard `ui/src/__tests__/signals-media-resolution.test.ts` | Landed |
| Package fixes: the voice mute gate reads the track the capture graph pulls from, and an ended track is not encoded | Landed, in the package changelog under 0.2.2 |
| Adversarial review by a session that did not write the branch | Done 2026-12-02. No Critical, five Important, eight Minor. See "Review" below. |
| Publish of the package with those fixes | Done 2026-12-02: 0.2.2 from `88162b8`, tag `signals-media-v0.2.2`. |
| Field test and release | Not done. Part 3. |

## The host seam in Presence

`mediaHostFor(store)` maps each member of the package's `MediaHost` to one store authority.

- `targets()` reads `_signalsTargets`.
- `cadence()` reads `signalsCadence().mode`. The store still evaluates `decideSignalsMediaCadence`, now imported from the package.
- `send(kind, payload, targets)` calls `sendModuleData` with the module id from `MODULE_ID_BY_KIND`. The ids on the wire did not change: `voice`, `voice-rx`, `video-filmstrip`, `video-filmstrip-rx`.
- `clock` wraps the store's injected clock, with its timers.
- `log` calls `logger.logCustomMessage`.
- `heardFromAgoMs` and `sendTimings` are supplied, so the voice send window and the filmstrip rate policy have the same inputs as before.
- Voice adds `acquireMic` (an `outputOnly` acquire on `MicSource`), `audioContext` and `batchEligible`. Video adds `acquireCamera`.

## The capture path

Presence captured voice and video with `MediaStreamTrackProcessor`. It now uses the package's path.

- Voice: the `MicSource` output track feeds a `MediaStreamAudioSourceNode` and an `AudioWorklet` on the shared 48 kHz `AudioContext`. The cost is up to one 128-frame block (about 2.7 ms).
- Voice capture now runs only while that `AudioContext` runs. The carrier reads the context only at a capture start and at a track swap, so `StreamsStore._reconcileSignalsAudio` resumes a suspended context on every presence tick while signals voice should be capturing (review finding I1).
- An ended track still feeds the capture graph silence. The carrier does not encode it (review finding I2, fixed in the package).
- Video: the camera track plays in a detached `<video>`, and a timer on the main thread samples it with `createImageBitmap`. The old path read frames in a worker, because the main thread rate-limits the read. The cost of the new path is not measured: sampling can slow under main-thread load, and browsers throttle timers on a hidden page. `filmstrip-sampling-policy.ts` is deleted, because the defect it fixed was in the frame-arrival schedule of the old path.
- Transcription is not signals media. It still reads `MicSource.deviceTrack` with `MediaStreamTrackProcessor`.

The three features that touch capture:

- System audio. The carrier takes the `MicSource` output, so a share reaches signals peers with or without the microphone. `MicSource` reports each output swap through `onTrackChanged`.
- Mute during a share. The package judged mute by the track `acquireMic` returned, which is the microphone when the share starts later. Muting then silenced the share for signals peers. The fix is in the package. `ui/harness/system-audio-mix.spec.ts` pins it in Chromium with the production `MicSource`, and fails when the fix is reverted.
- Transcription. Not changed.

## Behavior changes to declare in the release notes

1. The capture path above.
2. A received clip with an impossible frame count or period is dropped (`MAX_CLIP_FRAMES`).
3. A voice acknowledgement that arrives after a newer one no longer ends a hold.
4. A filmstrip report older than the newest one is dropped, and a report cannot acknowledge more than was sent.
5. `FilmstripCarrier.startCapture` gives up after `FILMSTRIP_PLAY_TIMEOUT_MS` (5 s) when the camera delivers no frame.
6. A frame that arrives while the carrier is not bound is dropped. The store binds both carriers for the whole room visit.
7. Video is sampled on the main thread (see "The capture path").
8. `maxGapMs` in the exported `SignalsTraffic` record changed meaning. It was the longest gap between camera frames read in the worker. It is now the longest gap between sampled frames that reach the worker, so it is at least one sample period.
9. The package's console lines have the prefix `filmstrip:` where the in-tree lines had `video-filmstrip:`, and three lines are new (invalid clip geometry, no AudioWorklet, the camera start timeout).

No wire change. The module ids and the six payload shapes are the ones 0.17.2 sends.

## Decisions made in this round

- The drift script is deleted, not pointed at adapter types. The adapters declare no payload types, so there is nothing to compare. The package's `wire-fixture.test.ts` is the one pin of the wire.
- The package's `console.*` lines stay as they are. They are not routed through `host.log`.
- The worker and the worklet use the package defaults. In the production bundle Vite emits the filmstrip worker as a file and inlines the voice worklet as a `data:` URL (it is below Vite's inline limit).
- `store.signalsStats` holds the pong RTT only. `StreamsStore.statsFor` joins it with the carrier's `voiceRxStats`.
- Tests of the deleted modules are deleted with them. All but three cases have a counterpart in `packages/signals-media/src/__tests__` (the reviewer compared test titles, not bodies). The three: `filmstrip-sampling-policy.test.ts` has none, because its module is gone. "A voice batch send lands in the shared timings" is now a case in the block "the signals-media host seam" in `streams-store-wiring.test.ts`. "The feedback module is registered with no UI" has none.
- The ambient-clock pin on the pure policies moved to `packages/signals-media/src/__tests__/no-ambient-clock.test.ts`.

## Checked, and how

- `nix develop -c npm run verify`.
- `npm run test:harness -w ui`, in Chromium.
- `npm run test:browser -w packages/signals-media`, the package's Chromium gate.
- A production bundle built with `vite build`: the worker file is emitted, and the inlined worklet module loads and registers its processor in Chromium.

## Review

An independent session reviewed `073c45e..b192af4` on 2026-12-02. Fixed on the branch, each with a test that failed first:

- I1. A context that suspends during a call stopped voice with nothing to restart it. The store now resumes it on the presence tick.
- I2. A dead microphone track sent silent voice. The carrier now treats an ended track as a muted one.
- I4. No test pinned that voice sends reach the shared send timings. Added.
- I5. The ambient-clock pin on the pure policies was dropped. Moved into the package.
- M3. A rebind that throws during `startCapture` left the microphone handle held. It now fails the start.
- I3, M7, M8. Prose: this file, `CLAUDE.md`, package headers and comments.

Recorded, not fixed:

- M1. The store's start-failure handlers are not scoped to an attempt. A stop and a start during the camera-open wait can reset the running flag for one tick, and the first start's release can remove the second start's camera consumer, so a later camera change does not reach the sampler. Not reproduced.
- M2. A camera change during the sampler's start wait is not applied until the next start.
- M4. A stop during the first worklet-module load leaves a capture graph with no encoder until the next start. Nothing is sent.
- M5. No gate runs `voiceHostFor` in a browser. The harness builds its own host record around the production `MicSource`.

## Not checked

- Presence in Moss on the new capture path. No conductor ran. This is the first task of part 3.
- Whether the `data:` worklet URL loads inside a Moss Tool frame. Moss sets no content security policy in its source (searched 2026-12-02), and Chromium loads the URL from a plain page. If Moss refuses it, give the host a `workletModuleUrl` that returns a file URL.
- A signals peer on 0.17.2 against this build. The wire is the same by the fixture, not by a two-build run.

## For part 3

1. Publish the package as 0.2.2 from the merge of `release/signals-media-0.2.2`. That branch bumps the version and raises the range in `ui/package.json` to `^0.2.2`. The resolution guard fails if the range excludes the workspace version.
2. Field-test two seats on signals: voice, video, a system-audio share, mute during the share, a camera change and a microphone change.
3. Get the adversarial review of this branch (working agreement 9) before the merge.
