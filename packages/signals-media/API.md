# API reference — `@lightningrodlabs/signals-media`

One section per exported symbol of `src/index.ts`, plus the two names the
`./opus-wasm` subpath adds. Signatures are copied from the source, not
paraphrased; `src/types.ts` and the carriers are the authority and this file is
checked against the barrel by `src/__tests__/api-doc.test.ts` (every export has
a section, every section names an export).

This is a reference. The narrative — how to build the host record, wire a
channel, switch carriers, choose a codec backend — is [`GUIDE.md`](GUIDE.md),
and where a behavior is already documented there, the section below states the
contract in one line and links it rather than repeating the prose.

## Call order

```
new VoiceCarrier() / new FilmstripCarrier()
  → bind(host)            // the RECEIVE side is live from here: receiveFrame works
  → startCapture()        // the SEND side; resolves false rather than throwing
  → … setRateMode / receiveAck / receiveFeedback / playSquelch / receiveFrame / stats reads …
  → stopCapture()         // idempotent; filmstrip sends a courtesy stop payload
  → unbind()              // stops capture, tears down playout, disarms timers, clears per-peer state
```

`bind` is required before anything: an unbound carrier's `startCapture()`
returns `false` and its `receiveFrame` cannot open a peer. `bind` adopts
`host.clock` for every host-visible stamp; wire-timestamp arithmetic
(jitter, transit) stays on wall clock by construction.

Three things must be true before `startCapture()` on the voice carrier, or it
resolves `false` after logging:

1. **`host.audioContext()` returns a resumed 48 kHz `AudioContext`** — the
   worklet's 960-sample block and the Opus encoder are both configured for
   48 kHz, and `VoiceCapture.start` refuses any other `sampleRate`. See
   [Guide, The AudioContext](GUIDE.md#the-audiocontext).
2. **A codec is available** — `host.codec?.()` if provided, otherwise
   `webCodecsOpus()`. Neither means no capture and no decode. See
   [Guide, Opus backends](GUIDE.md#opus-backends).
3. **`host.targets()` is non-empty for anything to leave the machine.** An
   empty set is not a failure — capture runs and every frame is dropped at the
   send gate. See [Guide, Carrier switching](GUIDE.md#carrier-switching).

Neither carrier owns its device or its `AudioContext`: `acquireMic` /
`acquireVideo` hand back a `TrackHandle` the carrier releases on
`stopCapture`, and the `AudioContext` reference is dropped on `unbind`, never
closed.

---

## Carriers

### `VoiceCarrier`

```ts
class VoiceCarrier
```

Opus voice over the host's message channel: AudioWorklet capture → Opus encode
→ `host.send('voice', …)` → decode → jitter-buffered playout. Construct with no
arguments; one instance serves every peer.

A receiver acknowledges what it plays on kind `'voice-ack'`; the host routes
those to the sender's [`receiveAck`](#voicecarrierreceiveackpeer-payload). The
sender's send window reads them. A frame that arrives ahead of a gap waits up
to `VOICE_REORDER_HOLD_MS` for it to fill.

**Send gate, per encoded packet** (`handleEncodedPacket`): no host → drop;
`host.targets()` empty → drop; `host.cadence() === 'paused'` → drop the frame
*and* discard any partially-accumulated batch (stale audio is never buffered
across a pause). `'voice-only'` still sends. `host.batchEligible()` decides
`{ v: 2, frames }` vs the per-frame shape at every packet; a capability flip
mid-batch flushes the buffered frames per-frame first.

**Mute** is the shared track's `enabled` flag, read per block — muting needs no
carrier call and tears nothing down.

#### `VoiceCarrier.bind(host)`

```ts
bind(host: VoiceHost)
```

Adopts the host and its clock. The receive side is live immediately. Binding a
bound carrier calls `unbind()` first, so the old host's timers are disarmed.

#### `VoiceCarrier.unbind()`

```ts
unbind()
```

Calls `stopCapture()` (fire-and-forget), closes every peer decoder, cancels
every reorder, ack and heartbeat timer, clears the stats maps, the send window
and the codec cache, and drops the `AudioContext` reference **without closing
it** (disposal is the host's). After it, no timer sends anything and nothing
reaches the host. Safe to call unbound.

#### `VoiceCarrier.isBound`

```ts
get isBound(): boolean
```

#### `VoiceCarrier.startCapture()`

```ts
async startCapture(): Promise<boolean>
```

Acquires the mic, configures an encoder, starts the worklet pump, and stamps a
new capture-session epoch (`nextVoiceEpoch`) before acquisition, so a failed
attempt burns an epoch harmlessly rather than reusing one.

Returns `true` if already capturing. Resolves `false` — never rejects — when
unbound, when `AudioWorkletNode` does not exist, when no codec resolves, when
`acquireMic` resolves `null` **or rejects**, when `host.audioContext()` is null,
or when the capture graph fails to build (including a non-48 kHz context);
everything already acquired is released on that path. Each failure logs through
`console.error`, not `host.log`.

#### `VoiceCarrier.stopCapture()`

```ts
async stopCapture(): Promise<void>
```

Stops the pump, closes the encoder, releases the mic handle, resets `seq` to 0
and discards the batch buffer (buffered frames are dropped, not flushed — they
would be stale). Idempotent. The next `startCapture()` is a new
session with a new epoch, which the receiver admits immediately
([Guide, Carrier switching](GUIDE.md#carrier-switching)).

#### `VoiceCarrier.receiveFrame(peer, chunk)`

```ts
receiveFrame(peer: PeerId, chunk: string)
```

Call on every arriving `'voice'` payload. It opens the peer's decoder on
first sight in the same tick, and decodes a frame in that tick unless the frame
is ahead of a gap. Such a frame is held for up to `VOICE_REORDER_HOLD_MS`, and
decoded when the gap fills or the hold ends. Accepts both wire
shapes regardless of what the host advertises (`unpackVoicePayload`). Per
payload, admission is `decideVoiceAdmission`; an adopted session logs one
`VoiceSessionAdopt` line through `host.log`.

Drops silently on unparseable JSON, on a non-frame JSON value (no numeric
`seq`), and when no decoder can be opened — no codec (one `console.error` per
peer) or no `AudioContext`. Stamps `peerLastRecvMs` and the rx stats only for
payloads that reach the decode path.

#### `VoiceCarrier.getPlayoutSenderTimeMs(peer)`

```ts
getPlayoutSenderTimeMs(peer: PeerId): number | null
```

Sender wall-clock ms of the audio currently audible from `peer`, projected from
the latest playout anchor along the audio clock (`estimatePlayoutSenderTimeMs`).
`null` when the peer is unknown, has never sent `wts`, the anchor is older than
3 s, or there is no `AudioContext`. Feed it against a clip's `captureT0Ms` to
get A/V skew, then report it with `FilmstripCarrier.setAvSkew`.

#### `VoiceCarrier.playSquelch(direction)`

```ts
playSquelch(direction: 'up' | 'down')
```

Synthesizes a short band-limited noise burst on the host's `AudioContext` — a
join/leave chirp with no asset. No-op when no `AudioContext` is reachable.
Nothing in the library calls it; it is there for the host's roster events.

#### `VoiceCarrier.voiceRxStats`

```ts
voiceRxStats = new Map<PeerId, VoiceRxStats>()
```

Per-peer receive quality over a rolling ~1 s window. Plain maps, not reactive
stores — read them on your own render cycle. Cleared by `unbind`.

#### `VoiceCarrier.peerAudioLevels`

```ts
peerAudioLevels = new Map<PeerId, number>()
```

Peak level (0.0–1.0) of each peer's most recently decoded block, for a meter.

#### `VoiceCarrier.receiveAck(peer, payload)`

```ts
receiveAck(peer: PeerId, payload: string): void
```

Call on every arriving `'voice-ack'` payload. The ack names the highest seq
`peer` played in one of our capture sessions and, from 0.2.0 receivers, how late
our audio arrives (`late`) and how long since any arrived (`idle`). An ack for
another session, an unparseable one, or one for a peer we have sent nothing to
is ignored. An ack whose seq is below one already acknowledged moves nothing and
ends no hold (a declared divergence from Presence `dfb7458`). See
[`recordVoiceAck`](#recordvoiceack).

#### `VoiceCarrier.getReceiveQuality(peer)`

```ts
getReceiveQuality(peer: PeerId): { lateMs: number; bufMs: number; gaps: number } | null
```

For display: how late `peer`'s newest audio arrived, the playout buffer depth in
ms, and the audible gaps in their voice over the last minute. `null` when no
voice has arrived from them.

#### `VoiceCarrier.getReceiveCounters(peer)`

```ts
getReceiveCounters(peer: PeerId): (VoiceRxCounters & { ep: number | null }) | null
```

For a stats log: what arrived from `peer` in its current capture session `ep`,
cumulative. See [`VoiceRxCounters`](#voicerxcounters). `null` when nothing
arrived.

#### `VoiceCarrier.takeReceivePeaks(peer)`

```ts
takeReceivePeaks(peer: PeerId): {
  lateMaxMs: number;
  bufMaxMs: number;
  holdMaxMs: number;
  late: { p50: number; p90: number; p99: number } | null;
  pktMs: string | null;
  decoded: string | null;
} | null
```

The worst lateness, buffer depth and reorder wait since the last call, and the
lateness percentiles. `pktMs` names the distinct packet lengths that arrived
(`opusPacketDurationMs`, for example `'20'`), and `decoded` the distinct
decoded blocks as `frames@rate x channels` (for example `'960@48000x1'`, with
`-` where the backend gives no `DecodedShape`). Each holds at most four values,
then `+n`, and is `null` for an empty window. Resets them. Meant for one
reader.

#### `VoiceCarrier.getSendCounters(peer)`

```ts
getSendCounters(peer: PeerId): { ep: number; framesSent: number; framesHeld: number } | null
```

Frames sent to `peer` and frames the send window withheld from them, this
capture session. A receiver's `framesPrimary` against `framesSent` is what was
lost in transit. `null` if nothing was sent to them.

#### `VoiceCarrier.takeSendPeakQueueMs(peer)`

```ts
takeSendPeakQueueMs(peer: PeerId): number | null
```

The worst queue to `peer` since the last call (as `getSendQuality().queueMs`).
Resets it. Meant for one reader.

#### `VoiceCarrier.getFramesPaused()`

```ts
getFramesPaused(): number
```

Frames the cadence pause discarded this capture session, for every target at
once.

#### `VoiceCarrier.getSendQuality(peer)`

```ts
getSendQuality(peer: PeerId): { queueMs: number | null; held: number } | null
```

`queueMs` is how long the oldest unacknowledged packet to `peer` has waited past
the base round trip: 0 with nothing outstanding, `null` before their first ack.
`held` is packets withheld from them in the last minute. `null` if no voice was
sent to them this session.

#### `VoiceCarrier.getSendStats()`

```ts
getSendStats(): { kbps: number; dropped: number; holding: number }
```

The last full one-second send window: kbps sent, packets dropped, and targets
being held.

#### `VoiceCarrier.takeSendSpread()`

```ts
takeSendSpread(): {
  gap: { p50: number; p90: number; p99: number } | null;
  await: { p50: number; p90: number; p99: number } | null;
  pktMs: string | null;
} | null
```

The spread of the gaps between our voice sends, and of how long `host.send` took
to resolve each, since the last call. `pktMs` names the distinct lengths of
the packets our encoder made, as in `takeReceivePeaks`. Resets it. `null` when nothing was sent.
Meant for one reader.

#### `VoiceCarrier.peerLastSentMs`

```ts
peerLastSentMs = new Map<PeerId, number>()
```

Host-clock ms of the last voice frame sent **to** this peer, stamped per target
at actual send time (batching defers it by at most one batch).

#### `VoiceCarrier.peerLastRecvMs`

```ts
peerLastRecvMs = new Map<PeerId, number>()
```

Host-clock ms of the last voice frame received **from** this peer. Same
timebase as `peerLastSentMs`, so a consumer never compares two clocks.

---

### `FilmstripCarrier`

```ts
class FilmstripCarrier {
  constructor(profile?: FilmstripProfile)
  readonly profile: FilmstripProfile
}
```

Low-fps JPEG video: camera track → `<video>` → `createImageBitmap` → worker →
`OffscreenCanvas.convertToBlob` → `host.send('filmstrip', …)` → decode to an
object URL → subscribers. `profile` (default
[`CAMERA_FILMSTRIP_PROFILE`](#camera_filmstrip_profile)) sets the frame
geometry, the ladders, the start level, the JPEG quality, the track's
`contentHint` and the targets' start rate; a carrier for screen share is
built with [`SCREEN_FILMSTRIP_PROFILE`](#screen_filmstrip_profile).

**Send gate, per clip**: no host → drop; `host.targets()` empty → drop;
`host.cadence() !== 'full'` → drop; a send already in flight → drop
(`FILMSTRIP_MAX_SENDS_IN_FLIGHT`); a target whose acknowledgement window is full
→ hold back. Filmstrip is the heaviest signals payload, so `'voice-only'` drops
it and keeps voice. A held-back clip uses no sequence number.

Each receiver reports once per window on kind `'filmstrip-feedback'`; the host
routes those to [`receiveFeedback`](#filmstripcarrierreceivefeedbackpeer-payload).
The send rate follows them (Auto, the default).

#### `FilmstripCarrier.bind(host)`

```ts
bind(host: FilmstripHost)
```

As `VoiceCarrier.bind`: binding a bound carrier unbinds it first. The receive
side is live from here. Clip numbers (`seq`) restart at 0 here, not at each
`stopCapture`.

#### `FilmstripCarrier.unbind()`

```ts
unbind()
```

Calls `stopCapture()` (fire-and-forget), cancels every per-peer inactivity and
report timer, revokes the retained object URLs, and clears the subscriber,
stats, stamp and acknowledgement maps. Subscriptions do not survive it. After
it, no timer sends anything and nothing reaches the host.

#### `FilmstripCarrier.isBound`

```ts
get isBound(): boolean
```

#### `FilmstripCarrier.startCapture()`

```ts
async startCapture(): Promise<boolean>
```

Acquires the camera, hints `contentHint = 'motion'`, spawns the worker
(`host.createWorker?.()` or the default `new URL(…, import.meta.url)` worker)
and starts the sampler. The rate is reset for the new capture: Auto restarts at
6 fps and 192 px, Fixed uses its pinned fps and size. Acknowledgement ledgers
and receiver feedback from an earlier capture are cleared.

Returns `true` if already capturing. Resolves `false` — never rejects — when
unbound, when `acquireVideo` resolves `null` **or rejects**, when the worker
cannot be spawned, or when the sampler cannot start (no `document`, no
`createImageBitmap`, `video.play()` refused, or no first frame within
`FILMSTRIP_PLAY_TIMEOUT_MS`); the camera handle is released on every one of
those paths.

The wait for the first frame can last seconds. A second `startCapture()` during
it resolves with the first call's result. A `stopCapture()` during it makes the
waiting call resolve `false`, and that call then releases nothing a later
`startCapture()` acquired (pinned in
`src/__tests__/filmstrip-carrier-lifecycle.test.ts`).

#### `FilmstripCarrier.stopCapture()`

```ts
async stopCapture(): Promise<void>
```

Sends one explicit **stop** payload to the peers it has recently sent to — but
only while bound and only at `'full'` cadence; below that, receivers fall back
to their inactivity TTL. Then stops the sampler, terminates the worker,
releases the camera, clears the in-flight sends and the acknowledgement
ledgers. Idempotent. `seq` is **not** reset (it resets at `bind`), so a report
for the previous capture cannot acknowledge a new capture's clips.

#### `FilmstripCarrier.receiveFrame(peer, chunk)`

```ts
receiveFrame(peer: PeerId, chunk: string): void
```

Call on every arriving `'filmstrip'` payload. Does nothing while the carrier is
unbound. Decodes a clip into an object URL and hands a `FilmstripFrame` to that
peer's subscribers; a `kind: 'stop'` payload (and the receive-inactivity TTL)
delivers `null` instead. Each clip also feeds the report this receiver sends
back to the sender.

A clip that arrives after a newer one, or numbered at or below a stop within
`FILMSTRIP_STOP_REORDER_MS` of it, is not shown. The first kind is counted as
late (`getLateClips`) and still reaches the report. A clip that
waited far longer than the fastest recent clip (`FILMSTRIP_STALE_DISPLAY_MS`)
is reported but not shown. Swapped-out
URLs are revoked on a delay, so a subscriber that has not yet painted the new
one is not left pointing at a dead URL.

Drops silently on unparseable JSON. Drops a clip whose geometry could not come
from an honest sender — `n` not an integer in `1..MAX_CLIP_FRAMES`, or `p` not
finite and positive — **before any per-peer state is touched**, warning once per
peer per bind. This is the one declared divergence from Presence's receive path
and the check that keeps a remote sender from wedging `FilmstripPlayback`.
The same check drops, with the same once-per-peer warning, a clip whose `w` or
`h` fails `validEdges` and a part that fails `validChunkFields`. A valid part of
a chunked clip waits in the peer's assembly (`assembleChunks`); each part's
bytes reach the report as it arrives, but the report acknowledges the clip's
seq only once its last part arrived, when the complete clip is handled as a
whole clip. A whole clip with no part fields (the 0.3.0 wire) is handled as
before.

#### `FilmstripCarrier.receiveFeedback(peer, payload)`

```ts
receiveFeedback(peer: PeerId, payload: string): void
```

Call on every arriving `'filmstrip-feedback'` payload. The report says how fast
`peer` received our clips, how much their delay rose, and the highest clip seq
they got. Reports from a peer that is not a current target, unparseable
reports, and a report older than one already applied are ignored. The newer ones
feed the rate policy and the acknowledgement window.

#### `FilmstripCarrier.setRateMode(mode)`

```ts
setRateMode(m: FilmstripRateMode): void
```

`{ mode: 'auto', maxFps, maxSide }` (the default is the profile's `maxFps` and
`maxSide`, 15 fps and 384 px for the camera) lets the rate policy choose fps and
size from the profile's ladders, starting each capture at the profile's start
level (6 fps and 192 px for the camera). A maximum below the lowest step
falls back to the lowest step. `{ mode: 'fixed', fps, side }` pins both. Both
keep the in-flight cap. A lowered maximum applies at once. See
[`FilmstripRateMode`](#filmstripratemode).

#### `FilmstripCarrier.getRateMode()`

```ts
getRateMode(): FilmstripRateMode
```

#### `FilmstripCarrier.setLevelCeiling(level)`

```ts
setLevelCeiling(level: FilmstripLevel | null): void
```

Caps the sent level at `level` (see [`FilmstripLevel`](#filmstriplevel)), whatever
the rate mode: the effective maximums are the smaller of the mode's (Auto's
maximums, or Fixed's level) and the ceiling's. A lower ceiling applies at once.
`null` removes it: a Fixed level is restored at once, and Auto steps up again
by its policy. `getRateMode()` still reads the mode the user set, and a
`setRateMode` during a ceiling stays under it. `unbind()` clears the ceiling. A
host running two carriers on one upload uses it to hold one of them low.

#### `FilmstripCarrier.getLevelCeiling()`

```ts
getLevelCeiling(): FilmstripLevel | null
```

#### `FilmstripCarrier.getSendingRate()`

```ts
getSendingRate(): { fps: number; side: number }
```

The fps and size the sampler and worker are set to now.

#### `FilmstripCarrier.getSendKbps()`

```ts
getSendKbps(): number | null
```

What our clips cost per second on the wire, from the last stats window. `null`
when not capturing.

#### `FilmstripCarrier.getSendLogState()`

```ts
getSendLogState(): {
  mode: 'auto' | 'fixed'; fps: number; side: number;
  capacityBps: number | null; perSendMs: number | null;
  encodedClipsPerSec: number | null; maxGapMs: number | null;
  clipsSent: number; dropped: number; heldBack: number; paced: number;
  skipped: number;
} | null
```

For a stats log: the rate policy's state and what it did since the capture
started. `null` while the camera is not sending. `skipped` counts samples a
chunked profile did not send because its previous clip's parts were still
going out; they are not drops and do not read as congestion.

#### `FilmstripCarrier.getAckState(peer)`

```ts
getAckState(peer: PeerId): {
  unackedBytes: number; windowBytes: number; acking: boolean;
  allowedBps: number; ceilingBps: number | null; phase: TargetLinkPhase;
} | null
```

What we have queued to `peer` against their acknowledgement window, and the
link policy's state for them: the allowed rate, the rate they are known to take
(`ceilingBps`, `null` until a slow first clip or a congested report sets it) and
the phase (`search` or `track`). `acking` is false until
they send a report that carries `seq`. `null` if we sent them no clip.

#### `FilmstripCarrier.shownFrameAgeMs(peer)`

```ts
shownFrameAgeMs(peer: PeerId): number | null
```

How long the frame on screen for `peer` has been there, in ms on the host
clock. Null with no frame. With `FilmstripHost.videoExpected` returning true
the last frame stays up after clips stop, and this age is how a host tells a
held frame from a fresh one. Paint, not liveness.

#### `FilmstripCarrier.getLateClips(peer)`

```ts
getLateClips(peer: PeerId): number | null
```

Clips from `peer` that arrived after a newer one and were not shown,
cumulative. `null` if we have none from them.

#### `FilmstripCarrier.subscribe(peer, callback)`

```ts
subscribe(
  peer: PeerId,
  callback: (frame: FilmstripFrame | null) => void,
): () => void
```

Subscribe to one peer's frames. The callback fires immediately with that peer's
latest frame if there is one, then on every receive. Returns the unsubscribe
function. A callback that throws is caught and logged at all three call sites
— the replay on subscribe, the per-receive broadcast, and the clear that
delivers `null` — so one bad subscriber cannot starve the others or the
receive path.

#### `FilmstripCarrier.getLatest(peer)`

```ts
getLatest(peer: PeerId): FilmstripFrame | null
```

Most recent frame for a first paint outside the subscription.

#### `FilmstripCarrier.setBufferDepth(peer, depth)`

```ts
setBufferDepth(peer: PeerId, depth: number): void
```

Publish a display's queue depth into that peer's stats. Wire it to
`FilmstripPlaybackSinks.depth`.

#### `FilmstripCarrier.setAvSkew(peer, skewMs)`

```ts
setAvSkew(peer: PeerId, skewMs: number | null): void
```

Publish measured audio/video skew (ms, sender timebase, positive = video lags)
into that peer's stats. Rounded on write.

#### `FilmstripCarrier.signalsVideoStats`

```ts
signalsVideoStats = new Map<PeerId, VideoSignalsStats>()
```

Per-peer receive stats on a rolling ~1 s window, plus whatever the display
publishes through `setBufferDepth` / `setAvSkew`.

#### `FilmstripCarrier.peerLastSentMs`

```ts
peerLastSentMs = new Map<PeerId, number>()
```

Host-clock ms of the last clip sent **to** this peer. Also the set
`stopCapture()` addresses its courtesy stop payload to; cleared there.

#### `FilmstripCarrier.peerLastRecvMs`

```ts
peerLastRecvMs = new Map<PeerId, number>()
```

Host-clock ms of the last clip received **from** this peer.

---

## Playback

### `FilmstripPlayback`

```ts
class FilmstripPlayback {
  constructor(sinks: FilmstripPlaybackSinks)
}
```

Receiver-side display pacing for **one** peer's stream, framework-free: a queue
plus a single `setTimeout` chain that pops one frame per period and paints it,
so display cadence is constant even when clip arrivals jitter. Painting is
yours. Usage: [Guide, Receiving video](GUIDE.md#receiving-video).

Playback starts once `BUFFER_CLIPS` clips' worth of frames are queued; an
underrun freezes on the last painted frame and resumes on the next push without
re-buffering; depth above `MAX_BUFFER_CLIPS` clips drops **oldest** frames; a
backlog above ~1.5 clips plays 25% fast (`framePaceMs`) until it drains.

#### `FilmstripPlayback.push(frame)`

```ts
push(frame: FilmstripFrame): void
```

Enqueues `frame.frameCount` entries and starts or resumes the chain. **Trusts
`frameCount` and `periodMs`** — the validation site is
`FilmstripCarrier.receiveFrame`. A host that builds `FilmstripFrame`s from some
other source owns that check itself.

#### `FilmstripPlayback.clear()`

```ts
clear(): void
```

Cancels the pending tick, empties the queue, reports depth 0 and returns to the
pre-first-frame state. Call it on a `null` frame from `subscribe`.

#### `FilmstripPlayback.depth`

```ts
get depth(): number
```

Queued frames (not clips).

### `DecodedImage`

`ImageBitmap | HTMLImageElement`: the strip decoded on arrival by the
`decode` sink. The package never closes a returned `ImageBitmap`. It drops its
references on `clear()`, on queue trimming, after a frame is drawn and for a
decode that finishes after `clear()`, and leaves them to garbage collection. A
host that needs prompt release returns an `HTMLImageElement` or manages its
bitmaps itself.

### `QueuedFrame`

```ts
interface QueuedFrame {
  url: string;
  image?: DecodedImage;
  height: number;
  index: number;
  count: number;
  periodMs: number;
  width: number;
  captureTimeMs: number;
}
```

One frame handed to `paint`. `url` is the whole clip's filmstrip image and
`index`/`count` say which cell of it to show; `width` is the per-frame edge
length, for scaling. `captureTimeMs` is on the **sender's** wall clock
(`clip t0 + index × period`) — the same clock voice frames stamp as `wts`, so
skew needs no cross-machine clock sync.

### `FilmstripPlaybackSinks`

```ts
interface FilmstripPlaybackSinks {
  paint(frame: QueuedFrame): void;
  depth(frames: number): void;
  decode?(url: string): Promise<DecodedImage>;
  timers?: {
    setTimeout(fn: () => void, ms: number): number;
    clearTimeout(id: number): void;
  };
}
```

`paint` is called once per frame at playback cadence; `depth` on every queue
change (wire it to `FilmstripCarrier.setBufferDepth`). With `decode`, each
clip is decoded on arrival and every queued frame holds that image
(`frame.image`) until drawn, so a host draws it onto a canvas that keeps the
previous picture; a clip whose decode rejects is skipped, and a `clear()`
during a decode drops that clip. `timers` defaults to
`globalThis` and exists so a test can drive the chain deterministically.

### `BUFFER_CLIPS`

```ts
const BUFFER_CLIPS = 1
```

Clips buffered before the first frame is painted. 1 = start on the first clip:
every buffered clip is permanent added latency and directly widens A/V skew.

### `MAX_BUFFER_CLIPS`

```ts
const MAX_BUFFER_CLIPS = 4
```

Hard queue cap in clips. Above it, oldest frames are dropped so a relay burst
cannot become permanent latency.

---

## Capture internals

Exported because the carriers' pumps are useful to test and to reuse, not
because a host normally touches them — `VoiceCarrier` / `FilmstripCarrier` own
one each.

### `VoiceCapture`

```ts
class VoiceCapture {
  async start(
    ctx: AudioContext,
    track: MediaStreamTrack,
    onFrame: (pcm: Float32Array, timestampUs: number) => void,
    moduleUrl: string
  ): Promise<boolean>
  replaceTrack(ctx: AudioContext, track: MediaStreamTrack): void
  stop(): void
}
```

Mic track → `MediaStreamAudioSourceNode` → the `AudioWorkletProcessor` in
`voice-capture-worklet.ts` → 960-sample Float32 blocks, with a zero-gain sink
so engines that only pull connected graphs (WebKit) keep processing.

`start` resolves `false` — never rejects — when `ctx.sampleRate` is not
`VOICE_SAMPLE_RATE`, when `addModule` fails, or when the graph cannot be built;
the caller's failure arm is what releases the device. `addModule` runs once per
context. `replaceTrack` rebinds only the source node, so the frame counter and
therefore encoder timestamps stay continuous across a device change.

### `voiceCaptureWorkletUrl`

```ts
function voiceCaptureWorkletUrl(): string
```

The URL of the worklet module `VoiceCapture.start` takes as `moduleUrl`: the
`voice-capture-worklet.js` file beside the package's own modules. `VoiceCarrier`
loads this URL unless `VoiceHost.workletModuleUrl` overrides it. A host that
runs a `VoiceCapture` of its own, to read a microphone track as PCM blocks for
another purpose, passes it to `start`.

### `FilmstripSampler`

```ts
class FilmstripSampler {
  async start(
    track: MediaStreamTrack,
    periodMs: number,
    onSample: (bitmap: ImageBitmap, t0: number) => void,
    timers: SamplerTimers = globalThis
  ): Promise<boolean>
  setPeriod(ms: number, timers: SamplerTimers = globalThis): void
  replaceTrack(track: MediaStreamTrack): void
  stop(timers: SamplerTimers = globalThis): void
}
```

Camera track → a detached `<video>` → `createImageBitmap` on an interval. A
tick that lands while a capture is in flight is skipped, never queued, so a
slow camera cannot build a backlog. `t0` is deliberately wall clock — it is the
cross-carrier sender timebase.

`start` resolves `false` — never rejects — without a `document` or
`createImageBitmap`, when `video.play()` is refused, when the element has
not started playing after `FILMSTRIP_PLAY_TIMEOUT_MS`, or when `stop()` or
another `start` is called during that wait. The wait runs on `timers` (the
platform timers by default), not on a host clock. `replaceTrack` re-points
the same element, so the interval and period continue uninterrupted. The
`timers` parameter is injectable for tests; its type `SamplerTimers` lives in
`src/filmstrip-sampler.ts` and is not re-exported from the barrel.

### `FILMSTRIP_PLAY_TIMEOUT_MS`

```ts
const FILMSTRIP_PLAY_TIMEOUT_MS = 5000
```

How long `FilmstripSampler.start` waits for its `<video>` to start playing. A
camera that opens and never delivers a frame leaves `play()` pending for ever,
so past this bound `start` releases the element and resolves `false`, and
`FilmstripCarrier.startCapture` releases the camera and resolves `false`. It
serves capture start only and is not a liveness predicate.

### `VOICE_SAMPLE_RATE`

```ts
const VOICE_SAMPLE_RATE = 48000
```

The one sample rate this carrier speaks. The `AudioContext`, the worklet block
and both Opus backends are all configured for it; anything else fails capture.

### `VOICE_FRAME_SAMPLES`

```ts
const VOICE_FRAME_SAMPLES = 960
```

Samples per Opus frame — 20 ms at `VOICE_SAMPLE_RATE`.

---

## Host interfaces

The seam. The library owns encode/decode, pacing and admission; the host owns
the channel, the devices, the clock and the log sink. `src/types.ts` is the
authority; see [Guide, The host record](GUIDE.md#the-host-record).

### `MediaHost`

```ts
interface MediaHost {
  targets(): ReadonlySet<PeerId>;
  cadence(): SignalsMediaCadence['mode'];
  send(kind: MediaKind, payload: string, targets: ReadonlySet<PeerId>): Promise<void>;
  clock: MediaClock;
  log(line: string): void;
  heardFromAgoMs?(peer: PeerId): number | null;
  sendTimings?(): SendTimings;
}
```

- `targets()` is read at **every** encode — moving a peer between carriers is a
  set change, not a library call. Empty = the frame is dropped.
- `cadence()` is read at every encode too. A host without an RTT measure
  returns `'full'`.
- `send` is broadcast: one payload for the whole target set. A rejection is
  swallowed by the carriers (`.catch(() => {})`); retry policy is the host's.
- `heardFromAgoMs` (optional) is the time since anything at all arrived from
  the peer, or `null` if nothing has. It paces sending only; it is not
  presence. Absent means unknown, and the voice send window then reads the age
  of the oldest unacknowledged packet as the silence: the `acks-delayed` arm
  cannot be reached past 1 s, any ack delay over 5 s cuts voice to probes even
  when the forward path is fine, and a target that leaves and returns keeps its
  stale send ledger and comes back probe-only until an ack lands.
- `sendTimings` (optional) returns one [`SendTimings`](#sendtimings) shared by
  both carriers, so the filmstrip rate policy sees voice sends too. Absent
  means each carrier keeps its own.
- `log` receives the library's few narrative lines (session adoption, throttled
  rx and playout-reset lines). Failure paths use `console.error` instead — see
  [Guide, Stats and forensics](GUIDE.md#stats-and-forensics).

### `VoiceHost`

```ts
interface VoiceHost extends MediaHost {
  acquireMic(onTrackChanged: (track: MediaStreamTrack) => void): Promise<TrackHandle | null>;
  audioContext(): AudioContext | null;
  batchEligible(): boolean;
  workletModuleUrl?(): string;
  codec?(): OpusCodec;
}
```

`acquireMic` may resolve `null` or reject — both read as "no mic", and
`startCapture()` resolves `false`. Call `onTrackChanged` when the shared device
is replaced; the carrier rebinds without restarting the session.
`audioContext()` must be a resumed 48 kHz context, shared with playout.
`batchEligible()` must be true only when **every current target** parses a
batch ([Guide, Batching and the capability gate](GUIDE.md#batching-and-the-capability-gate)).
`codec()` is asked on first use and the answer cached until `unbind()` —
`bind()` does not clear it, so a second `bind()` without an intervening
`unbind()` keeps the first host's codec. One that throws reads as "no codec".

### `FilmstripHost`

```ts
interface FilmstripHost extends MediaHost {
  acquireVideo(onTrackChanged: (track: MediaStreamTrack) => void): Promise<TrackHandle | null>;
  createWorker?(): Worker;
  videoExpected?(peer: PeerId): boolean;
}
```

`videoExpected` answers whether video is still expected from a peer. True
keeps the last frame on screen when clips stop for 5 s. A host without it, or
one whose callback throws, gets the clear. A stop payload always clears. Paint,
not liveness.

Same acquisition contract as `acquireMic`. `createWorker` overrides the default
`new URL('./filmstrip-worker.js', import.meta.url)` resolution — pass
`createInlineFilmstripWorker` where a bundler neither emits nor inlines the
asset.

### `TrackHandle`

```ts
interface TrackHandle {
  track: MediaStreamTrack;
  release(): void;
}
```

A lease, not ownership: the carrier calls `release()` on `stopCapture` and
reads `enabled` and `readyState` of the track the capture graph pulls from
(this one, or the one last passed to `onTrackChanged`) as the mute gate, but
never stops the track itself. A
host sharing one device between consumers refcounts behind `release`.

### `MediaClock`

```ts
interface MediaClock {
  now(): number;
  setTimeout?(fn: () => void, ms: number): number;
  clearTimeout?(id: number | undefined): void;
}
```

`setTimeout` and `clearTimeout` are optional. A clock that supplies both owns
every carrier timer (reorder hold, ack heartbeat, idle report window, send
stall). A clock with only `now()` (a 0.1.0 host) gets the platform timers; see
[`timersOf`](#timersof). The timers are called detached, so plain functions
such as `window.setTimeout` and `window.clearTimeout` are accepted. A method that needs `this` must be bound by the host.

Adopted at `bind`. Every host-visible stamp (`peerLastSentMs`,
`peerLastRecvMs`, admission's quiet window) rides it. Wire-timestamp
arithmetic — jitter, transit, `wts`, `t0`, the epoch — stays on wall clock,
because those compare against another machine's payload.

### `PeerId`

```ts
type PeerId = string
```

Whatever string identifies a peer on your channel. The library treats it as
opaque and only slices it for log lines; Presence uses a base64 agent pubkey.

### `MediaKind`

```ts
type MediaKind = 'voice' | 'voice-ack' | 'filmstrip' | 'filmstrip-feedback'
```

Which carrier a payload belongs to, passed to `MediaHost.send`. Map it onto
your channel's own type field — Presence sends it as the zome's `msg_type`.
`voice-ack` and `filmstrip-feedback` travel from a receiver back to the sender
of the media; the host hands them to the sender's carrier.

### `timersOf`

```ts
function timersOf(clock: MediaClock): Required<MediaClock>
```

Returns the clock itself when it has both `setTimeout` and `clearTimeout`;
otherwise returns `now()` from the clock with the platform `setTimeout` and
`clearTimeout`. The carriers call it once at `bind`.

### `VoiceRxStats`

```ts
interface VoiceRxStats {
  jitterMs: number | null;
  lossPercent: number | null;
}
```

Voice receive quality over the rolling window, per peer.

### `VideoSignalsStats`

```ts
interface VideoSignalsStats {
  jitterMs: number | null;
  kbps: number | null;
  fpsActual: number | null;
  bufferDepth: number | null;
  transitMs: number | null;
  avSkewMs: number | null;
}
```

Filmstrip receive quality per peer. `bufferDepth` and `avSkewMs` are written by
the display through `setBufferDepth` / `setAvSkew`, not by the receive path.
`transitMs` is the one cross-clock figure by construction (receiver wall clock
minus the sender's `ts`), so it carries any clock offset between the machines.

### `FilmstripFrame`

```ts
interface FilmstripFrame {
  url: string;
  width: number;
  height: number;
  frameCount: number;
  periodMs: number;
  captureT0Ms: number;
}
```

One decoded clip: an object URL for the stacked JPEG filmstrip, the per-frame
geometry, and the sender-clock capture time of frame 0 (derived from `ts` on
legacy clips without `t0`). Delivered by `subscribe` / `getLatest`, consumed by
`FilmstripPlayback.push`.

---

## Codec seam

Wire bytes are raw Opus packets either way, and the two backends interoperate.
See [Guide, Opus backends](GUIDE.md#opus-backends).

### `OpusCodec`

```ts
interface OpusCodec {
  name: 'webcodecs' | 'wasm' | string;
  createEncoder(
    onPacket: (p: OpusPacket) => void,
    onError: (e: unknown) => void
  ): OpusEncoder;
  createDecoder(
    onPcm: (pcm: Float32Array, timestampUs: number, decoded?: DecodedShape) => void,
    onError: (e: unknown) => void
  ): OpusDecoder;
}
```

Both factories are **synchronous** and may throw — the receive path opens a
decoder and decodes in the same tick. Anything genuinely asynchronous belongs
in acquiring the backend (`wasmOpus()`), not in creating an encoder from one. A
throw is contained: `startCapture()` returns `false`, `receiveFrame` drops the
frame. Backends are configured 48 kHz mono, 20 ms frames, ~24 kbps.

### `OpusEncoder`

```ts
interface OpusEncoder {
  encode(pcm: Float32Array, timestampUs: number): void;
  flush(): Promise<void>;
  close(): void;
}
```

`encode` takes one `VOICE_FRAME_SAMPLES` block; packets come back through the
factory's `onPacket`, errors through `onError`. `close` is called on
`stopCapture` and must tolerate being called twice.

### `OpusDecoder`

```ts
interface OpusDecoder {
  decode(packet: OpusPacket): void;
  close(): void;
}
```

One decoder per peer, closed on `unbind`. PCM comes back through the factory's
`onPcm`.

### `DecodedShape`

```ts
interface DecodedShape {
  sampleRate: number;
  numberOfChannels: number;
}
```

What the decoder produced for one block, where the backend can tell. The
WebCodecs backend passes the `AudioData`'s own fields as `onPcm`'s third
argument. The carrier plays every block as mono at 48 kHz whatever this says,
and reports it through `takeReceivePeaks().decoded`. Log only.

### `opusPacketDurationMs`

```ts
function opusPacketDurationMs(packet: Uint8Array): number | null
```

The audio length in ms of one Opus packet, read from its TOC byte (RFC 6716,
section 3.1), or `null` for an empty or truncated packet. A 20 ms voice packet
reads 20. The carrier uses it for `takeReceivePeaks().pktMs` and
`takeSendSpread().pktMs`.

### `OpusPacket`

```ts
interface OpusPacket {
  type: 'key' | 'delta';
  timestampUs: number;
  data: Uint8Array;
}
```

The unit crossing the seam. `data` is base64-encoded onto the wire as a frame's
`data`, and `timestampUs` becomes its `ts`. The WASM backend always reports
`'key'` (Opus has no delta frames; the field exists for wire compatibility).

### `webCodecsOpus`

```ts
function webCodecsOpus(): OpusCodec | null
```

The default backend, `name: 'webcodecs'`. Returns `null` when this engine has
no WebCodecs **audio** — the video codecs alone are not enough, which is
exactly what Safari 16.4–18.x ship. Called by the carrier when the host
provides no `codec()`; the carrier never falls back to the WASM backend on its
own.

### `wasmOpus`

```ts
function wasmOpus(): Promise<OpusCodec>
```

Imported from `@lightningrodlabs/signals-media/opus-wasm` — never from the
barrel, so a host that does not need it never loads `libopus-wasm` (an optional
dependency you must install yourself). Instantiates the WASM module and
resolves to a codec, `name: 'wasm'`; resolve it once and hand it to
`host.codec`.

Because `libopus-wasm` creates handles asynchronously, its
`createEncoder`/`createDecoder` return **queueing facades**: synchronous objects
that buffer input in a bounded FIFO until the handle resolves, then drain in
order. A rejection reports once through `onError` and the facade goes inert;
closing before the handle is ready closes it on resolve.

### `WASM_PENDING_MAX`

```ts
const WASM_PENDING_MAX = 50
```

Facade queue depth — 1 s of 20 ms audio. Overflow drops the **oldest** item and
warns once per facade. Also from the `./opus-wasm` subpath.

---

## Decisions

Pure functions: snapshot in, tagged union out, table-testable, no mocks. A host
may call them directly; the carriers already do where they apply.

### `decidePlayout`

```ts
function decidePlayout(
  head: number,
  now: number,
  frameDurationSec: number,
  jitterSec: number,
  driftSec: number,
): PlayoutDecision
```

Where — or whether — to schedule one decoded frame, all times on the
`AudioContext` clock in seconds. Head behind real time re-anchors forward to
`now + jitter` (`first` on the very first frame, otherwise `behind`); head
further ahead than `jitter + drift` **drops** the frame to shed depth, because
re-anchoring backward would overlap audio already scheduled; otherwise it
schedules at the head (`steady`). The drop arm is the fix for voice playing on
top of itself after a burst.

### `decidePlayoutLegacy`

```ts
function decidePlayoutLegacy(
  head: number,
  now: number,
  frameDurationSec: number,
  jitterSec: number,
  driftSec: number,
): { at: number; nextPlaybackTime: number }
```

The pre-fix behavior — always plays, snapping the head backward on a deep
buffer. **Not used in production.** Exported so a test can demonstrate the
overlap `decidePlayout` prevents; a negative control, not an option.

### `PlayoutDecision`

```ts
interface PlayoutDecision {
  action: 'play' | 'drop';
  at: number;
  nextPlaybackTime: number;
  reason: PlayoutReason;
}
```

`at` is `NaN` when `action === 'drop'`. `nextPlaybackTime` is the caller's new
head either way.

### `PlayoutReason`

```ts
type PlayoutReason = 'first' | 'behind' | 'steady' | 'overcap-drop'
```

Which branch fired. `overcap-drop` accumulating is the signature of a bursty
channel, and is what the throttled `VoicePlayoutReset` log line reports.

### `decideVoiceAdmission`

```ts
function decideVoiceAdmission(s: VoiceAdmissionSnapshot): VoiceAdmission
```

The one decision for whether an incoming voice payload enters the decode path.
Same epoch → plain seq dedupe. Newer epoch (or none adopted yet) → adopt the
session and reset the seq high-water. Older epoch → drop while the adopted
session is live, but adopt anyway after `VOICE_SESSION_ADOPT_GAP_MS` of silence,
so a sender whose wall clock stepped backwards cannot deafen the receiver
forever. Frames with no `ep` keep the pre-epoch dedupe exactly, including its
restart deafness — a declared limitation.

### `VoiceAdmissionSnapshot`

```ts
interface VoiceAdmissionSnapshot {
  epoch: number | null;
  seq: number;
  lastEpoch: number | null;
  lastSeq: number;
  msSinceAccepted: number | null;
}
```

`epoch` is the frame's `ep` (null on legacy senders); `lastSeq` 0 means nothing
accepted yet; `msSinceAccepted` is on the host clock, null if nothing was ever
accepted.

### `VoiceAdmission`

```ts
type VoiceAdmission =
  | { action: 'accept'; reason: 'legacy' | 'in-session' }
  | { action: 'adopt-session'; reason: 'first-epoch' | 'newer-epoch' | 'quiet-stale-epoch' }
  | { action: 'drop'; reason: 'stale-seq' | 'stale-epoch' };
```

On `adopt-session` the caller resets the seq high-water **and** the per-session
playout mappings (anchor, wts index), then treats the frame as accepted.

### `nextVoiceEpoch`

```ts
function nextVoiceEpoch(nowMs: number, prevEpoch: number): number
```

The epoch for a new capture session: the sender's wall clock, forced strictly
past the previous one. Wall clock deliberately — the epoch is compared only
against the same sender's earlier values, so cross-restart uniqueness is the
whole job and cross-machine comparison never happens.

### `VOICE_SESSION_ADOPT_GAP_MS`

```ts
const VOICE_SESSION_ADOPT_GAP_MS = 2000
```

Quiet window before an older-epoch stream is adopted as a new session.
Declared **not** a liveness predicate: it serves voice admission only.

### `decideSignalsMediaCadence`

```ts
function decideSignalsMediaCadence(inputs: {
  carrierDown: boolean;
  bestRttEwmaMs: number | undefined;
  prevMode: SignalsMediaCadence['mode'];
  quietestMs?: number;
  prevReason?: SignalsMediaCadence['reason'];
}): SignalsMediaCadence
```

How much media to keep sending as the channel degrades. Hysteretic: escalates
(`full` → `voice-only` → `paused`) the instant a threshold is crossed, recovers
one level per evaluation and only below half the threshold that would re-trigger
it. `bestRttEwmaMs` is the **minimum** across current targets; `undefined` (no
sample) is `'full'`. `carrierDown` is a liveness fact the host supplies — this
function does not re-derive it. `quietestMs` is how long since anything was heard from the quietest-heard signals target; at or above `SIGNALS_SILENCE_VIDEO_MS` the result is `voice-only` / `peers-silent`. `prevReason` lets a `peers-silent` result count as `full` for the RTT hysteresis. A worked host-side RTT loop is in
[Guide, Carrier switching](GUIDE.md#carrier-switching).

### `SignalsMediaCadence`

```ts
type SignalsMediaCadence =
  | { mode: 'full'; reason: 'healthy' | 'no-sample' }
  | { mode: 'voice-only'; reason: 'rtt-degraded' | 'peers-silent' }
  | { mode: 'paused'; reason: 'carrier-down' | 'rtt-collapsed' };
```

`MediaHost.cadence()` returns the `mode` half. `'voice-only'` drops filmstrip
clips and keeps voice; `'paused'` drops both and discards the partial voice
batch rather than sending stale audio.

### `SIGNALS_RTT_DEGRADED_MS`

```ts
const SIGNALS_RTT_DEGRADED_MS = 2_000
```

Escalation threshold to `'voice-only'`. Declared **not** a liveness predicate —
it decides what to send, never whether a peer is present.

### `SIGNALS_RTT_COLLAPSED_MS`

```ts
const SIGNALS_RTT_COLLAPSED_MS = 5_000
```

Escalation threshold to `'paused'`. Same declaration.

### `VOICE_REORDER_HOLD_MS`

```ts
const VOICE_REORDER_HOLD_MS = 120
```

How long a frame waits for the frames before it. Serves voice playout
order only, on the store clock; NOT a liveness predicate. Two batch
periods (`VOICE_BATCH_FRAMES` x 20 ms = 60 ms): long enough for a batch
overtaken by its successor, short enough that the wait, which the
playout buffer absorbs as depth, stays well under
`PLAYBACK_RESET_DRIFT_MS`. The `arx` log record's `stale` count says
whether it is long enough: a primary that arrives after its gap was
declared is counted there.

### `OfferedFrame`

```ts
export type OfferedFrame
```

See the source docblock in `src/voice-reorder.ts`.

### `HeldFrame`

```ts
export type HeldFrame
```

See the source docblock in `src/voice-reorder.ts`.

### `PlayedFrame`

```ts
export type PlayedFrame
```

See the source docblock in `src/voice-reorder.ts`.

### `holdFrames`

```ts
export function holdFrames
```

Adds frames to the held set, sorted by seq. One entry per seq: a
primary replaces a redundant copy (and not the other way round), and
the entry keeps the earliest arrival time, which is what bounds the
wait.

### `ReorderDrain`

```ts
export type ReorderDrain
```

See the source docblock in `src/voice-reorder.ts`.

### `drainReorder`

```ts
export function drainReorder(input:
```

Plays every held frame that is next in order. At a gap: waits, unless
the oldest held frame has waited the full window, in which case the
gap is declared (`gapBefore`) and play resumes at the lowest held seq.
`lastSeq` 0 is a session with nothing played yet: its first frame
plays whatever its seq.

### `VOICE_ACK_INTERVAL_MS`

```ts
const VOICE_ACK_INTERVAL_MS = 250
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_STALE_PLAY_MS`

```ts
const VOICE_STALE_PLAY_MS = 1000
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_QUEUE_BUDGET_MS`

```ts
const VOICE_QUEUE_BUDGET_MS = VOICE_STALE_PLAY_MS - VOICE_ACK_INTERVAL_MS  // 750
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_PROBE_INTERVAL_MS`

```ts
const VOICE_PROBE_INTERVAL_MS = 500
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_SILENCE_MS`

```ts
const VOICE_SILENCE_MS = 1000
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_SILENT_GRACE_MS`

```ts
const VOICE_SILENT_GRACE_MS = 5000
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_ACK_HEARTBEAT_INTERVAL_MS`

```ts
const VOICE_ACK_HEARTBEAT_INTERVAL_MS = 500
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_ACK_HEARTBEAT_FOR_MS`

```ts
const VOICE_ACK_HEARTBEAT_FOR_MS = 10_000
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_PATH_SHIFT_AFTER_MS`

```ts
const VOICE_PATH_SHIFT_AFTER_MS = 5000
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_PATH_SHIFT_STEADY_MS`

```ts
const VOICE_PATH_SHIFT_STEADY_MS = 50
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_PATH_SHIFT_MAX_MS`

```ts
const VOICE_PATH_SHIFT_MAX_MS = 1500
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_LATE_REPORTS_TO_HOLD`

```ts
const VOICE_LATE_REPORTS_TO_HOLD = 2
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_FLOOR_RISE_MS_PER_S`

```ts
const VOICE_FLOOR_RISE_MS_PER_S = 0.5
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_ACK_GRACE_MS`

```ts
const VOICE_ACK_GRACE_MS = 10_000
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_BASE_RTT_SAMPLES`

```ts
const VOICE_BASE_RTT_SAMPLES = 40
```

See the source docblock in `src/voice-send-window.ts`.

### `VoiceSendLedger`

```ts
export interface VoiceSendLedger
```

See the source docblock in `src/voice-send-window.ts`.

### `VoiceSendReason`

```ts
export type VoiceSendReason
```

See the source docblock in `src/voice-send-window.ts`.

### `VoiceSendDecision`

```ts
export interface VoiceSendDecision
```

See the source docblock in `src/voice-send-window.ts`.

### `initialVoiceSendLedger`

```ts
export function initialVoiceSendLedger(): VoiceSendLedger
```

See the source docblock in `src/voice-send-window.ts`.

### `recordVoiceSent`

```ts
export function recordVoiceSent(l: VoiceSendLedger, seq: number, nowMs: number): VoiceSendLedger
```

See the source docblock in `src/voice-send-window.ts`.

### `VoiceRxReport`

```ts
export type VoiceRxReport
```

See the source docblock in `src/voice-send-window.ts`.

### `recordVoiceAck`

```ts
export function recordVoiceAck
```

See the source docblock in `src/voice-send-window.ts`.

### `voiceBaseRttMs`

```ts
export function voiceBaseRttMs(l: VoiceSendLedger): number | null
```

See the source docblock in `src/voice-send-window.ts`.

### `decideVoiceSend`

```ts
export function decideVoiceSend(l: VoiceSendLedger, nowMs: number, heardAgoMs: number | null): VoiceSendDecision
```

@param heardAgoMs how long since ANYTHING arrived from this listener
  (any signal, not only acks); null if nothing ever did.

### `VOICE_TRANSIT_SAMPLES`

```ts
const VOICE_TRANSIT_SAMPLES = 250
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_TRANSIT_SAMPLE_MIN_MS`

```ts
const VOICE_TRANSIT_SAMPLE_MIN_MS = 60
```

See the source docblock in `src/voice-send-window.ts`.

### `VoiceTransits`

```ts
export type VoiceTransits
```

See the source docblock in `src/voice-send-window.ts`.

### `initialVoiceTransits`

```ts
export function initialVoiceTransits(): VoiceTransits
```

See the source docblock in `src/voice-send-window.ts`.

### `recordVoiceTransit`

```ts
export function recordVoiceTransit(t: VoiceTransits, transitMs: number): VoiceTransits
```

See the source docblock in `src/voice-send-window.ts`.

### `voiceFrameLateMs`

```ts
export function voiceFrameLateMs(t: VoiceTransits, transitMs: number): number
```

See the source docblock in `src/voice-send-window.ts`.

### `VoiceFloor`

```ts
export type VoiceFloor
```

The receiver's lateness floor for its REPORT to the sender: the
fastest transit of the capture session, rising by
`VOICE_FLOOR_RISE_MS_PER_S`. Unlike the play decision's reference (the
fastest of the last `VOICE_TRANSIT_SAMPLES` arrivals, which adapts to
a new path within seconds), it does not follow a queue: a queue grows
the transit of every arrival, so the fastest RECENT one grows with it,
and a slow enough queue was never reported (third review 2026-11-26).

### `foldVoiceFloor`

```ts
export function foldVoiceFloor(f: VoiceFloor | null, transitMs: number, nowMs: number): VoiceFloor
```

See the source docblock in `src/voice-send-window.ts`.

### `voiceLateVsFloor`

```ts
export function voiceLateVsFloor(f: VoiceFloor | null, transitMs: number, nowMs: number): number
```

See the source docblock in `src/voice-send-window.ts`.

### `VOICE_GAP_MIN_MS`

```ts
const VOICE_GAP_MIN_MS = 40
```

See the source docblock in `src/voice-quality.ts`.

### `VOICE_GAP_WINDOW_MS`

```ts
const VOICE_GAP_WINDOW_MS = 60_000
```

See the source docblock in `src/voice-quality.ts`.

### `PlayoutEvent`

```ts
export type PlayoutEvent
```

See the source docblock in `src/voice-quality.ts`.

### `isAudibleGap`

```ts
export function isAudibleGap(e: PlayoutEvent): boolean
```

See the source docblock in `src/voice-quality.ts`.

### `recordGap`

```ts
export function recordGap(times: readonly number[], nowMs: number): number[]
```

See the source docblock in `src/voice-quality.ts`.

### `countGaps`

```ts
export function countGaps(times: readonly number[], nowMs: number): number
```

See the source docblock in `src/voice-quality.ts`.

### `VOICE_FRAME_MS`

```ts
const VOICE_FRAME_MS = 20
```

See the source docblock in `src/voice-quality.ts`.

### `VoiceRxCounters`

```ts
export type VoiceRxCounters
```

What arrived from one sender in its current capture session, and the
audio that did not reach the ear, by cause (2026-11-23). Cumulative, so
two log records subtract. Each cause has its own knob:
  - `lostMissingMs`: frames no packet carried. The sender withheld them
    (send window, cadence pause) or they were lost in transit; the
    sender's own counters tell the two apart.
  - `lostLateMs`: frames skipped as old audio (`VOICE_STALE_PLAY_MS`).
  - `lostBurstMs`: frames dropped because the playout buffer was too
    deep (`PLAYBACK_RESET_DRIFT_MS`).
  - `silenceMs`: silence inserted when the buffer ran dry
    (`JITTER_BUFFER_MS`). Not lost audio: it plays, later.

### `initialVoiceRxCounters`

```ts
export function initialVoiceRxCounters(): VoiceRxCounters
```

See the source docblock in `src/voice-quality.ts`.

### `silenceInsertedMs`

```ts
export function silenceInsertedMs(i:
```

Silence the playout inserted when its buffer ran dry: the gap between
where the next frame would have started (`prevHeadSec`) and where it
was scheduled (`atSec`), less the pause the sender made itself (the gap
in its own stamps beyond one frame: a mute, or frames it withheld,
which `lostMissingMs` counts). Without both stamps the cause is unknown
and nothing is counted (a declared under-count for senders with no
`wts`).

### `latenessPercentiles`

```ts
export function latenessPercentiles
```

The spread of how late voice packets arrived in one log window
(nearest-rank percentiles, rounded ms); null when none arrived. For the
stats log only (2026-11-24): the playout buffer must be about as deep
as the lateness it is to absorb, and the window's maximum alone does
not say whether that is every packet or one in a hundred.

### `SIGNALS_SILENCE_VIDEO_MS`

```ts
const SIGNALS_SILENCE_VIDEO_MS = 2_500
```

Nothing heard from ANY signals target for this long sheds video
(review wave 2026-11-26). The RTT average above moves only when a pong
arrives, so a stall freezes it; silence is the input that moves during
one. Above one ping interval (2 s), so a quiet healthy peer, whose
only traffic is its pongs, never trips it. Serves signals send
cadence; NOT a liveness predicate.

### `estimatePlayoutSenderTimeMs`

```ts
function estimatePlayoutSenderTimeMs(
  anchor: Pick<PlayoutAnchor, 'senderWtsMs' | 'atCtxSec'>,
  ctxNowSec: number,
): number
```

Projects an anchor forward (or back) along the audio clock to give the sender
wall-clock time of the audio audible right now. Both inputs ride the same
`AudioContext` clock, so the projection is exact to one frame.
`VoiceCarrier.getPlayoutSenderTimeMs` is this with the staleness check.

### `PlayoutAnchor`

```ts
interface PlayoutAnchor {
  senderWtsMs: number;
  atCtxSec: number;
  setAtMs: number;
}
```

One scheduled frame's sender capture time mapped onto the local audio clock,
plus the local wall-clock ms it was written for the staleness check.

### `framePaceMs`

```ts
function framePaceMs(
  queueLen: number,
  clipFrameCount: number,
  periodMs: number,
): number
```

Display pacing for the filmstrip queue: above ~1.5 clips of backlog, return 75%
of the period (play 25% fast) to drain it; otherwise the period unchanged.
Draining is preferred to dropping because a drop is a visible jump, and a
standing backlog is permanent added latency and A/V skew.

---

## Wire helpers

The payload shapes are recorded in `src/__tests__/fixtures/wire.json` and
described in [Guide, Wire format](GUIDE.md#wire-format).

### `packVoiceFrames`

```ts
function packVoiceFrames(frames: VoiceFramePayload[]): string
```

The batch envelope, `{ v: 2, frames }`. Byte-equality against the fixture is
pinned by `wire-fixture.test.ts`.

### `unpackVoicePayload`

```ts
function unpackVoicePayload(json: string): VoiceFramePayload[]
```

Inverse, tolerant of legacy senders: a v2 batch yields its frames, any other
JSON value is treated as one single-frame payload. Throws only on non-JSON —
callers keep their own drop-one-signal `try`/`catch`. Receivers parse both
formats regardless of what they advertise; `batchEligible()` gates only what is
**sent**.

### `VoiceFrame`

```ts
interface VoiceFrame {
  seq: number;
  ts: number;
  type: 'key' | 'delta';
  data: string;
  wts?: number;
  ep?: number;
}
```

`seq` restarts at 1 per capture session; `ts` is the encoder timestamp in µs;
`data` is the base64 Opus packet; `wts` is the sender's wall clock at encoder
output (the cross-carrier timebase filmstrip stamps as `t0`); `ep` is the
capture-session epoch. Absent `wts`/`ep` mean a legacy sender.

### `VoiceFramePayload`

```ts
interface VoiceFramePayload extends VoiceFrame {
  red?: VoiceFrame[];
}
```

What goes on the wire. A 0.2.0 sender emits no `red`. A receiver still reads
it from an older sender: `red` carries the immediately preceding frames, oldest
first, and on the batched path it rides the batch's first frame only. A frame
recovered from `red` is counted as `framesRecovered`.

### `VOICE_BATCH_FRAMES`

```ts
const VOICE_BATCH_FRAMES = 3
```

Frames per batched voice signal. Trades up to `VOICE_BATCH_FRAMES × 20 ms` of
send latency — inside the jitter buffer — for a third of the packet rate.
Declared **not** a liveness threshold: it serves send cadence only.

### `MAX_CLIP_FRAMES`

```ts
const MAX_CLIP_FRAMES = 64
```

Upper bound on a clip's declared frame count `n` that the receive path will act
on. Far above any honest value — this package sends `n: 1` — and far below one
that could wedge the playback loop.

### `FilmstripClipPayload`

```ts
interface FilmstripClipPayload {
  kind?: 'clip';
  seq: number; ts: number; w: number; h: number; n: number; p: number;
  t0?: number;
  part?: number;
  parts?: number;
  data: string;
}
```

A clip on the wire. The sender omits `kind`. `part` (0-based) and `parts` are
present together on a part of a chunked clip and absent on a whole clip; a part
repeats the header and holds its slice of the base64 in `data`. Key order on a
part: `seq, ts, w, h, n, p, t0, part, parts, data` (the `filmstripChunk` case of
`src/__tests__/fixtures/wire.json`).

### `FilmstripStopPayload`

```ts
interface FilmstripStopPayload { kind: 'stop'; seq: number; ts: number }
```

Sent when the sender stops its video, so the receiver clears its display.

### `FILMSTRIP_MAX_PARTS`

```ts
const FILMSTRIP_MAX_PARTS = 64
```

Most parts a receiver accepts for one clip. Bounds remote input; NOT liveness.

### `FILMSTRIP_MAX_EDGE`

```ts
const FILMSTRIP_MAX_EDGE = 2048
```

Largest `w` or `h`, in pixels, a receiver accepts on any clip. Bounds remote
input; NOT liveness.

### `FILMSTRIP_ASSEMBLY_TTL_MS`

```ts
const FILMSTRIP_ASSEMBLY_TTL_MS = 10_000
```

How long an incomplete chunked clip is held for its missing parts. Bounds
memory, serves display; NOT liveness.

### `FILMSTRIP_ASSEMBLY_MAX_CLIPS`

```ts
const FILMSTRIP_ASSEMBLY_MAX_CLIPS = 4
```

Most incomplete clips held per sender, the oldest dropped first. NOT liveness.

### `ClipHeader`

```ts
type ClipHeader = Omit<FilmstripClipPayload, 'data' | 'part' | 'parts' | 'kind'>
```

What every part of a clip repeats.

### `ChunkPayload`

```ts
type ChunkPayload = FilmstripClipPayload & { part: number; parts: number }
```

### `isChunkPayload`

```ts
function isChunkPayload(p: FilmstripClipPayload): p is ChunkPayload
```

True when either part field is present. A payload with only one of them is a
chunk that fails `validChunkFields`.

### `validChunkFields`

```ts
function validChunkFields(p: ChunkPayload): boolean
```

`parts` an integer in `1..FILMSTRIP_MAX_PARTS`, `part` an integer in
`0..parts-1`, `data` a string.

### `validEdges`

```ts
function validEdges(p: { w: unknown; h: unknown }): boolean
```

`w` and `h` integers in `1..FILMSTRIP_MAX_EDGE`. Checked on every clip.

### `chunkClip`

```ts
function chunkClip(header: ClipHeader, data: string, chunkBytes: number): FilmstripClipPayload[]
```

One whole payload with no part fields when `data.length <= chunkBytes`, else
`ceil(data.length / chunkBytes)` parts in order. A clip of exactly `chunkBytes`
characters is whole; one more character makes two parts.

### `AssemblyState`

```ts
type AssemblyState = ReadonlyMap<number, AssemblyEntry>  // keyed by seq
type AssemblyEntry = { header: ClipHeader; parts: Array<string | undefined>; received: number; firstAtMs: number }
```

A sender's incomplete chunked clips.

### `AssemblyEntry`

```ts
type AssemblyEntry = { header: ClipHeader; parts: Array<string | undefined>; received: number; firstAtMs: number }
```

One incomplete clip in an `AssemblyState`: its header, the parts received so far by index, how many, and when its first part arrived (host clock).

### `emptyAssembly`

```ts
function emptyAssembly(): AssemblyState
```

### `assembleChunks`

```ts
function assembleChunks(state: AssemblyState, chunk: ChunkPayload, nowMs: number):
  { state: AssemblyState; complete: FilmstripClipPayload | null }
```

Pure. Drops entries older than `FILMSTRIP_ASSEMBLY_TTL_MS`, holds at most
`FILMSTRIP_ASSEMBLY_MAX_CLIPS` (the oldest first seen is dropped), ignores a
part whose `parts` differs from its entry's (the entry neither grows nor
shrinks) and a repeated part. When a clip completes it returns the whole clip
(the parts joined in order, no part fields) and removes that entry and every
entry of a lower seq.

### `FILMSTRIP_FPS_OPTIONS`

```ts
const FILMSTRIP_FPS_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15] as const
```

The camera's sender frame rates: the Fixed rate mode's choices and the Auto policy's steps.

### `FilmstripFps`

```ts
type FilmstripFps = typeof FILMSTRIP_FPS_OPTIONS[number]
```

### `FILMSTRIP_CAPTURE_SIZES`

```ts
const FILMSTRIP_CAPTURE_SIZES = [48, 64, 96, 128, 160, 192, 256, 320, 384] as const
```

Sender capture resolutions in px per (square) frame for the Fixed rate mode.
Auto uses the carrier profile's `sides` (`FILMSTRIP_AUTO_SIDES` for the
camera profile).

### `FilmstripCaptureSize`

```ts
type FilmstripCaptureSize = typeof FILMSTRIP_CAPTURE_SIZES[number]
```

### `FilmstripRateMode`

```ts
type FilmstripRateMode =
  | { mode: 'auto'; maxFps: number; maxSide: number }
  | { mode: 'fixed'; fps: number; side: number }
```

The sender's quality setting (`FilmstripCarrier.setRateMode`). Auto, with the
carrier profile's maximums (15 fps and 384 px for the camera), is the default.
The fields are numbers so a profile's own ladders fit; `FilmstripFps` and
`FilmstripCaptureSize` values are assignable to them.

### `FILMSTRIP_MAX_SENDS_IN_FLIGHT`

```ts
const FILMSTRIP_MAX_SENDS_IN_FLIGHT = 1
```

Most filmstrip sends unresolved at once; a clip that arrives while one is in
flight is dropped and consumes no seq. Send pacing, not liveness.

### `FILMSTRIP_SEND_STALL_MS`

```ts
const FILMSTRIP_SEND_STALL_MS = 5000
```

A send unresolved this long is abandoned and counted as a drop. Send pacing,
not liveness.

### `FILMSTRIP_STOP_REORDER_MS`

```ts
const FILMSTRIP_STOP_REORDER_MS = 2000
```

For this long after a stop, a clip numbered at or below it is one the stop
overtook and is not shown. Display order, not liveness.

---

## Worker and worklet delivery

Fallbacks for bundlers that neither emit nor inline the two separate script
entry points. In a source checkout both are backed by empty sources — the real
strings are generated into `dist/` by `npm run build`. See
[Guide, Worker and worklet delivery](GUIDE.md#worker-and-worklet-delivery).

### `createInlineFilmstripWorker`

```ts
function createInlineFilmstripWorker(): Worker
```

A filmstrip worker over a Blob URL of the inlined source; the URL is revoked
immediately, since the `Worker` holds its own reference. Assign to
`FilmstripHost.createWorker`.

### `voiceWorkletModuleUrl`

```ts
function voiceWorkletModuleUrl(): string
```

A Blob URL for the capture worklet module. **Not** revoked — `addModule` may
fetch it later. Assign to `VoiceHost.workletModuleUrl`.

---

## Base64

### `bytesToBase64`

```ts
function bytesToBase64(bytes: Uint8Array): string
```

`btoa` over a chunked `String.fromCharCode`, so a large input cannot overflow
the stack. This is how Opus packets and JPEG filmstrips reach the string wire.

### `base64ToBytes`

```ts
function base64ToBytes(b64: string): Uint8Array
```

Inverse. Exported for hosts that record or replay payloads; the carriers use
both internally.

---

## Filmstrip rate, feedback, acknowledgement window and send timings

The pure filmstrip policies and the send-timing store. Every constant is a send-pacing or display-order value, declared NOT a liveness predicate. See each source docblock for detail.

Since 0.3.0 the rate control is per target. Four authorities, each a pure function:

- `decideTargetLink` (`src/filmstrip-target-link.ts`): one target's allowed rate, phase and known rate, from its reports.
- `decideTargetAdmission` (`src/filmstrip-ack-window.ts`): does this clip go to this target now.
- `chooseEncodeLevel` (`src/filmstrip-rate-policy.ts`): the one fps and size, from the highest allowed rate. `decideFilmstripRate` adds the sender's own upload limits.
- The composition (`src/filmstrip-targets.ts`): `syncTargets`, `admitClip`, `recordClipSent`, `applyReport`, `tickTargets`, `targetDemand`. `FilmstripCarrier` runs these, and so do the link simulations in `src/__tests__/link-sim.ts`.

The ladders, the start level and the clip bytes model come from a `FilmstripProfile` (`src/filmstrip-profile.ts`). `initialRateState`, `chooseByEstimate`, `levelBps`, `maxLevelBps`, `decideFilmstripRate`, `chooseEncodeLevel` and `followDemand` take it as a trailing optional argument (an input field for the last three), and `clipBytesModel` takes its `bytesModel`; each defaults to `CAMERA_FILMSTRIP_PROFILE`, which holds the 0.3.0 values.

### `FilmstripProfile`

```ts
interface FilmstripProfile {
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
```

What one filmstrip carrier sends. `sides` and `fpsSteps` are the Auto-mode ladders, ascending; `start` is the level every capture starts at; `bytesModel` estimates a clip's wire bytes at a side; `chunkBytes` is the base64 characters per message part, or `null` for a clip in one message; `prefer: 'fps'` keeps the size and lets the frame rate follow the rate (the camera), `prefer: 'size'` keeps the picture as large as the lowest frame-rate step allows and fills in frame rate at that size (the screen). See the source docblock in `src/filmstrip-profile.ts`.

### `FilmstripGeometry`

```ts
type FilmstripGeometry = 'square' | 'fit'
```

`square`: a centre-cropped square of the side. `fit`: the frame keeps its aspect, its longer edge the side.

### `FilmstripLevel`

```ts
type FilmstripLevel = { fps: number; side: number }
```

One encode level.

### `FilmstripBytesModel`

```ts
type FilmstripBytesModel = { side: number; bytes: number; exponent: number }
```

Wire bytes of one clip at the reference side; at side `s` a clip is `bytes * (s / side) ^ exponent`.

### `CAMERA_FILMSTRIP_PROFILE`

```ts
const CAMERA_FILMSTRIP_PROFILE: Readonly<FilmstripProfile>
```

The camera: `square`, sides 128 to 384, frame rates 1 to 15, start 6 fps at 192 px, bytes model `{ side: 192, bytes: 6400, exponent: 1.32 }`, quality 0.6, `motion`, one message per clip, `prefer: 'fps'`. The 0.3.0 values.

### `SCREEN_FILMSTRIP_PROFILE`

```ts
const SCREEN_FILMSTRIP_PROFILE: Readonly<FilmstripProfile>
```

The screen: `fit`, sides `[480, 640, 800, 960, 1280]`, frame rates `[0.5, 1, 2, 3, 5]`, start 1 fps at 800 px, quality 0.6, `detail`, parts of `SCREEN_CHUNK_BYTES`, `prefer: 'size'`. Its bytes model is an estimate until it is measured.

Both profiles are frozen, with the objects and arrays they hold: spread one into a new object to change a field (`{ ...SCREEN_FILMSTRIP_PROFILE, chunkBytes: 4096 }`).

### `SCREEN_CHUNK_BYTES`

```ts
const SCREEN_CHUNK_BYTES = 8192
```

Base64 characters per message part of a screen clip. Send pacing, NOT liveness.

### `budgetUnitBytes`

```ts
function budgetUnitBytes(profile: FilmstripProfile, clipBytes: number): number
```

The bytes the transmit-time budgets measure, in wire characters like every byte quantity of the rate policy: `chunkBytes` when the profile sends in parts and the clip is larger than one part, else the whole clip.

### `FILMSTRIP_FPS_STEPS`

```ts
const FILMSTRIP_FPS_STEPS: readonly number[] // CAMERA_FILMSTRIP_PROFILE.fpsSteps
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_AUTO_SIDES`

```ts
const FILMSTRIP_AUTO_SIDES: readonly number[] // CAMERA_FILMSTRIP_PROFILE.sides
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_START`

```ts
const FILMSTRIP_START: FilmstripLevel // CAMERA_FILMSTRIP_PROFILE.start
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_AWAIT_HISTORY`

```ts
const FILMSTRIP_AWAIT_HISTORY = 20
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CAPACITY_SAMPLE_MIN_MS`

```ts
const FILMSTRIP_CAPACITY_SAMPLE_MIN_MS = 50
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CLIP_DELAY_BUDGET_MS`

```ts
const FILMSTRIP_CLIP_DELAY_BUDGET_MS = 60
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS`

```ts
const FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS = 150
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_VOICE_RESERVE_BPS`

```ts
const FILMSTRIP_VOICE_RESERVE_BPS = 64_000
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_PER_SEND_MAX_MS`

```ts
const FILMSTRIP_PER_SEND_MAX_MS = 15
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_VOICE_SLOW_MS`

```ts
const FILMSTRIP_VOICE_SLOW_MS = 2 * FILMSTRIP_CLIP_DELAY_BUDGET_MS  // 120
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_BUSY_TARGET`

```ts
const FILMSTRIP_BUSY_TARGET = 0.8
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_BUSY_CONGESTED`

```ts
const FILMSTRIP_BUSY_CONGESTED = 0.9
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_BUSY_CLEAN`

```ts
const FILMSTRIP_BUSY_CLEAN = 0.5
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_PREFERRED_MIN_FPS`

```ts
const FILMSTRIP_PREFERRED_MIN_FPS = 6
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE`

```ts
const FILMSTRIP_CLEAN_WINDOWS_TO_PROBE = 3
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_PROBE_BACKOFF_MAX`

```ts
const FILMSTRIP_PROBE_BACKOFF_MAX = 4
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_DELAY_RISE_CONGESTED_MS`

```ts
const FILMSTRIP_DELAY_RISE_CONGESTED_MS = 400
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_DELAY_RISE_CLEAN_MS`

```ts
const FILMSTRIP_DELAY_RISE_CLEAN_MS = 150
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS`

```ts
const FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS = 30
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `SendSample`

```ts
type SendSample
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `RateWindow`

```ts
type RateWindow
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `LinkEstimate`

```ts
type LinkEstimate
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `RateState`

```ts
type RateState
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `RateDecision`

```ts
type RateDecision
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `initialRateState`

```ts
function initialRateState(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `clipBytesModel`

```ts
function clipBytesModel(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `chooseByEstimate`

```ts
function chooseByEstimate(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `windowBusyFraction`

```ts
function windowBusyFraction(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `decideFilmstripRate`

```ts
function decideFilmstripRate(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_FEEDBACK_WINDOW_MS`

```ts
const FILMSTRIP_FEEDBACK_WINDOW_MS = 1000
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `FILMSTRIP_FEEDBACK_WINDOW_MAX_MS`

```ts
const FILMSTRIP_FEEDBACK_WINDOW_MAX_MS = 2 * FILMSTRIP_FEEDBACK_WINDOW_MS  // 2000
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `FILMSTRIP_DELAY_BASELINE_MS`

```ts
const FILMSTRIP_DELAY_BASELINE_MS = 60_000
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `RxReport`

```ts
type RxReport
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `RxWindowState`

```ts
type RxWindowState
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `initialRxWindow`

```ts
function initialRxWindow(…)
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `FILMSTRIP_STALE_DISPLAY_MS`

```ts
const FILMSTRIP_STALE_DISPLAY_MS = 2000
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `clipStaleMs`

```ts
function clipStaleMs(…)
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `closeIdleWindow`

```ts
function closeIdleWindow(…)
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `recordClipArrival`

```ts
function recordClipArrival(…)
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `parseRxReport`

```ts
function parseRxReport(…)
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `FILMSTRIP_FEEDBACK_STALE_MS`

```ts
const FILMSTRIP_FEEDBACK_STALE_MS = 3000
```

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `feedbackStaleMs`

```ts
function feedbackStaleMs(sendFps: number, minFps = 1): number
```

The send rate is clamped at `minFps`, the lowest frame-rate step of the sender's profile.

See the source docblock in `src/filmstrip-feedback-policy.ts`.

### `FILMSTRIP_INITIAL_WINDOW_BYTES`

```ts
const FILMSTRIP_INITIAL_WINDOW_BYTES = 4000
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `FILMSTRIP_MAX_WINDOW_BYTES`

```ts
const FILMSTRIP_MAX_WINDOW_BYTES = 1_000_000
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `FILMSTRIP_ACK_STALL_MS`

```ts
const FILMSTRIP_ACK_STALL_MS = 10_000
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `AckLedger`

```ts
type AckLedger
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `initialAckLedger`

```ts
function initialAckLedger(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `recordSent`

```ts
function recordSent(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `isOlderReport`

```ts
function isOlderReport(l: AckLedger, report: RxReport): boolean
```

True for a report whose seq is below the one already acknowledged: it was
overtaken on the way and changes nothing. Not in Presence dfb7458.

### `recordReport`

```ts
function recordReport(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `expireUnacked`

```ts
function expireUnacked(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `outstandingBytes`

```ts
function outstandingBytes(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `SendKind`

```ts
type SendKind
```

See the source docblock in `src/send-timing.ts`.

### `FILMSTRIP_CUT_FRACTION`

```ts
const FILMSTRIP_CUT_FRACTION
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_RX_CAP_FACTOR`

```ts
const FILMSTRIP_RX_CAP_FACTOR
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_RX_CLEAN_RATIO`

```ts
const FILMSTRIP_RX_CLEAN_RATIO
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_RAISE_FAR_FRACTION`

```ts
const FILMSTRIP_RAISE_FAR_FRACTION
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_RAISE_NEAR_FRACTION`

```ts
const FILMSTRIP_RAISE_NEAR_FRACTION
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_NEAR_LOW_FRACTION`

```ts
const FILMSTRIP_NEAR_LOW_FRACTION
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_NEAR_HIGH_FRACTION`

```ts
const FILMSTRIP_NEAR_HIGH_FRACTION
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_EASE_FRACTION`

```ts
const FILMSTRIP_EASE_FRACTION
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_MIN_TARGET_BPS`

```ts
const FILMSTRIP_MIN_TARGET_BPS
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `FILMSTRIP_START_BPS`

```ts
const FILMSTRIP_START_BPS
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `TargetLinkParams`

```ts
type TargetLinkParams
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `DEFAULT_TARGET_LINK_PARAMS`

```ts
const DEFAULT_TARGET_LINK_PARAMS
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `targetLinkParamsFor`

```ts
function targetLinkParamsFor(profile: FilmstripProfile): TargetLinkParams
```

`DEFAULT_TARGET_LINK_PARAMS` for `CAMERA_FILMSTRIP_PROFILE`. For any other profile, `startBps` is the rate of its start level and `minBps` the rate of its lowest frame-rate step at its smallest side, both from its bytes model; the other fields are the default's.

### `TargetLinkPhase`

```ts
type TargetLinkPhase
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `TargetLinkState`

```ts
type TargetLinkState
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `TargetLinkEvent`

```ts
type TargetLinkEvent
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `TargetLinkReason`

```ts
type TargetLinkReason
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `TargetLinkDecision`

```ts
type TargetLinkDecision
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `initialTargetLink`

```ts
function initialTargetLink(…)
```

See the source docblock in `src/filmstrip-target-link.ts`.

### `decideTargetLink`

```ts
function decideTargetLink(input: {
  state: TargetLinkState; event: TargetLinkEvent; maxBps: number; params?: TargetLinkParams;
}): TargetLinkDecision
```

The one authority for a target's allowed rate. Events: `report` (one receiver
report with the rate we sent in its window and whether a queue exists),
`first-ack` (the first report, for the one clip sent before it) and `silence`.
Phases: `search` doubles on each clean report until the first cut, and `track`
is every state after it. Two congested reports in a row cut the rate to 0.85
times the mean rate received in them. One congested report, or a report with a
delay rise and no shortfall, lowers the rate by 3%. A clean report in `track`
raises it by 8%, or by 1.5% near the rate of the last congestion
(`ceilingBps`). A cut never raises the rate. The policy replaced the ceiling
state machine of the unpublished first cut of 0.3.0 (phases `search`, `hold`,
`episode`). See the source docblock for each rule.

### `FILMSTRIP_QUEUE_BUDGET_MS`

```ts
const FILMSTRIP_QUEUE_BUDGET_MS
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `FILMSTRIP_ACK_LAG_SAMPLES`

```ts
const FILMSTRIP_ACK_LAG_SAMPLES
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `FILMSTRIP_ACK_LAG_MAX_MS`

```ts
const FILMSTRIP_ACK_LAG_MAX_MS
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `FILMSTRIP_MIN_CLIP_INTERVAL_MS`

```ts
const FILMSTRIP_MIN_CLIP_INTERVAL_MS
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `ackLagMs`

```ts
function ackLagMs(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `queueExists`

```ts
function queueExists(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `targetWindowBytes`

```ts
function targetWindowBytes(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `TargetPacer`

```ts
type TargetPacer
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `initialPacer`

```ts
function initialPacer(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `refillPacer`

```ts
function refillPacer(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `chargePacer`

```ts
function chargePacer(…)
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `TargetAdmission`

```ts
type TargetAdmission
```

See the source docblock in `src/filmstrip-ack-window.ts`.

### `decideTargetAdmission`

```ts
function decideTargetAdmission(input: {
  ledger: AckLedger; pacer: TargetPacer; allowedBps: number; clipBytes: number; nowMs: number;
}): TargetAdmission
```

The one authority for whether a clip goes to a target now. It admits when the
target's window of unacknowledged bytes (`targetWindowBytes`) has room and the
pacer's allowance covers the clip. A target with nothing outstanding always
admits one clip per `FILMSTRIP_MIN_CLIP_INTERVAL_MS`. Before its first report a
target has one clip in flight. Replaced `decideClipAdmission` in 0.3.0.

### `FILMSTRIP_SIZE_DOWN_FPS`

```ts
const FILMSTRIP_SIZE_DOWN_FPS
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_SIZE_UP_FPS`

```ts
const FILMSTRIP_SIZE_UP_FPS
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_SIZE_CHANGE_MIN_MS`

```ts
const FILMSTRIP_SIZE_CHANGE_MIN_MS
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CLIP_BLOCK_MAX_MS`

```ts
const FILMSTRIP_CLIP_BLOCK_MAX_MS
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `FILMSTRIP_CLIP_BLOCK_UP_FRACTION`

```ts
const FILMSTRIP_CLIP_BLOCK_UP_FRACTION
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `TargetDemand`

```ts
type TargetDemand
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `EncodeLevelReason`

```ts
type EncodeLevelReason
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `levelBps`

```ts
function levelBps(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `maxLevelBps`

```ts
function maxLevelBps(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `chooseEncodeLevel`

```ts
function chooseEncodeLevel(…): { fps: number; side: number; reason: EncodeLevelReason }
```

The one fps and size for all targets, from `TargetDemand` (the highest allowed
rate, whether that target is in `search`, and the ceilings). The frame rate is
the lowest step that covers the demand at the current size. The size steps
down under `FILMSTRIP_SIZE_DOWN_FPS` and up at `FILMSTRIP_SIZE_UP_FPS`, at most
once per `FILMSTRIP_SIZE_CHANGE_MIN_MS`, except in `search` under the maximum
rate. A known rate that
cannot carry one clip in `FILMSTRIP_CLIP_BLOCK_MAX_MS` steps the size down at
once.

### `TargetState`

```ts
type TargetState
```

See the source docblock in `src/filmstrip-targets.ts`.

### `TargetsState`

```ts
type TargetsState
```

See the source docblock in `src/filmstrip-targets.ts`.

### `TargetChange`

```ts
type TargetChange
```

See the source docblock in `src/filmstrip-targets.ts`.

### `emptyTargets`

```ts
function emptyTargets(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `syncTargets`

```ts
function syncTargets(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `admitClip`

```ts
function admitClip(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `recordClipSent`

```ts
function recordClipSent(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `applyReport`

```ts
function applyReport(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `tickTargets`

```ts
function tickTargets(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `targetDemand`

```ts
function targetDemand(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `shouldLogTargetChange`

```ts
function shouldLogTargetChange(…)
```

See the source docblock in `src/filmstrip-targets.ts`.

### `followDemand`

```ts
function followDemand(…)
```

See the source docblock in `src/filmstrip-rate-policy.ts`.

### `SEND_TIMINGS_MAX_SAMPLES`

```ts
const SEND_TIMINGS_MAX_SAMPLES = 200
```

See the source docblock in `src/send-timing.ts`.

### `SendTimings`

```ts
class SendTimings
```

See the source docblock in `src/send-timing.ts`.

### `teeSendTimings`

```ts
function teeSendTimings(...records: SendTimings[]): SendTimings
```

A write-only fan-out: `timeSend` records each send into every record and
returns the first record's promise; `drain()` throws. For a host whose voice
carrier's send timings must reach two filmstrip carriers: give the voice
carrier the tee and each filmstrip carrier its own record, since one shared
record is emptied by whichever carrier drains first.
