---
name: signals-media
description: Use when embedding @lightningrodlabs/signals-media in an app, or debugging an app that embeds it - voice or filmstrip video sent over a message channel (Holochain direct signals, a WebSocket) without WebRTC. Covers the host record, routing the four message kinds, the 48 kHz AudioContext, carrier switching, Tauri/WebKitGTK plumbing, and the failures that return false or drop frames without an error.
---

# Embedding signals-media

`@lightningrodlabs/signals-media` sends Opus voice and low-fps JPEG video over a
message channel that the app supplies. The app (the host) owns the channel, the
devices, the clock, the target set and the cadence verdict. The package owns
capture, encode, pacing, admission, decode and playout.

This skill is the short path. The documents in the package are the authority.
Read them from `node_modules/@lightningrodlabs/signals-media/`:

| File | Use it for |
|---|---|
| `GUIDE.md` | How to embed: every section this skill names. |
| `API.md` | The signature and failure behavior of each export. |
| `examples/minimal-host.ts` | A complete host over a transport you supply. |
| `examples/holochain-host.ts` | A complete Holochain host. |
| `dist/index.d.ts` | The types. If a document and the types disagree, the types are right. |

## Steps

1. Read `GUIDE.md`, "Quick start", and copy the shape of `examples/minimal-host.ts`.
2. Create one `AudioContext` with `sampleRate: 48000` and resume it inside a
   user gesture. Use it for capture and playout.
3. Build the host record (`GUIDE.md`, "The host record"). `targets()` must
   return the live set on every call. Do not cache it.
4. Call `bind(host)` on both carriers before anything else.
5. Route all four kinds from the channel (`GUIDE.md`, "Wiring the channel"):
   - `'voice'` to `voice.receiveFrame`
   - `'filmstrip'` to `filmstrip.receiveFrame`
   - `'voice-ack'` to `voice.receiveAck`
   - `'filmstrip-feedback'` to `filmstrip.receiveFeedback`
6. Call `startCapture()` to send and `stopCapture()` to stop. Check the boolean
   that `startCapture()` resolves.
7. Paint received video with `FilmstripPlayback` (`GUIDE.md`, "Receiving video").

## Failures that make no noise

Most failures resolve `false` or drop a frame. They do not throw. Check these
first when "nothing happens".

| Symptom | Cause |
|---|---|
| `voice.startCapture()` resolves `false` | The carrier is not bound, `audioContext()` is null or not at 48000 Hz, `acquireMic` returned null or rejected, the engine has no `AudioWorkletNode`, or no Opus codec is available. The console names which. |
| `filmstrip.startCapture()` resolves `false` after 5 s | The camera opened and delivered no frame (`FILMSTRIP_PLAY_TIMEOUT_MS`). On WebKitGTK some cameras do this. Voice still works. |
| Video stays at 6 fps and 192 px | The receiver's `'filmstrip-feedback'` does not reach `receiveFeedback`. |
| A peer sees one video frame per 10 s | That peer's host does not route `'filmstrip-feedback'` back to the sender (`FILMSTRIP_ACK_STALL_MS`). |
| Video is slow for the first seconds | Normal. The acknowledgement window starts small and doubles on each clean report. |
| A warning about invalid clip geometry, once per peer | The router ends with a catch-all `else filmstrip.receiveFrame(...)`, so acks reach `receiveFrame`. Use one branch per kind. |
| With `createInlineFilmstripWorker` or `voiceWorkletModuleUrl`, nothing is encoded and nothing fails | The app imports the package from `src/`, where those two helpers carry empty sources. Import the built package (`dist/`). |
| A carrier throws when it arms a timer | The host `clock` passes `setTimeout` or `clearTimeout` as an unbound class method. The package calls them detached. Bind them. |
| No audio on Safari before 26 | No WebCodecs audio. Pass `wasmOpus()` as `host.codec` (`GUIDE.md`, "Opus backends"). |

## Tauri on Linux (WebKitGTK)

WebRTC does not exist there, so this package is the only carrier. The app must
do three things itself (`GUIDE.md`, "Platform requirements"):

1. Enable `media_stream` and `media_capabilities` on the webview, then reload.
2. Install a `permission-request` handler that allows. The default handler denies.
3. Ship the GStreamer plugin sets `base`, `good`, `bad`, `libav`, and `pipewire`
   or `pulseaudio`.

## Rules

- Do not change a payload key, its spelling or its order. Other builds parse them.
- Do not use the RTT thresholds or `heardFromAgoMs` to decide that a peer is
  present. They pace sending only.
- A carrier switch is a change to the set that `targets()` returns. It needs no
  library call. Restart capture only when the set empties and later refills
  (`GUIDE.md`, "Carrier switching").
