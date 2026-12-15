# weave-live

A Rust crate that carries live audio and video between seats of one room over iroh-live. It knows nothing about Presence, Tauri, Electron or Holochain. The design is `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Sections 7.1 to 7.3.

iroh-live is a preview with no crates.io release. The crate pins git revision `87e698e4270fb387bc92ee43e0bab2c2857b1104`. `PROTOCOL` names that revision, and two seats use the carrier with each other only if their `PROTOCOL` strings are equal.

## Test

Run from the repository root:

```bash
nix develop .#irohLiveSpike -c cargo test --manifest-path crates/weave-live/Cargo.toml
```

`npm run test:weave-live` runs the same command. A first build takes about ten minutes. The tests are not part of `npm run verify` and no CI job runs them yet.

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
- A source is published at its own size and at each of 320x180 and 640x360 that is under its height (`ladder_for`).
- A reader plays the tallest rendition at or under its height limit, or the lowest one if every rendition is taller (`pick_rendition`).
- The n0 address lookup is never used. A subscriber gets the origin's relay URL and direct addresses from the host.
- A subscription is `Connected` after a session to the origin is up and its catalog (the list of its tracks) was read. This does not depend on media bytes.
- Received frames and blocks carry `capture_micros` 0. The broadcast re-anchors timestamps, so the sender's capture time does not arrive.

## Constants

None of these is a liveness threshold.

- `PLAYOUT_DELAY_MIN` (60 ms) and `PLAYOUT_DELAY_MAX` (100 ms): the player's hold.
- `JOIN_INTERVAL` (1 s): the keyframe interval, which is how long a new reader waits for a picture.

## Measured

- A subscription to an origin that cannot be reached fails after 30.0 s. That is the library's own dial limit, and the crate adds no timeout. Measured 2026-12-15 by `an_unreachable_origin_fails_once_and_ends`.

## Not covered by the tests

- A relay path. Every test uses direct addresses on one machine.
- A hardware codec. The tests assert the software codec `openh264`.
- A real network, and more than three sessions.
- `set_publishing` turned on again after it was turned off.
