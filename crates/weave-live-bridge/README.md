# weave-live-bridge

A Rust crate that serves `weave-live` (`crates/weave-live`) to a page over a WebSocket on this machine. The page publishes raw audio and video through it and reads the media of other seats. The crate knows nothing about Presence or Tauri. The design is `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Section 7.2.

The stand-alone app starts one bridge with the cargo feature `live` (`apps/standalone/src-tauri/src/live.rs`). The page's client is `ui/src/host/live-media-client.ts`.

## Test

Run from the repository root:

```bash
nix develop .#tauriLive -c cargo test --manifest-path crates/weave-live-bridge/Cargo.toml
nix develop .#tauriLive -c npm run test:live-bridge
```

The first command runs the crate's tests. The second runs the page's client against two bridge processes (`ui/live-bridge/live-bridge.e2e.test.ts`). Inside that shell, `npm run test:weave-live` runs the tests of both crates. None of these is part of `npm run verify`, and no CI job runs them yet.

## API

```rust
let bridge = Bridge::start(BridgeConfig { relay_url }).await?;   // binds 127.0.0.1 on a free port
bridge.url();     // "ws://127.0.0.1:<port>"
bridge.token();   // 64 hex characters, new for each bridge
bridge.stop().await;
```

`examples/bridge.rs` starts a bridge with no relay. It prints one line, `{"url":"…","token":"…"}`, and runs until its standard input closes.

## Messages

A text message is JSON and carries control. A binary message carries one video frame or one audio block.

`fixtures/control.json` pins the JSON, and `fixtures/wire.json` pins the binary format. The Rust tests (`src/control.rs`, `src/wire.rs`) and the page's tests (`ui/src/host/__tests__/live-media-client.test.ts`, `ui/src/host/__tests__/live-wire.test.ts`) read the same two files. The Rust tests hold every case of both files. The page's tests hold every case of `wire.json` and most requests of `control.json`. They do not hold the `setMaxHeight` and `subStats` requests or the field names of the two stats replies, except `rttMs` of `subStats`, which the page parses (absent or not a number reads as `null`).

A request is `{"id": n, "op": "…", …}`. Its reply is `{"id": n, "ok": {…}}` or `{"id": n, "err": {"code": "…", "message": "…"}}`. A state event is `{"ev": "state", "sub": n, "state": "connecting|connected|failed|closed", "reason": "…"}`. A member with no value is left out.

A video frame whose width or height is zero or odd is refused in both directions (`src/wire.rs`). The page counts it as a bad message.

A binary message has 12 header bytes, little endian: the kind (1 video, 2 audio), a zero byte, the width (2 bytes), the height (2), two zero bytes, and the subscription number (4). The payload follows. Video is one I420 frame of `width * height * 3 / 2` bytes. Audio is 960 samples of 48 kHz mono, as 32-bit floats. The page sends subscription 0. The bridge sends the number of the subscription that the media belongs to.

## Rules of a connection

- A connection whose `Origin` header names a web site gets no handshake (`origin_admitted` in `src/connection.rs`). The section "Who can connect" gives the rule.
- The bridge holds `MAX_CONNECTIONS` connections. One more is closed at once.
- The first message must be `hello` with the bridge's token. For any other first message, the bridge replies `bad-token` and closes the socket. A connection has `HELLO_TIMEOUT` to upgrade to a WebSocket and say hello. After that the bridge closes it.
- One session for each connection. `open` replies `{ endpointId, protocol, origin }`. A second `open` gets `already-open`. `open` refuses a video size that is zero, odd or above 1920x1080.
- The bridge keeps a registry of its open sessions. `stop()` closes every one before it returns (pinned by `stop_closes_a_registered_session_before_it_returns`, `src/server.rs`).
- Every other request before `open` gets `not-open`.
- The session lives as long as the socket. If the socket ends, the bridge closes the session. The `close` request does the same and then ends the socket.
- The page chooses each subscription number. A number in use gets `sub-in-use`, and an unknown number gets `unknown-sub`.
- A binary message from the page is decoded and pushed to the session. It never gets a reply. A message that does not decode is counted in `badMessages`. A push that the session refuses is counted in `pushErrors`, and so is a push before `open`.
- Each event of a subscription becomes a state event or a binary message with that subscription's number.
- Replies and state events are never dropped, and the writer sends them before media.
- Media for the page waits in a queue of `MEDIA_QUEUE` messages. If the queue is full, the new message is dropped and counted in `mediaDropped`.
- `stats` replies `{ videoFramesPushed, audioBlocksPushed, encoder, sourceFps, pushErrors, badMessages, mediaDropped }`.
- `subStats` replies the fields of `weave_live::SubscriptionStats` in camelCase, with `path` as `direct`, `relay` or `unknown`.

## Error codes

`bad-request`, `bad-token`, `not-open`, `already-open`, `closed`, `bad-id`, `bad-media`, `bind`, `publish`, `unknown-sub`, `sub-in-use`. `Code` in `src/control.rs` is the list.

## Constants

None of these is a liveness threshold.

- `HELLO_TIMEOUT` (5 s, `src/connection.rs`): how long a new connection has to upgrade and say hello. It serves the handshake.
- `MAX_CONNECTIONS` (16, `src/server.rs`): the connections one bridge holds. It bounds what programs on this machine can make the bridge hold before a hello.
- `MEDIA_QUEUE` (16, `src/connection.rs`): the media messages that can wait for the page. It bounds how late media reaches a slow page.
- `MAX_MESSAGE_BYTES` (`src/wire.rs`): the header plus one 1920x1080 I420 frame. A larger binary message is counted as bad.
- `SOCKET_MESSAGE_LIMIT` (two times `MAX_MESSAGE_BYTES`, `src/connection.rs`): the WebSocket library ends the connection above this size.
- `MAX_DIRECT_ADDRS` (8, `src/control.rs`): the direct addresses of an origin that `subscribe` accepts. A peer sends the origin, so a longer list is refused. It bounds what a peer can make us dial.
- `AUDIO_SAMPLES` (960, `src/wire.rs`): the samples in one audio block, 20 ms at 48 kHz.

## Who can connect

The bridge listens on 127.0.0.1 only. Any program on the machine can open the socket, so the token is what admits a page. The stand-alone app gives the token to its main window only, through the command `live_endpoint`.

A web page in the user's browser can also reach a port of this machine. A browser sets the `Origin` header, and a page cannot change it. So the bridge refuses the handshake if the header names `http` or `https` on a host that is not this machine, or if it is `null`. It admits a connection with no header, with a custom scheme such as `tauri://localhost`, or with `http` on `localhost`, a `.localhost` name, `127.0.0.1` or `::1`.

Before the hello, one connection can make the bridge hold one message of up to `SOCKET_MESSAGE_LIMIT`. The WebSocket library has no call to raise the limit after the hello, so the limit is the same before and after it. With `MAX_CONNECTIONS`, programs on this machine can make the bridge hold about 100 MB.

## Not covered by the tests

- A message above `SOCKET_MESSAGE_LIMIT`. The library ends the socket, and with it the session.
- The `Origin` header that the app's page sends on macOS and Windows. If a webview sends `null` for the app's page, the bridge refuses the app. On Linux (WebKitGTK) a dev build and a `tauri build --debug` binary were admitted, in one run by hand each on 2026-12-15.
- A bridge that is dropped without `stop()`. That `stop()` closes every session is pinned by `stop_closes_a_registered_session_before_it_returns` (`src/server.rs`). `a_reader_fails_soon_after_stop` only checks the outcome: a reader failed about 3.8 s after `stop` on 2026-12-15, with or without the close.
- The order of control before media in the writer. No test fails if it is removed.
- A page that pushes faster than the bridge reads. The page's client does not bound its send buffer.
- The `vaapi` and `nvidia` features. The tests run the software codec.
- A relay. Every test runs two bridges on one machine with no relay.
- Two pages with open sessions on one bridge at the same time.
- The page's client inside the stand-alone app. The page tests use a fake socket, and the end-to-end test uses Node's WebSocket. One run by hand on 2026-12-15 opened a session from a dev seat's console with a plain WebSocket.
