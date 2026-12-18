# Screen Share Over Signals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A screen share reaches every present peer that has no WebRTC screen link. It travels as paced JPEG frames over the Holochain direct-signal channel, through a second `FilmstripCarrier`.

**Architecture:** `@lightningrodlabs/signals-media` gains a `FilmstripProfile` (aspect-preserving frames, a screen ladder, frames split into chunks), a level ceiling and a send-timing tee, and ships as 0.4.0. Presence adds a screen carrier adapter, a capability-gated target set and a reconciler on the screen-share intent. The share frame gains a canvas element beside the WebRTC `<video>`.

**Tech Stack:** TypeScript, Lit, Svelte stores, vitest (node and jsdom), Playwright in Chromium, npm workspaces. Run every command through `nix develop -c`.

**Spec:** `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`. The plan argues from it. Read both.

**Branch:** `feat/screen-share-signals`, worktree `presence-screen-share-signals`, stacked on `fix/standalone-webkit-fixes` at `ac4bad1` with `main-0.7` (0.17.5) merged in. That branch supplies `StreamsStoreDeps.webrtcSupported` and the capability filter in `StreamsStore._initialConversationPayload` (`ui/src/streams-store.ts:2206-2216`).

## Global Constraints

- Every command runs as `nix develop -c <command>` from the worktree root. The ui typecheck needs a built package: `npm run verify` builds it first.
- Package changes are additive to the public API except one rename, `FilmstripHost.acquireCamera` to `acquireVideo` (spec D3, C3). The version is 0.4.0.
- The camera carrier's behavior does not change: `CAMERA_FILMSTRIP_PROFILE` reproduces 0.3.0 exactly, and every existing package suite passes unchanged (spec D1).
- Screen profile values (spec D1): `geometry: 'fit'`, `sides: [480, 640, 800, 960, 1280]`, `fpsSteps: [0.5, 1, 2, 3, 5]`, `start: { fps: 1, side: 800 }`, `maxFps: 5`, `maxSide: 1280`, `jpegQuality: 0.6`, `contentHint: 'detail'`, `chunkBytes: SCREEN_CHUNK_BYTES`, `prefer: 'size'`.
- Chunking constants (spec D4): `SCREEN_CHUNK_BYTES` 8192 base64 characters, `FILMSTRIP_ASSEMBLY_TTL_MS` 10 000, `FILMSTRIP_ASSEMBLY_MAX_CLIPS` 4, `FILMSTRIP_MAX_PARTS` 64, `FILMSTRIP_MAX_EDGE` 2048. Each doc comment names what it serves and says NOT liveness (working agreement 2).
- Capability (spec D5): `CAP_SCREEN_FILMSTRIP = 'screen-filmstrip-v1'`, in `WIRE_CAPS`. It gates the sender's target set, never the parse.
- Module ids (spec D6): `screen-filmstrip` and `screen-filmstrip-rx`. `MODULE_ID_BY_KIND` in `signals-media-host.ts` is unchanged.
- Camera ceiling while the screen captures (spec D7): `{ fps: 1, side: 128 }`.
- Every new decision is a pure function with a table test (spec G5). New policy files go into the `no-ambient-clock` pin of their workspace.
- Prose and comments cite files and tests, not commit hashes. Commit messages carry no Claude attribution.
- Each task ends with an adversarial review by a session that did not write it (working agreement 9).

## Stage 0 precondition (owner-run)

Spec section 8, Stage 0: the owner checks `getDisplayMedia` on WebKitGTK and measures one 960 px JPEG of a text screen at quality 0.6. Task 1 needs the measured `bytesModel`. If the number is not available when Task 1 runs, Task 1 writes `{ side: 960, bytes: 40_000, exponent: 1.32 }` with the comment `estimate from spec C2, replaced by the Stage 0 measurement`, and Task 17 replaces it. Tests that depend on the model use their own fixed test profile, so the replacement changes no test.

## Deviations from the spec (the plan's calls, folded into the spec in Task 17)

- D1 says `setRateMode`'s Auto fallback becomes `profile.start.fps`. The plan uses `profile.fpsSteps[0]`, which equals today's literal `1` for the camera (zero camera change) and is the screen ladder's floor. `start.fps` is 6 for the camera, in a branch the camera cannot reach.
- D1 says nothing about the size hold under `prefer: 'size'`. When no target is searching, the plan keeps `FILMSTRIP_SIZE_CHANGE_MIN_MS` for a step UP in side, as the fps-preferring chooser does. A rate near a size limit then does not move the size on every report.
- D4's limits on `w` and `h` (at most `FILMSTRIP_MAX_EDGE`) apply to every clip, chunked or whole. The camera's largest side is 384, so the camera is unaffected.

## Review Focus

1. A sender changes `parts` for one `seq` mid-clip (part 0 says 3, part 1 says 5). The assembler must drop the mismatching part, never grow or shrink the array. Pinned in Task 5.
2. A clip of exactly `SCREEN_CHUNK_BYTES` characters goes out whole, with no `part`/`parts`. One character more goes out as two parts. Pinned in Task 5.
3. The share ends from outside the app (the capture track's `ended` event), not from the button. The screen capture must stop and the camera ceiling must lift. Pinned in Task 12.
4. A viewer's WebRTC screen link connects while a chunked frame is half assembled, then the link drops again. The half frame must expire by the TTL and never paint over the live picture. Pinned in Task 5 (TTL and newer-seq drop) and Task 14 (the element mounts fresh and paints only complete frames).
5. The sharer has the camera on over signals too. Camera clips must keep flowing at the low level while the screen captures, and the user's rate setting must read unchanged. Pinned in Task 6 and Task 12.

---

## Part 1: the package (Stage 1, `packages/signals-media`)

Package test command: `nix develop -c npm test -w packages/signals-media -- <file name>`. Typecheck: `nix develop -c npm run typecheck -w packages/signals-media`.

### Task 1: `FilmstripProfile` and the profile-driven policy

**Files:**
- Create: `packages/signals-media/src/filmstrip-profile.ts`
- Modify: `packages/signals-media/src/filmstrip-rate-policy.ts`
  - the ladder constants at lines 26-28 and `MODEL_BYTES_AT_192`/`MODEL_EXPONENT` at 67-69
  - `initialRateState` 155, `clipBytesModel` 168, `chooseByEstimate` 176, `levelForDemand` 252, `followDemand` 300
  - `decideFilmstripRate` 321, `levelBps` 499, `maxLevelBps` 508, `chooseEncodeLevel` 535
- Modify: `packages/signals-media/src/filmstrip-target-link.ts:75-100` (`FILMSTRIP_START_BPS`, `DEFAULT_TARGET_LINK_PARAMS`)
- Modify: `packages/signals-media/src/filmstrip-feedback-policy.ts:186-189` (`feedbackStaleMs`)
- Modify: `packages/signals-media/src/index.ts` (exports)
- Modify: `packages/signals-media/src/__tests__/no-ambient-clock.test.ts:14` (add `filmstrip-profile.ts`)
- Create: `packages/signals-media/src/__tests__/profiles.ts` (the shared `SCREEN_TEST` profile)
- Test: `packages/signals-media/src/__tests__/filmstrip-profile.test.ts`

**Interfaces:**
- Produces, in `filmstrip-profile.ts`:
  ```ts
  export type FilmstripGeometry = 'square' | 'fit';
  export type FilmstripLevel = { fps: number; side: number };
  export type FilmstripBytesModel = { side: number; bytes: number; exponent: number };
  export interface FilmstripProfile {
    geometry: FilmstripGeometry;
    sides: readonly number[];
    fpsSteps: readonly number[];
    start: FilmstripLevel;
    maxFps: number;
    maxSide: number;
    bytesModel: FilmstripBytesModel;
    jpegQuality: number;
    contentHint: 'motion' | 'detail';
    chunkBytes: number | null;
    prefer: 'fps' | 'size';
  }
  export const CAMERA_FILMSTRIP_PROFILE: FilmstripProfile;   // sides [128,160,192,256,320,384], fpsSteps [1,2,3,4,5,6,8,10,12,15], start {6,192}, max 15/384, bytesModel {192, 6400, 1.32}, 0.6, 'motion', null, 'fps'
  export const SCREEN_CHUNK_BYTES = 8192;
  export const SCREEN_FILMSTRIP_PROFILE: FilmstripProfile;   // the Global Constraints values
  /** The bytes the transmit-time budgets measure: the chunk's JPEG bytes (3/4 of `chunkBytes`) or the whole clip. */
  export function budgetUnitBytes(profile: FilmstripProfile, clipBytes: number): number;
  ```
- Produces, in `__tests__/profiles.ts`: `export const SCREEN_TEST: FilmstripProfile = { ...SCREEN_FILMSTRIP_PROFILE, bytesModel: { side: 960, bytes: 40_000, exponent: 1.32 } }`. Every package test that needs the screen profile imports this one, so Stage 0's value changes no test.
- Produces, in `filmstrip-rate-policy.ts`: every function below takes the profile as a trailing optional parameter that defaults to `CAMERA_FILMSTRIP_PROFILE`. Where it read the module constants, it reads `profile.sides`, `profile.fpsSteps`, `profile.start`, `profile.bytesModel` and `budgetUnitBytes`. The signatures: `initialRateState(maxFps, maxSide, profile?)`, `clipBytesModel(side, ref, model?: FilmstripBytesModel)`, `chooseByEstimate(estimate, voiceSending, maxFps, maxSide, profile?)`, `levelBps(fps, side, ref, profile?)`, `maxLevelBps(maxFps, maxSide, ref, profile?)`, `decideFilmstripRate({ ..., profile? })`, `chooseEncodeLevel({ ..., profile? })`, `followDemand({ ..., profile? })`. In `clipBytesModel` the exponent comes from `model`. When `ref` is given, the reference side and bytes come from `ref`. `FILMSTRIP_FPS_STEPS`, `FILMSTRIP_AUTO_SIDES` and `FILMSTRIP_START` stay exported and equal the camera profile's members.
- Produces, in `filmstrip-target-link.ts`: `targetLinkParamsFor(profile: FilmstripProfile): TargetLinkParams`. For `CAMERA_FILMSTRIP_PROFILE` it returns `DEFAULT_TARGET_LINK_PARAMS` (its `startBps` is already the start-level derivation and `minBps` the named constant). For any other profile: `startBps = start.fps * clipBytesModel(start.side, null, bytesModel) * 8`, `minBps = fpsSteps[0] * clipBytesModel(sides[0], null, bytesModel) * 8`, other fields from the default.
- Produces, in `filmstrip-feedback-policy.ts`: `feedbackStaleMs(sendFps: number, minFps = 1): number`, clamping at `minFps` instead of the literal 1.

Budget unit rule (spec D1, last paragraph): in `chooseByEstimate` the side test `(bytes(s) / cap) * 1000 <= budgetMs` becomes `(budgetUnitBytes(profile, bytes(s)) / cap) * 1000 <= budgetMs`, and `fpsAt`'s per-clip await is `perSend * partsOf(bytes(s)) + (bytes(s) / videoCap) * 1000` where `partsOf = ceil(bytes / unit)`. In `chooseEncodeLevel` rule 1 the fit test uses `budgetUnitBytes(profile, bytes(s))`. If `profile.prefer === 'fps'`, the chooser reads `FILMSTRIP_PREFERRED_MIN_FPS`, `FILMSTRIP_SIZE_DOWN_FPS` and `FILMSTRIP_SIZE_UP_FPS`. Otherwise it does not read them.

Size preference rule (spec D1): when `profile.prefer === 'size'`, `chooseEncodeLevel` runs three steps after rule 1. First it picks the largest side at most `blockSide` and `topSide` with `fpsSteps[0] * bytes(side) * 8 <= demand.bps`, else `sides[0]`. If the side is a step up and `searching` is false, it holds the side for `FILMSTRIP_SIZE_CHANGE_MIN_MS` (reason `size-hold`). Then it picks the largest step at most `topFps` with `step * bytes(side) * 8 <= demand.bps`, else `fpsSteps[0]`. Reasons: `demand-size-up`/`demand-size-down`/`demand-fps`/`at-max`/`steady` as in the fps chooser.

- [ ] **Step 1: Write the failing tests**

`filmstrip-profile.test.ts`, importing `SCREEN_TEST` from `./profiles`:

```ts
describe('the camera profile is 0.3.0', () => {
  it('equals the module constants', () => {
    expect(CAMERA_FILMSTRIP_PROFILE.sides).toEqual([...FILMSTRIP_AUTO_SIDES]);
    expect(CAMERA_FILMSTRIP_PROFILE.fpsSteps).toEqual([...FILMSTRIP_FPS_STEPS]);
    expect(CAMERA_FILMSTRIP_PROFILE.start).toEqual(FILMSTRIP_START);
    expect(clipBytesModel(384, null)).toBe(clipBytesModel(384, null, CAMERA_FILMSTRIP_PROFILE.bytesModel));
    expect(targetLinkParamsFor(CAMERA_FILMSTRIP_PROFILE)).toBe(DEFAULT_TARGET_LINK_PARAMS);
    expect(budgetUnitBytes(CAMERA_FILMSTRIP_PROFILE, 9000)).toBe(9000);
  });
});
describe('the screen profile', () => {
  it('starts at 1 fps and 800 px', () => {
    const s = initialRateState(5, 1280, SCREEN_TEST);
    expect([s.fps, s.side]).toEqual([1, 800]);
  });
  it('derives its link parameters from the start level and the model', () => {
    const p = targetLinkParamsFor(SCREEN_TEST);
    expect(p.startBps).toBeCloseTo(1 * clipBytesModel(800, null, SCREEN_TEST.bytesModel) * 8, 0);
    expect(p.minBps).toBeCloseTo(0.5 * clipBytesModel(480, null, SCREEN_TEST.bytesModel) * 8, 0);
    expect(p.cutFraction).toBe(DEFAULT_TARGET_LINK_PARAMS.cutFraction);
  });
  it('measures the chunk, not the clip', () => {
    expect(budgetUnitBytes(SCREEN_TEST, 40_000)).toBe(6144);
    expect(budgetUnitBytes(SCREEN_TEST, 5000)).toBe(5000);
  });
  it('a 0.5 fps sender has a longer stale window; the camera floor is unchanged', () => {
    expect(feedbackStaleMs(0.5, 0.5)).toBe(4 * 2000 + FILMSTRIP_FEEDBACK_WINDOW_MS);
    expect(feedbackStaleMs(0.5)).toBe(feedbackStaleMs(1));
  });
});
describe('chooseEncodeLevel with prefer: size', () => {
  const bytes = (side: number) => clipBytesModel(side, null, SCREEN_TEST.bytesModel);
  const rate = (fps: number, side: number) => fps * bytes(side) * 8;
  const choose = (bps: number, current: FilmstripLevel, searching = true, lastSizeChangeAtMs: number | null = null) =>
    chooseEncodeLevel({ demand: { bps, searching, ceilingsBps: [] }, current, lastSizeChangeAtMs, nowMs: 100_000, maxFps: 5, maxSide: 1280, clipBytes: null, profile: SCREEN_TEST });
  const rows: Array<[string, number, FilmstripLevel, FilmstripLevel]> = [
    ['the largest side whose lowest step fits, then the highest step at it', rate(1, 1280) * 1.01, { fps: 1, side: 800 }, { fps: 1, side: 1280 }],
    ['a rate that fits only the smallest side at the lowest step', rate(0.5, 480) * 1.01, { fps: 1, side: 800 }, { fps: 0.5, side: 480 }],
    ['a rate under the smallest level stays at the smallest level', rate(0.5, 480) * 0.5, { fps: 1, side: 800 }, { fps: 0.5, side: 480 }],
    ['the top level when the rate covers it', rate(5, 1280) * 1.1, { fps: 5, side: 1280 }, { fps: 5, side: 1280 }],
  ];
  for (const [name, bps, current, expected] of rows) {
    it(name, () => {
      const r = choose(bps, current);
      expect([r.fps, r.side]).toEqual([expected.fps, expected.side]);
    });
  }
  it('a step up in side waits for the size hold when no target searches', () => {
    const r = choose(rate(1, 1280) * 1.01, { fps: 1, side: 800 }, false, 100_000 - 1000);
    expect(r.side).toBe(800);
    expect(r.reason).toBe('size-hold');
  });
  it('rule 1 measures the chunk: a 300 kbps ceiling allows 1280 px', () => {
    const r = chooseEncodeLevel({ demand: { bps: rate(5, 1280), searching: true, ceilingsBps: [300_000] }, current: { fps: 1, side: 800 }, lastSizeChangeAtMs: null, nowMs: 100_000, maxFps: 5, maxSide: 1280, clipBytes: null, profile: SCREEN_TEST });
    expect(r.side).toBe(1280);   // 6144 B * 8 / 300 kbps = 164 ms, under FILMSTRIP_CLIP_BLOCK_MAX_MS
  });
  it('negative control: with the camera profile a 100 kbps ceiling blocks 384 px', () => {
    const r = chooseEncodeLevel({ demand: { bps: 10_000_000, searching: true, ceilingsBps: [100_000] }, current: { fps: 6, side: 192 }, lastSizeChangeAtMs: null, nowMs: 100_000, maxFps: 15, maxSide: 384, clipBytes: null });
    expect(r.side).toBeLessThan(384);
  });
});
describe('chooseByEstimate with the screen profile', () => {
  const estimate = { recentAwaits: [], perSendMs: 5, capacityBytesPerSec: 125_000, clipBytes: null };   // 1 Mbps
  it('fits the chunk in the voice budget and derives fps from the whole frame', () => {
    const r = chooseByEstimate(estimate, true, 5, 1280, SCREEN_TEST)!;
    expect(r.side).toBe(1280);   // 6144 / 125000 * 1000 = 49 ms, under 60
    expect(r.fps).toBeLessThanOrEqual(5);
  });
  it('negative control: the camera profile at the same link gives the 0.3.0 answer', () => {
    const r = chooseByEstimate(estimate, true, 15, 384)!;
    expect([r.fps, r.side]).toEqual(PINNED);   // PINNED: run this call at the branch base first and write its answer here
  });
});
```

For the last case, run `chooseByEstimate` at the branch base and pin the value it gives. The case is then a regression pin and not a guess.

- [ ] **Step 2: Run the tests to see them fail**

Run: `nix develop -c npm test -w packages/signals-media -- filmstrip-profile`
Expected: FAIL, `filmstrip-profile.ts` not found.

- [ ] **Step 3: Implement**

Create `filmstrip-profile.ts` with the Interfaces block. Move the three ladder constants' values into `CAMERA_FILMSTRIP_PROFILE`. Make `FILMSTRIP_FPS_STEPS`/`FILMSTRIP_AUTO_SIDES`/`FILMSTRIP_START` in `filmstrip-rate-policy.ts` read from it. Keep `as const` typing where tests rely on the literal unions. Thread `profile` through the eight functions. Replace every `FILMSTRIP_AUTO_SIDES`/`FILMSTRIP_FPS_STEPS`/`FILMSTRIP_START` read inside them with the profile's member. `clipBytesModel`'s exponent comes from the model. Add `targetLinkParamsFor` and the `minFps` parameter. Export the new names from `index.ts`. Add `filmstrip-profile.ts` to the pin list.

- [ ] **Step 4: Run the package suite**

Run: `nix develop -c npm test -w packages/signals-media && nix develop -c npm run typecheck -w packages/signals-media`
Expected: every existing suite passes unchanged, the new suite passes. `api-doc.test.ts` fails on undocumented exports: add a `### \`FilmstripProfile\`` section and one per new export to `API.md` (profile members, `budgetUnitBytes`, `targetLinkParamsFor`, the two profile constants, `SCREEN_CHUNK_BYTES`).

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src/filmstrip-profile.ts packages/signals-media/src/filmstrip-rate-policy.ts packages/signals-media/src/filmstrip-target-link.ts packages/signals-media/src/filmstrip-feedback-policy.ts packages/signals-media/src/index.ts packages/signals-media/src/__tests__/profiles.ts packages/signals-media/src/__tests__/filmstrip-profile.test.ts packages/signals-media/src/__tests__/no-ambient-clock.test.ts packages/signals-media/API.md
git commit -m "feat(signals-media): filmstrip profile, the policy reads its ladders and measures the chunk"
```

### Task 2: the worker's `fit` geometry

**Files:**
- Modify: `packages/signals-media/src/filmstrip-worker.ts` (`FrameMessage` at 46-53, `encodeFrame` at 105-170)
- Test: `packages/signals-media/src/__tests__/filmstrip-worker-geometry.test.ts`

**Interfaces:**
- `FrameMessage` gains `geometry: 'square' | 'fit'` and `jpegQuality: number`. Absent `geometry` reads as `'square'`, absent `jpegQuality` as 0.6 (a carrier built from the inlined source of an older build).
- Produces: `export function fitDimensions(bw: number, bh: number, side: number): { w: number; h: number }`, exported from the worker file. The worker file stays import-free: `scripts/gen-inline-sources.mjs` inlines it verbatim as a Blob URL worker, where a relative import cannot resolve.
- The clip message's `w` and `h` are the canvas's real size (the fit size in `fit`, `side` by `side` in `square`).

- [ ] **Step 1: Write the failing test**

```ts
import { vi, describe, it, expect, beforeAll } from 'vitest';
let fitDimensions: (bw: number, bh: number, side: number) => { w: number; h: number };
beforeAll(async () => {
  // The worker assigns `self.onmessage` at load; node has no `self`.
  vi.stubGlobal('self', { postMessage: () => {} });
  ({ fitDimensions } = await import('../filmstrip-worker.js'));
});
describe('fitDimensions', () => {
  it('scales the long edge to side and keeps the ratio', () => {
    expect(fitDimensions(1600, 900, 800)).toEqual({ w: 800, h: 450 });
    expect(fitDimensions(900, 1600, 800)).toEqual({ w: 450, h: 800 });
  });
  it('rounds each edge down to even', () => {
    const { w, h } = fitDimensions(1601, 900, 800);
    expect(w % 2).toBe(0);
    expect(h % 2).toBe(0);
    expect(w).toBeLessThanOrEqual(800);
  });
  it('never returns an edge under 2', () => {
    expect(fitDimensions(4000, 1, 800).h).toBe(2);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `nix develop -c npm test -w packages/signals-media -- filmstrip-worker-geometry`
Expected: FAIL, `fitDimensions` is not exported.

- [ ] **Step 3: Implement**

In `encodeFrame`: compute `{ w, h }` as `fitDimensions(bw, bh, wanted)` for `fit`, `{ side, side }` for `square`. If `w` or `h` changes, recreate the `OffscreenCanvas` (today the test is on `side` alone). Draw the whole bitmap into `(0, 0, w, h)` in `fit`, the center crop in `square`. Pass `msg.jpegQuality ?? JPEG_QUALITY` to `convertToBlob`. Post `w` and `h`. Update the protocol comment at the top of the file (`{ type: 'frame', bitmap, t0, capturePeriodMs, captureSide, geometry, jpegQuality }`).

- [ ] **Step 4: Run the tests, rebuild the inlined source**

Run: `nix develop -c npm test -w packages/signals-media && nix develop -c npm run build -w packages/signals-media`
Expected: PASS. The build regenerates `dist/inline-sources.generated.js` from the new worker.

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src/filmstrip-worker.ts packages/signals-media/src/__tests__/filmstrip-worker-geometry.test.ts
git commit -m "feat(signals-media): the worker fits a frame to its long edge and reports the real size"
```

### Task 3: the carrier takes a profile

**Files:**
- Modify: `packages/signals-media/src/filmstrip-carrier.ts`
  - `FilmstripRateMode` 119-123, class fields 287-362, `_startCapture` 506-570, `_postFrameToWorker` 572-587
  - `_handleClipFromWorker`'s `syncTargets` 670, `_maxBps` 712, `_onStatsWindow` 752-791, `receiveFeedback` 796-820
  - `_applyRate` 869, `_resetRateForNewCapture` 881, `setRateMode` 902-919
- Test: `packages/signals-media/src/__tests__/filmstrip-profile-carrier.test.ts`

**Interfaces:**
- `export class FilmstripCarrier { constructor(readonly profile: FilmstripProfile = CAMERA_FILMSTRIP_PROFILE) }`.
- `FilmstripRateMode` becomes `{ mode: 'auto'; maxFps: number; maxSide: number } | { mode: 'fixed'; fps: number; side: number }`. `FilmstripFps` and `FilmstripCaptureSize` stay exported for Presence's Fixed menu (`ui/src/room/room-view.ts:78-79`), and their literals are assignable to `number`, so Presence compiles unchanged.
- The default rate mode is `{ mode: 'auto', maxFps: profile.maxFps, maxSide: profile.maxSide }`. `_rateState` starts from `initialRateState(profile.maxFps, profile.maxSide, profile)`. `_captureSide` starts at `profile.start.side` and `_capturePeriodMs` at `Math.round(1000 / profile.start.fps)`.
- `_startCapture` sets `contentHint = profile.contentHint`. `_postFrameToWorker` adds `geometry: profile.geometry` and `jpegQuality: profile.jpegQuality` to the frame message.
- Every `syncTargets(...)` call passes `targetLinkParamsFor(this.profile)`. `_onStatsWindow` calls `feedbackStaleMs(this._sendingFps, this.profile.fpsSteps[0])` and passes `profile` to `decideFilmstripRate`. `receiveFeedback` and `_maxBps` pass it to `chooseEncodeLevel`/`levelBps`/`maxLevelBps`. `setRateMode` reads `profile.sides`/`profile.fpsSteps` and falls back to `profile.fpsSteps[0]`.

- [ ] **Step 1: Write the failing tests**

Model the file on `filmstrip-rate-mode.test.ts` (its `FakeWorker`, `makeHost`, `posted`, the sampler period spy). Import `SCREEN_TEST` from `./profiles`.

```ts
describe('a carrier built with the screen profile', () => {
  it('starts the sampler at a 1000 ms period and sends side 800 with geometry fit and quality 0.6', async () => {
    // bind, startCapture, deliver one sampler frame; assert sampler.start's period === 1000 and the posted frame message has { captureSide: 800, geometry: 'fit', jpegQuality: 0.6 }
  });
  it('marks the track contentHint detail', async () => { /* the acquired track's contentHint === 'detail' */ });
  it('setRateMode auto below the lowest step falls back to the ladder floor, 0.5 fps', () => {
    carrier.setRateMode({ mode: 'auto', maxFps: 0.25, maxSide: 1280 });
    expect(carrier.getSendingRate().fps).toBe(0.5);   // period 2000
  });
  it('fixed 0.5 fps is a 2000 ms period', () => { /* setRateMode fixed {0.5, 960}; sampler.setPeriod(2000) */ });
  it('new targets start at the screen start rate', () => {
    // deliver a clip to one target; carrier.getAckState(PEER).allowedBps === targetLinkParamsFor(SCREEN_TEST).startBps
  });
});
describe('negative control: the default carrier is the camera', () => {
  it('starts at 6 fps and 192 px with geometry square, quality 0.6 and contentHint motion', async () => { /* as above with new FilmstripCarrier() */ });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `nix develop -c npm test -w packages/signals-media -- filmstrip-profile-carrier`
Expected: FAIL, the constructor takes no argument and the frame message has no `geometry`.

- [ ] **Step 3: Implement** the Interfaces block. Replace every `FILMSTRIP_AUTO_SIDES`/`FILMSTRIP_FPS_OPTIONS` read in the class with the profile's members.

- [ ] **Step 4: Run the package suite and typecheck**

Run: `nix develop -c npm test -w packages/signals-media && nix develop -c npm run typecheck -w packages/signals-media`
Expected: PASS, existing suites unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src/filmstrip-carrier.ts packages/signals-media/src/__tests__/filmstrip-profile-carrier.test.ts
git commit -m "feat(signals-media): FilmstripCarrier takes a profile; rate mode is typed on number"
```

### Task 4: `acquireCamera` becomes `acquireVideo`

**Files:**
- Modify, in `packages/signals-media/`:
  - `src/types.ts:72`, `src/filmstrip-carrier.ts` (lines 61, 513, 523, 527)
  - `src/__tests__/fake-host.ts:65`, `src/__tests__/filmstrip-carrier-lifecycle.test.ts` (every `acquireCamera`), `src/__tests__/filmstrip-rate-mode.test.ts:39`
  - `examples/minimal-host.ts:112`, `examples/holochain-host.ts:231`, `testbed/ui/testbed.js:347`
  - `API.md` (lines 45, 381, 875), `GUIDE.md:196`, `CHANGELOG.md` (Unreleased, a `### Changed` row: breaking rename)
- Modify: `ui/src/room/modules/video-filmstrip.ts:30`, `ui/src/__tests__/peer-filmstrip-canvas.test.ts:16`, and any other `acquireCamera` under `ui/` (`grep -rn acquireCamera ui/src ui/harness`)
- `packages/signals-media/docs/design.md` is a dated design record. Leave it.

- [ ] **Step 1: Make the rename a compile error first**

Rename the member in `types.ts`. Run `nix develop -c npm run typecheck -w packages/signals-media`. Expected: errors at every caller listed above (the test that the list is complete).

- [ ] **Step 2: Rename every site**, including the carrier's two `console.error` strings (`'filmstrip: acquireVideo failed'`) and the lifecycle test that asserts them (`filmstrip-carrier-lifecycle.test.ts:441`).

- [ ] **Step 3: Run both workspaces**

Run: `nix develop -c npm run verify`
Expected: PASS (the ui typecheck runs against the rebuilt package).

- [ ] **Step 4: Commit**

```bash
git add -u packages/signals-media ui/src
git commit -m "feat(signals-media)!: FilmstripHost.acquireCamera is acquireVideo (the screen host returns the share track)"
```

### Task 5: a clip is sent in chunks

**Files:**
- Create: `packages/signals-media/src/filmstrip-chunking.ts`
- Modify: `packages/signals-media/src/filmstrip-carrier.ts` (export `FilmstripClipPayload`/`FilmstripStopPayload` at 151-174 with the two new optional members, `_postFrameToWorker` 572, `_handleClipFromWorker` 631-705, `receiveFrame` 1057-1100, `PeerFilmstripState` and `_resetPeerReceiveState` 1314)
- Modify: `packages/signals-media/src/__tests__/fixtures/wire.json` (case `filmstripChunk`), `packages/signals-media/src/__tests__/wire-fixture.test.ts`
- Modify: `packages/signals-media/src/index.ts`, `packages/signals-media/src/__tests__/no-ambient-clock.test.ts` (add `filmstrip-chunking.ts`)
- Test: `packages/signals-media/src/__tests__/filmstrip-chunking.test.ts`, `packages/signals-media/src/__tests__/filmstrip-chunk-carrier.test.ts`

**Interfaces:**
- Wire: `FilmstripClipPayload` gains `part?: number` (0-based) and `parts?: number`. Both present = a chunk. Both absent = a whole clip. Every part repeats `seq, ts, w, h, n, p, t0`. `data` is that part's slice. Key order on a part: `seq, ts, w, h, n, p, t0, part, parts, data`.
- Produces, in `filmstrip-chunking.ts`:
  ```ts
  export const FILMSTRIP_MAX_PARTS = 64;
  export const FILMSTRIP_MAX_EDGE = 2048;
  export const FILMSTRIP_ASSEMBLY_TTL_MS = 10_000;
  export const FILMSTRIP_ASSEMBLY_MAX_CLIPS = 4;
  export type ClipHeader = Omit<FilmstripClipPayload, 'data' | 'part' | 'parts' | 'kind'>;
  export type ChunkPayload = FilmstripClipPayload & { part: number; parts: number };
  export function isChunkPayload(p: FilmstripClipPayload): p is ChunkPayload;
  /** `parts` integer in 1..FILMSTRIP_MAX_PARTS, `part` integer in 0..parts-1, `data` a string. */
  export function validChunkFields(p: ChunkPayload): boolean;
  /** `w` and `h` integers in 1..FILMSTRIP_MAX_EDGE. Every clip, chunked or whole. */
  export function validEdges(p: { w: unknown; h: unknown }): boolean;
  /** One payload with no part/parts when data.length <= chunkBytes; else ceil(data.length / chunkBytes) parts. */
  export function chunkClip(header: ClipHeader, data: string, chunkBytes: number): FilmstripClipPayload[];
  export type AssemblyEntry = { header: ClipHeader; parts: Array<string | undefined>; received: number; firstAtMs: number };
  export type AssemblyState = ReadonlyMap<number, AssemblyEntry>;   // keyed by seq
  export function emptyAssembly(): AssemblyState;
  /** Pure. Drops entries older than the TTL, caps at FILMSTRIP_ASSEMBLY_MAX_CLIPS (oldest firstAtMs first), ignores a part whose `parts` differs from the entry's, ignores a repeated part. On completion removes the entry and every lower-seq entry and returns the whole clip. */
  export function assembleChunks(state: AssemblyState, chunk: ChunkPayload, nowMs: number): { state: AssemblyState; complete: FilmstripClipPayload | null };
  ```
- Carrier send, for a profile with `chunkBytes`: `_handleClipFromWorker` admits the frame per target by the whole body's byte count. That is one `admitClip` call and one `recordClipSent` call with the sum of the parts' body lengths. Then it sends the parts in order, one in flight, each through `timeSend('filmstrip', partBody.length, ...)`. The frame holds the `_sendsInFlight` token until the last part settles. A part unsettled for `FILMSTRIP_SEND_STALL_MS` abandons the rest of the frame and counts one drop (today's stall rule). While parts are pending, `_postFrameToWorker` closes the bitmap and returns. In that state `_handleClipFromWorker` returns on the in-flight test WITHOUT `_droppedThisWindow++`, and counts the sample in a new `_totals.skipped` counter for the stats log. For a profile with `chunkBytes: null` nothing changes.
- Carrier receive: after `JSON.parse` and before the geometry test, a clip that fails `validEdges` is dropped (warn once per peer, as the geometry test does). A chunk that fails `validChunkFields` is dropped the same way. A valid chunk goes to `assembleChunks` on `state.assembly` (a new `PeerFilmstripState` field, reset in `_resetPeerReceiveState`). An incomplete result records the part's wire bytes through `_recordArrival(peer, chunk.length, Date.now() - payload.ts, payload.seq)` and returns. A complete result replaces `payload` and continues down today's path, which records the final part's bytes. The receiver's report then counts every part's bytes. When the last part of a `seq` arrives, the report acknowledges that `seq`.

- [ ] **Step 1: Write the failing pure tests** (`filmstrip-chunking.test.ts`)

```ts
const header: ClipHeader = { seq: 7, ts: 1000, w: 800, h: 450, n: 1, p: 1000, t0: 990 };
describe('chunkClip', () => {
  it('a clip at the chunk size is one whole payload with no part fields', () => {
    const out = chunkClip(header, 'x'.repeat(8192), 8192);
    expect(out).toHaveLength(1);
    expect('part' in out[0]).toBe(false);
    expect(Object.keys(out[0])).toEqual(['seq', 'ts', 'w', 'h', 'n', 'p', 't0', 'data']);
  });
  it('one character more is two parts, in order, with the header on each', () => {
    const out = chunkClip(header, 'x'.repeat(8193), 8192);
    expect(out.map(p => [p.part, p.parts, p.data.length])).toEqual([[0, 2, 8192], [1, 2, 1]]);
    expect(Object.keys(out[0])).toEqual(['seq', 'ts', 'w', 'h', 'n', 'p', 't0', 'part', 'parts', 'data']);
    expect(out.map(p => p.data).join('')).toBe('x'.repeat(8193));
  });
});
describe('assembleChunks', () => {
  const parts = chunkClip(header, 'abcdefgh', 3) as ChunkPayload[];   // 3 parts
  it('completes out of order and joins in order', () => {
    let s = emptyAssembly();
    let r = assembleChunks(s, parts[2], 0); s = r.state; expect(r.complete).toBeNull();
    r = assembleChunks(s, parts[0], 10); s = r.state; expect(r.complete).toBeNull();
    r = assembleChunks(s, parts[1], 20);
    expect(r.complete?.data).toBe('abcdefgh');
    expect(r.complete && 'part' in r.complete).toBe(false);
    expect(r.state.size).toBe(0);
  });
  it('a repeated part changes nothing; a part whose parts count differs is ignored (Review Focus 1)', () => {
    const s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    expect(assembleChunks(s, parts[0], 1).state).toBe(s);
    const lying = { ...parts[1], parts: 5 };
    expect(assembleChunks(s, lying, 1).state).toBe(s);
  });
  it('drops an incomplete clip after the TTL', () => {
    let s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    s = assembleChunks(s, { ...parts[0], seq: 8 }, FILMSTRIP_ASSEMBLY_TTL_MS + 1).state;
    expect([...s.keys()]).toEqual([8]);
  });
  it('a completed newer seq drops older incomplete clips', () => {
    let s = assembleChunks(emptyAssembly(), parts[0], 0).state;
    const single = chunkClip({ ...header, seq: 9 }, 'ab', 1) as ChunkPayload[];
    s = assembleChunks(s, single[0], 1).state;
    const r = assembleChunks(s, single[1], 2);
    expect(r.complete?.seq).toBe(9);
    expect(r.state.size).toBe(0);
  });
  it('holds at most FILMSTRIP_ASSEMBLY_MAX_CLIPS, oldest dropped first', () => {
    let s = emptyAssembly();
    for (let i = 0; i < FILMSTRIP_ASSEMBLY_MAX_CLIPS + 1; i++) s = assembleChunks(s, { ...parts[0], seq: 100 + i }, i).state;
    expect(s.size).toBe(FILMSTRIP_ASSEMBLY_MAX_CLIPS);
    expect(s.has(100)).toBe(false);
  });
});
describe('limits', () => {
  it.each([[0, 2], [2, 2], [-1, 2], [0, 0], [0, FILMSTRIP_MAX_PARTS + 1], [0.5, 2]])('part %s of %s is invalid', (part, count) => {
    expect(validChunkFields({ ...parts[0], part, parts: count })).toBe(false);
  });
  it('edges over FILMSTRIP_MAX_EDGE are invalid', () => {
    expect(validEdges({ w: 2048, h: 2048 })).toBe(true);
    expect(validEdges({ w: 2049, h: 2 })).toBe(false);
    expect(validEdges({ w: 0, h: 2 })).toBe(false);
  });
});
```

- [ ] **Step 2: Write the failing carrier tests** (`filmstrip-chunk-carrier.test.ts`, on the `filmstrip-send-cap.test.ts` pending-host pattern, carrier built with `{ ...SCREEN_TEST, chunkBytes: 100 }` so a 200-byte clip is three parts)

```ts
it('a frame goes out as parts, one in flight, each part timed', async () => {
  deliverClip(200 bytes); expect(clips()).toHaveLength(1);           // part 0 only
  expect(JSON.parse(clips()[0].body).part).toBe(0);
  clips()[0].resolve(); await flush(); expect(clips()).toHaveLength(2);
  clips()[1].resolve(); await flush(); expect(clips()).toHaveLength(3);
  expect(clips().map(c => JSON.parse(c.body).seq)).toEqual([0, 0, 0]);
  expect(timings.drain().filmstrip).toHaveLength(2);   // a SendTimings the test built and gave the fake host through setSendTimings; two settled parts timed so far
});
it('the frame is admitted once by its whole size and acknowledged by seq', () => {
  deliverClip(200); expect(carrier.getAckState(PEER)!.unackedBytes).toBeGreaterThan(200);   // the three bodies' lengths summed
});
it('a sample during a multi-part send is skipped, not dropped', async () => {
  deliverClip(200); deliverClip(200);
  // drive one stats window; assert getSendLogState() shows skipped 1 and dropped 0
});
it('negative control: the camera profile counts the same case as a drop', ...);
it('a part stalled past FILMSTRIP_SEND_STALL_MS abandons the frame and counts one drop', ...);
it('a clip no larger than chunkBytes goes out whole', ...);
describe('receive', () => {
  it('paints only when every part arrived, and records each part in the report', () => {
    // receiveFrame with parts 1, 0, 2 of a tiny JPEG (any bytes; decode is not run in node); subscribe(peer) callback fires once, after the last part; peerLastRecvMs stamped once
  });
  it('a chunk with a bad part index, and a clip with w over FILMSTRIP_MAX_EDGE, are dropped before any state', () => {
    // no peer state created, peerLastRecvMs unset, one console.warn
  });
  it('a 0.3.0-shaped whole clip still paints (no part fields)', ...);
});
```

- [ ] **Step 3: Add the fixture case and its pin**

In `wire.json` add `filmstripChunk` in the existing case shape: `origin: "packages/signals-media/src/filmstrip-chunking.ts"`, description "One part of a clip larger than the profile's chunkBytes. Every part repeats the clip header and adds part (0-based) and parts", fields `seq, ts, w, h, n, p, t0, part, parts, data`. In `wire-fixture.test.ts` drive a carrier built with `{ ...SCREEN_TEST, chunkBytes: 16 }` through the fake host with a 40-byte clip. Compare the first sent payload's key order with the case. Keep the existing `filmstripClip` case driven by the default carrier.

- [ ] **Step 4: Run to see them fail**

Run: `nix develop -c npm test -w packages/signals-media -- filmstrip-chunk`
Expected: FAIL, module not found.

- [ ] **Step 5: Implement** the Interfaces block. Export from `index.ts`: `chunkClip`, `assembleChunks`, `emptyAssembly`, `isChunkPayload`, `validChunkFields`, `validEdges`, the four constants, `ChunkPayload`, `ClipHeader` and `AssemblyState`. Also export the two payload types from the carrier. Document them in `API.md`.

- [ ] **Step 6: Run the package suite**

Run: `nix develop -c npm test -w packages/signals-media && nix develop -c npm run typecheck -w packages/signals-media`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/signals-media/src/filmstrip-chunking.ts packages/signals-media/src/filmstrip-carrier.ts packages/signals-media/src/index.ts packages/signals-media/src/__tests__/filmstrip-chunking.test.ts packages/signals-media/src/__tests__/filmstrip-chunk-carrier.test.ts packages/signals-media/src/__tests__/fixtures/wire.json packages/signals-media/src/__tests__/wire-fixture.test.ts packages/signals-media/src/__tests__/no-ambient-clock.test.ts packages/signals-media/API.md
git commit -m "feat(signals-media): a chunked profile sends a clip as parts; the receiver assembles them"
```

### Task 6: the level ceiling and the send-timing tee

**Files:**
- Modify: `packages/signals-media/src/filmstrip-carrier.ts` (the five `_rateMode` max reads: `_maxBps` 712, `_onStatsWindow` 769-787, `receiveFeedback` 808-813, `_resetRateForNewCapture` 892-897, `setRateMode` 902-919)
- Modify: `packages/signals-media/src/send-timing.ts`
- Modify: `packages/signals-media/src/index.ts`, `packages/signals-media/API.md`
- Test: `packages/signals-media/src/__tests__/filmstrip-level-ceiling.test.ts`, `packages/signals-media/src/__tests__/send-timing-tee.test.ts`

**Interfaces:**
- `FilmstripCarrier.setLevelCeiling(level: FilmstripLevel | null): void` and `getLevelCeiling(): FilmstripLevel | null`. The effective maximums are `min(mode max, ceiling)` in Auto and `min(fixed level, ceiling)` in Fixed. Two private accessors, `_effectiveMaxFps()`/`_effectiveMaxSide()`, read them and replace every `_rateMode.maxFps`/`.maxSide`/`.fps`/`.side` read listed above. A call re-applies the level the way `setRateMode(this._rateMode)` does. A lower ceiling applies at once. `null` in Fixed restores the fixed level at once. `null` in Auto lets the policy step up. `getRateMode()` is unchanged. `unbind()` clears the ceiling.
- `export function teeSendTimings(...records: SendTimings[]): SendTimings` in `send-timing.ts`: `timeSend` records into every record (one `p.then` chain each) and returns the first's promise. `drain()` throws `new Error('teeSendTimings: a tee is write-only')`.

- [ ] **Step 1: Write the failing tests**

```ts
// filmstrip-level-ceiling.test.ts (rate-mode test pattern, default camera carrier)
it('auto: a ceiling caps the sent level at once and the user mode reads unchanged', () => {
  carrier.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
  carrier.setLevelCeiling({ fps: 1, side: 128 });
  expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
  expect(carrier.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
});
it('fixed: the ceiling caps, and null restores the fixed level', () => {
  carrier.setRateMode({ mode: 'fixed', fps: 10, side: 256 });
  carrier.setLevelCeiling({ fps: 1, side: 128 });
  expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
  carrier.setLevelCeiling(null);
  expect(carrier.getSendingRate()).toEqual({ fps: 10, side: 256 });
});
it('auto: the rate policy never steps above the ceiling', () => { /* drive clean stats windows; getSendingRate stays {1,128} */ });
it('a setRateMode during a ceiling writes the user mode and keeps the cap', () => {
  carrier.setLevelCeiling({ fps: 1, side: 128 });
  carrier.setRateMode({ mode: 'fixed', fps: 6, side: 192 });
  expect(carrier.getRateMode()).toEqual({ mode: 'fixed', fps: 6, side: 192 });
  expect(carrier.getSendingRate()).toEqual({ fps: 1, side: 128 });
});
it('unbind clears the ceiling', () => { carrier.setLevelCeiling({ fps: 1, side: 128 }); carrier.unbind(); expect(carrier.getLevelCeiling()).toBeNull(); });

// send-timing-tee.test.ts
it('a send is recorded in every record', async () => {
  const a = new SendTimings(), b = new SendTimings();
  await teeSendTimings(a, b).timeSend('voice', 10, () => 0, Promise.resolve());
  expect(a.drain().voice).toHaveLength(1);
  expect(b.drain().voice).toHaveLength(1);
});
it('drain throws', () => { expect(() => teeSendTimings(new SendTimings()).drain()).toThrow(/write-only/); });
it('negative control: a plain record drained by one reader is empty for the next', ...);
```

- [ ] **Step 2: Run to see them fail.** Run: `nix develop -c npm test -w packages/signals-media -- "level-ceiling|send-timing-tee"`. Expected: FAIL, members missing.

- [ ] **Step 3: Implement** the Interfaces block. Export `teeSendTimings` (`FilmstripLevel` is exported since Task 1). Document it and `setLevelCeiling`/`getLevelCeiling` in `API.md`.

- [ ] **Step 4: Run the package suite.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src/filmstrip-carrier.ts packages/signals-media/src/send-timing.ts packages/signals-media/src/index.ts packages/signals-media/API.md packages/signals-media/src/__tests__/filmstrip-level-ceiling.test.ts packages/signals-media/src/__tests__/send-timing-tee.test.ts
git commit -m "feat(signals-media): FilmstripCarrier.setLevelCeiling and teeSendTimings for two carriers on one upload"
```

### Task 7: the screen-profile link simulation and the 0.4.0 close-out

**Files:**
- Modify: `packages/signals-media/src/__tests__/link-sim.ts:155-245` (`simulateFilmstrip` input gains `profile?: FilmstripProfile`)
- Create: `packages/signals-media/src/__tests__/filmstrip-screen-link-sim.test.ts`
- Modify: `packages/signals-media/CHANGELOG.md`, `packages/signals-media/package.json` (version 0.4.0), `packages/signals-media/GUIDE.md` (a screen-share section: the profile, `acquireVideo` returning a borrowed track, chunking, the ceiling, the tee), `ui/package.json:29` (`^0.4.0`), `package-lock.json`

**Interfaces:**
- `simulateFilmstrip({ ..., profile? })`: `level` starts at `profile.start`, `clipBytesModel(level.side, null, profile.bytesModel)`, `chooseEncodeLevel({ ..., profile })`, `maxFps`/`maxSide` default to the profile's. With `profile.chunkBytes`, a sent clip becomes `ceil(bytes / unit)` arrive events spaced by `unit * 8 / capacity`. Each carries its part's bytes into `recordClipArrival`. The `seq` is reported on the last part, the receiver rule from Task 5.

- [ ] **Step 1: Write the screen simulation**

```ts
describe('screen profile: one 1 Mbps target over 300 s', () => {
  const run = simulateFilmstrip({ targets: { a: { capacityBps: () => 1_000_000 } }, durationMs: 300_000, profile: SCREEN_TEST });
  const a = measure(run, 'a', () => 1_000_000, 30_000);
  test('the target takes at least 60% of the link after settling and is never 3 s behind', () => {
    expect(a.share).toBeGreaterThanOrEqual(0.6);
    expect(a.peakMs).toBeLessThanOrEqual(3000);
  });
  test('the level reaches 1280 px', () => { expect(run.some(s => s.side === 1280)).toBe(true); });
});
describe('screen profile: a 300 kbps target', () => {
  // the same shape; assert share >= 0.5 and peakMs <= 5000, and that the side never exceeds what rule 1 allows at the measured ceiling
});
```
Record each measured value in a comment beside its bound (the pattern of `filmstrip-target-link-sim.test.ts`). A wanted bound the run does not meet becomes a `test.fails` with the measured value, never a loosened assertion without a note.

- [ ] **Step 2: Run it.** Run: `nix develop -c npm test -w packages/signals-media -- filmstrip-screen-link-sim`. Expected: PASS, or `test.fails` rows with recorded measures.

- [ ] **Step 3: Close out 0.4.0**

CHANGELOG: a `## 0.4.0 (prepared <date>, not published)` section with three parts. `### Changed` lists the rename and `FilmstripRateMode` typed on `number`. `### Added` lists the profile, `fit` geometry, chunked clips with the wire fields, `setLevelCeiling` and `teeSendTimings`. It also lists `validEdges` on every clip, as a declared receive change. An `### Interop` paragraph says that a 0.3.0 receiver drops a chunked part at its geometry test or paints it as a broken image. It adds that the Presence capability gate keeps parts off such a peer. Keep the existing Unreleased rows under 0.4.0. Bump `package.json` to 0.4.0, `ui/package.json`'s range to `^0.4.0`, run `nix develop -c npm install` to refresh the lockfile. The workspace copy resolves, and `ui/src/__tests__/signals-media-resolution.test.ts` pins that.

- [ ] **Step 4: Run the gate.** Run: `nix develop -c npm run verify`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src/__tests__/link-sim.ts packages/signals-media/src/__tests__/filmstrip-screen-link-sim.test.ts packages/signals-media/CHANGELOG.md packages/signals-media/package.json packages/signals-media/GUIDE.md ui/package.json package-lock.json
git commit -m "chore(signals-media): 0.4.0 prepared; screen-profile link simulation"
```

---

## Part 2: Presence (Stage 2, `ui/`)

Test command: `nix develop -c npm test -w ui -- <file name>`. The wiring suite is `ui/src/__tests__/streams-store-wiring.test.ts`. New blocks use its `makeStarted`, `knownFresh`, `message` helpers and its `conversationEnvelope` pattern (line 818).

### Task 8: the capability and the screen target set

**Files:**
- Modify: `ui/src/transport/wire-contract.ts:86-120` (`CAP_SCREEN_FILMSTRIP`, the `WireCap` union, `WIRE_CAPS`)
- Modify: `fixtures/wire-contract.json` (regenerated)
- Modify: `ui/src/transport/carrier-coverage.ts` (after `computeSignalsTargets`, line 217)
- Test: `ui/src/transport/__tests__/carrier-coverage.test.ts`, `ui/src/transport/__tests__/wire-contract.test.ts` (one row), `ui/src/__tests__/streams-store-wiring.test.ts` (the `a build without RTCPeerConnection` block, line 5067)

**Interfaces:**
- `export const CAP_SCREEN_FILMSTRIP = 'screen-filmstrip-v1'`, appended to `WIRE_CAPS`. No signal type requires it (`requiresCap` entries unchanged).
- ```ts
  export type ScreenSignalsTargetsInputs = {
    presentPeers: readonly AgentPubKeyB64[];
    /** `_screenShareConnectionsOutgoing`. Only `connected` is read. */
    screenOutgoingConnections: Readonly<Record<AgentPubKeyB64, WebrtcSlot>>;
    peerCaps: (peer: AgentPubKeyB64) => ReadonlySet<string>;
  };
  export function computeScreenSignalsTargets(input: ScreenSignalsTargetsInputs): Set<AgentPubKeyB64>;
  ```
  A target is present, has no `connected` outgoing screen slot (`carrierFor(slot).carrier === 'signals'`), and `peerCaps(peer).has(CAP_SCREEN_FILMSTRIP)`.

- [ ] **Step 1: Write the failing tests**

In `carrier-coverage.test.ts`, a `computeScreenSignalsTargets` block: a present capable peer with no slot is a target. With a `connected: true` slot is not. With a `connected: false` slot is. A present peer without the capability is not. A capable peer not present is not. Empty inputs give an empty set. In `wire-contract.test.ts` beside line 93: `it('declaring screen-filmstrip-v1 gates no signal type', () => expect(emittableSignalTypes(new Set([CAP_SCREEN_FILMSTRIP]))).toEqual(emittableSignalTypes(new Set())))`. In the wiring block at 5067, extend the first test: `expect(payload?.caps).toContain(CAP_SCREEN_FILMSTRIP)` (a WebKit seat declares it).

- [ ] **Step 2: Run them to see them fail.** Run: `nix develop -c npm test -w ui -- "carrier-coverage|wire-contract"`. Expected: FAIL on the missing export. The fixture test fails once the cap is added.

- [ ] **Step 3: Implement**, then regenerate the fixture: `cd ui && UPDATE_WIRE_FIXTURE=1 nix develop -c npx vitest run src/transport/__tests__/wire-contract.test.ts`. Make sure that `git diff fixtures/wire-contract.json` shows the one added cap. Do not touch `fixtures/compat/`: a release appends its own entry.

- [ ] **Step 4: Run the ui suite.** Run: `nix develop -c npm test -w ui`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/transport/wire-contract.ts fixtures/wire-contract.json ui/src/transport/carrier-coverage.ts ui/src/transport/__tests__/carrier-coverage.test.ts ui/src/transport/__tests__/wire-contract.test.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "feat(ui): the screen-filmstrip-v1 capability and computeScreenSignalsTargets"
```

### Task 9: the WebRTC screen offer stands down without WebRTC; the button renders

**Files:**
- Modify: `ui/src/screen-share-links.ts:53-80` (bindings) and `:410-414` (`ensureOutgoingScreenShare`)
- Modify: `ui/src/streams-store.ts:351-353` (`canShareScreen`) and the `ScreenShareLinks` construction (bindings near line 689)
- Test: `ui/src/__tests__/streams-store-wiring.test.ts` (the block at 5067)

**Interfaces:**
- `ScreenShareLinksBindings.webrtcGloballyDisabled: () => boolean` (late-bound to `StreamsStore.webrtcGloballyDisabled`). When it is true, `ensureOutgoingScreenShare` returns before `ensureConnection`. Comment cites spec D5.
- `get canShareScreen(): boolean { return this.deps.acquireScreen !== undefined; }`.

- [ ] **Step 1: Rewrite the tests at 5067**

Replace `offers no screen share, which only WebRTC carries` with `offers screen share without WebRTC: it goes over signals (spec D9)` asserting `canShareScreen` true with `webrtcSupported: false` and `acquireScreen` set, and false with no `acquireScreen`. Add:
```ts
it('a sharer without WebRTC never offers a WebRTC screen link, even toward a capable viewer (spec D5)', async () => {
  const { store, clock, bus, transports } = makeStarted(f => { f.deps.webrtcSupported = false; });
  store._knownAgents.set(knownFresh(clock, peerLower));
  store._peerModuleStates.set({ [peerLower]: { conversation: conversationEnvelope(clock, { caps: ['sdp-fsm', 'sdp-fsm-screen', 'screen-filmstrip-v1'] }) } });
  store.screenShareStream = fakeStream();   // the screen share area block's FakeScreenStream shape
  await bus.deliver(pongEchoingRtt(peerLowerKey, clock, 50));
  expect(transports['screen-share-out']!.ensureCalls).toHaveLength(0);
});
it('negative control: with WebRTC supported the same pong opens the screen link', async () => { /* same, webrtcSupported default: ensureCalls has length 1 */ });
```

- [ ] **Step 2: Run to see them fail.** Expected: the first fails (one `ensureConnection` call), and the `canShareScreen` test fails.

- [ ] **Step 3: Implement.** Run the wiring suite. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add ui/src/screen-share-links.ts ui/src/streams-store.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "fix(ui): no WebRTC screen offer from a seat without WebRTC; the share button renders on acquireScreen alone"
```

### Task 10: the screen carrier, its host, the target store and the reconciler

**Files:**
- Create: `ui/src/room/modules/screen-filmstrip.ts`
- Modify: `ui/src/room/modules/index.ts` (import `./screen-filmstrip` after `./video-filmstrip`)
- Modify: `ui/src/streams-store.ts`
  - the derived stores near 854 (`_screenSignalsTargets`), `_startMediaControllers` 1155, `_teardownEncoders` 1771
  - `_startSignalsReconciliation` 1201 (call after `_reconcileSignalsVideo()`), `_reconcileSignalsVideo` 1387 (add `_reconcileSignalsScreen` beside it)
  - `screenShareOn` 2266 (after `activateModule`), `screenShareOff` 2351 (after the `eventCallback`)
  - `filmstripVideoExpected` 3195 (add `screenFilmstripVideoExpected` beside it)
- Test: `ui/src/__tests__/streams-store-wiring.test.ts` (new block `screen share over signals (spec 2026-12-14)`)

**Interfaces:**
- `screen-filmstrip.ts`:
  ```ts
  export const SCREEN_FILMSTRIP_MODULE_ID = 'screen-filmstrip';
  export const SCREEN_FILMSTRIP_FEEDBACK_MODULE_ID = 'screen-filmstrip-rx';
  /** The screen carrier's send timings. Task 12 tees voice into it. */
  export const screenSendTimings = new SendTimings();
  export const screenFilmstripController = new FilmstripCarrier(SCREEN_FILMSTRIP_PROFILE);
  export function screenFilmstripHostFor(store: StreamsStore): FilmstripHost;
  ```
  The host starts from `...mediaHostFor(store)` and overrides five members. `targets: () => get(store._screenSignalsTargets)`. `send: (kind, payload, targets) => store.sendModuleData(screenModuleIdFor(kind), payload, targets)`, where `screenModuleIdFor` maps `filmstrip`/`filmstrip-feedback` to the two ids and throws on a voice kind (a filmstrip carrier never sends one). `acquireVideo: async () => { const track = store.screenShareStream?.getVideoTracks()[0]; return track ? { track, release: () => {} } : null; }`. `videoExpected: peer => store.screenFilmstripVideoExpected(peer)` and `sendTimings: () => screenSendTimings`. `log: line => store.logger.logCustomMessage('screen ' + line)` (spec D10). Two receive-only `registerModule` calls route `onData` to `screenFilmstripController.receiveFrame`/`receiveFeedback`.
- Store: `_screenSignalsTargets: Readable<Set<AgentPubKeyB64>>` derived from `[this._presentPeers, this._screenShareConnectionsOutgoing, this._peerModuleStates]` through `computeScreenSignalsTargets({ presentPeers, screenOutgoingConnections, peerCaps: p => this._peerCaps(p) })`. `screenFilmstripVideoExpected(peerB64): boolean` = present AND `get(this._peerModuleStates)[peerB64]?.['screen-share']?.active === true` AND `!get(this._screenShareConnectionsIncoming)[peerB64]?.connected`. `private _screenFilmstripRunning = false; private _reconcileSignalsScreen(): void` mirrors `_reconcileSignalsVideo` with `shouldRun = get(this._localIntent).screenShare.wanted && !!this.screenShareStream && get(this._screenSignalsTargets).size > 0`. Bind in `_startMediaControllers`, stop-if-running and unbind in `_teardownEncoders`.
- A capability arriving for an already-present peer changes `_screenSignalsTargets` without a `_signalsTargets` notification. The per-tick firing of the `_signalsTargets` subscription picks it up within `PING_INTERVAL`. State this in the reconciler's comment.

- [ ] **Step 1: Write the failing wiring tests**

```ts
describe('screen share over signals (spec 2026-12-14)', () => {
  const screenCaps = (clock: ManualClock, caps: string[]) => ({ conversation: conversationEnvelope(clock, { caps }) });
  const fakeStream = () => new FakeScreenStream([new FakeScreenTrack()]);   // lift the two classes from the screen share area block to file scope
  afterEach(() => vi.restoreAllMocks());

  it('the target set: present, capable, no connected outgoing screen slot', () => {
    const { store, clock } = makeStarted();
    store._knownAgents.set(knownFresh(clock, peerA, peerB));
    store._peerModuleStates.set({ [peerA]: screenCaps(clock, ['screen-filmstrip-v1']), [peerB]: screenCaps(clock, []) });
    expect([...get(store._screenSignalsTargets)]).toEqual([peerA]);
    store._screenShareConnectionsOutgoing.update(c => ({ ...c, [peerA]: { connectionId: 'c1', video: true, audio: false, connected: true, direction: 'outgoing' } }));
    expect(get(store._screenSignalsTargets).size).toBe(0);
  });
  it('the reconciler starts capture on screen-share-on with a target, and stops it on screenShareOff', async () => {
    const start = vi.spyOn(screenFilmstripController, 'startCapture').mockResolvedValue(true);
    const stop = vi.spyOn(screenFilmstripController, 'stopCapture').mockResolvedValue();
    const { store, clock } = makeStarted(f => { f.deps.acquireScreen = async () => ({ stream: fakeStream() as never, area: null }); });
    store._knownAgents.set(knownFresh(clock, peerA));
    store._peerModuleStates.set({ [peerA]: screenCaps(clock, ['screen-filmstrip-v1']) });
    await store.screenShareOn();
    expect(start).toHaveBeenCalledTimes(1);
    store.screenShareOff();
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('no target, no capture; a target arriving on a later tick starts it', async () => { /* share on with no capable peer: start not called; add the cap, tick the clock by PING_INTERVAL: called once */ });
  it('a failed start is retried on the next tick (the §9 item 2 contract)', async () => { /* startCapture resolves false; advance one tick; called twice */ });
  it('the host: module ids, the share track, videoExpected, the log prefix', async () => {
    const { store, bus, clock, logger } = makeStarted();
    const host = screenFilmstripHostFor(store);
    await host.send('filmstrip', 'c', new Set([peerA]));
    await host.send('filmstrip-feedback', 'd', new Set([peerA]));
    expect(sentModules(bus).slice(-2).map(m => m.moduleId)).toEqual(['screen-filmstrip', 'screen-filmstrip-rx']);
    expect(await host.acquireVideo(() => {})).toBeNull();
    store.screenShareStream = fakeStream() as never;
    expect((await host.acquireVideo(() => {}))?.track).toBe(store.screenShareStream!.getVideoTracks()[0]);
    const log = vi.spyOn(logger.asPresenceLogger(), 'logCustomMessage');
    host.log('FilmstripRateChange x'); expect(log).toHaveBeenCalledWith('screen FilmstripRateChange x');
    // videoExpected: false; peer present + screen-share module active: true; incoming slot connected: false
  });
  it('received screen-filmstrip data reaches the screen carrier, not the camera carrier', async () => { /* spies on both carriers' receiveFrame */ });
  it('disconnect stops a running screen capture and unbinds', async () => { /* stopCapture called, then a receiveFrame after disconnect is dropped */ });
});
```

- [ ] **Step 2: Run to see them fail.** Run: `nix develop -c npm test -w ui -- streams-store-wiring`. Expected: FAIL, `_screenSignalsTargets` undefined.

- [ ] **Step 3: Implement** the Interfaces block.

- [ ] **Step 4: Run the ui suite and typecheck.** Run: `nix develop -c npm test -w ui && nix develop -c npm run typecheck -w ui`. Expected: PASS. The `view-teardown-symmetry` disconnect-symmetry test counts timers: the screen carrier's timers run on the injected clock and are disarmed by `unbind`.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/modules/screen-filmstrip.ts ui/src/room/modules/index.ts ui/src/streams-store.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "feat(ui): the screen filmstrip carrier, its host, the target set and the reconciler"
```

### Task 11: screen frames are media flowing

**Files:**
- Modify: `ui/src/presence-policy.ts:115-141` (`MediaLiveSnapshot`, `isMediaLive`), `:246-301` (`PresentPeersSnapshot`, `computePresentPeers`)
- Modify: `ui/src/streams-store.ts:808-833` (`_presentPeers`), `:3331-3336` (`isPeerMediaLive`), and every other `lastFilmstripMs:` site that builds a `MediaLiveSnapshot` (`grep -n "lastFilmstripMs" ui/src/streams-store.ts`. Lines 3281-3305 are the tile's silence stamps and stay camera-only)
- Test: `ui/src/presence-policy.test.ts` (`isMediaLive` block at 132, `computePresentPeers` at 185), `ui/src/__tests__/streams-store-wiring.test.ts` (the Task 10 block)

**Interfaces:**
- `MediaLiveSnapshot.lastScreenMs?: number` and `PresentPeersSnapshot.lastScreenMs?: ReadonlyMap<AgentPubKeyB64, number>` (optional, so the other callers compile unchanged). When `now - lastScreenMs < windowMs`, `isMediaLive` returns true. `computePresentPeers` adds `lastScreenMs`'s keys to `mediaCandidates`. The store passes `screenFilmstripController.peerLastRecvMs`.

- [ ] **Step 1: Write the failing tests**

`presence-policy.test.ts`: in `isMediaLive`: `screen frames inside the window are live` and `screen frames past the window are not`. In `computePresentPeers`: `a peer known only by screen frames inside the window is present` and the control `and not past it`. Wiring: deliver `message(peerAKey, 'ModuleData', JSON.stringify({ moduleId: 'screen-filmstrip', chunk: JSON.stringify({ seq: 1, ts: clock.now(), w: 2, h: 2, n: 1, p: 1000, data: 'AA==' }) }))` with no pong from peerA, advance the clock one tick, assert `get(store._presentPeers)` contains peerA. Control: with no clip it does not.

- [ ] **Step 2: Run to see them fail.** Expected: FAIL (not present).

- [ ] **Step 3: Implement.** Run `nix develop -c npm test -w ui`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add ui/src/presence-policy.ts ui/src/presence-policy.test.ts ui/src/streams-store.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "feat(ui): a peer's screen frames count as media flowing for presence"
```

### Task 12: the camera gives way to the screen; the voice timings reach both carriers

**Files:**
- Create: `ui/src/transport/signals-video-priority.ts`
- Modify: `ui/src/streams-store.ts` (`_reconcileSignalsScreen` from Task 10)
- Modify: `ui/src/room/modules/voice.ts:31` (`voiceHostFor`: `sendTimings: () => voiceTimings`, where `const voiceTimings = teeSendTimings(signalsSendTimings, screenSendTimings)` is built once at module scope)
- Modify: `ui/src/__tests__/no-ambient-clock.test.ts` (add `../transport/signals-video-priority.ts`)
- Test: `ui/src/transport/__tests__/signals-video-priority.test.ts`, `ui/src/__tests__/streams-store-wiring.test.ts`

**Interfaces:**
- ```ts
  export const CAMERA_LOW_LEVEL: FilmstripLevel = { fps: 1, side: 128 };
  export type SignalsVideoPriority = { cameraCeiling: FilmstripLevel | null; reason: 'screen-first' | 'camera-free' };
  export function decideSignalsVideoPriority(input: { screenCapturing: boolean }): SignalsVideoPriority;
  ```
- `_reconcileSignalsScreen` ends with `filmstripController.setLevelCeiling(decideSignalsVideoPriority({ screenCapturing: this._screenFilmstripRunning }).cameraCeiling)`.

- [ ] **Step 1: Write the failing tests**

Policy table: `screenCapturing: true` gives `{ cameraCeiling: { fps: 1, side: 128 }, reason: 'screen-first' }`. False gives `{ cameraCeiling: null, reason: 'camera-free' }`. Wiring, in the Task 10 block:
```ts
it('the camera is capped at 1 fps, 128 px while the screen captures, and freed when it stops; the user mode reads unchanged (Review Focus 5)', async () => {
  const ceiling = vi.spyOn(filmstripController, 'setLevelCeiling');
  /* share on with a capable target (Task 10's setup) */
  expect(ceiling).toHaveBeenLastCalledWith({ fps: 1, side: 128 });
  expect(filmstripController.getRateMode()).toEqual({ mode: 'auto', maxFps: 15, maxSide: 384 });
  store.screenShareOff();
  expect(ceiling).toHaveBeenLastCalledWith(null);
});
it('a share ended by the capture track frees the camera too (Review Focus 3)', async () => {
  /* share on; then stream.getTracks()[0].stop() fires onended, which runs stopScreenShare and screenShareOff */
  expect(ceiling).toHaveBeenLastCalledWith(null);
  expect(stop).toHaveBeenCalled();   // the screen carrier's stopCapture
});
it('voice sends are timed into both filmstrip records; a filmstrip send into its own only', async () => {
  const voice = voiceHostFor(store), cam = filmstripHostFor(store), scr = screenFilmstripHostFor(store);
  await voice.sendTimings!().timeSend('voice', 10, () => clock.now(), Promise.resolve());
  await cam.sendTimings!().timeSend('filmstrip', 20, () => clock.now(), Promise.resolve());
  expect(signalsSendTimings.drain()).toEqual({ voice: [{ bytes: 10, awaitMs: 0 }], filmstrip: [{ bytes: 20, awaitMs: 0 }] });
  expect(screenSendTimings.drain()).toEqual({ voice: [{ bytes: 10, awaitMs: 0 }], filmstrip: [] });
  expect(() => voice.sendTimings!().drain()).toThrow();
});
```

- [ ] **Step 2: Run to see them fail.** Expected: FAIL.

- [ ] **Step 3: Implement.** Run `nix develop -c npm test -w ui`. Expected: PASS, including `no-ambient-clock`.

- [ ] **Step 4: Commit**

```bash
git add ui/src/transport/signals-video-priority.ts ui/src/transport/__tests__/signals-video-priority.test.ts ui/src/streams-store.ts ui/src/room/modules/voice.ts ui/src/__tests__/no-ambient-clock.test.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "feat(ui): the camera filmstrip yields to a screen share over signals; voice timings tee into both carriers"
```

### Task 13: the stats record's `stx` and `srx` parts

**Files:**
- Modify: `ui/src/carrier-stats-log.ts:70-95` (`PeerStatsRecord.screenRx`/`screenTx`, same shapes as `videoRx`/`videoTx`), `:165-185` (formatter: `srx fps= kbps= transit= late= buf=` and `stx unacked= allow= ceil= ph=` after `vtx`), the format comment near 242-263
- Modify: `ui/src/logging.ts` (the `CarrierStats` record format on the type: the two new optional parts)
- Modify: `ui/src/streams-store.ts:3745-3790` (`_carrierStatsPeerRecord`: when the entry has `fpsActual`, `screenRx` comes from `screenFilmstripController.signalsVideoStats.get(peer)`, and only while `_screenFilmstripRunning`, `screenTx` comes from `screenFilmstripController.getAckState(peer)`)
- Test: `ui/src/__tests__/carrier-stats-log.test.ts`

- [ ] **Step 1: Write the failing tests.** A record with both screen parts formats as `... vtx ... srx fps=1 kbps=180 transit=400 late=0 buf=1 stx unacked=12000/40000 allow=250000 ceil=- ph=search ...`. A record without them has no `srx`/`stx` text. The budget test at line 42 (1 to 16 peers) is unchanged, which is the "common case absent" pin.

- [ ] **Step 2: Run to see it fail. Step 3: Implement. Step 4: Run `nix develop -c npm test -w ui`.** Expected: PASS, the budget test unchanged.

- [ ] **Step 5: Commit**

```bash
git add ui/src/carrier-stats-log.ts ui/src/logging.ts ui/src/streams-store.ts ui/src/__tests__/carrier-stats-log.test.ts
git commit -m "feat(ui): srx and stx parts in the carrier stats record while a screen goes over signals"
```

---

## Part 3: the viewer (Stage 3)

### Task 14: `<peer-screen-filmstrip>` in the share frame

**Files:**
- Create: `ui/src/room/elements/peer-screen-filmstrip.ts`
- Modify: `ui/src/room/modules/screen-share.ts:55-63` (peer side of `renderShare`)
- Modify: `ui/src/room/room-view.ts` (CSS for `.screen-share .share-canvas`. A side-effect import of the element beside `peer-filmstrip`'s)
- Test: `ui/src/__tests__/peer-screen-filmstrip.test.ts`, `ui/src/__tests__/screen-share-render.test.ts`, `ui/src/__tests__/view-teardown-symmetry.test.ts`

**Interfaces:**
- ```ts
  @customElement('peer-screen-filmstrip')
  export class PeerScreenFilmstrip extends LitElement {
    @property({ type: String }) agentPubKeyB64 = '';
    /** The frame on the canvas is old enough to dim (spec D8). The module computes it. */
    @property({ type: Boolean, reflect: true }) held = false;
    /** True once a frame painted; reflected, so CSS hides the establishing line. */
    @property({ type: Boolean, reflect: true }) painted = false;
    createRenderRoot() { return this; }   // light DOM: the annotations overlay queries the canvas (spec D8)
    render() { return html`<canvas class="share-canvas"></canvas><div class="share-establishing">establishing connection...</div>`; }
  }
  ```
  Built like `peer-filmstrip.ts` (lines 190-300): a `FilmstripPlayback` with `decode`/`paint`/`depth` sinks over `screenFilmstripController.subscribe(peer, ...)`. It subscribes in `connectedCallback` and in `willUpdate` on a key change. `disconnectedCallback` tears it down: `unsubscribe`, `playback.clear()`, canvas cleared, `painted = false`. `paint` sizes the canvas to the frame (`canvas.width/height`), draws and sets `painted`. When the size changed, it dispatches `new CustomEvent('frame-size', { bubbles: true })`. A `null` frame (stop or inactivity) clears the canvas and `painted`. No slider, no A/V skew report. The `depth` sink calls `screenFilmstripController.setBufferDepth`.
- `screen-share.ts` peer side renders the `<video>` as today. When `!incomingConn?.connected`, it also renders `<peer-screen-filmstrip .agentPubKeyB64=${...} .held=${held}>`. There `held = (screenFilmstripController.shownFrameAgeMs(agentPubKeyB64) ?? 0) > FILMSTRIP_HELD_NOTICE_MS` (`ui/src/peer-tile-policy.ts:49`). The module's own "establishing connection..." div is deleted: the element carries it.
- CSS in `room-view.ts`: `.video-container.screen-share .share-canvas { max-width: 100%; max-height: 100%; object-fit: contain; display: block; }`, `peer-screen-filmstrip[held] .share-canvas { filter: brightness(0.6); }`, `peer-screen-filmstrip[painted] .share-establishing { display: none; }`, `peer-screen-filmstrip:not([painted]) .share-canvas { display: none; }`, the establishing line in the module's former color `#b98484`.

- [ ] **Step 1: Write the failing tests**

`peer-screen-filmstrip.test.ts` (jsdom, the `peer-filmstrip-canvas.test.ts` setup: bind `screenFilmstripController` to a receive-only host, stub `Image.decode` and `URL.createObjectURL`):
- renders in the light DOM: `el.shadowRoot` is null and `el.querySelector('canvas.share-canvas')` exists.
- a received whole clip `{ seq: 1, ts, w: 800, h: 450, n: 1, p: 1000, data }` gives, after the decode resolves, canvas `width/height` of 800/450, `painted` true, one `frame-size` event bubbled to the parent.
- a second clip of the same size dispatches no `frame-size`.
- a stop payload clears `painted`.
- disconnect calls the unsubscribe (spy `screenFilmstripController.subscribe` returning a spy).
`screen-share-render.test.ts` (jsdom, `render(mod.renderShare(peer, null, context), container)` with a store from `makeFakeDeps`): slot absent gives `peer-screen-filmstrip` and a `video` with `display: none`. Slot `connected: true` gives no `peer-screen-filmstrip` and a shown video. `held` reflects `shownFrameAgeMs` over the constant (spy it).
`view-teardown-symmetry.test.ts`: a `PeerScreenFilmstrip` block in the pattern of the overlay block at line 540: subscribe count equals unsubscribe count across connect/disconnect.

- [ ] **Step 2: Run to see them fail.** Run: `nix develop -c npm test -w ui -- "peer-screen-filmstrip|screen-share-render|view-teardown"`. Expected: FAIL.

- [ ] **Step 3: Implement.** Run `nix develop -c npm test -w ui && nix develop -c npm run typecheck -w ui`. Expected: PASS. `shared-panel-overlays.test.ts` and `peer-tile-render-pins.test.ts` stay green: the share header and the people tiles are untouched.

- [ ] **Step 4: Commit**

```bash
git add ui/src/room/elements/peer-screen-filmstrip.ts ui/src/room/modules/screen-share.ts ui/src/room/room-view.ts ui/src/__tests__/peer-screen-filmstrip.test.ts ui/src/__tests__/screen-share-render.test.ts ui/src/__tests__/view-teardown-symmetry.test.ts
git commit -m "feat(ui): a viewer paints a signals screen share on a canvas in the share frame"
```

### Task 15: the annotations overlay draws on whichever surface is visible

**Files:**
- Modify: `ui/src/room/modules/annotations.ts:193-231`
- Test: `ui/src/__tests__/annotations-overlay-render.test.ts` (the `the surface` block at 194)

**Interfaces:**
- `private _surfaceElement(): HTMLVideoElement | HTMLCanvasElement | null`: among `this.parentElement?.querySelectorAll('video, canvas.share-canvas')`, the first whose `getComputedStyle(el).display !== 'none'`. Else null. `_measure` reads `videoWidth/videoHeight` from a video and `width/height` from a canvas and passes them to `surfaceBox(kind, rect.width, rect.height, w, h)` (unchanged). `connectedCallback` keeps the `loadedmetadata`/`resize` listeners on the video it finds and adds `this.parentElement?.addEventListener('frame-size', this._measure)`. `disconnectedCallback` removes it. The one-time `this._video` reference is replaced by the per-measure query.

- [ ] **Step 1: Write the failing tests**

In the `mount` helper add `canvas?: { w: number; h: number; hidden?: boolean }` that appends `<canvas class="share-canvas" width height>` and `video.hidden` that sets `display: none` on the video. Cases: `a screen-share tile with the video hidden and a canvas draws over the canvas's contained box`, which expects `el._surface` equal to `containedVideoBox(...)` of 800 by 450 in the frame. `a canvas resize announced by frame-size re-measures`. `with both present the visible one wins` (video shown, canvas absent from the query result). Negative control: `a hidden canvas and a hidden video give no surface and disable the pen`.

- [ ] **Step 2: Run to see them fail. Step 3: Implement. Step 4: Run `nix develop -c npm test -w ui`.** Expected: PASS, `annotation-geometry.test.ts` unchanged.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/modules/annotations.ts ui/src/__tests__/annotations-overlay-render.test.ts
git commit -m "feat(ui): share annotations measure the visible surface, video or canvas"
```

---

## Part 4: validation (Stage 4)

### Task 16: the Chromium Playwright spec

**Files:**
- Create: `ui/harness/screen-share-signals-harness.html`, `ui/harness/screen-share-signals-harness.ts`, `ui/harness/screen-share-signals.spec.ts`
- Modify: `ui/package.json:12` (`test:harness` gains `screen-share-signals`), `ui/harness/README.md` (one entry)

**Interfaces:**
- The test page is `screen-share-harness.ts` reshaped: the same deps record (lines 156-200), the same `BroadcastChannel` bus and `start()` glue (lines 258-298). Query `?role=sharer` sets `deps.webrtcSupported = false` and `deps.acquireScreen = async () => ({ stream: makeShareStream(), area: null })` where `makeShareStream` is the existing `canvas.captureStream` source drawn at 640 by 360 with a moving rectangle (lines 300-317). `window.screenHarness` exposes `start()`, `connect()`, `share()` (calls the REAL `store.screenShareOn()`), `stop()` (`store.screenShareOff()`) and `state()`: `{ started, sharing, peerPresent, screenTargets: string[], framesSent: number, framesReceived: number, canvas: { w, h, painted }, cameraCeiling: filmstripController.getLevelCeiling(), screenSignalTypes: Record<string, number> }`. `framesSent` reads `screenFilmstripController.getSendLogState()`, `framesReceived` is a `subscribe` counter, `screenSignalTypes` counts every `SdpFsmScreen` and `ModuleData` message that crossed the bus by type. The viewer page mounts `<peer-screen-filmstrip>` for the sharer's key into the document, so `painted` is read from the real element.
- The spec: two pages (`openAgent` as in `screen-share.spec.ts`), both `start()` then `connect()`. Wait for mutual presence. The sharer `share()`. Assert within 20 s on the viewer: `framesReceived >= 2`, `canvas.painted === true`, `canvas.w > 0`. On the sharer: `screenTargets` contains the viewer and `cameraCeiling` equals `{ fps: 1, side: 128 }`, and `screenSignalTypes.SdpFsmScreen` is 0. Then `stop()`: within 5 s the viewer's `canvas.painted` is false and the sharer's `cameraCeiling` is null. Negative control: with `?role=sharer` omitted on both pages (WebRTC on both), the same share crosses as `SdpFsmScreen` and `framesReceived` stays 0 past the connect.

- [ ] **Step 1: Write the spec and the page.**
- [ ] **Step 2: Run it.** Run: `cd ui && nix develop -c npx playwright test screen-share-signals`. Expected: PASS in Chromium. Record the measured frame rate and first-paint delay in the spec's header comment.
- [ ] **Step 3: Run the whole Playwright gate.** Run: `cd ui && nix develop -c npm run test:harness`. Expected: PASS.
- [ ] **Step 4: Commit**

```bash
git add ui/harness/screen-share-signals-harness.html ui/harness/screen-share-signals-harness.ts ui/harness/screen-share-signals.spec.ts ui/package.json ui/harness/README.md
git commit -m "test(harness): a screen share crosses the signals carrier between two real stores in Chromium"
```

Owner-run after Task 16 (spec Stage 4, not a task): a two-seat run in Moss, and a Linux stand-alone seat against a Moss seat in both directions. Task 17 records the results.

---

## Part 5: close-out (Stage 5)

### Task 17: the doc sync

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md` (Status line. A landed / not-landed marker per D1 to D10. The three plan deviations folded into D1 and D4. Stage 0's measured `bytesModel`. The owner-run results or "not observed")
- Modify: `packages/signals-media/src/filmstrip-profile.ts` (if Task 1 used the estimate, the Stage 0 `bytesModel`)
- Modify: `CLAUDE.md` (one fact bullet under "True today", in the shape of the "Filmstrip rate ceiling" bullet). The bullet carries the landed date and branch, the authorities and their pins, and the declared behavior changes from spec section 13. It also carries the publish procedure for 0.4.0 and what was not verified.
- Modify: `packages/signals-media/CHANGELOG.md` (the 0.4.0 header date once published)

- [ ] **Step 1: Write the markers and the bullet.** Run `nix develop -c npm test -w ui -- claude-md-drift` (the bullet must carry no test counts).
- [ ] **Step 2: Run the gate.** Run: `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md CLAUDE.md packages/signals-media/CHANGELOG.md packages/signals-media/src/filmstrip-profile.ts
git commit -m "docs: screen share over signals, landing markers and the CLAUDE.md fact"
```

Publishing 0.4.0 is the owner's. Push the tag `signals-media-v0.4.0` on the merged commit and let `.github/workflows/publish-package.yaml` publish. Then compare the registry tarball with a local build the way 0.3.0 was compared (CLAUDE.md, "Release 0.17.4, signals-media 0.3.0 and the publish workflow").
