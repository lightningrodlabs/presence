# Screen share: share a selected area

Date: 2026-12-07. Branch `feat/screen-share-area` off `main-0.7`.

## Intent

A sharer can send part of the screen instead of the whole screen or window, as in Zoom. The reason is privacy and readability: peers see only the area that matters, at a larger scale.

## Goals

- During a share, the sharer selects a rectangle of the captured screen and peers see only that rectangle.
- The sharer can change the area or go back to the whole capture at any time during the share.
- The sharer's own tile shows what peers see.

## Non-goals

- A frame drawn on the real desktop (Zoom's green border). That needs a transparent always-on-top window, which only the Moss host can create.
- A prompt for an area on every share. The whole-screen case stays one click.
- Following a moving window inside the area.

## Anti-goals

- A wire change or a new capability. Peers receive a smaller video track and need nothing new.
- A renegotiation for a change of area.

## Approaches

1. Crop on the sender with `MediaStreamTrackProcessor` → `VideoFrame` with `visibleRect` → `MediaStreamTrackGenerator`. Chosen: Moss is Electron, so the API exists, and the crop is a view of the frame with no pixel copy.
2. Crop by drawing to a canvas and sending `canvas.captureStream()`. Not chosen: it paints every frame on the main thread and the frame rate follows the paint timer.
3. Region Capture (`CropTarget`). Ruled out: it crops only to an element of the capturing page itself, not to an area of the screen.

## Design

- `ui/src/screen-share-crop.ts` holds the pure part. The area is stored as fractions of the frame (`ShareArea`, each value 0 to 1), so a window capture that changes size keeps the same area. `selectionToArea` turns a drag in overlay pixels into a `ShareArea`, or `null` for a drag too small to use. `cropRectForFrame` turns a `ShareArea` into an even-aligned pixel rectangle inside a frame's visible rectangle. Both are table-tested.
- The same file holds `ScreenShareCropper`, the one owner of the crop pipeline: it takes the raw capture track and gives an output track. `setArea(rect | null)` changes the crop and keeps the same output track. `stop()` ends both. While an area is set, a frame that cannot be cropped is dropped, never sent whole. `cropRectForFrame` runs per frame against that frame's own size.
- `StreamsStore.screenShareOn` sends the cropper's output track, not the raw capture. `StreamsStore.screenShareStream` holds the output stream, so every existing reader (transports, own tile, annotations) keeps working unchanged. The raw track stays with the cropper, and its `ended` event still ends the share.
- `StreamsStore.setScreenShareArea(rect | null)` is the gesture entry point. It calls `setArea` and then `clearShareAnnotations('screen-share')`, because strokes drawn on the old area point at the wrong place on the new one.
- `StreamsStore.screenShareRawStream` gives the selection overlay a live view of the full capture.
- The browser APIs enter through an optional `screenCrop` member of `StreamsStoreDeps` (`ui/src/store-deps.ts`), set by `static connect` from `browserScreenCropDeps()`. The test fakes omit it, so node tests run the uncropped path unless a test injects fakes.
- The own share tile (`ui/src/room/modules/screen-share.ts`, self side) gets a "Select area" button. It opens `<screen-area-select>` over the tile: a live view of the full capture, a drag rectangle, and the buttons "Share area", "Whole screen" and "Cancel".
- Where `MediaStreamTrackProcessor`, `MediaStreamTrackGenerator` or `VideoFrame` is missing, `browserScreenCropDeps()` returns `null`, the store sends the raw track as before and the button does not render.

## Left to the builder

The look of the overlay, the minimum area size, and how the store exposes "area is cropped" to the tile.

## Status

Every item under Design landed on 2026-12-08 on branch `feat/screen-share-area`, with one amendment: a frame that cannot be cropped while an area is set is dropped (fail closed) instead of passed through whole. The controller ruled this in the Task 2 review, because passing the whole frame would send pixels the sharer chose not to share. Not merged and not field-verified at this writing.
