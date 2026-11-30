# signals-media 0.2.0 Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@lightningrodlabs/signals-media` 0.2.0 carries every 2026-11 signals fix that Presence 0.17.2 ships in `ui/src`, and is ready for the owner to publish.

**Architecture:** The in-tree Presence files are the source of truth. Pure policy modules and their tests are copied into `packages/signals-media/src` unchanged except for import paths. The two carriers take the `ab90584..dfb7458` diff of their Presence twins, with each store call translated to a host call through the mapping table below. The host seam grows by optional members only, except for the `MediaKind` union and the filmstrip rate API, which are declared breaking changes.

**Tech Stack:** TypeScript (strict, ESM with `.js` import suffixes), vitest, Playwright (testbed Chromium gate), Tauri 2 on WebKitGTK (testbed Linux run).

**Spec:** `docs/superpowers/plans/2026-11-30-signals-media-adoption-handover.md` (part 1 of its goal). `CLAUDE.md` records the decisions behind each copied rule. Read its bullets "Filmstrip send backpressure", "Carrier stats log", "Voice reorder window", "Review wave" and "Fourth review of the review wave". The package design is `docs/superpowers/specs/2026-09-08-signals-media-extraction-design.md`.

## Global Constraints

- Work in a new worktree: `git worktree add ../presence-signals-media-port -b signals-media-port docs/signals-media-adoption-handover`. `git worktree` fails in the sandbox and needs the unsandboxed mode. Run `nix develop -c npm ci` in the worktree before anything else.
- Run every command that needs dependencies with `nix develop -c`.
- Presence reference commit: `dfb7458` (`main-0.7`, release 0.17.2). Every copied file starts with the line `// Copied from presence <ui path> at dfb7458 (signals-media port). Presence keeps its own copy until the adoption round.`, replacing any older `ab90584` header.
- Do not edit any file under `ui/src` except the two wire declarations in Task 7.
- Every constant keeps its Presence name, value and docblock, including its "declared NOT-liveness" line.
- Package version 0.2.0. Pre-1.0, so a minor bump carries the breaking changes, each listed in `CHANGELOG.md`.
- The package capture path stays: `VoiceCapture` (AudioWorklet) and `FilmstripSampler` (detached `<video>` and `createImageBitmap`). No hunk that touches `MediaStreamTrackProcessor`, `MicSource`, `cameraSource` or `encodingTrack` is ported.
- Commit with `git add <named files>`, never `git add -A`. No Claude attribution in commits.
- The owner runs `npm publish` with a one-time code. This machine cannot.

## The store-to-host mapping

Every carrier task translates Presence calls with this table and nothing else. A Presence call that is not in the table is a stop-and-ask.

| Presence (`voice.ts`, `video-filmstrip.ts`) | Package (`voice-carrier.ts`, `filmstrip-carrier.ts`) |
|---|---|
| `get(this.store._signalsTargets)` | `this.host.targets()` |
| `this.store.signalsCadence().mode` | `this.host.cadence()` |
| `this.store.voiceBatchEligible()` | `this.host.batchEligible()` |
| `this.store.sendModuleData('voice', b, t)` | `this.host.send('voice', b, t)` |
| `sendModuleData(VOICE_ACK_MODULE_ID, b, [p])` | `this.host.send('voice-ack', b, new Set([p]))` |
| `sendModuleData('video-filmstrip', b, t)` | `this.host.send('filmstrip', b, t)` |
| `sendModuleData(FILMSTRIP_FEEDBACK_MODULE_ID, b, [p])` | `this.host.send('filmstrip-feedback', b, new Set([p]))` |
| `this.store.heardFromAgoMs?.(peer) ?? null` | `this.host.heardFromAgoMs?.(peer) ?? null` |
| `this.store.logger.logCustomMessage(s)` | `this.host.log(s)` |
| `this.store.signalsStats.set(peer, …)` | the carrier's existing `voiceRxStats` map |
| `this._clock` (`Clock` from `ui/src/clock.ts`) | `timersOf(this.host.clock)` (Task 3) |
| `signalsSendTimings` (module singleton) | `this.host.sendTimings?.() ?? this._ownTimings` (Task 3) |

## Review Focus

1. Acknowledgements and feedback that arrive out of order. An older ack after a newer one must not lower `ackedSeq` or restart a window. Test in Task 4 and Task 5.
2. A 0.1.0 host whose clock has only `now()`. Every timer (reorder hold, ack heartbeat, idle report window, send stall) still fires, on the platform timers. Test in Task 3.
3. A host that does not route `voice-ack` or `filmstrip-feedback` (an old peer, or a host not yet updated). Voice keeps sending (`awaiting-first-ack`), and video stays at or below the 6 fps / 192 px start. Test in Task 4 and Task 5.
4. `unbind()` with timers pending. After unbind, no timer sends anything and no callback reaches the host. Test in Task 4 and Task 5.
5. A host that gives no `sendTimings`. The filmstrip rate policy still runs on its own send samples. Test in Task 5.

---

### Task 1: Voice pure modules and the cadence rule

**Files:**
- Create: `packages/signals-media/src/voice-reorder.ts`, `voice-send-window.ts`, `voice-quality.ts` (copies of `ui/src/room/modules/` files of the same name)
- Modify: `packages/signals-media/src/signals-cadence-policy.ts` (copy of `ui/src/transport/signals-cadence-policy.ts`)
- Test: copy `ui/src/room/modules/__tests__/voice-reorder.test.ts`, `voice-send-window.test.ts`, `voice-quality.test.ts`, `voice-send-window-link-sim.test.ts`, and `ui/src/transport/__tests__/signals-cadence-policy.test.ts` into `packages/signals-media/src/__tests__/` (the last replaces the package's own file)
- Modify: `packages/signals-media/src/index.ts`, `API.md`

**Interfaces:**
- Produces: every export of the four source files under its Presence name, from the package barrel. Task 4 imports `drainReorder`, `holdFrames`, `decideVoiceSend`, `recordVoiceAck`, `foldVoiceFloor`, `voiceLateVsFloor` and the `voice-quality` counters.

- [ ] **Step 1: Copy the four test files.** Change only import paths (`'../voice-reorder'` becomes `'../voice-reorder.js'`).
- [ ] **Step 2: Run** `nix develop -c npm test -w packages/signals-media`. Expected: FAIL, modules not found, and the cadence test fails on `peers-silent`.
- [ ] **Step 3: Copy the four source files** with the header line from Global Constraints. Change only import paths. If a source file imports anything from `ui/src` outside these files, stop and report it.
- [ ] **Step 4: Export and document** every new export in `index.ts` and `API.md`.
- [ ] **Step 5: Run** the package tests and typecheck. Expected: PASS, and the link simulation passes with the same case count as `nix develop -c npm test -w ui -- voice-send-window-link-sim`.
- [ ] **Step 6: Commit** `feat(signals-media): voice reorder window, send window, receive counters and the silence cadence rule`.

### Task 2: Filmstrip pure modules and shared send timings

**Files:**
- Create: `packages/signals-media/src/filmstrip-rate-policy.ts`, `filmstrip-feedback-policy.ts`, `filmstrip-ack-window.ts`, `send-timing.ts` (copies of `ui/src/room/modules/` files)
- Test: copy `filmstrip-rate-policy.test.ts`, `filmstrip-feedback-policy.test.ts`, `filmstrip-ack-window.test.ts`, `filmstrip-feedback-link-sim.test.ts`, `filmstrip-ack-link-sim.test.ts` from `ui/src/room/modules/__tests__/`
- Modify: `packages/signals-media/src/index.ts`, `API.md`

**Interfaces:**
- Produces: `SendTimings` (class), `SendKind`, `SEND_TIMINGS_MAX_SAMPLES`, and every export of the three policy files. `send-timing.ts` in the package does NOT export the `signalsSendTimings` singleton: a library keeps no module-level state. Each carrier holds `_ownTimings = new SendTimings()` as the fallback for Review Focus 5.

- [ ] **Step 1: Copy the five test files.** Import paths only.
- [ ] **Step 2: Run** the package tests. Expected: FAIL, modules not found.
- [ ] **Step 3: Copy the four source files**, with the header and without the singleton.
- [ ] **Step 4: Export and document** in `index.ts` and `API.md`.
- [ ] **Step 5: Run** the package tests and typecheck. Expected: PASS. Both link simulations report the same peak-queue and throughput figures as the Presence run (`filmstrip-ack-link-sim` peak queue 5.6 s at 20 kbps).
- [ ] **Step 6: Commit** `feat(signals-media): filmstrip rate policy, receiver feedback, acknowledgement window and send timings`.

### Task 3: Host seam additions

**Files:**
- Modify: `packages/signals-media/src/types.ts`
- Create: `packages/signals-media/src/timers.ts`
- Modify: `packages/signals-media/src/__tests__/manual-clock.ts`, `packages/signals-media/src/__tests__/fake-host.ts`
- Modify: `packages/signals-media/src/index.ts`, `packages/signals-media/API.md`
- Test: `packages/signals-media/src/__tests__/timers.test.ts`

**Interfaces:**
- Produces:
  - `MediaClock` gains optional `setTimeout?(fn: () => void, ms: number): number` and `clearTimeout?(id: number | undefined): void`.
  - `timersOf(clock: MediaClock): Required<MediaClock>`, in `timers.ts`. If the clock has both timer members, it returns them. If not, it returns the platform timers.
  - `MediaKind = 'voice' | 'voice-ack' | 'filmstrip' | 'filmstrip-feedback'`.
  - `MediaHost.heardFromAgoMs?(peer: PeerId): number | null`, the time since anything at all arrived from that peer.
  - `MediaHost.sendTimings?(): SendTimings`. The host returns one instance shared by both carriers. `SendTimings` comes from Task 2.
  - `ManualClock` gains `setTimeout`, `clearTimeout` and `advance(ms)`, which fires due timers in time order. `makeFakeHost` gains `heardFromAgoMs` and `sendTimings` setters and a `deliver(kind, from, payload)` helper that calls the matching carrier entry point.

- [ ] **Step 1: Write the failing tests** in `timers.test.ts`: `timersOf uses the clock's own timers` (a `ManualClock` timer fires only on `advance`), `timersOf falls back to the platform timers for a clock with only now()` (with `vi.useFakeTimers()`, the callback runs after `vi.advanceTimersByTime`), and `ManualClock.advance fires timers in time order`.
- [ ] **Step 2: Run** `nix develop -c npm test -w packages/signals-media -- timers`. Expected: FAIL, `timersOf` not found.
- [ ] **Step 3: Implement** `timers.ts`, the `types.ts` members, the `ManualClock` and fake-host changes, and the `index.ts` exports. Document each new member in `API.md`. The `api-doc.test.ts` suite fails on an undocumented export.
- [ ] **Step 4: Run** `nix develop -c npm test -w packages/signals-media` and `nix develop -c npm run typecheck -w packages/signals-media`. The examples fail to typecheck where they switch over `MediaKind`. Add a `default:` arm there that ignores the new kinds. Task 8 replaces it. Expected: all pass.
- [ ] **Step 5: Commit** `feat(signals-media): host seam for timers, ack and feedback kinds, heard-from age and shared send timings`.

### Task 4: VoiceCarrier at parity with voice.ts

**Files:**
- Modify: `packages/signals-media/src/voice-carrier.ts`
- Test: create `packages/signals-media/src/__tests__/voice-counters.test.ts` and `voice-send-window-carrier.test.ts`. Modify `voice-batch.test.ts`, `voice-carrier-lifecycle.test.ts`, `voice-session-epoch.test.ts`.

**Interfaces:**
- Consumes: Task 1 modules, Task 2 `SendTimings`, Task 3 seam.
- Produces, public on `VoiceCarrier`, with the signatures of the same names in `ui/src/room/modules/voice.ts` at `dfb7458`: `receiveAck(peer: PeerId, payload: string): void`, `getReceiveCounters`, `getReceiveQuality`, `getSendCounters`, `getSendQuality`, `getSendStats`, `getFramesPaused`, `takeReceivePeaks`, `takeSendPeakQueueMs`, `takeSendSpread`, and the fields `peerLastRecvMs` and `peerLastSentMs`. `VOICE_ACK_MODULE_ID` is not exported: the kind `'voice-ack'` replaces it.

The work is the diff `git diff ab90584 dfb7458 -- ui/src/room/modules/voice.ts`, applied to `voice-carrier.ts` through the mapping table. It contains these behaviors, and each needs a test:

| Behavior | Translated from (Presence test) |
|---|---|
| No `red` on send. A received `red` is still read | the voice-batching case in `ui/src/__tests__/streams-store-wiring.test.ts` |
| Reorder window, `_drainHeld` the one executor | reorder block of `voice-counters-wiring.test.ts` |
| Send window: ledger, hold, probes, silent grace | `voice-send-window-wiring.test.ts` |
| Acks with `late` and `idle`, heartbeat after packets stop | `voice-send-window-wiring.test.ts` |
| Sequence numbers given back on mute or pause (`_discardBatch`) | `voice-counters-wiring.test.ts` |
| Staleness once per packet, one transit sample per 60 ms | `voice-counters-wiring.test.ts` |
| Counters, peaks and send spread | `voice-counters-wiring.test.ts` |

- [ ] **Step 1: Translate the Presence tests** in the table onto `makeFakeHost`. Keep each test's name and assertions. Replace store setup with fake-host setters, and `controller.onData` with `host.deliver`. Add the Review Focus tests: `an ack older than the last one changes nothing`, `a host that never routes voice-ack keeps sending (awaiting-first-ack)`, `unbind with a hold and a heartbeat pending sends nothing afterwards`.
- [ ] **Step 2: Run** the package tests. Expected: the new tests FAIL. Write down which existing tests fail too. Apart from a missing method, the only accepted cause of failure is an assertion of `red` on send.
- [ ] **Step 3: Apply the diff** through the mapping table. Leave out capture hunks (Global Constraints). Some hunks touch code that the package rewrote at extraction, such as the capture loop and `bind`. For those, apply the intent of the hunk to the package code. Name each such hunk in the commit message.
- [ ] **Step 4: Update** `voice-batch.test.ts` and any other existing test that asserted `red` on send, so that it asserts no `red`. Change nothing else in them.
- [ ] **Step 5: Run** the package tests and typecheck. Expected: PASS.
- [ ] **Step 6: Run the mutation check.** Replace the body of `_drainHeld`'s timer arm with a no-op and run the reorder tests. Expected: FAIL. Restore it.
- [ ] **Step 7: Commit** `feat(signals-media): VoiceCarrier at parity with Presence 0.17.2 voice`.

### Task 5: FilmstripCarrier at parity with video-filmstrip.ts

**Files:**
- Modify: `packages/signals-media/src/filmstrip-carrier.ts`, `filmstrip-worker.ts`, `filmstrip-sampler.ts`
- Test: create `filmstrip-send-cap.test.ts`, `filmstrip-rate-mode.test.ts`, `filmstrip-feedback-carrier.test.ts`, `filmstrip-ack-carrier.test.ts` in `packages/signals-media/src/__tests__/`. Delete `filmstrip-rx-logging.test.ts`. Modify `filmstrip-carrier-lifecycle.test.ts`.

**Interfaces:**
- Consumes: Task 2 modules, Task 3 seam.
- Produces, public on `FilmstripCarrier`, with the Presence signatures at `dfb7458`: `receiveFeedback(peer: PeerId, payload: string): void`, `setRateMode`, `getRateMode`, `getSendingRate`, `getSendKbps`, `getSendLogState`, `getAckState`, `getLateClips`. Removed, as breaking changes listed in the changelog: `setFps`, `getFps`, `setCaptureSide`, `getCaptureSide` and `FILMSTRIP_RX_LOG_INTERVAL_MS`. If `video-filmstrip.ts` at `dfb7458` no longer exports `FILMSTRIP_FPS_OPTIONS` or `FILMSTRIP_CAPTURE_SIZES`, remove them too. Kept: `MAX_CLIP_FRAMES` and the R20 geometry check in `receiveFrame`.

The work is `git diff ab90584 dfb7458 -- ui/src/room/modules/video-filmstrip.ts ui/src/room/modules/filmstrip-worker.ts`, through the mapping table. Two translations are specific to the package:

- A rate change sets the sampler period and the worker's capture side. `FilmstripSampler` gains `setPeriod(periodMs: number): void`, which restarts its interval at the new period. The package sampler is timer-driven, so `filmstrip-sampling-policy.ts` is NOT ported: its frame-arrival defect does not exist here. Say so in the sampler's header.
- The worker reads `buf.byteLength` before `postMessage` transfers the buffer (Presence `828bdc0`). The package worker reads it after, at the `bytesThisWindow` line, so the sent bytes always count 0.

| Behavior | Translated from (Presence test) |
|---|---|
| One clip in flight, 5 s stall limit | `filmstrip-send-cap.test.ts` |
| Auto and Fixed rate modes, start 6 fps at 192 px | `filmstrip-rate-mode.test.ts` |
| Receiver feedback on `filmstrip-feedback`, `combineFeedback` | `filmstrip-feedback-wiring.test.ts` |
| Ack window, expiry, held-back clips | `filmstrip-ack-wiring.test.ts` |
| Seq unique per bind, a clip a stop overtook not shown, late clips counted | `filmstrip-ack-wiring.test.ts`, `filmstrip-feedback-wiring.test.ts` |

- [ ] **Step 1: Translate the Presence tests** onto `makeFakeHost`, names and assertions kept. Add the Review Focus tests: `feedback older than the newest report changes nothing`, `a host that never routes filmstrip-feedback stays at or below the start rate`, `unbind with the idle window and the stall timer pending sends nothing afterwards`, `no host sendTimings: the rate policy runs on the carrier's own samples`, and `the worker counts sent bytes before transfer` (a fake `postMessage` that detaches the buffer).
- [ ] **Step 2: Run** the package tests. Expected: the new tests FAIL.
- [ ] **Step 3: Apply the diff**, the sampler `setPeriod`, and the worker byte count. Remove the rx logging timer with its constant.
- [ ] **Step 4: Run** the package tests and typecheck. Expected: PASS, with the R20 geometry tests unchanged.
- [ ] **Step 5: Run the mutation check.** Make `decideClipAdmission` always admit, and run the ack tests. Expected: FAIL. Restore it.
- [ ] **Step 6: Commit** `feat(signals-media): FilmstripCarrier at parity with Presence 0.17.2 filmstrip`.

### Task 6: Playback holds decoded images

**Files:**
- Modify: `packages/signals-media/src/filmstrip-playback.ts`
- Test: `packages/signals-media/src/__tests__/filmstrip-playback.test.ts`

**Interfaces:**
- Produces: `QueuedFrame` carries the decoded image (`ImageBitmap | HTMLImageElement`, the type `peer-filmstrip.ts` uses at `dfb7458`) besides `url`. `FilmstripPlaybackSinks` gains the draw call that `peer-filmstrip.ts` makes, so a host draws on a canvas that keeps the previous picture. Read Presence commits `e830537` and `5715467`. The stop/decode race fix `8f16121` is older than the package and is already in it.

- [ ] **Step 1: Write the failing tests**, translated from `ui/src/__tests__/peer-filmstrip-canvas.test.ts`: `a queued frame is drawn from the image decoded on arrival` and `a clip whose decode fails is skipped and playback continues`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** the decoded image in the queue and the skip on a failed decode.
- [ ] **Step 4: Run** the package tests. Expected: PASS.
- [ ] **Step 5: Commit** `fix(signals-media): draw received frames from the image decoded on arrival`.

### Task 7: Wire fixture and drift alarm for acks and feedback

**Files:**
- Modify: `packages/signals-media/src/__tests__/fixtures/wire.json`, `packages/signals-media/src/__tests__/wire-fixture.test.ts`
- Modify: `scripts/check-signals-media-drift.mjs`
- Modify: `ui/src/room/modules/voice.ts`. Declare `VoiceAckPayload` and annotate the `_sendAck` literal with it.
- Modify: `ui/src/room/modules/filmstrip-feedback-policy.ts`. The script reads only `interface` blocks, so turn `RxReport` into an `interface`.

**Interfaces:**
- Produces: fixture cases `voiceAckV1` (`{ v: 1, ep, seq, late, idle }`) and `filmstripFeedbackV1` (`RxReport`: `{ v: 1, rxBps, delayRiseMs, windowMs, seq? }`). `WIRE_DECLARATIONS` entries `voiceAckV1: { interface: 'VoiceAckPayload' }` and `filmstripFeedbackV1: { interface: 'RxReport' }`, with the file that declares each.

- [ ] **Step 1: Add the two fixture cases** and their rows in `wire-fixture.test.ts`. The package encoder output must equal the fixture, and the package parser must accept it.
- [ ] **Step 2: Add the declarations** to the script. Add one negative control for each: a renamed `late` and a removed `rxBps`. Run them against a synthetic module, as the existing controls do.
- [ ] **Step 3: Run** `nix develop -c node scripts/check-signals-media-drift.mjs`. Expected: FAIL until the Presence declarations exist.
- [ ] **Step 4: Declare** `VoiceAckPayload` in `voice.ts` and annotate the sender. Make `RxReport` an interface. No behavior change. `tsc` must pass.
- [ ] **Step 5: Run** the drift script and `nix develop -c npm run verify`. Expected: PASS, and the script reports its new negative controls.
- [ ] **Step 6: Commit** `test: wire fixture and drift alarm cover voice acks and filmstrip feedback`.

### Task 8: Hosts and the testbed

**Files:**
- Modify: `packages/signals-media/examples/minimal-host.ts`, `examples/holochain-host.ts`, `examples/README.md`
- Modify: `packages/signals-media/testbed/ui/testbed.js`, `testbed/testbed.spec.ts`, `testbed/README.md`

**Interfaces:**
- Consumes: the public API from Tasks 1 to 6.

- [ ] **Step 1: Route the new kinds** in both examples and the testbed: `voice-ack` to `voice.receiveAck`, `filmstrip-feedback` to `filmstrip.receiveFeedback`. Pass `heardFromAgoMs` and one shared `SendTimings`. Replace `getFps()`/`getCaptureSide()` in the testbed report with `getSendingRate()`.
- [ ] **Step 2: Run** `nix develop -c npm run typecheck -w packages/signals-media`. Expected: PASS with no `default:` arm left from Task 3.
- [ ] **Step 3: Run the Chromium gate:** `nix develop -c npm run test:browser -w packages/signals-media`. Expected: PASS, including cross-backend Opus both ways and restart admission. Record the measured voice restart cost beside the 54 to 75 ms of 0.1.0.
- [ ] **Step 4: Run the Linux WebKitGTK selftest and the two-instance room** with the commands in `testbed/README.md` (unsandboxed). Expected: `SUMMARY` passes in both. Paste the summary lines into `testbed/README.md` with the date.
- [ ] **Step 5: Commit** `feat(signals-media): examples and testbed route acknowledgements and feedback`.

### Task 9: Release preparation

**Files:**
- Modify: `packages/signals-media/package.json` (version `0.2.0`), `CHANGELOG.md`, `README.md`, `AGENTS.md`, `API.md`
- Modify: `docs/superpowers/specs/2026-09-08-signals-media-extraction-design.md` (landed markers for the new decisions), `CLAUDE.md` (one dated fact bullet)

- [ ] **Step 1: Write the 0.2.0 changelog.** Breaking: the `MediaKind` union, the removed rate and log exports, the `QueuedFrame` shape. Interop: a 0.2.0 sender emits no `red`. A 0.1.0 receiver has no reorder window, so it loses the frames that arrive out of order. That was about 15% on Holochain direct signals in the 2026-11-24 field logs. A 0.2.0 sender sends `voice-ack` and `filmstrip-feedback`, which a 0.1.0 host does not route. Toward a 0.1.0 peer, voice sends without a window and video never rises above its start rate. Added: every module and method from Tasks 1 to 6.
- [ ] **Step 2: Run** `nix develop -c npm run verify` at the repo root and `nix develop -c npm run build -w packages/signals-media`. Expected: PASS.
- [ ] **Step 3: Request the adversarial review** of the whole branch by a session that did not write it (working agreement 9). Give the reviewer this plan, the handover, and the Review Focus list. Fix the findings red first.
- [ ] **Step 4: Hand off the publish.** The owner runs `npm publish -w packages/signals-media` with a one-time code. Then tag `signals-media-v0.2.0` on the published commit.
- [ ] **Step 5: Make sure that the published tarball matches the build**, as for 0.1.0: `npm pack @lightningrodlabs/signals-media@0.2.0`, `diff -r` of its `dist` against `packages/signals-media/dist`, and `cmp` of every other file against the tag. Record the shasum in the `CLAUDE.md` bullet.
- [ ] **Step 6: Commit** `docs: record signals-media 0.2.0`.
