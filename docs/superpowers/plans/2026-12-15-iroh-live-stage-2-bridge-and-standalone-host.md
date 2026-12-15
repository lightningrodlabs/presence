# iroh-live Stage 2: bridge and stand-alone host Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A page in the stand-alone app can open a `weave-live` session and exchange raw audio and video with another seat through `PresenceHost.liveMedia`.

**Architecture:** A new crate `weave-live-bridge` serves one localhost WebSocket. JSON text messages carry control, and binary messages carry raw media. The crate knows nothing about Tauri, so tests drive it with a plain WebSocket client. The stand-alone app starts the bridge and gives the page its address and a token through one command. A TypeScript client implements `LiveMediaApi` over that socket.

**Tech Stack:** Rust (`weave-live`, `tokio-tungstenite` 0.24, `serde_json`), Tauri 2.11, TypeScript, vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Sections 7.1 to 7.3 and 8.

## Global Constraints

- Worktree `presence-iroh-live`, branch `feat/iroh-live-carrier`. Stage files by name. Never run `git add -A`.
- Rust commands run in the `tauriLive` shell that Task 11 adds. Until then, use `nix develop .#irohLiveSpike -c`.
- The frame format is I420 in both directions, and the Tauri path is a localhost WebSocket (spec 7.2).
- Audio is 48 kHz mono `f32`, 960 samples per block.
- The page never names a relay. The host passes the relay URL of the Holochain network configuration (spec 7.3).
- `weave-live` and `weave-live-bridge` depend on unmodified iroh-live at revision `87e698e4270fb387bc92ee43e0bab2c2857b1104`.
- Only `apps/standalone/src-tauri/Cargo.toml` applies the fork: `lightningrodlabs/iroh-live`, revision `24d342eb4b026670d446762ee1671e8d2d560c8e`.
- No file under `ui/src` outside `ui/src/host/` names Tauri (`ui/src/__tests__/host-seam.test.ts`).
- Every new constant names what it serves and states that it is not a liveness threshold.
- Each decision is a pure function with a table test. Each `match` over an enum is exhaustive.
- Commit messages carry no attribution lines.
- Crate tests stay outside `npm run verify`. This is a recorded intention, not a gate.

## Decisions this plan makes

Each one is a ruling for the owner to overturn.

1. The Tauri "plugin" of the spec is one command plus a bridge crate, not a Tauri plugin crate. Reason: the bridge then has tests with no Tauri and no Holochain build, and Stage 4 can reuse it.
2. Control goes over the WebSocket, not over Tauri commands. A session lives as long as its socket. A page reload therefore closes the session.
3. The app feature `live` is off by default. Reason: iroh-live builds were proven on Linux only, and CI builds macOS, Windows and Android. What turns it on by default: a green CI desktop build with the feature, and the Stage 5 field run.
4. The lock file changes for every build, with the feature on or off. kitsune2 resolves to iroh 1.7.0 in place of 1.6.0. Task 11 runs two seats on the new lock before the stage ends.
5. `LiveMediaApi` lives in `ui/src/host/live-media.ts` until Stage 4 moves it to `@theweave/api`.
6. Pushed frames carry no capture time on the wire, because the broadcast replaces timestamps (Stage 1 ruling).

## Review Focus

1. The socket drops during a call. Expected: the session closes, and a peer reading it gets `failed`. Test in Task 7.
2. A connection sends no token, or a wrong one. Expected: the bridge closes it and opens nothing. Test in Task 6.
3. A binary message is too short or has the wrong length. Expected: the bridge drops and counts it, and the socket stays open. Test in Task 7.
4. The page reads slowly. Expected: media is dropped and counted, and state events and replies still arrive. Test in Task 7.
5. The page calls a method after `close()`, or the socket closed under it. Expected: a rejected promise with code `closed`, and no throw from `pushVideo`. Test in Task 9.

---

## Part A: crate fixes from the Stage 1 review

The nine items are in the spec, Section 8, under the Stage 1 line.

### Task 1: The session's relay only, and parsed audience ids

**Files:**
- Modify: `crates/weave-live/src/session.rs`, `crates/weave-live/src/audience.rs`, `crates/weave-live/src/types.rs`
- Test: `crates/weave-live/tests/audience.rs`, `crates/weave-live/tests/lifecycle.rs`

**Interfaces:**
- Produces: `Error::BadId(String)`. `Session::set_audience(&[String]) -> Result<(), Error>` returns it for an id that does not parse.
- Produces: a subscription to an origin that names a relay other than the session's ends with `Failed { reason: "the origin names another relay" }`.

- [ ] **Step 1: Write the failing tests**

```rust
// tests/audience.rs
#[tokio::test]
async fn an_id_in_upper_case_is_the_same_peer() {
    // a.set_audience(&[b.endpoint_id().to_uppercase()]) is Ok, and b reads frames.
}
#[tokio::test]
async fn an_id_that_does_not_parse_is_an_error_and_changes_nothing() {
    // a's audience is [b]. set_audience(&["garbage".into()]) is Err(Error::BadId(_)).
    // b still reads frames afterwards.
}
// tests/lifecycle.rs
#[tokio::test]
async fn an_origin_that_names_another_relay_is_refused() {
    // Origin { relay_url: Some("https://example.invalid./".into()), ..a.origin() }
    // States are exactly [Connecting, Failed { reason: "the origin names another relay" }].
}
```

- [ ] **Step 2: Run them and see each fail**

Run: `nix develop .#irohLiveSpike -c cargo test --manifest-path crates/weave-live/Cargo.toml --test audience --test lifecycle`
Expected: the three new tests FAIL. The upper-case test fails for lack of frames.

- [ ] **Step 3: Implement**

`Audience` holds parsed `iroh::EndpointId` values. `replace` takes parsed ids. `set_audience` parses every id first. If one id fails, it writes nothing. `subscribe` compares `origin.relay_url` with `config.relay_url` after both parse as `RelayUrl`. An origin with no relay passes.

- [ ] **Step 4: Run the whole crate suite**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add crates/weave-live
git commit -m "fix(weave-live): the session's relay only, and parsed audience ids"
```

### Task 2: Close on drop, all-or-nothing publishing, one bad frame

**Files:**
- Modify: `crates/weave-live/src/session.rs`, `crates/weave-live/src/subscription.rs`
- Test: `crates/weave-live/tests/lifecycle.rs`

**Interfaces:**
- Produces: dropping the last `Session` clone closes its endpoint.
- Produces: `SubscriptionStats.video_frames_failed: u64`.

- [ ] **Step 1: Write the failing test**

```rust
#[tokio::test]
async fn a_dropped_session_closes_like_a_closed_one() {
    // b reads a. a also reads b, and that subscription stays alive in the test.
    // drop(a) with no close().
    // b's subscription ends with Failed within 15 s.
}
```

- [ ] **Step 2: Run it and see it fail**

Expected: FAIL. b keeps `Connected` because a's own subscription task holds the node.

- [ ] **Step 3: Implement**

`impl Drop for Inner` starts the same shutdown as `close()` on the current tokio runtime. A subscription task holds a weak reference to what it needs from the session, or the session aborts its subscription tasks on drop. If audio fails after video succeeded, `set_publishing` turns video back off. A frame that fails `to_i420` adds one to `video_frames_failed` and the loop continues.

The last two changes have no red test. The library does not fail on demand at either call. State this in the commit message.

- [ ] **Step 4: Run the whole crate suite**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add crates/weave-live
git commit -m "fix(weave-live): close on drop, all-or-nothing publishing, a bad frame is counted"
```

### Task 3: Tests that wait for a condition, the protocol pin, dead code

**Files:**
- Modify: `crates/weave-live/tests/common/mod.rs`, every file in `crates/weave-live/tests/`, `crates/weave-live/src/endpoint_plan.rs`, `crates/weave-live/src/types.rs`, `crates/weave-live/src/lib.rs`, `crates/weave-live/README.md`

**Interfaces:**
- Produces, in `tests/common/mod.rs`:
  - `pub const LIMIT: Duration` = 30 s. It bounds a test's wait and is not a liveness threshold.
  - `pub async fn until_frames(sub: &mut Subscription, n: usize) -> Vec<I420Frame>` panics after `LIMIT`.
  - `pub async fn until_state(sub: &mut Subscription, want: fn(&SubscriptionState) -> bool) -> Vec<SubscriptionState>` panics after `LIMIT`.
  - `pub fn software_codec() -> bool`. With `vaapi` or `nvidia` on, it is false.
- Produces: `EndpointPlan { relay: Option<String> }` only. `Error::Subscribe` is deleted.

- [ ] **Step 1: Write the failing test**

```rust
// src/lib.rs
#[test]
fn protocol_names_the_pinned_revision() {
    // Read CARGO_MANIFEST_DIR/Cargo.toml, find the iroh-live rev,
    // assert PROTOCOL == format!("moq-lite-07+iroh-live-{}", &rev[..7]).
}
```

Before Step 3, change one character of `PROTOCOL` and see the test fail. Then restore it.

- [ ] **Step 2: Replace fixed windows**

Each positive assertion of the form "at least N frames in M ms" becomes `until_frames` or `until_state`. A negative assertion ("nothing arrives") keeps a fixed window, because no condition ends it. If `software_codec()` is false, each `openh264` assertion is skipped.

- [ ] **Step 3: Delete the dead fields and the unused error**

The plan's review item 9 asked for a test that the n0 lookup is off. No in-process test can show the absence of a DNS query. Keep the comment at the `clear_address_lookup()` line, and state this limit in the README under "Not covered by the tests".

- [ ] **Step 4: Run the suite three times under load**

Run the suite once alone. Then run it during `stress-ng --cpu 32 --timeout 300`. If `stress-ng` is absent, run it during a `cargo build` of another crate.
Expected: PASS in both. If a test fails only under load, fix its wait.

- [ ] **Step 5: Commit**

```bash
git add crates/weave-live
git commit -m "test(weave-live): wait for conditions, pin PROTOCOL to the revision, delete dead code"
```

---

## Part B: the bridge crate

### Task 4: Scaffold and the binary wire format

**Files:**
- Create: `crates/weave-live-bridge/Cargo.toml`, `.gitignore`, `src/lib.rs`, `src/wire.rs`, `fixtures/wire.json`
- Modify: root `Cargo.toml` (`exclude` gains `"crates/weave-live-bridge"`)

**Interfaces:**
- Produces, in `src/wire.rs`:

```rust
pub const HEADER_BYTES: usize = 12;
pub const KIND_VIDEO: u8 = 1;
pub const KIND_AUDIO: u8 = 2;
/// Bounds one inbound message: the header plus one 1920x1080 I420 frame. Not liveness.
pub const MAX_MESSAGE_BYTES: usize = HEADER_BYTES + 1920 * 1080 * 3 / 2;
pub enum Media { Video { sub: u32, width: u16, height: u16, data: Vec<u8> }, Audio { sub: u32, samples: Vec<f32> } }
pub enum WireError { TooShort, UnknownKind(u8), VideoLength { expected: usize, got: usize }, AudioLength { got: usize } }
pub fn encode(media: &Media) -> Vec<u8>;
pub fn decode(bytes: &[u8]) -> Result<Media, WireError>;
```

Layout, little endian:

- byte 0: kind
- byte 1: zero
- bytes 2 to 3: width
- bytes 4 to 5: height
- bytes 6 to 7: zero
- bytes 8 to 11: `sub`

The payload starts at byte 12. Width and height are zero for audio. `sub` is zero from page to host. Audio is exactly 960 `f32` values.

- `fixtures/wire.json` is the one pin of the format for both languages: an array of `{ name, hex, kind, sub, width, height, payloadHex }`. It holds one 4x2 video frame and one audio block.

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn each_fixture_case_decodes_to_its_fields_and_encodes_to_its_bytes() {}
#[test] fn bad_input_is_an_error() {
    // table: 11 bytes -> TooShort; kind 9 -> UnknownKind(9);
    // a 4x2 video with 11 payload bytes -> VideoLength { expected: 12, got: 11 };
    // audio with 959 samples -> AudioLength { got: 3836 }.
}
```

- [ ] **Step 2: Run and see them fail.** Run: `nix develop .#irohLiveSpike -c cargo test --manifest-path crates/weave-live-bridge/Cargo.toml`. Expected: FAIL, `encode` not defined.
- [ ] **Step 3: Implement `encode` and `decode`.**
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `feat(weave-live-bridge): crate scaffold and the binary wire format`.

### Task 5: Control messages

**Files:**
- Create: `crates/weave-live-bridge/src/control.rs`, `fixtures/control.json`

**Interfaces:**
- Produces:

```rust
pub struct OriginJson { endpoint_id: String, relay_url: Option<String>, direct_addrs: Vec<String> }   // camelCase in JSON
pub enum Op {
    Hello { token: String },
    Open { room_key: String, width: u32, height: u32, fps: u32 },
    Origin,
    SetAudience { endpoint_ids: Vec<String> },
    SetPublishing { audio: bool, video: bool },
    Subscribe { sub: u32, origin: OriginJson, max_height: u32 },
    SetMaxHeight { sub: u32, max_height: u32 },
    Unsubscribe { sub: u32 },
    Stats,
    SubStats { sub: u32 },
    Close,
}
pub struct Request { pub id: u64, pub op: Op }
pub enum Code { BadRequest, BadToken, NotOpen, AlreadyOpen, Closed, BadId, FrameSize, Bind, Publish, UnknownSub, SubInUse }
pub fn parse(text: &str) -> Result<Request, Code>;                    // anything unparsable is BadRequest
pub fn ok(id: u64, value: serde_json::Value) -> String;               // {"id":1,"ok":{…}}
pub fn err(id: u64, code: Code, message: &str) -> String;             // {"id":1,"err":{"code":"bad-id","message":"…"}}
pub fn state_event(sub: u32, state: &weave_live::SubscriptionState) -> String;
                                  // {"ev":"state","sub":3,"state":"failed","reason":"…"}
pub fn code_of(e: &weave_live::Error) -> Code;                        // exhaustive match
```

JSON requests look like `{"id":1,"op":"open","roomKey":"…","video":{"width":640,"height":360,"fps":15}}`. Op names are camelCase. Codes are kebab-case. States are `connecting`, `connected`, `failed`, `closed`.

- `fixtures/control.json` holds one request per op with its parsed form, one reply of each kind and one event per state. The TypeScript client reads the same file in Task 9.

- [ ] **Step 1: Write the failing tests:** each fixture request parses to its `Request`. Each fixture reply and event serializes to exactly its JSON. A table of bad inputs (no `id`, unknown `op`, a missing field, not JSON) gives `BadRequest`. `code_of` has one row per `Error` variant.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run. Expected: PASS.**
- [ ] **Step 5: Commit** `feat(weave-live-bridge): control messages`.

### Task 6: The server: hello, open, publish, subscribe

**Files:**
- Create: `crates/weave-live-bridge/src/server.rs`, `src/connection.rs`, `tests/common/mod.rs`, `tests/bridge.rs`, `examples/bridge.rs`

**Interfaces:**
- Consumes: `weave_live::{Session, SessionConfig, VideoConfig, Origin, Subscription, SubscriptionEvent, PROTOCOL}`, `wire`, `control`.
- Produces:

```rust
pub struct BridgeConfig { pub relay_url: Option<String> }
pub struct Bridge { /* private */ }
impl Bridge {
    /// Binds 127.0.0.1 on a free port and makes a random 32-byte token.
    pub async fn start(config: BridgeConfig) -> std::io::Result<Bridge>;
    pub fn url(&self) -> String;      // "ws://127.0.0.1:<port>"
    pub fn token(&self) -> String;    // 64 hex characters
    pub async fn stop(self);
}
/// How long a new connection has to send its hello. Handshake timing, not liveness.
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
```

Rules of a connection:
- The first message must be `hello` with the token. For any other first message, the bridge replies `bad-token` and closes.
- One session per connection. `open` replies `{ endpointId, protocol, origin }`. A second `open` is `already-open`.
- Every other op before `open` is `not-open`.
- The page chooses each `sub` number. A number in use is `sub-in-use`. An unknown one is `unknown-sub`.
- A binary message from the page is decoded and pushed. A push error is counted and gets no reply.
- Each subscription event becomes a state event or a binary message with that `sub`.
- `stats` replies `{ videoFramesPushed, audioBlocksPushed, encoder, sourceFps, pushErrors, badMessages, mediaDropped }`.
- `subStats` replies the fields of `SubscriptionStats` in camelCase, with `path` as `direct`, `relay` or `unknown`.
- `examples/bridge.rs` starts a bridge with no relay, prints one line `{"url":"…","token":"…"}` and runs until stdin closes.

- `tests/common/mod.rs` gives `Client::connect(&Bridge) -> Client` (hello done), `client.call(op_json) -> serde_json::Value`, `client.send_media(&Media)`, `client.until(|msg| …)` with a 30 s limit.

- [ ] **Step 1: Write the failing tests**

```rust
#[tokio::test] async fn a_connection_without_the_token_is_closed_and_opens_nothing() {
    // No hello, then "open": the reply is bad-token and the socket closes.
    // A hello with a wrong token: the same.
    // A silent connection is closed after HELLO_TIMEOUT. Use tokio::time::pause for this case only if the server permits it. Otherwise wait 6 s.
}
#[tokio::test] async fn two_pages_exchange_video_and_audio_through_two_bridges() {
    // Bridge A and bridge B. Each client opens 320x180 at 15 fps.
    // A: setAudience [B's endpointId], setPublishing both, then pushes frames and blocks.
    // B: subscribe { sub: 7, origin: A's origin, maxHeight: 180 }.
    // B gets state connecting, then connected, then at least 15 video messages with sub 7,
    // width 320, height 180 and 86400 payload bytes, and at least 50 audio messages with sub 7.
}
#[tokio::test] async fn ops_out_of_order_get_their_codes() {
    // setAudience before open -> not-open. open twice -> already-open.
    // subscribe with a sub in use -> sub-in-use. setMaxHeight on sub 99 -> unknown-sub.
    // setAudience ["garbage"] -> bad-id. A text message that is not JSON -> bad-request with id 0.
}
```

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** One task per connection reads the socket. One writer task owns the sink. Replies and state events go to the writer on an unbounded channel. Media goes on a bounded one (Task 7 sets its rule).
- [ ] **Step 4: Run the bridge suite. Expected: PASS.**
- [ ] **Step 5: Commit** `feat(weave-live-bridge): the WebSocket server`.

### Task 7: Lifecycle and a slow page

**Files:**
- Modify: `crates/weave-live-bridge/src/connection.rs`
- Test: `crates/weave-live-bridge/tests/lifecycle.rs`

**Interfaces:**
- Produces: `pub const MEDIA_QUEUE: usize = 16;` in `connection.rs`. It bounds media waiting for the page and is not a liveness threshold.

- [ ] **Step 1: Write the failing tests**

```rust
#[tokio::test] async fn a_dropped_socket_closes_the_session() {
    // B reads A through two bridges. Drop A's client socket with no "close".
    // B gets state failed for that sub within 30 s.
}
#[tokio::test] async fn a_bad_binary_message_is_counted_and_the_socket_stays() {
    // Send 5 bytes, then a video message with a wrong length, then a message over MAX_MESSAGE_BYTES.
    // "stats" still answers, and badMessages is 3.
}
#[tokio::test] async fn a_slow_page_loses_media_and_keeps_control() {
    // B subscribes and stops reading its socket for 3 s while A pushes.
    // B then sends "subStats": the reply arrives within 2 s.
    // B's "stats" shows mediaDropped > 0.
}
#[tokio::test] async fn a_new_connection_after_a_drop_gets_a_new_endpoint() {
    // Open, note endpointId, drop the socket, connect and open again: a different endpointId.
}
```

- [ ] **Step 2: Run and see them fail.** With one queue for media and control, the slow-page test fails.
- [ ] **Step 3: Implement.** The writer takes control before media. A media message that finds `MEDIA_QUEUE` full is dropped and counted. A closed or failed socket drops the `Session`. Set the WebSocket's maximum message size to `MAX_MESSAGE_BYTES`. A larger message must not close the socket, so check the length before the library's limit applies, or count the library's error and continue.
- [ ] **Step 4: Run both crates' suites. Expected: PASS.**
- [ ] **Step 5: Commit** `feat(weave-live-bridge): socket lifecycle and a bounded media queue`.

---

## Part C: the page side

### Task 8: The seam types and the wire codec

**Files:**
- Create: `ui/src/host/live-media.ts`, `ui/src/host/live-wire.ts`
- Test: `ui/src/host/__tests__/live-wire.test.ts`
- Modify: `ui/src/host/host.ts` (`PresenceHost` gains `liveMedia?: LiveMediaApi`)

**Interfaces:**
- Produces, in `live-media.ts`:

```ts
export interface LiveOrigin { endpointId: string; relayUrl?: string; directAddrs: string[] }
export interface LiveVideoConfig { width: number; height: number; fps: number }
export interface RawVideoFrame { width: number; height: number; data: Uint8Array }   // I420
export type LiveState =
  | { state: 'connecting' } | { state: 'connected' } | { state: 'closed' }
  | { state: 'failed'; reason: string };
export interface LivePublishStats { videoFramesPushed: number; audioBlocksPushed: number; encoder?: string;
  sourceFps?: number; pushErrors: number; badMessages: number; mediaDropped: number }
export interface LiveSubscriptionStats { path: 'direct' | 'relay' | 'unknown'; rendition?: string; decoder?: string;
  videoFrames: number; videoFramesDropped: number; videoFramesFailed: number;
  audioBlocks: number; audioBlocksDropped: number; playoutDelayMs?: number }
export interface LiveSubscription {
  on(event: 'state', cb: (s: LiveState) => void): void;
  on(event: 'video', cb: (f: RawVideoFrame) => void): void;
  on(event: 'audio', cb: (samples: Float32Array) => void): void;
  setMaxHeight(h: number): void;
  stats(): Promise<LiveSubscriptionStats>;
  close(): void;
}
export interface LiveSession {
  readonly endpointId: string;
  readonly protocol: string;
  origin(): Promise<LiveOrigin>;
  setAudience(endpointIds: string[]): Promise<void>;
  setPublishing(kinds: { audio: boolean; video: boolean }): Promise<void>;
  pushAudio(samples: Float32Array): void;
  pushVideo(frame: RawVideoFrame): void;
  subscribe(origin: LiveOrigin, opts: { maxHeight: number }): LiveSubscription;
  stats(): Promise<LivePublishStats>;
  close(): Promise<void>;
  /** Called once when the session ends for a reason other than close(). */
  onLost(cb: (reason: string) => void): void;
}
export interface LiveMediaApi { open(opts: { roomKey: string; video: LiveVideoConfig }): Promise<LiveSession> }
export class LiveError extends Error { constructor(public code: string, message: string) }
```

- Produces, in `live-wire.ts`: `HEADER_BYTES`, `encodeVideo(frame): ArrayBuffer`, `encodeAudio(samples): ArrayBuffer`, `decodeMedia(buf: ArrayBuffer): { kind: 'video'; sub: number; frame: RawVideoFrame } | { kind: 'audio'; sub: number; samples: Float32Array } | { kind: 'bad'; reason: string }`.
- `live-media.ts` states in its header that it is the home of the seam until Stage 4.

- [ ] **Step 1: Write the failing test.** For each case of `crates/weave-live-bridge/fixtures/wire.json`: `decodeMedia` gives its fields, and the encoder gives its bytes (with `sub` 0 cases). A table of bad buffers gives `kind: 'bad'`. `decodeMedia` copies nothing for audio: the `Float32Array` views the input buffer.
- [ ] **Step 2: Run** `nix develop -c npx vitest run src/host/__tests__/live-wire.test.ts` in `ui/`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file and `npx tsc --noEmit` in `ui/`. Expected: PASS.**
- [ ] **Step 5: Commit** `feat(ui): the live media seam types and wire codec`.

### Task 9: The client

**Files:**
- Create: `ui/src/host/live-media-client.ts`
- Test: `ui/src/host/__tests__/live-media-client.test.ts`, `ui/src/host/live-media.testing.ts` (the fake socket)

**Interfaces:**
- Consumes: Task 8, and `crates/weave-live-bridge/fixtures/control.json`.
- Produces:

```ts
export type LiveSocket = Pick<WebSocket, 'send' | 'close' | 'binaryType' | 'readyState'> & {
  onopen: (() => void) | null; onclose: (() => void) | null; onerror: (() => void) | null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
};
export function liveMediaOver(args: {
  url: string; token: string; openSocket: (url: string) => LiveSocket;
}): LiveMediaApi;
```

Each `open()` makes one socket, sends `hello`, then `open`. The client numbers requests and subscriptions from 1.

- `FakeLiveSocket` in `live-media.testing.ts` records sent messages and lets a test deliver a message, an open and a close. Negative control: a test shows that the fake can deliver a reply out of order and that the client still resolves the right promise.

- [ ] **Step 1: Write the failing tests**

  - `open` sends the fixture's `hello` and `open` JSON, and resolves with `endpointId` and `protocol` from the reply.
  - A reply with `err` rejects with a `LiveError` that carries the code.
  - Two calls in flight resolve by `id`, in either order of reply.
  - `subscribe` sends `subscribe` with `sub: 1` at once and returns synchronously. A state event and a binary message for `sub` 1 reach its callbacks. A message for an unknown `sub` is ignored.
  - `subscription.close()` sends `unsubscribe`, and later messages for that `sub` reach no callback.
  - `pushVideo` and `pushAudio` send one binary message each. After `close()`, or after the socket closed, they send nothing and do not throw.
  - After the socket closes, every promise in flight rejects with code `closed`, and so does each later call. Each live subscription gets `{ state: 'failed', reason: 'the session ended' }` once. `onLost` runs once.
  - `close()` sends `close`, closes the socket, and `onLost` does not run.

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file and `npx tsc --noEmit`. Expected: PASS.**
- [ ] **Step 5: Commit** `feat(ui): LiveMediaApi over a WebSocket`.

### Task 10: The client against the real bridge

**Files:**
- Create: `ui/live-bridge/live-bridge.e2e.test.ts`, `ui/live-bridge/vitest.config.ts`
- Modify: `ui/package.json` (script `test:live-bridge`), root `package.json` (`test:weave-live` runs both crates' suites, `test:live-bridge` forwards to `ui`)

This test is outside `ui/src`, so `verify` does not run it. It needs the Rust shell.

- [ ] **Step 1: Write the test**

It starts `cargo run --manifest-path crates/weave-live-bridge/Cargo.toml --example bridge` twice and reads each first line. It builds two clients with `liveMediaOver` and Node's global `WebSocket`. Seat A opens 320x180 at 15 fps, admits B and pushes a moving pattern and a tone for 20 s. Seat B subscribes with `maxHeight: 180`.
Assertions: B's states are `connecting` then `connected`. B gets at least 30 frames of 320x180 with 86400 bytes each and at least 100 audio blocks of 960 samples. `subscription.stats()` reports `path: 'direct'`. After A's `close()`, B gets `failed`.

- [ ] **Step 2: Run** `nix develop .#irohLiveSpike -c npm run test:live-bridge`. Expected: PASS. If it fails, the defect is in Task 6, 7 or 9. Fix it there with a unit test first.
- [ ] **Step 3: Commit** `test: the live media client against two real bridges`.

---

## Part D: the stand-alone app

### Task 11: The app starts the bridge and the host offers `liveMedia`

**Files:**
- Modify: `apps/standalone/src-tauri/Cargo.toml`, `Cargo.lock`, `build.rs`, `capabilities/default.json`, `tauri.conf.json`, `src/lib.rs`
- Create: `apps/standalone/src-tauri/src/live.rs`
- Modify: `ui/src/host/standalone-host.ts`, `flake.nix`, root `package.json`, `apps/standalone/package.json`
- Test: `ui/src/host/__tests__/standalone-host.test.ts`, `ui/src/__tests__/standalone-csp.test.ts`

**Interfaces:**
- Consumes: `weave_live_bridge::{Bridge, BridgeConfig}`, `liveMediaOver`.
- Produces, in `live.rs`:

```rust
#[derive(Clone, Serialize)] pub struct LiveEndpoint { pub url: String, pub token: String }
pub struct LiveState(pub std::sync::Mutex<Option<LiveEndpoint>>);
/// The bridge's relay: the conductor's relay URL, or none if it is empty.
pub fn bridge_relay(relay_url: &str) -> Option<String>;
#[tauri::command] pub fn live_endpoint(state: State<'_, LiveState>) -> Option<LiveEndpoint>;
```

- Produces, in `standalone-host.ts`: `connectStandaloneHost` asks `live_endpoint` once. If it returns an endpoint, the host has `liveMedia`. If it returns `null` or rejects, the host has none.

Steps:

- [ ] **Step 1: Take trunk.** If `origin/main-0.7` moved under `apps/standalone`, merge it into the branch. Never rebase.
- [ ] **Step 2: Write the failing page tests.** In `standalone-host.test.ts`: a bridge whose `live_endpoint` resolves `{ url, token }` gives a host with `liveMedia`. One that resolves `null` gives a host without it. One that rejects gives a host without it and no thrown error. In `standalone-csp.test.ts`: `connect-src` contains `ws://127.0.0.1:*`.
- [ ] **Step 3: Run them and see them fail.**
- [ ] **Step 4: Implement the page side and the configuration.** Add `ws://127.0.0.1:*` to `connect-src`. Add `live_endpoint` to `build.rs` and `allow-live-endpoint` to the capability.
- [ ] **Step 5: Implement the Rust side.**
  - `Cargo.toml`: feature `live = ["dep:weave-live-bridge"]`, off by default. Features `live-vaapi` and `live-nvidia` forward to the crates. The dependency is a path, `../../../crates/weave-live-bridge`. Add:

    ```toml
    [patch."https://github.com/n0-computer/iroh-live"]
    iroh-live = { git = "https://github.com/lightningrodlabs/iroh-live", rev = "24d342eb4b026670d446762ee1671e8d2d560c8e" }
    ```

    If Cargo wants one patch line per iroh-live workspace crate, add each. `spikes/iroh-live/with-holochain/Cargo.toml` shows the set that resolved.
  - `live.rs`: unit test first for `bridge_relay` (`""` gives `None`, a URL gives `Some`). With the feature on, `setup` starts the bridge with `bridge_relay(&network_in_use.relay_url)` and stores its endpoint. With the feature off, the state stays `None`. The command exists in both builds.
  - `flake.nix`: add `devShells.tauriLive` with the contents of `irohLiveSpike`, without the word "throwaway". Keep `irohLiveSpike` until the spikes are deleted.
  - Scripts: `start:standalone:live` runs `tauri dev --features live`.
- [ ] **Step 6: Build and test.**
  Run: `nix develop .#tauriLive -c cargo test --manifest-path apps/standalone/src-tauri/Cargo.toml --features live`
  Run: `nix develop .#tauri -c cargo check --manifest-path apps/standalone/src-tauri/Cargo.toml`
  Expected: both succeed. The second proves that the default build still compiles on the new lock.
  Record in the commit message the iroh and serde versions from `cargo tree -i iroh` and `cargo tree -i serde`.
- [ ] **Step 7: Run two seats on the new lock.** Build the happ in the default shell (`npm run build:happ`). Start two dev seats with `npm run start:standalone:live`. Join one space and one room on both.
  Expected: each seat shows the other as present, and signals video arrives. In each page's console, `await host.liveMedia.open({ roomKey: 'x', video: { width: 640, height: 360, fps: 15 } })` resolves with a 64-character `endpointId`.
  If this step is not run, write "not run" in the spec's Section 12 and in the final report. Do not write that it passed.
- [ ] **Step 8: Run `nix develop -c npm run verify`. Expected: PASS.**
- [ ] **Step 9: Commit** `feat(standalone): start the live media bridge and offer liveMedia (feature live, off by default)`.

### Task 12: Doc sync

**Files:**
- Create: `crates/weave-live-bridge/README.md`
- Modify: `crates/weave-live/README.md`, the spec, `CLAUDE.md`

- [ ] **Step 1: Bridge README.** State what the crate is and give the test command. Copy the connection rules of Task 6. Name both fixtures as the pins of the format. List the constants with what each serves. End with "Not covered by the tests".
- [ ] **Step 2: Spec.** Mark Stage 2 landed with the date and paths. Replace the interface block of Section 7.2 with the one of Task 8, and state each difference in one line. Mark each of the nine review items done or not done. In Section 10, add three declared changes. The lock moves kitsune2 to iroh 1.7.0 for every build of the stand-alone app. The CSP allows `ws://127.0.0.1:*`. A seat's origin holds its local addresses. In Section 12, list what was not run.
- [ ] **Step 3: `CLAUDE.md`.** Add one fact bullet for Stages 1 and 2 under "True today", by that section's rules: dated, each present-tense claim names its file or test, no counts.
- [ ] **Step 4: Run** `nix develop -c npm run verify`, both crates' suites and `npm run test:live-bridge`. Expected: PASS.
- [ ] **Step 5: Commit** `docs: iroh-live Stage 2, bridge and stand-alone host`.

Then an adversarial review by a session that did not write the branch, with the Review Focus list above.
