# Filmstrip Send Backpressure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The filmstrip sender never queues more than one clip. In Auto mode, it picks fps and size from the measured link, with voice first.

**Architecture:** A pure policy (`filmstrip-rate-policy.ts`) turns one stats window of send timings into an fps and size. A shared send-timing recorder (`send-timing.ts`) collects voice and filmstrip send awaits. `FilmstripController` enforces the one-in-flight cap and runs the policy on each worker stats message. It exposes an Auto/Fixed rate mode, which the settings row in `room-view.ts` renders.

**Tech Stack:** TypeScript, Lit, vitest (node and jsdom).

**Spec:** `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`

## Global Constraints

- Run every test and build command as `nix develop -c …` from the repo root. If nix fails in the sandbox with ".gitmodules is locked", run it with the sandbox disabled.
- The gate is `nix develop -c npm run verify`. It must exit 0 at the end of every task.
- No wire change. `FilmstripClipPayload`, `FilmstripStopPayload` and the voice payloads keep their fields. `scripts/check-signals-media-drift.mjs` must stay green.
- Every new constant is a send-pacing control on the filmstrip send-await clock, declared NOT liveness in its doc comment (CLAUDE.md working agreement 2).
- Constants, verbatim from the spec, part 1: `FILMSTRIP_MAX_SENDS_IN_FLIGHT = 1`, `FILMSTRIP_AWAIT_HISTORY = 20`, `FILMSTRIP_CAPACITY_SAMPLE_MIN_MS = 50`, `FILMSTRIP_CLIP_DELAY_BUDGET_MS = 60`, `FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS = 150`, `FILMSTRIP_VOICE_RESERVE_BPS = 64_000` (bits per second).
- Constants, part 2: `FILMSTRIP_BUSY_TARGET = 0.8`, `FILMSTRIP_BUSY_CONGESTED = 0.9`, `FILMSTRIP_BUSY_CLEAN = 0.5`, `FILMSTRIP_PREFERRED_MIN_FPS = 6`, `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE = 3`. The probe backoff is capped at 16 times the base.
- Fps steps: `[1, 2, 3, 4, 5, 6, 8, 10, 12, 15]`. Auto sizes: `[128, 160, 192, 256, 320, 384]`. Fixed sizes: `[48, 64, 96, 128, 160, 192, 256, 320, 384]`.
- Clip-size model: `bytes ≈ 6400 × (side / 192)^1.32`, scaled by the measured bytes of recent clips.
- Start: 6 fps at 192 px, clamped to the user's maximums. Default Auto maximums: 15 fps, 384 px.
- Commit messages carry no Claude co-author line or other Claude attribution (user CLAUDE.md).
- `filmstrip-rate-policy.ts` and `send-timing.ts` read no ambient time. Both go into `no-ambient-clock.test.ts` with `FULL_PATTERNS`.

## Review Focus

1. A window with no sends at all (no signals targets, or all peers on WebRTC) is not evidence of a clean link. The policy holds and does not probe up.
2. A send that never settles must not freeze video for the session. A clip in flight longer than `FILMSTRIP_SEND_STALL_MS` (5000, NOT liveness) is abandoned, the slot frees, and the window counts as congested.
3. Lowering the Auto maximum below the current fps or size applies at once, without waiting for a window.
4. Each capture start (camera on, room switch) begins at the start point again, not at the previous session's level.
5. If the user mutes the mic mid-call, the next window has no voice sends. The size budget then changes from 60 ms to 150 ms.

---

### Task 1: The rate policy

**Files:**
- Create: `ui/src/room/modules/filmstrip-rate-policy.ts`
- Test: `ui/src/room/modules/__tests__/filmstrip-rate-policy.test.ts`
- Modify: `ui/src/__tests__/no-ambient-clock.test.ts` (add the file beside `filmstrip-sampling-policy.ts`)

**Interfaces:**
- Produces:
  ```ts
  export const FILMSTRIP_FPS_STEPS: readonly [1,2,3,4,5,6,8,10,12,15];
  export const FILMSTRIP_AUTO_SIDES: readonly [128,160,192,256,320,384];
  export const FILMSTRIP_START = { fps: 6, side: 192 } as const;
  // plus every constant in Global Constraints except FILMSTRIP_MAX_SENDS_IN_FLIGHT and FILMSTRIP_SEND_STALL_MS
  export type SendSample = { bytes: number; awaitMs: number };
  export type RateWindow = {
    clips: SendSample[];      // filmstrip sends that settled in the window
    voice: SendSample[];      // voice sends that settled in the window
    dropped: number;          // clips dropped by the cap, plus abandoned stalls
    windowMs: number;         // the worker's stats window length
  };
  export type LinkEstimate = {
    recentAwaits: number[];                 // last FILMSTRIP_AWAIT_HISTORY clip awaits
    perSendMs: number | null;               // min of recentAwaits
    capacityBytesPerSec: number | null;     // running average, see Step 3
    clipBytes: { side: number; bytes: number } | null; // running average at the current side
  };
  export type RateState = {
    fps: number; side: number;
    estimate: LinkEstimate;
    cleanWindows: number;
    probeBackoff: number;            // 0..4; wait = 3 × 2^probeBackoff windows
    windowsSinceProbe: number | null; // null when the last move was not a probe
  };
  export type RateDecision = {
    action: 'down' | 'up' | 'hold';
    reason:
      | 'congested-drops' | 'congested-busy' | 'congested-voice'
      | 'estimate-allows' | 'probe-size' | 'probe-fps'
      | 'no-sends' | 'clean-wait' | 'steady' | 'at-max';
    state: RateState;
  };
  export function initialRateState(maxFps: number, maxSide: number): RateState;
  export function clipBytesModel(side: number, ref: { side: number; bytes: number } | null): number;
  export function chooseByEstimate(
    estimate: LinkEstimate, voiceSending: boolean, maxFps: number, maxSide: number,
  ): { fps: number; side: number } | null; // null when capacity is unknown
  export function decideFilmstripRate(input: {
    window: RateWindow; state: RateState; maxFps: number; maxSide: number;
  }): RateDecision;
  ```

- [ ] **Step 1: Write the failing tests**

Table-driven, no mocks. Helper `est(capKbps, perSendMs = 6)` builds a `LinkEstimate` with `capacityBytesPerSec = capKbps * 1000 / 8` and `clipBytes: null`.

`chooseByEstimate` rows (voice sending, max 15 / 384). the spec's worked table:
```ts
expect(chooseByEstimate(est(400), true, 15, 384)).toEqual({ fps: 8, side: 128 });
expect(chooseByEstimate(est(1000), true, 15, 384)).toEqual({ fps: 12, side: 192 });
expect(chooseByEstimate(est(1500), true, 15, 384)).toEqual({ fps: 12, side: 256 });
expect(chooseByEstimate(est(3000), true, 15, 384)).toEqual({ fps: 15, side: 384 });
expect(chooseByEstimate(est(300), true, 15, 384)).toEqual({ fps: 6, side: 128 });
expect(chooseByEstimate(est(600), true, 15, 384)).toEqual({ fps: 12, side: 128 });
```
Voice off uses the 150 ms budget and no reserve:
```ts
expect(chooseByEstimate(est(400), false, 15, 384)).toEqual({ fps: 6, side: 160 });
expect(chooseByEstimate(est(1000), false, 15, 384)).toEqual({ fps: 6, side: 320 });
```
Maximums and floors: `est(3000)` with max 8 / 256 gives `{ fps: 8, side: 256 }`. `est(50)` gives side 128 and fps at least 1. `capacityBytesPerSec: null` gives `null`.

`clipBytesModel` rows: `clipBytesModel(192, null)` is 6400. `clipBytesModel(384, null)` is within 1% of 16000. `clipBytesModel(384, { side: 192, bytes: 3200 })` is within 1% of 8000.

`decideFilmstripRate` rows, each from `initialRateState(15, 384)` unless stated:
- `dropped: 1` → `action: 'down'`, `reason: 'congested-drops'`.
- clip awaits summing to 950 of a 1000 ms window → `'congested-busy'`.
- one voice sample with `awaitMs: 61` and voice sending → `'congested-voice'`.
- a congested window with `capacityBytesPerSec: null` → fps and side each one step down (6/192 → 5/160).
- `clips: []`, `voice: []` → `action: 'hold'`, `reason: 'no-sends'`, `cleanWindows` unchanged (Review Focus 1).
- three clean windows of fast sends (awaitMs 5, below the 50 ms sample minimum) → the third returns `'probe-size'` to side 256. At max side the next probe is `'probe-fps'`.
- fast sends leave `capacityBytesPerSec` unchanged. Start with `capacityBytesPerSec: null`. A send of 12500 bytes with `awaitMs` 106 and `perSendMs` 6 then sets it to 125000.
- a congested window within three windows after a probe raises `probeBackoff` by 1. The next probe then waits 6 clean windows. `probeBackoff` stops at 4.
- at 15 fps and 384 px with clean windows → `'hold'`, `reason: 'at-max'`.
- state at 12/256 with max lowered to 8/192 → result fps and side at most 8/192 (Review Focus 3).

Replay rows, as fixture arrays in the test file:
- Cellular, from the 2026-11-19 `receiver5.txt` sender windows. First come 10 windows at 15 clips of 16500 bytes with awaits of 6–12 ms. Then come windows whose awaits are 787, 2084 and 4030 ms, with `dropped` 5, 15 and 20. Assert `side < 384` within two windows of the first window with an await of 787.
- Wired: 40 windows of 15 clips of 16000 bytes with awaits of 3–8 ms. Assert that the state reaches 15 fps, 384 px and stays there.

- [ ] **Step 2: Run the tests to make sure that they fail**

Run: `nix develop -c npx vitest run ui/src/room/modules/__tests__/filmstrip-rate-policy.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement the policy in `ui/src/room/modules/filmstrip-rate-policy.ts`**

`chooseByEstimate`, the one algorithm the tests do not determine on their own:
```
budgetMs   = voiceSending ? 60 : 150
cap        = capacityBytesPerSec
videoCap   = voiceSending ? cap - 64000/8 : cap   (floor at 1)
side       = largest AUTO_SIDE ≤ maxSide with clipBytesModel(side)/cap*1000 ≤ budgetMs, else 128
fpsAt(s)   = largest FPS_STEP ≤ maxFps with fps × (perSendMs + clipBytesModel(s)/videoCap*1000) ≤ 0.8 × 1000, else 1
while fpsAt(side) < 6 and side > 128: side = next smaller AUTO_SIDE
return { fps: fpsAt(side), side }
```
A null `perSendMs` counts as 0. Capacity update: each clip sample with `awaitMs - perSendMs ≥ 50` gives `bytes / ((awaitMs - perSendMs) / 1000)`. A null estimate takes the sample. Otherwise the estimate becomes `0.7 × old + 0.3 × sample`. The clip-bytes average uses the same 0.7/0.3 weights. If the side changes, it resets. Write one doc header naming the replaced mechanism (none: new send-pacing control, the cadence gate stays the last resort) and the NOT-liveness declaration.

- [ ] **Step 4: Run the tests to make sure that they pass**

Run: `nix develop -c npx vitest run ui/src/room/modules/__tests__/filmstrip-rate-policy.test.ts ui/src/__tests__/no-ambient-clock.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/modules/filmstrip-rate-policy.ts ui/src/room/modules/__tests__/filmstrip-rate-policy.test.ts ui/src/__tests__/no-ambient-clock.test.ts
git commit -m "feat(filmstrip): rate policy from send timings, voice first"
```

### Task 2: Send timing and the one-in-flight cap

**Files:**
- Create: `ui/src/room/modules/send-timing.ts`
- Modify: `ui/src/room/modules/video-filmstrip.ts` (`_handleClipFromWorker`, `stopCapture`, the `stats` arm of `_onWorkerMessage`)
- Modify: `ui/src/room/modules/voice.ts` (the three `sendModuleData('voice', …)` calls in `handleEncodedChunk`)
- Test: `ui/src/room/modules/__tests__/filmstrip-send-cap.test.ts` (jsdom, fake store in the style of `filmstrip-rx-logging.test.ts`)
- Modify: `ui/src/__tests__/no-ambient-clock.test.ts` (add `send-timing.ts`)

**Interfaces:**
- Consumes: `SendSample` from Task 1.
- Produces:
  ```ts
  export class SendTimings {
    timeSend(kind: 'voice' | 'filmstrip', bytes: number, now: () => number, p: Promise<unknown>): Promise<void>;
    drain(): { voice: SendSample[]; filmstrip: SendSample[] };
  }
  export const signalsSendTimings: SendTimings; // the one shared instance
  ```
  On `FilmstripController`: `FILMSTRIP_MAX_SENDS_IN_FLIGHT = 1` and `FILMSTRIP_SEND_STALL_MS = 5000` exported from `video-filmstrip.ts`. A private per-window `dropped` counter that Task 3 reads.

- [ ] **Step 1: Write the failing tests**

The fake store's `sendModuleData` returns a promise that the test resolves by hand. Its `signalsCadence()` returns `{ mode: 'full' }`, and `_signalsTargets` is a readable store with one peer. Its `clock.now` reads a counter that the test advances.
- `a second clip while one is in flight is dropped`: deliver two clips through the worker-message path. `sendModuleData` is called once.
- `a dropped clip consumes no seq`: resolve the first send, deliver a third clip. The sent payloads carry `seq` 0 and 1.
- `the slot frees when the send settles`: resolve, deliver. Two calls.
- `a stalled send is abandoned after FILMSTRIP_SEND_STALL_MS`: never resolve. Advance the clock 5001 ms. Deliver a clip. It is sent, and the window's dropped count is 1 (Review Focus 2).
- Negative control `with the cap off, both clips queue`: the test sets the cap to `Infinity` through a test-only setter `__setMaxSendsInFlightForTest(n)`. Two calls. This proves the fake can show the bug the cap prevents.
- `SendTimings` records `{ bytes, awaitMs }` for a settled send and an empty drain after a drain.
- `voice sends are timed`: drive one voice batch through `handleEncodedChunk`'s batch path with a fake store. `signalsSendTimings.drain().voice` has one sample.

- [ ] **Step 2: Run the tests to make sure that they fail**

Run: `nix develop -c npx vitest run ui/src/room/modules/__tests__/filmstrip-send-cap.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

In `_handleClipFromWorker`, after the cadence gate and before `this.seq++`: if a send is in flight and started less than `FILMSTRIP_SEND_STALL_MS` ago, increment `dropped` and return. A stalled send frees the slot and also increments `dropped`. Wrap the send in `signalsSendTimings.timeSend('filmstrip', body.length, () => this._clock.now(), …)`. In voice, wrap each `sendModuleData` the same way with kind `'voice'` and the payload string's length. `stopCapture` clears the in-flight marker.

- [ ] **Step 4: Run the tests to make sure that they pass**

Run: `nix develop -c npx vitest run ui/src/room/modules/__tests__/ ui/src/__tests__/no-ambient-clock.test.ts`
Expected: PASS, including `voice-batch.test.ts`.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/modules/send-timing.ts ui/src/room/modules/video-filmstrip.ts ui/src/room/modules/voice.ts ui/src/room/modules/__tests__/filmstrip-send-cap.test.ts ui/src/__tests__/no-ambient-clock.test.ts
git commit -m "feat(filmstrip): cap sends in flight at one; time voice and clip sends"
```

### Task 3: Auto and Fixed rate modes in the controller

**Files:**
- Modify: `ui/src/room/modules/video-filmstrip.ts`
- Test: `ui/src/room/modules/__tests__/filmstrip-rate-mode.test.ts` (jsdom)

**Interfaces:**
- Consumes: Task 1's `decideFilmstripRate`, `initialRateState`, `FILMSTRIP_FPS_STEPS`, `FILMSTRIP_AUTO_SIDES`. Task 2's `signalsSendTimings` and the `dropped` counter.
- Produces, on `filmstripController`:
  ```ts
  export type FilmstripRateMode =
    | { mode: 'auto'; maxFps: FilmstripFps; maxSide: FilmstripCaptureSize }
    | { mode: 'fixed'; fps: FilmstripFps; side: FilmstripCaptureSize };
  setRateMode(m: FilmstripRateMode): void;
  getRateMode(): FilmstripRateMode;          // default { mode: 'auto', maxFps: 15, maxSide: 384 }
  getSendingRate(): { fps: number; side: number }; // what the worker is set to now
  ```
  `FILMSTRIP_FPS_OPTIONS` becomes `[1, 2, 3, 4, 5, 6, 8, 10, 12, 15]` and `FILMSTRIP_CAPTURE_SIZES` becomes `[48, 64, 96, 128, 160, 192, 256, 320, 384]`. The comment calling 8 fps unreliable is deleted. `setFps`/`setCaptureSide`/`getFps`/`getCaptureSide` stay in this task as thin wrappers over the rate mode, so `room-view.ts` still compiles. Task 4 moves their only caller, `room-view.ts`, to the new API and deletes them.

- [ ] **Step 1: Write the failing tests**

Drive the controller with a fake worker (an object with a `postMessage` spy) and fake `stats` messages.
- `default is Auto with max 15/384 and starts at 6/192`.
- `a congested stats window steps the worker down`: queue a drop, post a `stats` message. The spy received `setFps` or `setCaptureSide` with a lower value.
- `a rate change logs one FilmstripRateChange custom log` with `from`, `to`, `reason`, `perSendMs`, `capacityBps`, `busyFraction` and `dropped` in its text. A hold logs nothing.
- `Fixed mode posts the fixed values and the policy does not move them` across a congested window, while the cap still drops (Task 2 behaviour unchanged).
- `lowering the Auto max applies at once`: at 12/256, `setRateMode({ mode: 'auto', maxFps: 8, maxSide: 192 })` posts both values immediately (Review Focus 3).
- `a new capture starts at the start point`: after a step up and `stopCapture()`, the next capture's `start` message carries 6 fps and 192 px (Review Focus 4).
- `a window with voice sends uses the voice budget, one without uses 150 ms` (Review Focus 5): two windows with the same clip samples, with and without a voice sample, give different decisions where Task 1's rows say they differ.

- [ ] **Step 2: Run the tests to make sure that they fail**

Run: `nix develop -c npx vitest run ui/src/room/modules/__tests__/filmstrip-rate-mode.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

The `stats` arm drains `signalsSendTimings`. It builds the `RateWindow` from the drained samples, the `dropped` counter and the stats window length. In Auto mode it runs `decideFilmstripRate` and posts `setFps`/`setCaptureSide` for each changed dimension. It logs `FilmstripRateChange` through `store.logger.logCustomMessage`, the same pipeline as `FilmstripRx`. Then it resets `dropped`. Keep the existing `[filmstrip tx]` console line.

- [ ] **Step 4: Run the tests to make sure that they pass**

Run: `nix develop -c npm run verify`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/modules/video-filmstrip.ts ui/src/room/modules/__tests__/filmstrip-rate-mode.test.ts
git commit -m "feat(filmstrip): Auto rate mode by default, Fixed as the override"
```

### Task 4: The settings row

**Files:**
- Modify: `ui/src/room/room-view.ts` (`_renderCarrierSelector`, the fps and px selects at about lines 1694–1780)
- Test: `ui/src/__tests__/filmstrip-rate-row.test.ts` (jsdom, in the style of `audio-output-rows.test.ts`)

**Interfaces:**
- Consumes: Task 3's `setRateMode`, `getRateMode`, `getSendingRate`, `FILMSTRIP_FPS_OPTIONS`, `FILMSTRIP_CAPTURE_SIZES`.

- [ ] **Step 1: Write the failing tests**

- `Auto is selected by default and shows two max selects at 15 and 384`.
- `the row shows what is sent now`: with `getSendingRate()` stubbed to `{ fps: 8, side: 192 }`, the row text contains `now 8 fps · 192 px`.
- `choosing Fixed shows fps and px selects and calls setRateMode with mode fixed`.
- `changing a max select calls setRateMode with the new max`.

- [ ] **Step 2: Run the tests to make sure that they fail**

Run: `nix develop -c npx vitest run ui/src/__tests__/filmstrip-rate-row.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Delete the four wrappers from Task 3. Replace the fps and px selects with: a mode select (`Auto`, `Fixed`). In Auto, "max fps" and "max px" selects over `FILMSTRIP_FPS_OPTIONS` and the Auto sizes, then the `now … fps · … px` text. In Fixed, the fps and px selects over `FILMSTRIP_FPS_OPTIONS` and `FILMSTRIP_CAPTURE_SIZES`. The readout refreshes on the existing presence tick render. No new subscription.

- [ ] **Step 4: Run the gate**

Run: `nix develop -c npm run verify`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/room-view.ts ui/src/__tests__/filmstrip-rate-row.test.ts
git commit -m "feat(filmstrip): Auto/Fixed rate controls in the settings row"
```

### Task 5: Field build, field test and doc sync

**Files:**
- Modify: `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`
- Modify: `CLAUDE.md` (one "True today" bullet)

- [ ] **Step 1: Amend the spec to match what landed**

D4: the rate change is a custom log `FilmstripRateChange` through `logCustomMessage`, like `FilmstripRx`, not a `SIMPLE_EVENT_TAXONOMY` event. D1: add `FILMSTRIP_SEND_STALL_MS`. Add `send-timing.ts` as the timing home. Mark each decision landed or landed-with-amendment.

- [ ] **Step 2: Build and hand over the field build**

Run: `nix develop -c npm run package`, then make sure that `hc dna hash dnas/presence/workdir/presence.dna` is `uhC0k11zzN8P-HIHXZ20o5044K9-c14di6Mfs8N1gV0Oc_hWVaCG2` (unchanged from 0.17.1). Copy `workdir/presence.webhapp` to `~/Downloads/presence-0.17.1-filmstrip-auto.webhapp`. Restore the previous `workdir/presence.webhapp` afterwards.

- [ ] **Step 3: Field test (owner-run)**

Repeat the 2026-11-19 cellular run in Auto with the default maximums, mic on. The run passes on three conditions. The desktop's `[filmstrip rx]` transit stays under 2 s. No clip arrives more than a few seconds after the sender turns video off. The sender logs `FilmstripRateChange` to a level at or below 12 fps · 128 px. Record the result in the spec.

- [ ] **Step 4: CLAUDE.md bullet**

Add one dated "True today" bullet. It names the one-in-flight cap in `video-filmstrip.ts` and `decideFilmstripRate` in `filmstrip-rate-policy.ts` as the one filmstrip rate authority, pinned in its test. It names `send-timing.ts` as the one send-timing home and records the third declared divergence from `packages/signals-media`. It ends with the field result, or "not field-verified at landing".

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md CLAUDE.md
git commit -m "docs: filmstrip send backpressure landed; spec and CLAUDE.md synced"
```
