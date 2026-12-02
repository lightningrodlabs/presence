# @lightningrodlabs/signals-media

Opus voice and low-fps JPEG video between peers over any message channel. No
WebRTC, no ICE, no TURN. You bring the transport (Holochain direct signals, a
WebSocket, anything that moves a string to a peer). The library does capture,
encode, pacing, admission, decode and playout.

```sh
npm install @lightningrodlabs/signals-media
# only if you must run Opus without WebCodecs (WKWebView before Safari 26):
npm install libopus-wasm
```

TypeScript, ESM only, no runtime dependencies. `libopus-wasm` is an optional
dependency, used only through the `./opus-wasm` subpath.

## Why

- **No WebRTC at all.** WebRTC is compiled out of stock WebKitGTK 2.52 (nixpkgs
  and Ubuntu 24.04), so `RTCPeerConnection` does not exist there. On Linux Tauri
  this carrier is the only carrier. Evidence:
  [`docs/webkitgtk-probe/FINDINGS.md`](docs/webkitgtk-probe/FINDINGS.md).
- **WebRTC available but relayed.** Where a direct ICE path fails, you can send
  the media over the message channel you already have and run no TURN server.
  The host decides this per peer.

The code is the signals carrier of Presence (`lightningrodlabs/presence`), moved
behind an injected host record. The wire format is meant to match Presence's.
The package's tests pin the payload shapes its senders emit. No test talks to a
real Presence peer.

## What it looks like

```ts
import { VoiceCarrier, FilmstripCarrier } from '@lightningrodlabs/signals-media';

const voice = new VoiceCarrier();
const filmstrip = new FilmstripCarrier();
voice.bind(host);          // host: your targets, send, clock and devices
filmstrip.bind(host);

// Your channel delivers a payload from a peer:
if (kind === 'voice') voice.receiveFrame(peer, payload);
else if (kind === 'filmstrip') filmstrip.receiveFrame(peer, payload);
else if (kind === 'voice-ack') voice.receiveAck(peer, payload);
else if (kind === 'filmstrip-feedback') filmstrip.receiveFeedback(peer, payload);

await voice.startCapture();       // send your microphone
await filmstrip.startCapture();   // send your camera
```

The host record and everything else you need to embed the package are in the
[developer guide](GUIDE.md).

## Browser support

| Engine | Opus | Notes |
|---|---|---|
| **Chromium** (Chrome, Edge, Electron, Android WebView, WebView2) | WebCodecs | Full support. The Playwright gate runs here. |
| **WebKitGTK 2.52+** (Linux Tauri/GTK) | WebCodecs over GStreamer | Works, and is the only carrier there. The embedder must supply three things, and some cameras cannot be read. See the guide's [Platform requirements](GUIDE.md#platform-requirements). |
| **WKWebView** (macOS, iOS) | WebCodecs from Safari 26, `wasmOpus()` before that | Configured, not yet run. |
| **WebView2** (Windows) | WebCodecs | Configured, not yet run. |

The runs on each platform, with dates, versions and transcripts, are
recorded in [`testbed/README.md`](testbed/README.md#results).

## Documents

| Document | Read it for |
|---|---|
| [`GUIDE.md`](GUIDE.md) | The developer guide: the host record, wiring a channel, carrier switching, the wire format, receiving video, pacing, stats, worker delivery, Opus backends. |
| [`API.md`](API.md) | The reference: one section per exported symbol. Checked against `src/index.ts` by a test. |
| [`examples/`](examples/README.md) | Two typechecked hosts (a minimal one and the full Holochain one) and the zome half. |
| [`AGENTS.md`](AGENTS.md) | For anyone changing the package: the invariants, what enforces each, and how to run the gates. |
| [`skills/signals-media/SKILL.md`](skills/signals-media/SKILL.md) | An agent skill for embedding the package in an app. Copy the directory into your agent's skills directory. |
| [`testbed/README.md`](testbed/README.md) | The test application: how to run it on each platform, the platform plumbing, the results. |
| [`docs/design.md`](docs/design.md) | The design: every decision, the rejected alternatives, the declared limitations. |
| [`CHANGELOG.md`](CHANGELOG.md) | Changes per release, with the breaking ones listed. |

## Known limitations

- No echo cancellation beyond what `getUserMedia` gives you.
- No packet-loss concealment and no forward error correction. A 0.2.0 sender
  emits no redundant frames.
- A send is a broadcast to the target set. There is no per-peer subscription.
- AudioWorklet capture adds up to one 128-frame block (about 2.7 ms) of latency.

## License

MIT. See [LICENSE](LICENSE).
