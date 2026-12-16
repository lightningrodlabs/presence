# Handover: stand-alone desktop fixes, then mobile builds

Written 2026-12-15 at the end of the desktop test session. The next session builds Android and iOS test versions (Part C of `docs/superpowers/plans/2026-12-03-standalone-presence-app.md`, Tasks 12 and 13). This note lists what that session needs from the desktop session. It does not repeat the plan.

## State of the branches

Two branches are pushed and have no PR. Nothing below is merged into `main-0.7`.

- `fix/standalone-macos-adhoc-sign` (cad53eb, c36787c, ca61b71, ee46e6f): macOS signing, first ad-hoc and then with the team certificate. The web inspector stays in release builds. The app gets JIT and media entitlements. The self-hosted Mac signs and notarizes.
- `fix/standalone-webkit-fixes`, stacked on the branch above (35c25e0 to b6baf1a): the fixes from the desktop field tests, listed below.

Open the PRs in that order, or one PR from the second branch. Each needs an adversarial review by a session that did not write it (working agreement 9). The CLAUDE.md doc-sync for both is not written. It must update the "Stand-alone desktop CI build" bullet and add one bullet for the fixes.

## Fixes on `fix/standalone-webkit-fixes`

Each fix went red first, except the CI commits.

- 35c25e0: the shared AudioContext resumes on the next user gesture. WebKit does not start an AudioContext without a click while nothing captures.
- 09ca3cc: the log-save result shows in the page. `window.alert` froze the Tauri webview.
- 6283dd1: a build without `RTCPeerConnection` does not offer WebRTC (`webrtcSupported`). WebKitGTK compiles WebRTC out.
- 7389e3a, 772d2fe: notarization uses the team's App Store Connect API key. If a secret is missing, the job fails early.
- 87a404b: when the camera comes back on, the own camera tile rebinds with mode `restore`.
- 8bd1a58: the microphone request has no `sampleRate`. In the AppImage (WebKitGTK 2.50, GStreamer 1.20), any `sampleRate` constraint made WebKit open another input. It opened an empty analog jack, and peers heard silence.
- ac4bad1: GStreamer starts in a worker (`ui/src/host/media-engine-warmup.ts`, called from `presence-root.ts` in the stand-alone cases). The AppImage mounts at a new path on each launch, so GStreamer rescans its 245 bundled plugins (about 7 s). The scan ran on the page thread at the first media call. Test 19 measured no stall over 150 ms at Enter, against 7785 ms in test 18. Entering a room within about 7 s of launch can still wait for the rest of the scan.
- b6baf1a: installer and artifact names carry `-test.<run number>`. Not yet run in CI.

## Builds and signing

- Test builds come from `.github/workflows/standalone-desktop-build.yaml`. The latest is https://github.com/lightningrodlabs/presence/releases/tag/standalone-v0.17.4-test.19 (built from ac4bad1).
- macOS signing uses the org secrets `HBE_APPLE_CERTIFICATE_BASE64`, `HBE_APPLE_CERTIFICATE_PASS`, `APPLE_API_ISSUER`, `APPLE_API_KEY_ID` and `APPLE_API_KEY_P8`. The owner is the account holder of the HBE Apple developer team. iOS signing will need the same team, plus a provisioning profile, which does not exist yet.
- The stand-alone app always runs on the Moss Holochain fork, with `tauri-plugin-holochain` from `zippy/runtime-tauri` branch `moss-0.16` (`apps/standalone/src-tauri/Cargo.toml`).
- Build outputs and downloads do not go in the repository. Use a git-ignored directory or the session scratchpad.

## Findings that apply to mobile

- The owner tests on a Mac that has no camera and no microphone. Apple WKWebView (macOS 26) decoded Opus with WebCodecs `AudioDecoder`. iOS WKWebView is the same engine family, but nobody checked it.
- A webview can report a missing camera as `OverconstrainedError` with an empty `constraint`, not `NotFoundError`. WebKitGTK 2.50 does this even for `{video: true}` (reproduced 2026-12-14 with the camera off the USB bus). When you read probe results, treat that error as "no camera".
- If the camera is missing or another app holds it, the app shows no message. This is still open (desktop Issue 1). The fix will show the cause on the camera button.
- WebKit's remote inspector works on Linux release builds with `WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:9333`. On a Mac, Safari's Develop menu attaches to the app. On iOS the same Develop menu attaches to an inspectable WKWebView. On Android use `chrome://inspect`.

## Other open items

- System-audio capture (flexaudio) and later transcription move from Moss into the stand-alone app through the `captureAudioSources` and `localModels` seams of `ui/src/host/standalone-host.ts`. With system-audio capture, the Mac can send audio. Not started, and it needs a spec.
- The Mac logs "Ping send failed" timeouts, the known conductor hold on an unreachable known agent.
- `_startCaptureSources` still sets a `navigator.mediaDevices.ondevicechange` handler that only logs.
- `../runtime-tauri-lrl-old` has local changes to `Cargo.toml` and `Cargo.lock`. Ask the owner before deleting it.
