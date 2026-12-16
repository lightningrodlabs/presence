# weave-live

A Rust crate that carries live audio and video between seats of one room over iroh-live. It knows nothing about Presence, Tauri, Electron or Holochain. The design is `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Sections 7.1 to 7.3.

iroh-live is a preview with no crates.io release. The crate pins git revision `87e698e4270fb387bc92ee43e0bab2c2857b1104`. `PROTOCOL` names that revision, and two seats use the carrier with each other only if their `PROTOCOL` strings are equal.

## Test

Run from the repository root:

```bash
nix develop .#tauriLive -c cargo test --manifest-path crates/weave-live/Cargo.toml
```

Inside that shell, `npm run test:weave-live` runs the same `cargo test`. A first build takes about ten minutes. The tests are not part of `npm run verify` and no CI job runs them yet.

## API

```rust
let session = Session::open(SessionConfig { room_key, relay_url, video: VideoConfig { width, height, fps } }).await?;
session.endpoint_id();                       // 64 hex characters, new for each session
session.origin();                            // this seat as others address it
session.set_audience(&[endpoint_id, ..])?;   // the only endpoints that can read us
session.set_publishing(audio, video).await?;
session.push_video(I420Frame { .. })?;       // the configured size only
session.push_audio(AudioBlock { .. })?;      // 960 samples of 48 kHz mono f32
session.stats();                             // PublishStats

let mut sub = session.subscribe(origin, max_height);   // never blocks
while let Some(event) = sub.next().await { .. }        // State, Video, Audio
sub.set_max_height(360);                               // picks the rendition
sub.stats().await;                                     // SubscriptionStats, with the path kind
sub.close();
session.close().await;
```

## Rules the crate keeps

- One endpoint and one node per session. The endpoint key is new for each session and is never stored.
- The audience is empty at first, so nobody can read a new session's broadcast.
- The audience limits who can read us. It does not limit whom we can read.
- `set_audience` takes ids in either letter case. It skips an id that does not parse, admits the rest, and returns the skipped ids.
- A subscription uses a relay only if the origin names this session's own relay. An origin that names another relay is refused with `Failed`.
- A session that is dropped closes as `close()` does.
- `set_publishing` applies both kinds or neither.
- A received frame that does not convert is lost and counted (`video_frames_failed`).
- A source is published at its own size and at each of the heights 180 and 360 that is under its height (`ladder_for`).
- A reader plays the tallest rendition at or under its height limit, or the lowest one if every rendition is taller (`pick_rendition`).
- The n0 address lookup is never used. A subscriber gets the origin's relay URL and direct addresses from the host.
- A subscription is `Connected` after a session to the origin is up and its catalog (the list of its tracks) was read. This does not depend on media bytes. The origin writes its catalog when it first publishes, so a reader of an origin that never published stays `Connecting`. An origin that turned its media off stays `Connected`.
- A reader outside the origin's audience stays `Connecting` and starts when the origin admits it.
- An origin that removes a reader from its audience ends that subscription with `Failed`. If the origin admits the reader again, the host must subscribe again. The same is true after the origin closes. The reason text does not tell these cases apart.
- A slow reader loses media. The event queue holds 8 events, and a video frame or audio block that finds it full is dropped and counted (`video_frames_dropped`, `audio_blocks_dropped`). State events are never dropped.
- A lower rung keeps the source's shape. A 640x480 source is published at 240x180, 480x360 and 640x480.
- Every received audio block has 960 samples of 48 kHz mono. The decoder's first frame is shorter, so the crate cuts the stream into whole blocks (`src/reblock.rs`). Audio in another format is dropped and counted.
- Received frames and blocks carry `capture_micros` 0. The broadcast re-anchors timestamps, so the sender's capture time does not arrive.

## Constants

None of these is a liveness threshold.

- `PLAYOUT_DELAY_MIN` (60 ms) and `PLAYOUT_DELAY_MAX` (100 ms): the player's hold.
- `JOIN_INTERVAL` (1 s): the keyframe interval, which is how long a new reader waits for a picture.
- The event queue length (8) and the player report interval (15 frames), both private to `src/subscription.rs`.

## Measured

- A subscription to an origin that cannot be reached fails after 30.0 s. That is the library's own dial limit, and the crate adds no timeout. Measured 2026-12-15 by `an_unreachable_origin_fails_once_and_ends`.

## Not covered by the tests

- A relay path. Every test uses direct addresses on one machine.
- A hardware codec. With the `vaapi` or `nvidia` feature on, the tests skip the codec name.
- That the n0 address lookup is off. No test in one process can show that no DNS query is made. The evidence is the `clear_address_lookup()` call in `src/session.rs`.
- A real network, and more than three sessions.
- `set_publishing` turned on again after it was turned off.
- `origin()` is a snapshot. After a network change the host must read it again and tell the readers.
