# Developer guide — `@lightningrodlabs/signals-media`

How to embed the package in an app: the host record, wiring your channel,
carrier switching, the wire format, receiving video, send pacing, stats,
worker and worklet delivery, and the Opus backends.

Other documents:

- [`README.md`](README.md) is the summary.
- [`API.md`](API.md) is the reference, one section per exported symbol.
- [`AGENTS.md`](AGENTS.md) lists the invariants and the gates.
- [`examples/`](examples/README.md) has two typechecked hosts.
- [`testbed/README.md`](testbed/README.md) has the per-platform run procedures
  and the recorded results.

`src/types.ts` holds the host interfaces. Types are the authority. When this
guide and the code disagree, the code is what ships.

## Contents

- [Quick start](#quick-start)
- [Platform requirements](#platform-requirements)
- [Carrier switching](#carrier-switching)
- [Integration](#integration)
- [Wire format](#wire-format)
- [Receiving video](#receiving-video)
- [Send pacing and acknowledgements](#send-pacing-and-acknowledgements)
- [Screen share](#screen-share)
- [Stats and forensics](#stats-and-forensics)
- [Worker and worklet delivery](#worker-and-worklet-delivery)
- [Opus backends](#opus-backends)
- [Testbed](#testbed)

---

## Quick start

1. Create one `AudioContext` at 48 kHz inside a user gesture
   ([The AudioContext](#the-audiocontext)).
2. Build a host record: your target set, your `send`, your clock, your devices
   ([The host record](#the-host-record)).
3. `bind(host)` both carriers. The receive side is live from that point.
4. Route all four message kinds from your channel to the carriers
   ([Wiring the channel](#wiring-the-channel)).
5. Call `startCapture()` to send and `stopCapture()` to stop
   ([Capture lifecycle](#capture-lifecycle)).
6. Subscribe to a peer's video and paint it ([Receiving video](#receiving-video)).

[`examples/minimal-host.ts`](examples/minimal-host.ts) is these six steps over a
transport you supply. [`examples/holochain-host.ts`](examples/holochain-host.ts)
is the full Holochain host.

---

## Platform requirements

The engine table is in [`README.md`](README.md#browser-support).

There is **one capture path per medium** and it is the portable one:
`getUserMedia` track → `MediaStreamAudioSourceNode` → an `AudioWorkletProcessor`
that posts 20 ms (960-sample, 48 kHz) blocks, and camera track → an unseen one-pixel
`<video>` → `createImageBitmap` → worker → `OffscreenCanvas.convertToBlob`.
`MediaStreamTrackProcessor` is deliberately not used — WebKit does not implement
it for audio.

WebRTC is compiled out of stock WebKitGTK 2.52 builds (nixpkgs and Ubuntu
24.04 both): `RTCPeerConnection` does not exist, and the `enable-webrtc`
setting reads back `true` while it still does not exist. Evidence:
[`docs/webkitgtk-probe/FINDINGS.md`](docs/webkitgtk-probe/FINDINGS.md).

**WebKitGTK needs three things from the embedder**, none of which this library
can do for you (all three are in the testbed's `src-tauri/src/lib.rs`):

1. `set_enable_media_stream(true)` and `set_enable_media_capabilities(true)` on
   the webview, then reload.
2. A `permission-request` handler that allows. WebKit's default handler
   **denies**, so `getUserMedia` fails with `NotAllowedError` in a stock Tauri
   app: `connect_permission_request(|_, r| { r.allow(); true })`.
3. GStreamer plugins findable at runtime — `base`, `good`, **`bad`**,
   `pipewire` (or `pulseaudio`), and `libav`. WebKitGTK's media backend *is*
   GStreamer: without plugins there is no `AudioContext`, no Opus and no
   devices. `bad` is not optional — without it WebKit 2.52 asks for
   `autovideoflip`, does not find it, and the camera silently produces blank
   frames.

**A camera WebKitGTK cannot read.** WebKitGTK 2.52 fails to negotiate a format
with some V4L2 cameras (a Logitech C920, observed 2026-12-02). The camera
opens and never delivers a frame. `FilmstripCarrier.startCapture` then resolves
`false` after `FILMSTRIP_PLAY_TIMEOUT_MS` and releases the camera; voice is not
affected. It is WebKit bug 319781
(https://bugs.webkit.org/show_bug.cgi?id=319781). The cause and the evidence
are in [`testbed/README.md`](testbed/README.md#cameras-webkitgtk-cannot-read).

The other platforms' plumbing (Android permissions, Apple usage descriptions and
entitlements, WebView2 permissions) is in
[`testbed/README.md`](testbed/README.md).

---

## Carrier switching

The host owns the carrier decision per peer. The library owns making the switch
cheap. The contract:

- **`targets()` is read at every encode.** Moving a peer between carriers is a
  host-side set change and needs no library call: a peer removed from the set
  stops receiving on the next frame; a peer added starts on the next frame. An
  empty set drops the frame.
- **A target-set change does NOT restart capture**, so the receiver keeps the
  same capture-session epoch and records no session adoption. Adoption is not
  the mechanism that makes a switch work — continuity is.
- **Only `stopCapture()` + `startCapture()` produce a new epoch.** That is the
  reconciler shape a host uses when the target set empties and later refills:
  `startCapture()` when the set first becomes non-empty, `stopCapture()` when it
  empties. The device handle is the host's (`acquireMic` hands back a
  `TrackHandle` the carrier releases; the host can keep the underlying device
  open), and the worklet module is loaded once per `AudioContext`, so a restart
  costs about one encoder configure. **Measured 53–79 ms across recorded runs**
  (see `testbed/README.md` for the run records), from `stopCapture()` +
  `startCapture()` to the first voice frame handed to `host.send`.
- **A restart is admitted immediately by the receiver.** Every capture session
  stamps a new `ep` on its frames and restarts `seq` at 1;
  `decideVoiceAdmission` admits the new session against the old high-water
  instead of dropping it, so a WebRTC → signals → WebRTC → signals sequence
  never deafens. (Senders that omit `ep` — anything older than Presence's
  2026-08-26 fix — keep the pre-epoch behavior; that is a declared limitation.)
- **`cadence()` needs an RTT measure to be useful.** A host without one returns
  `'full'`.

A minimal host-side RTT loop feeding `decideSignalsMediaCadence`:

```ts
import { decideSignalsMediaCadence, type SignalsMediaCadence } from '@lightningrodlabs/signals-media';

let rttEwmaMs: number | undefined;          // per-channel, EWMA over pong echoes
let mode: SignalsMediaCadence['mode'] = 'full';
const sentAt = new Map<string, number>();   // nonce -> send time

setInterval(() => {
  const nonce = crypto.randomUUID();
  sentAt.set(nonce, Date.now());
  void myChannel.send('ping', nonce, myTargets());          // your transport
  // Re-evaluate on the same tick the pings go out.
  mode = decideSignalsMediaCadence({
    carrierDown: rttEwmaMs === undefined && sentAt.size > 3, // nothing echoed back
    bestRttEwmaMs: rttEwmaMs,                                // min across targets
    prevMode: mode,
  }).mode;
}, 3000);

export function onPong(nonce: string) {                      // your transport
  const t = sentAt.get(nonce);
  if (t === undefined) return;
  sentAt.delete(nonce);
  const rtt = Date.now() - t;
  rttEwmaMs = rttEwmaMs === undefined ? rtt : 0.2 * rtt + 0.8 * rttEwmaMs;
}
```

`decideSignalsMediaCadence` is hysteretic: it escalates
(`full` → `voice-only` → `paused`) the instant a threshold is crossed, and
recovers one level per evaluation and only below half the threshold that would
re-trigger it. `'voice-only'` drops filmstrip clips and keeps voice;
`'paused'` drops both, and a paused voice batch is discarded rather than sent
stale. The thresholds (`SIGNALS_RTT_DEGRADED_MS`, `SIGNALS_RTT_COLLAPSED_MS`)
are **cadence control, not a liveness predicate** — never reuse them to decide
whether a peer is present.

---

## Integration

### The host record

Everything ambient is injected. `MediaHost` is the common half; `VoiceHost` and
`FilmstripHost` add their device accessor.

```ts
import { VoiceCarrier, FilmstripCarrier, type VoiceHost, type FilmstripHost } from '@lightningrodlabs/signals-media';

const host: VoiceHost & FilmstripHost = {
  // Read at EVERY encode. Empty = the frame is dropped.
  targets: () => currentSignalsPeers,                  // ReadonlySet<PeerId>
  cadence: () => mode,                                 // 'full' | 'voice-only' | 'paused'
  batchEligible: () => everyTargetAdvertisesBatching(),
  async send(kind, payload, targets) {                 // see "Four kinds" below
    await sendToPeers(kind, payload, [...targets]);
  },
  clock: { now: () => Date.now() },                    // your monotonic-enough clock
  log: line => myLogger.log(line),
  heardFromAgoMs: peer => msSinceAnythingFrom(peer),   // optional, null = never
  sendTimings: () => sharedSendTimings,                // optional, one SendTimings
  videoExpected: peer => cameraIsOnFor(peer),          // optional, keeps the last frame

  audioContext: () => sharedAudioContext,              // 48 kHz, gesture-unlocked
  async acquireMic(onTrackChanged) { /* -> { track, release() } | null */ },
  async acquireVideo(onTrackChanged) { /* -> { track, release() } | null */ },
};

const voice = new VoiceCarrier();
const filmstrip = new FilmstripCarrier();
voice.bind(host);            // the receive side is live once bound
filmstrip.bind(host);
```

`bind(host)` makes the receive side live; `unbind()` tears down playout, clears
per-peer state, disarms every timer and stops capture. Binding a carrier that is
already bound unbinds it first. Sending starts at `startCapture()`.

`clock` may also carry `setTimeout` and `clearTimeout`. If it does, every
carrier timer (reorder hold, ack heartbeat, idle report window, send stall) runs
on them. If it has only `now()`, the carriers use the platform timers.

`heardFromAgoMs(peer)` is the time since anything at all arrived from a peer.
It paces sending only; it is not presence. `sendTimings()` should return the
same `SendTimings` object for both carriers, so the filmstrip rate policy sees
voice sends too. Without it, each carrier keeps its own and the policy never
sees voice send samples.

Leave `heardFromAgoMs` out and the voice send window reads the age of the oldest
unacknowledged packet as the silence. Any ack delay over 5 s then cuts voice to
probes even when the forward path is fine, and the `acks-delayed` arm cannot be
reached past 1 s. A target that leaves and returns keeps its send ledger, so it
comes back probe-only until an ack lands.

### A native clip source

A host that captures and JPEG-encodes outside the page (a Rust screen
capture, say) can add `acquireClipSource(): Promise<ClipSource | null>` to the
`FilmstripHost`. `ClipSource.start(spec, onClip)` is told the period, side,
geometry and JPEG quality, and calls `onClip({ bytes, w, h })` with finished
clips (even edges, at most `FILMSTRIP_MAX_EDGE`); `setRate(periodMs, side)`
carries each rate change from the carrier's policy; `stop()` is called once at
`stopCapture`. The carrier then uses no `<video>`, sampler or worker and stamps
`t0` and `ts` from the host clock at arrival. `startCapture` resolves true on
the first clip and false (after stopping the source) if none arrives within
`FILMSTRIP_PLAY_TIMEOUT_MS`. Resolving null, or rejecting, falls back to `acquireVideo`.

One source object may be reused across captures. `start` may be called again
after `stop`; a conforming source invokes only the `onClip` of its latest
`start`, and the carrier ignores clips of a superseded start anyway. `setRate`
may arrive while `start` is pending. A `start` that never settles, or that
delivers no clip, ends the carrier's `startCapture` with false at
`FILMSTRIP_PLAY_TIMEOUT_MS`; `stopCapture` ends it at once.

### Wiring the channel

The library never touches your transport. You call `receiveFrame` when a payload
arrives, and implement `send` however you like. Over Holochain (0.7.1+) the
transport is a direct signal — `AppWebsocket.sendDirectSignal`, an app-interface
request that carries up to 1 MiB of opaque bytes to a list of agents with no
zome call on either side. The zome's only part is a capability grant in `init`
(Presence's room zome, `dnas/presence/zomes/coordinator/room/src/lib.rs`):

```rust
create_cap_grant(CapGrant::new_direct_signal_grant(
    "direct signals".into(),
    GrantConstraint::Unrestricted,
))?;
```

The bytes are msgpack `{ msg_type, payload }`: `msg_type` carries the
`MediaKind` (see "Four kinds" below) and `payload` carries the library's
string verbatim. On the client — the `@holochain/client` ^0.21.1 shape, where
`on('signal')` hands you a tagged `Signal` and a direct signal arrives as
`SignalType.AppDirect` with the sender stamped by the conductor:

```ts
import { SignalType, encodeHashToBase64 } from '@holochain/client';
import { decode, encode } from '@msgpack/msgpack';

await client.sendDirectSignal({
  dna_hash,                                   // the role's DNA, from appInfo()
  agents,                                     // AgentPubKey[]
  signal: encode({ msg_type: 'voice', payload }),
});

client.on('signal', signal => {
  if (signal.type !== SignalType.AppDirect) return;   // 'app' | 'app_direct' | 'system'
  const { msg_type, payload } = decode(signal.value.signal) as {
    msg_type: string; payload: string;
  };
  const peer = encodeHashToBase64(signal.value.from_agent);
  if (msg_type === 'voice') voice.receiveFrame(peer, payload);
  else if (msg_type === 'filmstrip') filmstrip.receiveFrame(peer, payload);
  else if (msg_type === 'voice-ack') voice.receiveAck(peer, payload);
  else if (msg_type === 'filmstrip-feedback') filmstrip.receiveFeedback(peer, payload);
});
```

**Four kinds.** `host.send` is called with `'voice'` and `'filmstrip'` for
media, and with `'voice-ack'` and `'filmstrip-feedback'` for the reports a
receiver sends back to the sender. Carry all four. Route a received
`'voice-ack'` to the sender's `VoiceCarrier.receiveAck` and a received
`'filmstrip-feedback'` to its `FilmstripCarrier.receiveFeedback`. A host that
routes only the first two still works, but the sender then has no send window
and no rate feedback: voice is sent without a window, and a target that never
sends `'filmstrip-feedback'` gets one clip per `FILMSTRIP_ACK_STALL_MS` (10 s).
Since 0.3.0 it does not hold back video to the other targets. Do not end your router with a
catch-all `else filmstrip.receiveFrame(...)`: it sends the new kinds into
`receiveFrame`, which drops them as invalid geometry.

If you already use `@holochain-open-dev/utils`, `ZomeClient.onSignal` unwraps
the envelope for you and hands the zome payload straight to the callback —
that is what Presence does.

`receiveFrame` is synchronous end to end: it opens the peer's decoder and
decodes in the same tick, and drops the frame if a decoder cannot be
configured. A malformed payload is dropped silently: unparseable JSON on
either carrier, and — on filmstrip — a clip whose geometry could not have
come from an honest sender. A clip's frame count `n` must be an integer in
`1..MAX_CLIP_FRAMES` (exported; 64) and its playback period `p` finite and
positive, otherwise the clip is dropped before any per-peer state is touched
and one `console.warn` is emitted per peer. `n` and `p` reach
`FilmstripPlayback`'s frame loop untouched, so this is the check that keeps a
remote sender from wedging it.

### The AudioContext

One shared `AudioContext` at **48 kHz**, created and resumed inside a user
gesture, used for both capture and playout. `startCapture()` fails (returns
`false`, with a `console.error` line) if `audioContext()` is null or its
`sampleRate` is not 48000 — 48 kHz is what the Opus encoder is configured for
and what the worklet's 960-sample block assumes. Browsers hand out a 44.1 kHz
context by default on some devices, so ask for it explicitly:

```ts
const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
await ctx.resume();   // inside a click/tap handler
```

### Capture lifecycle

`startCapture()` on unmute, `stopCapture()` on mute — or, if you prefer
Presence's shape, drive them from the target set (see
[Carrier switching](#carrier-switching)). Both are idempotent and `startCapture`
resolves `false` rather than throwing when a device, the AudioContext, the
worklet or the codec is unavailable; everything it did acquire is released on
that path.

Momentary muting is cheaper than a stop: the carrier reads the shared track's
`enabled` flag at every block and drops muted audio without tearing anything
down (frames encoded while muted are dropped, never buffered — buffered audio
would be stale by the length of the mute).

### Batching and the capability gate

`batchEligible()` is yours to decide and must be true only when **every current
target** can parse a batch — one payload goes to all of them, so a single legacy
peer forces the per-frame format for everyone. Presence gates it on its own
`voice-batch-v1` capability string; the capability vocabulary is host business,
the `{ v: 2, frames }` format is the library's. Receivers parse both formats
regardless of what they advertise. Batching trades up to
`VOICE_BATCH_FRAMES × 20 ms = 60 ms` of send latency (inside the jitter buffer)
for a third of the packet rate.

### Signal sizes to expect

Arithmetic from the encoder's 24 kbps target and base64 (not a measurement):

| Payload | Rate | Bytes on the wire |
|---|---|---|
| Voice, per-frame (no redundant frames) | 50/s | ~120 B (~6 KB/s) |
| Voice, batched (3 frames) | ~17/s | ~360 B (~6 KB/s) |
| Voice ack, per listener | up to 4/s (`VOICE_ACK_INTERVAL_MS`) | ~45 B |
| Filmstrip clip, 128×96 JPEG q0.6, 1 frame/clip | 6/s | a few KB |
| Filmstrip report, per sender | 1/s | ~65 B |

The voice sizes are the 0.1.0 table's 370 B per-frame figure divided by the
three frames it carried (itself arithmetic, not a measurement); 0.2.0 senders
send no redundant frames.

If your channel has a per-message size limit or a rate limit, voice is the
constraint on packet *rate* and filmstrip on *size*. Both directions are
broadcast: one payload per target set, not per peer.

---

## Wire format

JSON strings. Six shapes, recorded byte-for-byte in
`src/__tests__/fixtures/wire.json`. `wire-fixture.test.ts` pins the fixture's
own consistency AND what this package's senders emit — key sets and key order,
compared against the fixture at `host.send`. The fixture's own provenance is a
reading of Presence's construction sites (at `ab90584`, and at `dfb7458` for the
two acknowledgement shapes), not a captured trace.

**Voice, per-frame** (`msg_type: 'voice'`) — the shape every released build
parses. Since 0.2.0 a sender emits **no `red` block**; receivers still read one
from an older sender:

```jsonc
{
  "seq": 7,             // per capture session, starts at 1
  "ts": 140000,         // encoder timestamp, µs (WebCodecs timebase)
  "type": "delta",      // 'key' | 'delta'
  "data": "+PgA",       // base64 Opus packet
  "wts": 1757548800143, // sender wall-clock ms at encoder output (A/V sync)
  "ep": 3,              // capture-session epoch
  "red": [ /* from older senders only: the 2 preceding frames, oldest first */ ]
}
```

**Voice, batched** — `packVoiceFrames` output. An older sender's RED block
rides the batch's first frame only:

```jsonc
{ "v": 2, "frames": [ /* VOICE_BATCH_FRAMES frames */ ] }
```

**Filmstrip clip** (`msg_type: 'filmstrip'`) — `kind` is omitted by the sender;
a receiver accepts an explicit `"clip"`:

```jsonc
{
  "seq": 12, "ts": 1757548800500,   // ts: wall-clock ms when sent
  "w": 128, "h": 96,                // single-frame size
  "n": 1, "p": 167,                 // frame count, playback period ms
  "t0": 1757548800333,              // capture time of frame 0, sender wall clock
  "data": "/9j/4AAQ…"               // base64 JPEG filmstrip (n frames stacked)
}
```

**Filmstrip stop** — sent when the sender turns video off, so the receiver
clears its display without waiting for the inactivity TTL:

```jsonc
{ "kind": "stop", "seq": 13, "ts": 1757548801000 }
```

**Voice ack** (`msg_type: 'voice-ack'`) — a listener tells the sender of the
audio how far it has played and how late the audio arrives. At most one every
`VOICE_ACK_INTERVAL_MS`, and a repeat every `VOICE_ACK_HEARTBEAT_INTERVAL_MS`
for `VOICE_ACK_HEARTBEAT_FOR_MS` after the packets stop:

```jsonc
{ "v": 1, "ep": 3, "seq": 7, "late": 85, "idle": 0 }   // late, idle: ms
```

**Filmstrip feedback** (`msg_type: 'filmstrip-feedback'`) — a receiver reports
once per window (`FILMSTRIP_FEEDBACK_WINDOW_MS`) to the sender of a clip:

```jsonc
{ "v": 1, "rxBps": 48000, "delayRiseMs": 0, "windowMs": 1000, "seq": 12 }
```

Absent optional fields (`wts`, `ep`, `red`, `t0`, `kind`, and `seq` in a feedback
report) mean a legacy sender;
receivers fall back rather than drop. `wts` and `t0` are the *same sender wall
clock*, which is what lets a receiver measure A/V skew without any clock sync
between machines.

---

## Receiving video

`FilmstripCarrier.receiveFrame` decodes a clip into an object URL and hands it
to subscribers. `FilmstripPlayback` is the framework-free pacing half lifted out
of Presence's Lit element: queue, burst pacing, buffer cap, first-clip start,
underrun resume, depth reporting. Painting is yours.

```ts
import { FilmstripPlayback } from '@lightningrodlabs/signals-media';

const playback = new FilmstripPlayback({
  paint: frame => { img.src = frame.url; },
  depth: n => filmstrip.setBufferDepth(peer, n),   // feeds the stats readout
});

const unsubscribe = filmstrip.subscribe(peer, frame => {
  if (frame === null) playback.clear();            // sender stopped, or TTL expired
  else playback.push(frame);
});
```

A `null` frame means "clear the display": an explicit stop payload arrived, or
the receive-inactivity TTL fired. `subscribe` replays the peer's latest frame
immediately if there is one, and returns an unsubscribe function. `getLatest`
is there for a first paint outside the subscription.

`FilmstripPlaybackSinks.decode`, if you give it, decodes each clip's strip on
arrival, and every queued frame then carries that image (`frame.image`) until
you draw it. Draw from `frame.image` onto a canvas that keeps the previous
picture. A clip whose decode rejects is skipped. The package never closes an
`ImageBitmap` that `decode` returns. It drops its references on `clear()`, on
queue trimming, after a frame is drawn and for a decode that finishes after
`clear()`, and leaves them to garbage collection. A host that needs prompt
release returns an `HTMLImageElement` or manages its bitmaps itself.
`QueuedFrame.height` is the per-frame height in the strip.

**Keeping the last frame.** With no clip for 5 s the carrier delivers `null`
and the picture clears. A slow target receives a clip only now and then, so
answer `host.videoExpected(peer)` with true while you still expect video from
that peer (its camera is on and no other carrier has its video). The carrier
then keeps the last frame and asks again every 5 s. A stop payload always
clears. `filmstrip.shownFrameAgeMs(peer)` is the age of the frame on screen,
for a host that dims a frame it held for long.

A clip that arrives after a newer clip is not shown; the picture never steps
back. It is counted (`getLateClips`) and reported to the sender. For
`FILMSTRIP_STOP_REORDER_MS` (2 s) after a stop, a clip numbered at or below the
stop is not shown either.

If you compute audio/video skew (`VoiceCarrier.getPlayoutSenderTimeMs(peer)`
projects the peer's current playout position onto the *sender's* wall clock,
against the clips' `t0`), report it back with
`filmstrip.setAvSkew(peer, skewMs)` so it appears in the video stats.

---

## Send pacing and acknowledgements

Voice and video adapt to the channel from reports the receivers send back.

**Voice.** A frame ahead of a gap waits up to `VOICE_REORDER_HOLD_MS` (120 ms)
for the gap to fill, because a message channel need not keep order (Holochain
direct signals do not). The sender counts unacknowledged packets per target.
When a target reports its audio late, or goes silent, the sender holds that
target and sends one probe packet every `VOICE_PROBE_INTERVAL_MS`. A target
that has never acked is sent to in full (`awaiting-first-ack`), so a listener that
sends no `'voice-ack'` (a 0.1.0 build) still hears voice.

**Video.** `setRateMode({ mode: 'auto', maxFps, maxSide })` is the default
(start 6 fps at 192 px, maximums 15 fps and 384 px, restored at each capture
start). Since 0.3.0 each target has its own allowed rate, learned from its
reports: the rate doubles until the first congestion. From then on two
congested reports in a row cut it to 0.85 times what arrived, and a clean report
raises it by 8%, or by 1.5% near the rate of the last congestion. Auto
sets fps and size from the highest allowed rate and the send timings, and each
clip goes only to the targets whose allowance and window have room. A slow
target gets fewer clips. `getAckState(peer)` shows a target's rate, the rate it
is known to take and its phase. `setRateMode({ mode: 'fixed', fps, side })` pins both and
keeps the in-flight cap (one clip in flight; a clip captured while one is unresolved is dropped, and a send unresolved for `FILMSTRIP_SEND_STALL_MS` is given up). A clip that no target admits is held back: it uses no sequence number and is
not a drop. `getSendingRate()` reports the fps
and size in use.

**Cadence.** `decideSignalsMediaCadence` also takes `quietestMs` (time since
anything arrived from the signals target heard most recently, from
`host.heardFromAgoMs`) and `prevReason`. At `SIGNALS_SILENCE_VIDEO_MS` (2.5 s)
of silence it returns `voice-only` with reason `peers-silent`.

---

## Screen share

Since 0.4.0 a second `FilmstripCarrier` can send a screen share over the same
channel. It is the same class with a different profile.

**The profile.** `new FilmstripCarrier(SCREEN_FILMSTRIP_PROFILE)` sends frames
that keep their aspect, with the longer edge at the capture side (`fit`
geometry, `fitDimensions` in `filmstrip-worker.ts`). Its sides are 480 to
1280 px and its frame rates 0.5 to 5 fps. It starts at 800 px and 1 fps. When
the rate falls it gives up frame rate before size, so text stays readable. The
camera carrier keeps `CAMERA_FILMSTRIP_PROFILE`, the default. Both profiles are
in `filmstrip-profile.ts`, pinned in `__tests__/filmstrip-profile.test.ts`.

**The track is borrowed.** `FilmstripHost.acquireVideo` hands the carrier a
video track. For the screen carrier, return the share's own track. The share
still owns it. The handle's `release()` must not stop that track, because the
carrier calls `release()` at every capture stop, while the share may go on (on
WebRTC, or to other peers). Use a separate host record per carrier, since
`acquireVideo` and `targets()` differ.

**Chunking.** A screen clip is far larger than a camera clip, and the channel
is one ordered stream shared with voice. The screen profile has `chunkBytes`
(`SCREEN_CHUNK_BYTES`, 8192 base64 characters), so a larger clip goes out as
parts, one in flight. A voice batch can go out between two parts. Each part
carries `part` and `parts`. The receiver assembles them and acknowledges the
clip only when its last part arrives (`filmstrip-chunking.ts`, pinned in
`__tests__/filmstrip-chunking.test.ts` and
`__tests__/filmstrip-chunk-carrier.test.ts`). A 0.3.0 receiver cannot read
parts, so send screen clips only to peers that declare they can (see the
CHANGELOG's 0.4.0 Interop paragraph).

**The ceiling.** `setLevelCeiling({ fps, side })` caps a carrier's level,
whatever its rate mode, until it is set to `null`. Use it to give one carrier
priority on a shared upload: for example, cap the camera while a screen is
shared. `getRateMode()` still reads the user's own mode, and `unbind()` clears
the ceiling. Pinned in `__tests__/filmstrip-level-ceiling.test.ts`.

**The tee.** Each filmstrip carrier's rate policy drains its own send timings.
With one shared `SendTimings`, whichever carrier drains first empties it for
the other. Give the voice carrier `teeSendTimings(cameraTimings,
screenTimings)` (`send-timing.ts`) as its `sendTimings()`, and give each
filmstrip carrier its own record. Voice then writes its sends into both. The
tee's own `drain()` throws. Pinned in `__tests__/send-timing-tee.test.ts`.

**What to expect.** The link simulation
`__tests__/filmstrip-screen-link-sim.test.ts` runs the screen profile on steady
links. On 1 Mbps it reaches 1280 px and takes about 78% of the link. On
300 kbps it stays at 1280 px and 0.5 fps and takes about 39%, under the 50% the
test wants (a `test.fails` case).

---

## Stats and forensics

Per-peer, updated as frames arrive:

- `voice.voiceRxStats: Map<PeerId, { jitterMs, lossPercent }>`
- `voice.peerAudioLevels: Map<PeerId, number>` — peak of the most recently
  decoded block, for a level meter
- `filmstrip.signalsVideoStats: Map<PeerId, VideoSignalsStats>` —
  `jitterMs`, `kbps`, `fpsActual`, `bufferDepth`, `transitMs`,
  `avSkewMs`
- `voice.peerLastSentMs` / `voice.peerLastRecvMs`, and the same pair on
  `filmstrip` — both stamped on `host.clock`, so a consumer never compares two
  clocks. `transitMs` is the exception by construction: it subtracts the
  sender's `ts` (wall clock) from the receiver's wall clock.
- `voice.getPlayoutSenderTimeMs(peer)` — playout position on the sender's
  timebase, or `null` when nothing anchored is flowing.
- For a periodic stats log, read-only counters. Voice: `getReceiveQuality`,
  `getReceiveCounters`, `takeReceivePeaks`, `getSendCounters`,
  `takeSendPeakQueueMs`, `getFramesPaused`, `getSendQuality`, `getSendStats`,
  `takeSendSpread`. Filmstrip: `getSendingRate`, `getSendKbps`,
  `getSendLogState`, `getAckState`, `getLateClips`, `shownFrameAgeMs`. The `take…` methods are
  meant for one reader each: they return the worst value since the last call
  and reset it.

`host.log` is the library's log sink. Since 0.2.0 these lines reach it, and
nothing else: `VoiceSessionAdopt` when a peer's capture session is adopted,
`VoiceStaleSkipped` when frames were skipped as too old, `VoicePlayoutReset`
(throttled), `VoiceSendWindow` when a target's hold starts and ends, and
`FilmstripRateChange` when the Auto rate moves, and `FilmstripTarget` when a
target's allowed rate moves by 15% or more or its phase changes.

**Console output.** The filmstrip capture path logs the camera's track settings
with `console.log`. Failure paths in both carriers use `console.error` and
`console.warn`. Presence's adoption round (2026-12-02) kept them as they are.

---

## Worker and worklet delivery

The filmstrip JPEG encoder runs in a `Worker` and voice capture runs in an
`AudioWorklet`, so two files have to reach the browser as separate scripts.
By default the library resolves them relative to itself:

```
dist/filmstrip-worker.js        new URL('./filmstrip-worker.js', import.meta.url)
dist/voice-capture-worklet.js   new URL('./voice-capture-worklet.js', import.meta.url)
```

That works under bundlers that emit the asset (Vite does, for both). Where it
does not — an inlining bundler, a `file://` origin, a custom asset protocol —
use the Blob-URL fallbacks, which carry the sources as build-generated strings:

```ts
import { createInlineFilmstripWorker, voiceWorkletModuleUrl } from '@lightningrodlabs/signals-media';

host.createWorker = createInlineFilmstripWorker;     // FilmstripHost override
host.workletModuleUrl = voiceWorkletModuleUrl;       // VoiceHost override
```

Both paths are exercised on WebKitGTK and Chromium in the testbed.

**In a source checkout both helpers are backed by empty sources.**
`createInlineFilmstripWorker()` still returns a `Worker`, but over an empty
script, and `voiceWorkletModuleUrl()` returns a Blob URL for an empty module —
neither fails loudly. The real sources are generated by `npm run build` and
written into `dist/`, so only the built package carries them. Consuming the
package from `src/` (a Vite alias to `../src/index.ts`, say) gets a worker that
never encodes; alias `dist/` instead, as the testbed does.

---

## Opus backends

`VoiceHost.codec?()` selects the backend. Absent, the carrier uses WebCodecs
when `AudioEncoder`/`AudioDecoder` exist, and otherwise logs and fails
`startCapture()` / drops received frames — it never silently pulls the WASM.

```ts
import { webCodecsOpus } from '@lightningrodlabs/signals-media';
import { wasmOpus } from '@lightningrodlabs/signals-media/opus-wasm';   // needs libopus-wasm

const codec = webCodecsOpus() ?? await wasmOpus();   // resolve once, before bind()
host.codec = () => codec;
```

`OpusCodec.createEncoder` / `createDecoder` are **synchronous** and may throw —
the receive path opens a decoder and decodes in the same tick, so anything
genuinely asynchronous belongs in acquiring the *backend*. `wasmOpus()` is the
async half: it instantiates the WASM module and resolves to a codec. Because
`libopus-wasm` creates its encoder and decoder asynchronously, the WASM
backend's `createEncoder`/`createDecoder` return **queueing facades** —
synchronous objects that buffer input in a bounded FIFO (`WASM_PENDING_MAX`
frames, oldest dropped with one warning) until the underlying handle resolves,
then drain in order. A rejection reports once through `onError` and the facade
goes inert; closing before the handle is ready closes it on resolve. Wire bytes
are raw Opus packets either way, and the two backends interoperate — pinned by
a cross-backend case in the Chromium gate.

---

## Testbed

`testbed/` is a standalone Tauri 2 app with a 40-line WebSocket broadcast relay
for a transport and no Holochain at all. Two modes on one page: `selftest` (one
instance loops its own sends back through `receiveFrame` under a second peer id,
asserts the whole capture → encode → wire → decode → playout path, prints a
pass/fail transcript and exits) and `room` (N instances on one relay, with a
live stats readout). The same page runs under Playwright Chromium as this
package's browser gate.

It also carries the platform plumbing a real consumer needs — Linux WebKit
settings and permission handler, Android manifest/runtime permissions, Apple
usage descriptions and entitlements, WebView2 permissions — with a per-platform
run procedure and the measured results.

Read [`testbed/README.md`](testbed/README.md); it is the operational document.

```sh
npm run build                 # the testbed consumes dist/, never src/
npm run test:browser          # Playwright Chromium gate
```
