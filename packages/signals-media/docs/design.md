<!-- Copy of the extraction design spec, travelling with the package (decision 13). -->

> **Copy.** The authoritative original lives in the Presence monorepo at
> `docs/superpowers/specs/2026-09-08-signals-media-extraction-design.md` and stays
> authoritative until this package is extracted into its own repository, at which
> point this file becomes the original. Corrections go there first.
>
> Paths in the text below are relative to the Presence monorepo root, so
> `packages/signals-media/X` is `X` from here — the probe it cites as
> `packages/signals-media/docs/webkitgtk-probe/FINDINGS.md` is
> `docs/webkitgtk-probe/FINDINGS.md` in this package.

# Signals-media extraction — design spec

**Landed** on branch `signals-media` (2026-09-10), except where a decision says
otherwise: each numbered decision below carries a one-line landed /
landed-with-amendment / not-landed marker, and the "Carrier switching" section
is corrected per ruling R13. The extraction rehearsal (decision 13) landed
2026-09-10 — three passes, the second and third after a real defect the first
pass found. Not landed: the macOS, iOS and Windows testbed runs (decision 9)
and the Android on-device runs (decision 9, ruling R14).

The 0.2.0 port (branch `signals-media-port`, 2026-11-30, prepared and not yet
published) adds dated "Amended" lines to decisions 1, 3, 7, 8 and 11 and to the
declared limitations. Decisions it did not change carry no new marker.

Written 2026-09-08; revised the same day after the WebKitGTK media probe
(`packages/signals-media/docs/webkitgtk-probe/FINDINGS.md`, moved there with
the package on 2026-09-10) and on 2026-09-10 for the
Apple/Windows targets. Built on `main-0.7`, branch `signals-media`.
Purpose: lift the signals-based audio/video carrier out of `ui/src` into a
published package that a third-party Holochain app (Volla Messages, a
Tauri app on Android, Linux, macOS/iOS, and Windows, is the first named
consumer) can use to carry Opus voice and low-fps JPEG video over remote
signals without WebRTC — and prove it on Tauri before Presence adopts it.

Two consumer situations, both first-class:

- **No WebRTC at all** — Linux Tauri (WebKitGTK), where the probe showed
  `RTCPeerConnection` is compiled out. The signals carrier is the only
  carrier.
- **WebRTC available but relayed** — Android, Windows (WebView2), and
  Apple (WKWebView), where a direct ICE path failed and the choice is
  between a TURN relay and the signals carrier (whose bytes already ride
  the Holochain transport's relays). Volla wants to switch to signals
  there rather than run TURN. The library must therefore make a per-peer
  carrier SWITCH cheap and gap-free, not just work as a fallback of last
  resort.

## Problem

Presence has a working "no WebRTC" media path: Opus voice frames and
JPEG filmstrip clips shipped as opaque strings over the room zome's
`send_message` remote signal (`transport/carrier-coverage.ts` makes it the
carrier for every present peer that is not WebRTC-`connected`).

Two things block reuse:

1. **It is welded to `StreamsStore`.** `ui/src/room/modules/voice.ts`
   (`VoiceController`) and `ui/src/room/modules/video-filmstrip.ts`
   (`FilmstripController`) hold a `store: StreamsStore` and reach into
   eleven store members; both also carry Presence's room-module
   registration, `@mdi/js` icons, and `@holochain-open-dev/stores`. The
   receive-side video pacing lives inside a Lit element
   (`room/elements/peer-filmstrip.ts`).
2. **Its capture path is Chromium-only, and the motivating platform is
   not Chromium.** Both controllers capture through
   `MediaStreamTrackProcessor`, which WebKitGTK does not implement. The
   probe established, on nixpkgs WebKitGTK 2.52.5 and Ubuntu 24.04's
   2.52.3: `RTCPeerConnection` is compiled out (the runtime
   `enable-webrtc` setting reads back true and the class still does not
   exist — WebKit's GTK port defaults `ENABLE_WEB_RTC` to
   `ENABLE_EXPERIMENTAL_FEATURES`, which nixpkgs and Ubuntu leave OFF;
   corroborated in `packages/signals-media/docs/webkitgtk-probe/FINDINGS.md`), so
   on Linux Tauri the signals carrier is the only carrier; and the
   alternative capture path works there: AudioWorklet PCM →
   `AudioEncoder('opus')` → `AudioDecoder`, camera → `<video>` → canvas →
   JPEG at 6 fps, `VideoEncoder` vp8/vp9, real mic and V4L2 camera via
   `getUserMedia` once the app allows WebKit's `permission-request`. All
   of it depends on GStreamer plugins being findable at runtime.

## Decisions

1. **Shape: bring-your-own-transport library, the `packages/webrtc-peer`
   pattern.** The package knows nothing about Holochain, zomes, signal
   envelopes, presence, or rosters. The host supplies a bindings record
   (who to send to, how to send, how to acquire mic/camera, an
   AudioContext, a clock, a log sink) and calls `receiveFrame(from,
   payload)` when a payload arrives. Rejected: a "signals session" object
   owning targets, cadence evaluation, and RTT — presence concerns, and
   Volla has its own roster.

   _Landed._ The host record is `src/types.ts`; nothing in `src/` mentions Holochain, zomes, presence or rosters.

   _Amended 2026-11-30 (0.2.0, branch `signals-media-port`)._ The host record gains optional members and `MediaKind` gains two kinds: `MediaClock.setTimeout?`/`clearTimeout?`, `MediaHost.heardFromAgoMs?` and `MediaHost.sendTimings?`, and the kinds `'voice-ack'` and `'filmstrip-feedback'` (`src/types.ts`). All are additive except the two kinds, which a host that switches on `kind` must route; the package still names no roster, zome or envelope.

2. **Copy, don't move — Presence is untouched this round, by
   declaration.** The two controllers and the pure helpers are COPIED into
   the package and adapted; nothing under `ui/src` changes. This is a
   declared parallel copy (working agreement 1) with a named sunset: the
   **Presence adoption round** — Presence's `voice.ts`/`video-filmstrip.ts`
   become adapters over the package and the in-tree copies are deleted —
   is triggered when the testbed (decision 9) is green on Linux, Android,
   and Chromium. Until then the package's wire fixture (decision 8) is
   derived from Presence's shapes, so drift between the copies fails the
   package's tests. CLAUDE.md records the copy and its trigger.

   _Landed, with one sentence superseded (ruling R17)._ `git diff --stat main-0.7 -- ui/` is empty across the branch, and CLAUDE.md carries the copy and its trigger. The drift check is NOT the package's wire-fixture test — that test reads only its own fixture, because the package must stay self-contained (decision 13). Drift between the copies is caught by the root `scripts/check-signals-media-drift.mjs`, which reads the fixture and Presence's two modules and runs inside the root `verify`; it is monorepo glue and is dropped on extraction. The adoption trigger still waits on Android (see decision 9).

   _Sunset reached (Presence adoption round, 2026-12-02, branch `feat/signals-media-adoption`)._ Presence's `ui/src/room/modules/voice.ts` and `video-filmstrip.ts` are adapters over the package, the in-tree copies and their tests are deleted, and the root drift script is deleted with them (no second copy is left to compare; the package's `wire-fixture.test.ts` is the one pin of the wire). Android was removed from the trigger by the owner on 2026-11-30. Record: `docs/superpowers/plans/2026-12-02-signals-media-adoption.md`.

3. **Two carrier classes, `VoiceCarrier` and `FilmstripCarrier`, over
   injected `VoiceHost`/`FilmstripHost` bindings**, bodies taken from the
   controllers under a substitution table (`this.store.X` → `this.host.X`)
   EXCEPT for the capture path (decision 5). `bind(host)`/`unbind()`
   lifecycle is kept: "the receive side is live once bound" is a clean
   statement for a consumer, and Presence's adoption round can keep its
   singletons.

   _Landed._ `src/voice-carrier.ts` and `src/filmstrip-carrier.ts`, bodies under the substitution table, `bind`/`unbind` kept.

   _Amended 2026-11-30 (0.2.0)._ `bind` on a bound carrier now unbinds first, `unbind` disarms every carrier timer, and `FilmstripCarrier.receiveFrame` does nothing while unbound (`voice-carrier-lifecycle.test.ts`, `filmstrip-carrier-lifecycle.test.ts`). The carriers gained the send window, the reorder window, the acknowledgement window and the rate policy, copied from Presence `dfb7458` under the same substitution table plus the rows the 0.2.0 port plan lists (`docs/superpowers/plans/2026-11-30-signals-media-port.md`).

4. **The pure helpers ship in the package**: `decidePlayout`,
   `decideVoiceAdmission`/`nextVoiceEpoch`, `estimatePlayoutSenderTimeMs`/
   `framePaceMs`, `packVoiceFrames`/`unpackVoicePayload`,
   `decideSignalsMediaCadence`, plus a framework-free `FilmstripPlayback`
   extracted from `peer-filmstrip.ts` (queue, burst pacing, cap,
   first-clip start, underrun resume, depth reporting).

   _Landed, amended by ruling R10._ All the named helpers ship. `FilmstripPlayback` (`src/filmstrip-playback.ts`) keeps the Lit element's pop-time pacing VERBATIM — the first cut added a burst-acceleration behavior to satisfy a plan-supplied test; the test was the defect and was rewritten to the element's actual timing. A pacing change is a later declared decision, not a side effect of extraction.

5. **ONE portable capture path per medium; the `MediaStreamTrackProcessor`
   dependency is dropped.** Audio: `host.acquireMic()` track →
   `MediaStreamAudioSourceNode` → an `AudioWorkletProcessor` that
   accumulates 960-sample (20 ms @ 48 kHz) blocks and posts them to the
   main thread → `AudioEncoder('opus')`. Video: `host.acquireCamera()`
   track → a detached `<video>` element → at the sample period,
   `createImageBitmap(video)` (falling back to a main-thread canvas when
   `createImageBitmap` cannot take a video element) → transferred to the
   existing worker → `OffscreenCanvas.drawImage` + `convertToBlob('image/jpeg')`.
   Both paths were exercised on WebKitGTK in the probe and both APIs exist
   on Chromium. Rejected: a Chromium backend beside the portable one — a
   second path needs a measured reason, and the Chromium testbed run
   (decision 9) is where such a reason would show up. If it does, the
   Chromium path returns as a declared second backend, not before.
   Encode/decode default to WebCodecs (WebKitGTK provides them over
   GStreamer; Chromium natively) behind the codec seam of decision 5b.

   _Landed._ `src/voice-capture.ts` + `src/voice-capture-worklet.ts` and `src/filmstrip-sampler.ts`; no `MediaStreamTrackProcessor` anywhere in the package. No Chromium-specific second backend was added — the Chromium gate produced no measured reason for one.

5b. **An Opus codec seam with two backends, because Apple WebKit has no
   WebCodecs audio before Safari 26.** `AudioEncoder`/`AudioDecoder` shipped
   in Safari 26.0 (macOS 26 / iOS 26, 2025); Safari 16.4–18.x expose only
   the video codecs. WKWebView follows the OS, so any Volla build that
   supports macOS 15 / iOS 18 or older needs Opus without WebCodecs. The
   carriers therefore encode and decode through an `OpusCodec` interface
   (`{ createEncoder(cb), createDecoder(cb) }` over 20 ms 48 kHz mono
   Float32 frames in, opaque packets out, and the reverse), with:
   `webCodecsOpus()` (default when `AudioEncoder`/`AudioDecoder` exist) and
   `wasmOpus()` from the subpath `@lightningrodlabs/signals-media/opus-wasm`,
   wrapping `libopus-wasm` (libopus 1.6.1 as a single-file ES module; raw
   packet encode/decode, Float32 PCM, 48 kHz) as an OPTIONAL dependency so
   hosts that never target Apple pay nothing. `VoiceHost.codec?()` selects;
   absent, the carrier picks WebCodecs when present, else logs and fails
   `startCapture()`/drops received frames (it does not silently pull the
   WASM). Wire bytes are Opus packets either way — the two backends
   interoperate, pinned by a cross-backend test in the Chromium gate. This
   is a second backend with a measured reason (the Safari version floor),
   consistent with decision 5's rule.

   _Landed, amended by rulings R6 and R7._ `OpusCodec.createEncoder`/`createDecoder` are SYNCHRONOUS (the receive path must attach a decoder or drop the frame in the same tick); backend acquisition is the async half, `wasmOpus(): Promise<OpusCodec>`. Because `libopus-wasm` 0.3.0 creates its encoder/decoder asynchronously and does not export its internals, the WASM backend's factories return bounded queueing facades (`WASM_PENDING_MAX`, oldest dropped, drain in order on resolve). Cross-backend interop is pinned in the Chromium gate, both directions.

6. **The host evaluates cadence and batch eligibility; the carriers read
   the verdicts.** `VoiceHost.cadence()` / `batchEligible()` mirror
   Presence's `signalsCadence()` / `voiceBatchEligible()`. The capability
   string `voice-batch-v1` stays host vocabulary; the package documents
   the `{ v: 2, frames }` format and that a host gates `batchEligible()` on
   its own capability declaration.

   _Landed._ `MediaHost.cadence()`/`VoiceHost.batchEligible()`; `voice-batch-v1` appears nowhere in the package.

7. **Clock rule unchanged.** Presence-relevant stamps (`peerLastRecvMs`,
   `peerLastSentMs`, `lastAcceptedMs`) ride `host.clock.now()`; wire stamps
   (`wts`, `t0`, `ts`, the capture epoch) stay `Date.now()`; display-hold
   and URL-revoke timers use `globalThis.setTimeout`.

   _Landed._ Pinned by the copied suites and reviewed per task against the substitution table.

   _Amended 2026-11-30 (0.2.0)._ The reorder hold, ack, ack heartbeat, idle report window and send-stall timers run on `host.clock`'s `setTimeout`/`clearTimeout` when it has them, and on the platform timers otherwise (`src/timers.ts`, `timers.test.ts`). The display-hold, URL-revoke and receive-inactivity timers still use `globalThis.setTimeout`.

8. **Wire format byte-identical to Presence 0.15.6, pinned by a golden
   fixture** (`src/__tests__/fixtures/wire.json`: voice v1 frame with `red`,
   voice v2 batch, filmstrip clip, filmstrip stop) with a test asserting
   parse and encode. Presence and package peers interoperate; Chromium and
   WebKitGTK peers interoperate.

   _Landed, with the claim narrowed to what is actually tested, and with one declared receive-side divergence._ `src/__tests__/fixtures/wire.json` records the four shapes, derived by reading Presence's construction sites at `ab90584`; `src/__tests__/wire-fixture.test.ts` pins the fixture's own key sets, order and nesting AND drives `VoiceCarrier`/`FilmstripCarrier` through a fake host, asserting the payloads they hand to `host.send` carry exactly those keys in that order (mutation-checked: a field added to the voice frame literal or dropped from the clip literal reddens it), plus `packVoiceFrames` byte-equality and `unpackVoicePayload` round-trips including the legacy single-frame arm. NOT tested by any suite: a package peer against a real Presence peer. "Byte-identical to Presence 0.15.6" is therefore an inference from the fixture's provenance plus these sender assertions plus the root drift script's field-name check — the wording in the package guide (`GUIDE.md`, the README until 2026-12-02) and CHANGELOG says so (corrected in the Task 7 fix round). The test reads only the fixture; the cross-tree check is the root drift script.

   _Declared divergence (ruling R20), receive side only, wire format unchanged._ `FilmstripCarrier.receiveFrame` validates clip GEOMETRY before touching any per-peer state: `n` must be an integer in `1..MAX_CLIP_FRAMES` (exported; 64) and `p` finite and positive, otherwise the clip is dropped and one `console.warn` is emitted per peer. Presence's `ui/src/room/modules/video-filmstrip.ts` passes both straight through to its playback loop, where `n` bounds the loop and `p` paces the timer chain — tolerable inside an app that only ever receives from its own build, not in a library whose hosts take remote input, and incompatible with the package guide (`GUIDE.md`, the README until 2026-12-02)'s promise that a malformed payload is dropped. Nothing an honest sender emits is affected (this package sends `n: 1`; the legacy batching senders the receive path still accepts stayed far below 64), so the wire format and the fixture are unchanged. The adoption round carries this validation into Presence.

   _Amended 2026-11-30 (0.2.0), wire format extended, sender changed._ `fixtures/wire.json` gained `voiceAckV1` and `filmstripFeedbackV1` (from Presence `dfb7458`), pinned by `wire-fixture.test.ts` and by the root drift script. A 0.2.0 sender emits no `red` (`voice-batch.test.ts`, the send-path block); a receiver still reads it, so the voice fixture cases keep their `red` fields. Interop with 0.1.0 and with Presence 0.17.1 and earlier is declared in `CHANGELOG.md`, 0.2.0 "Interop with 0.1.0 and with Presence 0.17.1 and earlier": a receiver without a reorder window loses the frames that arrive out of order, about 15% on Holochain direct signals in the 2026-11-24 field logs. The claim is still an inference: no suite runs a package peer against a Presence peer.

9. **A standalone Tauri testbed proves the library on real platforms.**
   `packages/signals-media/testbed/`: a Tauri 2 app with no Holochain, whose
   transport is a 40-line WebSocket broadcast relay (`testbed/relay.mjs`,
   node `ws`). Two modes on one page: `selftest` (one instance loops its
   own send back to `receiveFrame` under a second peer id and asserts
   capture → encode → wire → decode → playout, reporting pass/fail to
   stdout and exiting) and `room` (N instances on one relay, manual
   two-device calls with a stats readout). The same page runs under
   Playwright Chromium with fake devices as the package's CI gate. The
   Tauri app carries the platform plumbing a real consumer needs and
   documents it: Linux — `with_webview` WebKit settings and a
   `permission-request` allow handler, plus the GStreamer plugin
   dependency list; Android — manifest permissions, runtime permission
   request, and WebView `onPermissionRequest`; macOS/iOS — Info.plist
   `NSMicrophoneUsageDescription`/`NSCameraUsageDescription`, macOS
   hardened-runtime entitlements `com.apple.security.device.audio-input`
   and `.camera`, and wry's `requestMediaCapturePermission` delegate (wry
   0.22+ prompts natively; macOS 14 double-prompts, wry issue #1195 open);
   Windows — WebView2's `PermissionRequested` (wry 0.56 added a
   cross-platform permission API with full WebView2 coverage; the testbed
   pins the Tauri version that ships it and records the default
   behavior). Targets: **Linux (WebKitGTK) and Android are built and run
   here; Chromium via Playwright is the CI gate; macOS, iOS, and Windows
   are built here as far as the toolchain allows (config, plist,
   entitlements, permission plumbing) and RUN BY VOLLA** on their
   machines, following `testbed/README.md`'s per-platform procedure, which
   is written so a run yields a pass/fail stdout transcript they paste
   back. The `selftest` mode exists for exactly this hand-off.

   _Landed for Linux, Chromium and the Android build; amended by rulings R11, R12 and R14; NOT LANDED for the macOS, iOS and Windows runs._ Linux WebKitGTK 2.52.5 selftest (default and inline) and a two-instance room passed 2026-09-10; the Chromium Playwright gate passed 2026-09-10 (including both cross-backend Opus directions, the carrier switch and restart admission). R11: the testbed consumes the built `dist/`, never `src/`. R12: the nightly step self-skips on a ref without the package. R14: no Android device was attached — the debug APK is built and its permissions verified (2026-09-10), the on-device selftest and the Linux↔Android room run are pending a device, and the adoption-round trigger of decision 2 waits on that run. macOS, iOS and Windows are configured with their permission plumbing and per-platform procedures; their runs are Volla's and have not happened.

10. **Worker and worklet ship in the package, with bundler-proof
    fallbacks.** `dist/filmstrip-worker.js` and `dist/voice-capture-worklet.js`
    are referenced by `new URL(…, import.meta.url)` by default; both are
    also exported as build-generated source strings with
    `createInlineFilmstripWorker()` / `voiceWorkletModuleUrl()` (Blob URLs
    — the probe loaded a Blob worklet on WebKitGTK). Hosts override via
    `FilmstripHost.createWorker?()` / `VoiceHost.workletModuleUrl?()`.

    _Landed, with ruling R4 recorded._ `dist/filmstrip-worker.js`/`dist/voice-capture-worklet.js` plus `createInlineFilmstripWorker()`/`voiceWorkletModuleUrl()`; both paths exercised on WebKitGTK and Chromium. R4: `src/inline-sources.generated.ts` is checked in EMPTY and overwritten in `dist/` by the build, so in a source checkout the two inline helpers produce empty sources — stated in the package guide (`GUIDE.md`, the README until 2026-12-02).

11. **Package name `@lightningrodlabs/signals-media`, version 0.1.0,
    directory `packages/signals-media`**, on the `webrtc-peer` scaffold
    (tsc → `dist/`, vitest node, ES2022, strict + `noUnused*`, `sideEffects:
    false`, MIT). The testbed and `docs/` are excluded from the npm
    tarball but travel with the directory (decision 13). The name is open
    to change before publish.

    _Landed._ Name, version and directory as written; `testbed/` and `docs/` are outside the npm tarball (`npm pack --dry-run` lists `dist/`, README, CHANGELOG, LICENSE only).

    _Amended 2026-11-30._ Version 0.2.0 is prepared on branch `signals-media-port` and is not published. The 0.2.0 port to Presence `dfb7458` is `docs/superpowers/plans/2026-11-30-signals-media-port.md`.

12. **Zero change to Presence is the definition of done for this round**
    (`git diff --stat main-0.7 -- ui/` empty). Root scripts gain the
    package in `build:packages`/`test:unit`/`typecheck`/`verify`; CI's
    `verify` job needs no edit.

    _Landed._ `ui/` is byte-identical to `main-0.7` across the branch; the root scripts carry the package, and the only root-glue commits are the workspace registration and this round's drift-alarm wiring.

13. **Built on a branch, and extractable into its own repository with one
    command.** All work lands on `signals-media` off `main-0.7` (worktree),
    merged `--no-ff` when done. Extractability is a property of the tree
    AND the history, enforced as follows:
    - **Self-contained directory.** Nothing under `packages/signals-media/`
      imports, reads, or references a path outside it: no `extends` of a
      root tsconfig, no test that reads `ui/src`, no Vite alias to a
      sibling. The package carries its own `flake.nix` (node 22, rust,
      Tauri desktop libs, GStreamer plugins, Android SDK/NDK — composed
      from the `android-service-runtime` `main-0.7` flake), its own
      `docs/` (this spec, the probe findings and sources, the testbed
      procedure), and a `.github/workflows/verify.yaml` that is inert in
      the monorepo (only root workflows run there) and becomes the repo's
      CI on extraction. `package.json`'s `repository` points at the future
      standalone repo (`lightningrodlabs/signals-media`), as
      `webrtc-peer`'s does.
    - **Monorepo glue lives outside the directory.** Root workspace
      registration, root `verify` wiring, the nightly-harness step, and
      the Presence-drift alarm (a root `scripts/check-signals-media-drift.mjs`
      that compares the package's wire fixture against `ui/src`'s payload
      field names — the check that needs both trees) are monorepo
      concerns and are dropped, not ported, on extraction.
    - **Confined commits.** Every commit that touches
      `packages/signals-media/` touches nothing else; root glue changes are
      their own commits. Then `git subtree split --prefix=packages/signals-media`
      yields a clean standalone history. The reviewer checks
      `git log --stat` for mixed commits.
    - **Extraction rehearsal** is a plan task: run the subtree split into a
      scratch directory, `npm install && npm run verify` there under the
      package's own flake, and record the result — extractability is
      verified, not asserted.

    _Landed, including the extraction rehearsal._ The directory carries its own flake, `docs/` (this spec, the probe, the testbed procedure) and an inert `.github/workflows/verify.yaml`; monorepo glue (workspace registration, root `verify` wiring, the nightly step, the drift alarm) lives outside it in its own commits. The `git subtree split` rehearsal (the plan's Task 8) ran three times on 2026-09-10 and is what makes extractability verified rather than asserted: the FIRST pass found a real defect — `testbed/` resolved `@lightningrodlabs/signals-media` only through the monorepo's hoisted root `node_modules`, and `testbed/ui/vite.config.js` computed its `server.fs.allow` root by reaching up to the monorepo root, so standalone the browser gate could not even typecheck. Ruling R19 fixed it package-only (`testbed/package.json` declares a `file:..` dependency and the Vite config derives `fs.allow` from resolution); ruling R18 governs the rehearsal's scratch-tree-and-delete procedure. The second and third passes ran fully standalone with no monorepo access — install, typecheck, unit suites, build, `npm pack --dry-run` and the Playwright browser gate all green. The record, including the per-pass commands, the mixed-commit scan and the lockfile consequence for the extracted repo's first commit, is `packages/signals-media/docs/README.md`'s "Extraction rehearsal" section.

## The package

```
packages/signals-media/
  package.json  tsconfig.json  tsconfig.build.json  vitest.config.ts  LICENSE
  scripts/gen-inline-sources.mjs     dist worker+worklet -> exported strings
  README.md  CHANGELOG.md
  src/
    index.ts
    types.ts                  PeerId, MediaClock, TrackHandle, MediaKind,
                              MediaHost, VoiceHost, FilmstripHost, VoiceRxStats
    voice-carrier.ts          VoiceCarrier + VoiceFrame types, pack/unpack,
                              VOICE_BATCH_FRAMES
    voice-capture.ts          AudioWorklet capture pump (main-thread side)
    voice-capture-worklet.ts  the AudioWorkletProcessor (no imports)
    voice-playout.ts / voice-admission.ts / av-sync.ts / signals-cadence-policy.ts
    filmstrip-carrier.ts      FilmstripCarrier, FPS/size options, stats types
    filmstrip-sampler.ts      <video> + createImageBitmap sample pump
    filmstrip-worker.ts       JPEG encode worker (no imports)
    filmstrip-playback.ts     FilmstripPlayback
    inline-sources.ts         createInlineFilmstripWorker, voiceWorkletModuleUrl
    base64.ts
    __tests__/                copied suites re-targeted at a fake host,
                              fixtures/wire.json, manual-clock.ts, fake-host.ts
  testbed/
    relay.mjs                 WebSocket broadcast relay
    ui/index.html  ui/testbed.js  ui/vite.config.js
    src-tauri/                Cargo.toml (standalone), src/main.rs,
                              tauri.conf.json, capabilities/, icons/,
                              gen/android/ (manifest + permission plumbing)
    playwright.config.ts  testbed.spec.ts
    README.md                 how to run on Linux / Android / Chromium,
                              GStreamer + permission notes
```

### Host interfaces (`src/types.ts`)

```ts
export type PeerId = string;
export interface MediaClock { now(): number }
export interface TrackHandle { track: MediaStreamTrack; release(): void }
export type MediaKind = 'voice' | 'filmstrip';
export type SignalsMediaCadence =
  | { mode: 'full'; reason: 'healthy' | 'no-sample' }
  | { mode: 'voice-only'; reason: 'rtt-degraded' }
  | { mode: 'paused'; reason: 'carrier-down' | 'rtt-collapsed' };

export interface MediaHost {
  targets(): ReadonlySet<PeerId>;                       // read at every encode; empty = drop
  cadence(): SignalsMediaCadence['mode'];              // host evaluates decideSignalsMediaCadence, or 'full'
  send(kind: MediaKind, payload: string, targets: ReadonlySet<PeerId>): Promise<void>;
  clock: MediaClock;
  log(line: string): void;
}
export interface VoiceHost extends MediaHost {
  acquireMic(onTrackChanged: (track: MediaStreamTrack) => void): Promise<TrackHandle | null>;
  audioContext(): AudioContext | null;                 // shared, user-gesture unlocked; capture AND playout use it
  batchEligible(): boolean;
  workletModuleUrl?(): string;                         // override: where voice-capture-worklet.js lives
}
export interface FilmstripHost extends MediaHost {
  acquireCamera(onTrackChanged: (track: MediaStreamTrack) => void): Promise<TrackHandle | null>;
  createWorker?(): Worker;
}
export interface VoiceRxStats { jitterMs: number | null; lossPercent: number | null }
```

### Substitution table (Tasks 2 and 3; the reviewer's checklist)

| Presence (`this.store…`) | Package (`this.host…`) |
|---|---|
| `get(this.store._signalsTargets)` | `this.host.targets()` |
| `this.store.signalsCadence().mode` | `this.host.cadence()` |
| `this.store.voiceBatchEligible()` | `this.host.batchEligible()` |
| `this.store.sendModuleData('voice', p, t)` | `this.host.send('voice', p, t)` |
| `this.store.sendModuleData('video-filmstrip', p, t)` | `this.host.send('filmstrip', p, t)` |
| `this.store.micSource.acquire({ id: 'voice', onTrackChanged })` | `this.host.acquireMic(onTrackChanged)` |
| `this.store.cameraSource.acquire({ id: 'video-filmstrip', onTrackChanged })` | `this.host.acquireCamera(onTrackChanged)` |
| `this.store.micSource.ensureAudioContext()` | `this.host.audioContext()` |
| `this.store.logger.logCustomMessage(s)` | `this.host.log(s)` |
| `this.store.clock` | `this.host.clock` |
| `this.store.signalsStats` (voice rx window) | `this.voiceRxStats.set(peer, { jitterMs, lossPercent })` |
| `window.setTimeout/clearTimeout`, bare `setTimeout` | `globalThis.setTimeout/clearTimeout` |
| `new MediaStreamTrackProcessor({ track })` + `pumpEncoder` (voice) | `VoiceCapture` (AudioWorklet pump, `voice-capture.ts`) — REPLACED, decision 5 |
| `MediaStreamTrackProcessor` readable transferred to the worker (filmstrip) | `FilmstripSampler` (`<video>` + `createImageBitmap`, `filmstrip-sampler.ts`) — REPLACED, decision 5 |
| `new Worker(new URL('./filmstrip-worker.ts', …))` | `this.host.createWorker?.() ?? defaultWorker()` |
| `registerModule`, `@mdi/js`, `ModuleDefinition`, singleton export | deleted from the package |

Anything under `this.store` not in this table is a STOP for the
implementer.

## Carrier switching (the relayed-WebRTC case)

The host owns the carrier decision per peer; the library owns making the
switch cheap. Contract, documented in `GUIDE.md` and exercised by the
Chromium gate:

- `targets()` is read at every encode, so moving a peer between carriers
  is a host-side set change with no library call. A peer removed from the
  set stops receiving on the next frame; a peer added starts on the next
  frame.
- **A target-set change does NOT restart capture** (corrected 2026-09-10,
  ruling R13 — an earlier draft of this section and of the plan's
  carrier-switch test said such a switch "resumes with an adopted
  epoch", which is wrong and would have been a bug). Capture keeps
  running, the epoch does not change, and the receiver records no
  session adoption: continuity, not adoption, is what makes a
  target-set switch gap-free. The Chromium gate asserts exactly this —
  dropping a peer from the set stops its voice, re-adding it resumes on
  the same session.
- `startCapture()` is called when the set first becomes non-empty and
  `stopCapture()` when it empties (Presence's reconciler pattern). The
  host keeps the device handle across switches (the `acquireMic` handle
  is the host's; the carrier only holds its `TrackHandle`), the worklet
  module is loaded once per AudioContext, so a restart costs one encoder
  configure — 54–75 ms across recorded runs (the run records are in
  `packages/signals-media/testbed/README.md`), from `stopCapture()` +
  `startCapture()` to the first frame handed to `host.send`.
- Only a `stopCapture()`/`startCapture()` pair is a new capture-session
  epoch; `decideVoiceAdmission` admits it immediately on the receiver
  (the 2026-08-26 deafness fix), so a WebRTC→signals→WebRTC→signals
  sequence that does tear capture down never deafens.
- `cadence()` needs an RTT measure to be useful; a host without one
  returns `'full'`. `GUIDE.md` shows the minimal ping/pong a host can run
  over its own channel to feed `decideSignalsMediaCadence`.

## Declared limitations

- **Platform matrix** (from the probe and public sources; the testbed
  re-verifies): Chromium (Chrome, Edge, Electron, Android WebView,
  WebView2) — full; WKWebView — capture path works (AudioWorklet,
  `<video>`+`createImageBitmap`; Safari 18's `MediaStreamTrackProcessor` is
  video-only and worker-only and is not used), Opus via WebCodecs on
  Safari 26+/macOS 26/iOS 26, via the WASM backend before that; WebKitGTK
  2.52+ — signals carrier only, no WebRTC, and only with GStreamer
  plugins base/good/bad/pipewire findable at runtime (the host with
  gst-plugins-bad NOT installed produced blank camera frames next to an
  `autovideoflip not found` log — that element lives in plugins-bad's
  `autoconvert`; with the plugin present frames are real); WKWebView —
  untested here — Volla runs the testbed on Apple hardware.
- **Legacy senders without `ep`** keep the pre-epoch restart-deafness
  behavior (`decideVoiceAdmission`'s declared limitation) — unchanged.
- **No AEC beyond `getUserMedia`'s, no PLC, no FEC, no per-peer
  subscription.** (Through 0.1.0 the sender added a 2-frame `red`
  redundancy; a 0.2.0 sender emits none, receivers still read it.)
- **AudioWorklet capture adds up to one 128-frame block of latency over
  the MSTP path** (~2.7 ms). Measured, not assumed, in the Chromium
  testbed run.

## Not in scope

- Any change under `ui/` (decision 12). The Presence adoption round is a
  separate plan.
- Running the Windows and Apple testbed builds on this machine (decision
  9 assigns those runs to Volla).
- A Svelte/React filmstrip element; `FilmstripPlayback` gives a host the
  pacing, painting is theirs.
- Publishing. The plan ends at `npm pack --dry-run` and a CHANGELOG;
  registry state is checked with `npm view @lightningrodlabs/signals-media
  version`, never trusted from prose.
- A native WebRTC engine for Linux Tauri. The probe closed the "enable
  WebKit's WebRTC" option; a Rust-side engine is a separate decision.

## Testing and enforcement

- Package unit suites (vitest, node): copied `voice-playout`,
  `voice-admission`, `av-sync`, `signals-cadence-policy`, `voice-batch`,
  `voice-session-epoch`, `filmstrip-rx-logging` re-targeted at a fake host;
  new: wire fixture, `FilmstripPlayback` table, bind/unbind symmetry for
  both carriers, `VoiceCapture` block assembly (worklet message → 960-sample
  frames, pure), `FilmstripSampler` cadence (fake video element, fake
  timers).
- Browser-real gate: `testbed.spec.ts` under Playwright Chromium with
  `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, two
  pages on `relay.mjs`: audio level rises on the receiving page, filmstrip
  frames arrive at ≥5 fps, seq/epoch admission holds across a
  stop/restart, batch mode round-trips. Joins the nightly harness
  workflow.
- Platform runs (manual, recorded in `testbed/README.md` with date and
  versions): Linux Tauri selftest and a two-instance room; Android selftest
  and an Android↔Linux room.
- Cross-backend Opus test in the Chromium gate: page a encodes with
  `wasmOpus()`, page b decodes with `webCodecsOpus()`, and the reverse —
  audio level rises both ways.
- `nix develop -c npm run verify` stays the gate; `git diff --stat
  main-0.7 -- ui/` is empty at every commit.
- Per-task adversarial review by a session that did not write it
  (working agreement 9), with the substitution table as the checklist.

## Definition of done

- `packages/signals-media` builds, tests, typechecks under `verify`.
- Wire bytes identical to Presence 0.15.6's, pinned by the fixture.
- The testbed selftest passes on Linux Tauri and Android Tauri, the
  Playwright gate passes on Chromium (including the cross-backend Opus
  case), and a Linux↔Android room call carries audio both ways and video
  at ≥5 fps. macOS, iOS, and Windows builds exist with their permission
  plumbing and a run procedure; their results are recorded when Volla
  reports them (the adoption-round trigger does not wait on them).
- `ui/` unchanged. CLAUDE.md gains a bullet naming the package, the
  declared copy, and the adoption-round trigger.
- The extraction rehearsal passes: a `git subtree split` of the package
  directory builds and verifies standalone under its own flake.
