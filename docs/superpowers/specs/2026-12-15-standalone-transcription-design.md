# Local transcription in the stand-alone app

Written 2026-12-15 on branch `feat/standalone-transcription`, which is cut from
`feat/standalone-mobile` (PR #40). This note is the design, the plan and the
status of each plan item.

## Intent

In Moss, a Presence user transcribes their own microphone with a speech model
that runs on their machine. The stand-alone app (`apps/standalone`) had no
such engine, so its users saw only the transcripts of their peers. This work
gives the stand-alone app its own engine, on desktop and on phones, so that
transcription works there as it does in Moss.

## Goals

- The transcription module (`ui/src/room/modules/transcription.ts`) runs
  unchanged against the stand-alone host. The host supplies the same
  `localModels` surface that Moss supplies.
- One engine for Linux, macOS, Windows, Android and iOS.
- No audio leaves the device.
- The user downloads a speech model once, inside the app.

## Not goals

- Live partial results. Moss gives none.
- A speech model inside the installer. The smallest useful model is 32 MB.
- GPU decoding on Linux, Windows or Android. Moss has none either.

## What exists today

Presence reaches speech-to-text through one seam, `PresenceHost.localModels`
(`ui/src/host/host.ts`). It uses four calls: `capabilities()`,
`asr.openSession()`, `asr.warmUp()` and `asr.status()`.

Moss answers that seam with whisper.cpp. It runs whisper.cpp as a separate
`whisper-server` process and talks to it over a local HTTP port. The session
logic lives in the Moss main process (`moss/src/main/asr/`): it buffers audio,
finds the end of an utterance from silence, and sends each utterance to the
server.

## Approaches

1. **whisper.cpp linked into the app (chosen).** The Rust crate `whisper-rs`
   compiles whisper.cpp into the Tauri binary. One code path serves all five
   platforms. The cost is a C++ build inside the Rust build.
2. **A `whisper-server` process, as in Moss.** It reuses the Moss design on
   desktop. iOS allows no second process, so phones need a second design.
3. **The speech recognizer of the system.** It needs no model download. On
   Android the recognizer opens the microphone itself, and that conflicts
   with the call. It also gives two more engines with different results.
4. **A streaming engine (sherpa-onnx).** It is lighter on a phone. It is a
   second engine beside the one Moss uses, with different models.

Approach 1 had one known risk. Moss measured an in-process binding
(`smart-whisper`) 4 to 9 times slower than the whisper.cpp command line tool
and did not find the cause. A later Moss note gives the likely cause: without
`-march=native`, ggml enables no x86 vector extension unless the build names
it. This build names them (see "Build flags"). The first plan item was a
speed measurement, and its result is in "Status".

## Design

### Rust side: `apps/standalone/src-tauri/src/asr.rs`

The file holds the model catalog, the download, the choice of the active
model, and the decode. It registers eight commands.

| Command | What it does |
| --- | --- |
| `asr_models` | Lists the models this build offers, with what is on disk and the progress of a download. |
| `asr_download_model` | Downloads one model from HuggingFace, checks its size and SHA-256, and stores it. The first model stored becomes the active one. |
| `asr_remove_model` | Deletes a model file. |
| `asr_set_active_model` | Chooses the model that transcribes. `null` turns transcription off. |
| `asr_status` | Gives the active model, its languages, and `idle`, `starting` or `ready`. |
| `asr_warm_up` | Loads the active model. |
| `asr_unload` | Drops the loaded model. |
| `asr_transcribe` | Takes raw PCM16 (mono, 16 kHz) and gives text segments with times. |

The models are whisper.cpp's `ggml` files. The catalog offers eight: the
quantized `tiny` and `base` files (32 MB and 60 MB) on every platform, and
the full `base` and `small` files on desktop only. A phone build
(`cfg(mobile)`) refuses the desktop-only rows.

The model files live in `speech-models` under the app's data directory. A
file named `active` beside them holds the id of the active model.

Decodes run one at a time, on a blocking thread, with at most four threads.
The decode parameters are the defaults of `whisper-server`, which Moss runs
on: greedy sampling with two candidates, and no text carried from one
utterance to the next.

### Page side

- `ui/src/host/standalone-asr.ts` presents the commands as `localModels` and
  as a new optional host seam, `PresenceHost.speechModels` (list, download,
  remove, choose). The model stays loaded while a session is open. Two
  minutes after the last session closes, the page asks the Rust side to
  unload it. That is the idle time Moss uses.
- `ui/src/host/standalone-asr-session.ts` is one session. It applies the
  three rules that end an utterance: the caller says so, silence follows
  speech, or the buffer is full.
- `ui/src/host/pcm-resample.ts` converts the 48 kHz microphone audio to
  16 kHz mono in the page, with a low-pass filter. A third of the bytes then
  cross the Tauri IPC.
- Each utterance crosses the IPC once, as raw bytes. A 10 second utterance is
  320 KB.

### Microphone capture on WebKit

`transcription.ts` read the microphone through `MediaStreamTrackProcessor`.
WebKit has none for audio, and the Tauri app runs on WebKit on Linux, macOS
and iOS. `ui/src/room/modules/track-pcm-reader.ts` is a second reader for
those platforms. It runs `VoiceCapture` from `@lightningrodlabs/signals-media`,
the AudioWorklet path that signals voice already uses everywhere. The package
gained one export for it, `voiceCaptureWorkletUrl()`.

### The model list in the room

The transcription button's menu shows the speech models where the host has
the `speechModels` seam (`ui/src/room/elements/speech-models-menu.ts`). With
no model chosen, a click on the button opens that menu. Moss has no such seam
and shows nothing new.

### Build flags

`apps/standalone/src-tauri/.cargo/config.toml` sets the whisper.cpp build
flags. `GGML_NATIVE=OFF` keeps a CI binary independent of the CPU of the
runner. Five flags name the x86-64-v3 vector extensions (Intel from 2013, AMD
from 2015), as Moss's own build does. On Apple targets the `metal` feature of
`whisper-rs` is on, which uses the GPU.

## Declared parallel copies (working agreement 1)

- `standalone-asr-session.ts` copies Moss's `src/main/asr/session.ts`. Moss
  publishes that file in no package. What retires the copy: Moss publishing
  its session in a package the page can import.
- The model catalog in `asr.rs` copies rows of Moss's
  `src/main/asr/modelCatalogData.ts`. What retires the copy: Moss publishing
  its catalog.
- Transcription has two microphone readers. `MediaStreamTrackProcessor` stays
  where the browser has it (Moss, Android, Windows). What retires that
  reader: a Moss run of transcription on the worklet reader.

## Declared behavior

- In Moss, nothing changes. The Moss host has no `speechModels` seam, and
  Chromium still reads the microphone through `MediaStreamTrackProcessor`.
- In the stand-alone app, the transcription button transcribes once a model
  is chosen. Before that, its click opens the model list.
- A stand-alone user who has no model still sees the transcripts of peers, as
  before.
- Choosing another model, or removing the active one, ends an open session
  with the error `speech model changed`, as in Moss.
- A phone build offers four models, all 60 MB or smaller.
- On x86, the app needs a CPU with AVX2. On an older CPU, the first decode
  stops the app with an illegal instruction.
- The error texts of `transcription.ts` that name Moss settings are
  unchanged. A stand-alone user can reach two of them only through a request
  from a peer while no model is chosen.

## Plan and status

| # | Item | Status |
| --- | --- | --- |
| 1 | Speed measurement of the linked engine on this machine | See "Measured" below |
| 2 | Rust engine, catalog, download, commands, capability grants | Landed |
| 3 | Page-side session, resample, `localModels`, `speechModels` | Landed |
| 4 | WebKit microphone reader for transcription | Landed |
| 5 | Model list in the transcription menu | Landed |
| 6 | Unit tests for items 2 to 5 | Landed |
| 7 | A call in the desktop app with a real microphone | Not run |
| 8 | Android build and a decode on a device | Not run |
| 9 | iOS build and a decode on a device | Not run |
| 10 | CI builds on macOS and Windows | Not run |

### Measured

Measured 2026-12-15 on the development machine (Linux, x86-64, CPU only),
with the test `decodes_a_recording` in `asr.rs`. The model was
`base.en-q5_1`. The recording was whisper.cpp's 11 second `jfk.wav`.

- Model load: 71 ms.
- Decode: 1391 ms, then 1367 ms on a second run. That is 8 times faster than
  real time.
- The text was correct.

The slow in-process result that Moss measured did not appear with these build
flags. The test needs a model file and a recording, so it is marked
`#[ignore]`. Run it with `ASR_TEST_MODEL` and `ASR_TEST_WAV` set and
`cargo test --lib -- --include-ignored` from the `tauri` shell.

### Mobile: what is decided and what is open

Decided: phones use the same engine, with the quantized `tiny` and `base`
models. iOS uses Metal. Android uses the CPU (ARM NEON, which ggml enables on
its own).

Open, in the order to settle them:

1. **Android build.** `whisper-rs-sys` compiles whisper.cpp with CMake for the
   Android target and links `libc++_shared.so`. The APK must contain that
   library. Tauri's Android tooling copies the shared libraries a binary
   needs. No build was run to make sure that it does.
2. **iOS build.** The macOS runner needs CMake. The `metal` feature links the
   Metal frameworks, which every supported iOS has.
3. **Speed on a phone.** No phone was measured. If `base` is too slow, the
   phone default becomes `tiny`. If `tiny` is also too slow, there are two
   fallbacks. One is approach 4 for phones. The other is no local engine on
   phones. A phone then shows the transcripts of its peers, as it does today.
4. **Memory and heat.** A model stays in memory during a call. The two minute
   idle unload frees it afterwards. A decode per utterance on a phone CPU
   costs battery, and no measurement exists.
5. **Background.** iOS suspends a backgrounded app, and the decode stops with
   it. No design work was done for this.

## Review

A session that did not write the change reviewed it on 2026-12-15. It found
one Critical, five Important and nine Minor findings. The fixes went in
before the first commit. Each fix in the page code has a test, and each of
those tests failed with its fix reverted.

- Critical: on Android, Tauri sends every command over `postMessage`, which
  turns the PCM bytes into a JSON array of numbers. `asr_transcribe` took
  raw bytes only, so every decode on Android failed. It now takes both
  (`pcm_of_body`, with a Rust test).
- Important: removing or choosing a model took the engine lock on the async
  runtime, which a running decode holds for seconds. It now takes it on a
  blocking thread.
- Important: a stalled download never ended. A connect timeout (20 s) and
  a timeout per chunk (30 s) end it now, as a failed download. Both serve
  download pacing and are declared NOT liveness.
- Important: a model stored while the transcription menu was closed left
  the button on "choose a speech model". A click now asks the host again
  before it decides.
- Important: the menu could miss the start of a download. It now shows a
  requested download as running until the download settles.
- Important: a warm-up that no session followed kept the model loaded for
  the life of the app. A warm-up now arms the idle unload.
- Minor, fixed: the idle unload could land during an open; the host
  replaced by a space switch kept its idle timer; choosing no model during
  a load left that model loaded; a panic poisoned the engine for the
  session; download writes ran on the async runtime; a worklet capture that
  did not start was silent.
- Minor, not fixed: each utterance allocates a new whisper state, which
  costs time with Metal. The x86 flags apply also to the Android x86_64
  emulator and to the Intel macOS build, and no runtime check stops a CPU
  without AVX2 before the first decode. Two error texts name Moss.
