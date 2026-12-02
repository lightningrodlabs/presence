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
| Package fix: the voice mute gate reads the track the capture graph pulls from | Landed, in the package changelog under "Unreleased" |
| Publish of the package with that fix | Not done. The owner publishes. |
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
- Voice capture now runs only while that `AudioContext` runs. `voiceHostFor` resumes a suspended context each time the carrier asks for it.
- Video: the camera track plays in a detached `<video>`, and a timer samples it with `createImageBitmap`. `filmstrip-sampling-policy.ts` is deleted, because the defect it fixed was in the frame-arrival schedule of the old path.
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

No wire change. The module ids and the six payload shapes are the ones 0.17.2 sends.

## Decisions made in this round

- The drift script is deleted, not pointed at adapter types. The adapters declare no payload types, so there is nothing to compare. The package's `wire-fixture.test.ts` is the one pin of the wire.
- The package's `console.*` lines stay as they are. They are the same lines the in-tree code printed.
- The worker and the worklet use the package defaults. In the production bundle Vite emits the filmstrip worker as a file and inlines the voice worklet as a `data:` URL (it is below Vite's inline limit).
- `store.signalsStats` holds the pong RTT only. `StreamsStore.statsFor` joins it with the carrier's `voiceRxStats`.
- Tests of the deleted modules are deleted with them. Each has a counterpart in `packages/signals-media/src/__tests__`. The tests that drove the old controllers against a fake store are replaced by the package's carrier tests and by the block "the signals-media host seam" in `streams-store-wiring.test.ts`.

## Checked, and how

- `nix develop -c npm run verify`.
- `npm run test:harness -w ui`, in Chromium.
- `npm run test:browser -w packages/signals-media`, the package's Chromium gate.
- A production bundle built with `vite build`: the worker file is emitted, and the inlined worklet module loads and registers its processor in Chromium.

## Not checked

- Presence in Moss on the new capture path. No conductor ran. This is the first task of part 3.
- Whether the `data:` worklet URL loads inside a Moss Tool frame. Moss sets no content security policy in its source (searched 2026-12-02), and Chromium loads the URL from a plain page. If Moss refuses it, give the host a `workletModuleUrl` that returns a file URL.
- A signals peer on 0.17.2 against this build. The wire is the same by the fixture, not by a two-build run.

## For part 3

1. Publish the package with the "Unreleased" fix. Then raise the range in `ui/package.json`. The resolution guard fails if the range excludes the workspace version.
2. Field-test two seats on signals: voice, video, a system-audio share, mute during the share, a camera change and a microphone change.
3. Get the adversarial review of this branch (working agreement 9) before the merge.
