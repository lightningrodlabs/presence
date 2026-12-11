# Screen Share Area Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** During a screen share, the sharer selects an area of the capture and peers receive only that area.

**Architecture:** The sender crops each captured frame with `VideoFrame`'s `visibleRect` between a `MediaStreamTrackProcessor` and a `MediaStreamTrackGenerator`. The generator's track is the one sent from the start of a share, so a change of area changes no track. The area is fractions of the frame, chosen in an overlay on the sharer's own tile.

**Tech Stack:** TypeScript, Lit, `@holochain-open-dev/stores`, vitest (node and jsdom), Playwright with Chromium for the harness.

**Spec:** `docs/superpowers/specs/2026-12-07-screen-share-area-design.md`

## Global Constraints

- No wire change and no new capability.
- Every command that needs dependencies runs under `nix develop -c`.
- The gate is `nix develop -c npm run verify` (unit suites plus `tsc --noEmit` at `strict`, `noUnusedLocals`, `noUnusedParameters`).
- `ui/src/screen-share-crop.ts` takes no ambient clock and is added to `PINNED_FILES` in `ui/src/__tests__/no-ambient-clock.test.ts` with `FULL_PATTERNS`.
- Copy: the button reads "Select area". The overlay buttons read "Share area", "Whole screen" and "Cancel".
- Minimum area: `MIN_SHARE_AREA_PX` = 32 pixels on each side of the cropped frame. It serves the crop geometry, not liveness.

## Review Focus

- A window capture that changes size during a cropped share: the crop follows the fractions, never reads outside the new frame (Task 1 test `clamps to a smaller frame`).
- A drag that starts or ends outside the letterboxed video: the area is clamped to the video, not to the tile (Task 1 test `clamps a drag past the video edge`).
- A drag in the reverse direction (bottom-right to top-left): the same area as the forward drag (Task 1 test `reverse drag`).
- Stopping the share while the overlay is open: the overlay closes and no area is applied to a dead cropper (Task 4 test `closes when the share stops`).
- The platform ends the raw capture (the OS stop bar) during a cropped share: the share ends as it does today (Task 3 test `raw track ended tears down a cropped share`).

---

### Task 1: Crop geometry

**Files:**
- Create: `ui/src/screen-share-crop.ts`
- Test: `ui/src/__tests__/screen-share-crop.test.ts`
- Modify: `ui/src/__tests__/no-ambient-clock.test.ts` (add the file to `PINNED_FILES`)

**Interfaces:**
- Produces:
  - `interface ShareArea { x: number; y: number; width: number; height: number }`, fractions of the frame, each 0 to 1.
  - `interface PixelRect { x: number; y: number; width: number; height: number }`
  - `const MIN_SHARE_AREA_PX = 32`
  - `selectionToArea(box: SurfaceBox, x0: number, y0: number, x1: number, y1: number): ShareArea | null`. `box` is the video's content box in overlay pixels (`containedVideoBox` from `ui/src/room/annotation-geometry.ts`). If the clamped drag is under 1% of the box on either side, it returns `null`.
  - `cropRectForFrame(area: ShareArea | null, frame: PixelRect): PixelRect | null`. Returns `null` for `area === null`, meaning "pass the frame through".

- [ ] **Step 1: Write the failing tests** in `screen-share-crop.test.ts`:
  - `selectionToArea` `maps a drag inside the box`: box `{left:100, top:50, width:800, height:450}`, drag (300,140)→(700,365) gives `{x:0.25, y:0.2, width:0.5, height:0.5}`.
  - `reverse drag`: drag (700,365)→(300,140) gives the same area.
  - `clamps a drag past the video edge`: drag (0,0)→(500,275) gives `{x:0, y:0, width:0.5, height:0.5}`.
  - `rejects a click`: drag (300,140)→(303,142) gives `null`.
  - `cropRectForFrame` `null area passes through`: gives `null`.
  - `aligns to even pixels`: area `{x:0.25, y:0.2, width:0.5, height:0.5}` on frame `{x:0,y:0,width:1921,height:1081}` gives a rect whose four values are even, inside the frame.
  - `offsets by the frame's visible origin`: frame `{x:8, y:4, width:1000, height:500}`, area `{x:0, y:0, width:0.5, height:0.5}` gives `{x:8, y:4, width:500, height:250}`.
  - `clamps to a smaller frame`: area `{x:0.9, y:0.9, width:0.1, height:0.1}` on frame `{x:0,y:0,width:200,height:100}` gives a rect with width and height of at least `MIN_SHARE_AREA_PX`, with `x + width <= 200` and `y + height <= 100`.
  - `whole frame below the minimum`: frame `{x:0,y:0,width:20,height:20}` with any area gives `null` (pass the frame through).

- [ ] **Step 2: Run them and see them fail**

Run: `nix develop -c npx vitest run src/__tests__/screen-share-crop.test.ts` in `ui/`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement the two functions in `ui/src/screen-share-crop.ts`**

Even alignment: floor `x` and `y` to even, then floor `width` and `height` to even. Grow a rect under the minimum around its centre, then shift it back inside the frame.

- [ ] **Step 4: Add the file to `PINNED_FILES`, run both test files, and see them pass**

Run: `nix develop -c npx vitest run src/__tests__/screen-share-crop.test.ts src/__tests__/no-ambient-clock.test.ts` in `ui/`
Expected: PASS.

- [ ] **Step 5: Commit** `feat(screen-share): crop geometry for a shared area`

### Task 2: The cropper

**Files:**
- Modify: `ui/src/screen-share-crop.ts`
- Test: `ui/src/__tests__/screen-share-cropper.test.ts`

**Interfaces:**
- Consumes: `ShareArea`, `PixelRect`, `cropRectForFrame` (Task 1).
- Produces:
  - ```ts
    interface CropFrame { visibleRect: PixelRect | null; close(): void }
    interface ScreenCropDeps {
      createProcessor(track: MediaStreamTrack): { readable: ReadableStream<CropFrame> };
      createGenerator(): { track: MediaStreamTrack; writable: WritableStream<CropFrame> };
      cropFrame(frame: CropFrame, rect: PixelRect): CropFrame;
      createStream(tracks: MediaStreamTrack[]): MediaStream;
    }
    ```
  - `browserScreenCropDeps(): ScreenCropDeps | null`. If `MediaStreamTrackProcessor`, `MediaStreamTrackGenerator` or `VideoFrame` is not on `globalThis`, it returns `null`. `cropFrame` is `new VideoFrame(frame, { visibleRect: rect })`.
  - `class ScreenShareCropper { constructor(raw: MediaStreamTrack, deps: ScreenCropDeps); readonly stream: MediaStream; readonly rawTrack: MediaStreamTrack; get area(): ShareArea | null; setArea(area: ShareArea | null): void; stop(): void }`

- [ ] **Step 1: Write the failing tests** with fakes built on node's `ReadableStream`/`WritableStream`: a fake frame records `close()`, `cropFrame` returns a new fake frame carrying the rect.
  - `passes frames through with no area`: three frames in, three frames written, each the input frame, none closed by the cropper.
  - `crops after setArea`: `setArea({x:0,y:0,width:0.5,height:0.5})` on 1000×500 frames, the written frame carries `{x:0,y:0,width:500,height:250}`, the input frame is closed.
  - `setArea(null) returns to pass-through`.
  - `stream holds the generator track only`: `createStream` called once with `[generator.track]`.
  - `stop ends both tracks and the pipe`: `stop()` calls `stop()` on the raw track and the generator track, a frame pushed after `stop()` is closed and not written.
  - `a cropFrame that throws passes the frame through`: the frame is written uncropped and the pipe keeps running.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c npx vitest run src/__tests__/screen-share-cropper.test.ts` in `ui/`
Expected: FAIL, `ScreenShareCropper` not exported.

- [ ] **Step 3: Implement `ScreenShareCropper` and `browserScreenCropDeps`**

Pipe with `readable.pipeThrough(new TransformStream(...)).pipeTo(writable)`, reading `this.area` per frame. Swallow the pipe's rejection after `stop()`.

- [ ] **Step 4: Run and see them pass** (same command). Expected: PASS.

- [ ] **Step 5: Commit** `feat(screen-share): the crop pipeline`

### Task 3: Store wiring

**Files:**
- Modify: `ui/src/store-deps.ts` (optional `screenCrop?: ScreenCropDeps | null` on `StreamsStoreDeps`, with a doc line)
- Modify: `ui/src/streams-store.ts` (`static connect` sets `screenCrop: browserScreenCropDeps()`; `screenShareOn`; `screenShareOff`; new members)
- Test: `ui/src/__tests__/streams-store-wiring.test.ts` (new describe block `screen share area`)

**Interfaces:**
- Consumes: `ScreenShareCropper`, `ScreenCropDeps`, `ShareArea` (Task 2).
- Produces on `StreamsStore`:
  - `readonly screenShareArea: Writable<ShareArea | null>`
  - `get canSelectScreenShareArea(): boolean`: true while a share runs through a cropper.
  - `get screenShareRawStream(): MediaStream | null`: the full capture, for the overlay.
  - `async setScreenShareArea(area: ShareArea | null): Promise<void>`: sets the cropper's area, writes `screenShareArea`, then calls `clearShareAnnotations('screen-share')`. Without a cropper it does nothing. Not an `_applyIntent` site.

- [ ] **Step 1: Write the failing tests** in the new describe block. Pass fake `screenCrop` deps through the deps record. Reuse the fake screen track and stream of the existing track-ended block.
  - `a share with screenCrop sends the cropper's stream`: after `screenShareOn()`, `store.screenShareStream` is the stream from `createStream`, `addTrack` on the out transport got the generator track, and `canSelectScreenShareArea` is true.
  - `a share without screenCrop sends the raw stream`: as today, `canSelectScreenShareArea` is false.
  - `setScreenShareArea crops and clears annotations`: the cropper's next frame is cropped, `screenShareArea` holds the area, and the `screen-share` payload's `annotationsEpoch` changed.
  - `raw track ended tears down a cropped share`: ending the RAW fake track gives the same result as the existing track-ended test (module gone, intent off, `my-screen-share-off`).
  - `stopScreenShare stops the cropper`: both fake tracks are stopped, `screenShareArea` is `null`, `canSelectScreenShareArea` is false.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c npx vitest run src/__tests__/streams-store-wiring.test.ts -t "screen share area"` in `ui/`
Expected: FAIL.

- [ ] **Step 3: Implement**

In `screenShareOn`, keep the raw stream from `getUserMedia`. With `deps.screenCrop`, build the cropper on the raw video track and set `screenShareStream = cropper.stream`. Set `onended` on the raw tracks, not on the sent ones. In `screenShareOff`, stop the cropper (clear the raw `onended` first) and reset `screenShareArea`. The existing track-ended test must stay green unmodified.

- [ ] **Step 4: Run the whole wiring suite and the intent-write-sites pin and see them pass**

Run: `nix develop -c npx vitest run src/__tests__/streams-store-wiring.test.ts src/__tests__/intent-write-sites.test.ts src/__tests__/streams-store-construction.test.ts` in `ui/`
Expected: PASS, with `intent-write-sites.test.ts` unmodified.

- [ ] **Step 5: Commit** `feat(screen-share): send a cropped track and select its area`

### Task 4: The selection overlay

**Files:**
- Create: `ui/src/room/elements/screen-area-select.ts` (`<screen-area-select>`)
- Modify: `ui/src/room/modules/screen-share.ts` (self side: the "Select area" button and the overlay)
- Test: `ui/src/__tests__/screen-area-select.test.ts` (`@vitest-environment jsdom`, a fake store as in `annotations-overlay-render.test.ts`)
- Modify: `ui/src/__tests__/view-teardown-symmetry.test.ts`, only if the element subscribes to a store.

**Interfaces:**
- Consumes: `selectionToArea`, `containedVideoBox`, `StreamsStore.screenShareRawStream`, `setScreenShareArea`, `screenShareArea`, `canSelectScreenShareArea`.
- Produces: `<screen-area-select .store=${store}>`. When it is done, it fires `close`. It shows a `<video>` bound to `screenShareRawStream` with `bindVideoStream` (`ui/src/room/video-bind.ts`), a drawn rectangle, and the three buttons. "Share area" is disabled until a drag gives a non-null area. Pointer events map through `containedVideoBox` of the element's size and the video's `videoWidth`/`videoHeight`.

- [ ] **Step 1: Write the failing tests**
  - `the own tile renders "Select area" only when canSelectScreenShareArea`: two renders of the module's self side, one each way.
  - `a drag then "Share area" sets the area`: stub the element and video sizes. Dispatch `pointerdown`, `pointermove` and `pointerup`, then click "Share area". Expect one `setScreenShareArea` call with the area that `selectionToArea` gives for that drag, and a `close` event.
  - `"Whole screen" sets null`.
  - `"Cancel" sets nothing`.
  - `closes when the share stops`: setting the store's `screenShareRawStream` to `null` and re-rendering fires `close` and calls `setScreenShareArea` never.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c npx vitest run src/__tests__/screen-area-select.test.ts` in `ui/`
Expected: FAIL.

- [ ] **Step 3: Implement the element and the button**

The button sits at the top right of the own tile, clear of `.maximize-icon` (bottom left) and the annotations strip (`bottom: 10px; left: 55px`). The own tile holds the overlay state (open or closed).

- [ ] **Step 4: Run and see them pass** (same command plus `view-teardown-symmetry.test.ts`). Expected: PASS.

- [ ] **Step 5: Commit** `feat(screen-share): area selection overlay on the own share tile`

### Task 5: Chromium harness, gate and doc sync

**Files:**
- Create: `ui/harness/screen-share-crop.spec.ts`, `ui/harness/screen-share-crop-harness.ts`, `ui/harness/screen-share-crop-harness.html`
- Modify: `CLAUDE.md` (a "Screen share area" fact bullet), `docs/superpowers/specs/2026-12-07-screen-share-area-design.md` (landed markers)

- [ ] **Step 1: Write the harness spec.** A canvas `captureStream()` at 1280×720 is the raw track. Run `ScreenShareCropper` with `browserScreenCropDeps()`. Read the output frames back through a second `MediaStreamTrackProcessor` in real Chromium. With no area, a frame is 1280×720. After `setArea({x:0.25,y:0.25,width:0.5,height:0.5})`, a frame is 640×360. After `stop()`, both tracks are `ended`. Negative control: a `cropFrame` that ignores the rect fails the 640×360 assertion (run once by hand, recorded in the commit message).

- [ ] **Step 2: Run it**

Run: `nix develop -c npx playwright test screen-share-crop` in `ui/`
Expected: PASS. The spec name matches the `screen-share` filter of `test:harness`, so the nightly runs it once `main-0.7` is its branch.

- [ ] **Step 3: Run the full gate**

Run: `nix develop -c npm run verify`
Expected: all suites pass and all typechecks are clean.

- [ ] **Step 4: Doc sync.** Add the CLAUDE.md bullet: authorities (`cropRectForFrame`, `ScreenShareCropper`, `setScreenShareArea`), the deps seam, the pins, the declared behavior change (a change of area clears annotations), and what is not verified (a real Moss share, peers on WebRTC receiving the resized track). Mark the spec's design items landed.

- [ ] **Step 5: Commit** `test(screen-share): crop in real Chromium; doc sync`
