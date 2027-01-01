# macOS stand-alone: signals voice ignores the output choice (handoff)

Status: HISTORICAL. The work landed on branch
`fix/macos-signals-audio-output` (PR #83). The bridge plays on macOS. The
measured answers are in the header of
`apps/standalone/scripts/macos-audio-output-probe/probe.swift`. The result
is in the CLAUDE.md bullet "macOS stand-alone: signals voice follows the
output choice".

Written 2026-12-26 for an agent that works on a Mac.

## What is known

The stand-alone app on macOS runs in WKWebView. The owner observed these
facts on 2026-12-26, on branch `feat/standalone-audio-output` (PR #82):

- The Audio Output rows show in the microphone menu, but only after the
  microphone is on. WebKit lists no devices before the first capture.
- On the WebRTC carrier, the output choice works. WebRTC sound plays
  through `<video>` and `<audio>` elements.
- On the Signals carrier, the peer's voice plays on the system default
  output, whatever the choice is.
- A console probe printed: `HTMLMediaElement.setSinkId` is a function,
  `AudioContext.prototype.setSinkId` is undefined, and
  `navigator.mediaDevices.selectAudioOutput` is undefined.
- `setSinkId` called from the console, with no click, failed with
  `NotAllowedError: A user gesture is required`.

The cause of the Signals gap is in the code. Signals voice plays through
one shared `AudioContext` (`MicSource`, `ui/src/mic-source.ts`).
`MicSource.setOutputDevice` calls `applyAudioSink` (`ui/src/audio-sink.ts`),
which does nothing where the target has no `setSinkId`.

PR #82 routes sound on Linux with `pactl`. That method does not exist on
macOS. Do not change the Linux path.

## Questions to answer first, by measurement

Do not ask the owner to listen. An earlier manual probe left a tone
playing, and the owner was not able to tell which device played.

1. The bridge. Connect the `AudioContext` to a
   `MediaStreamAudioDestinationNode`, play its stream in an `<audio>`
   element, and call `setSinkId` on the element. Does the sound play on
   the chosen device? On WebKitGTK 2.50.4 this path was silent.
2. The gesture rule. Does one click allow many `setSinkId` calls, or only
   one? Does a later call with no click fail? This matters for a peer who
   joins after the choice: room-view's `_applyAudioOutput`
   (`ui/src/room/room-view.ts`) sets the sink on new elements after each
   render, with no click.
3. If the bridge plays, measure its added delay against
   `ctx.destination`.

A way to measure with no person:

- Write a small Swift program that opens a `WKWebView`, loads a test
  page, and runs the page code with `evaluateJavaScript`. Check whether
  code run that way counts as a user gesture. That is not verified.
- Read which output device plays from CoreAudio. The property
  `kAudioDevicePropertyDeviceIsRunningSomewhere` says whether a device is
  in use. Read it for each output before and during the tone. That this
  property separates the cases is not verified. Check it first with
  `afplay` on a known device.
- Always stop the oscillator and close the `AudioContext` at the end of a
  run, also on an error.

Record the macOS version and the WebKit version with each result.

## If the bridge works

Build it on a new branch off `main-0.7`, after PR #82 merged, in its own
PR. One intent: signals voice follows the output choice on macOS.

- The decision "does this engine need the bridge" is a pure function with
  a table test: the element has `setSinkId` and the context does not.
  Chromium has both and must keep its present path.
- `MicSource.setOutputDevice` is the one place the shared context's output
  is set. Put the bridge there. Every sound that uses the shared context
  must follow, signals voice included.
- If question 2 shows the problem, solve the gesture rule for elements
  that appear later. State what you chose and why.
- Check that the bridge does not play the sound twice (element and
  `ctx.destination`).
- Tests go red first. Each mock needs a negative control. Add a CLAUDE.md
  fact bullet in the closing commit. Then get an adversarial review from a
  session that did not write the branch.

## If the bridge is silent

Stop and report. The fix then needs a native route in the Tauri app, and
that needs its own design.

## Project rules that apply

Read `CLAUDE.md` at the repository root: "The unit of change" and "Working
agreements". Run `npm run verify` before a push. No co-author lines in
commits.
