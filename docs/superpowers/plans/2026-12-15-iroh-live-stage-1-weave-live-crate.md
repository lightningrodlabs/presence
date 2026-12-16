# iroh-live Stage 1: the `weave-live` crate, implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Rust crate that opens one iroh-live session per room visit. It publishes pushed audio and video to an audience and reads the broadcasts of other seats. Its tests run two or three sessions in one process.

**Architecture:** The crate wraps iroh-live at one pinned revision behind the shape of the seam in spec Section 7.2 (`Session`, `Subscription`). Every decision is a pure function in its own module (`ladder`, `rendition`, `audience`, `path_kind`, `endpoint_plan`). `session.rs` and `subscription.rs` only execute those decisions against iroh-live.

**Tech Stack:** Rust 2021, iroh 1.7, iroh-live at git revision `87e698e4270fb387bc92ee43e0bab2c2857b1104` (feature `media`), tokio. Shell: `nix develop .#irohLiveSpike`.

**Spec:** `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md` (Sections 7.1 to 7.3, 8 and 9). Measurements: `spikes/iroh-live/RESULTS.md`. API examples: `spikes/iroh-live/node/src/main.rs`.

## Global Constraints

- The crate has no knowledge of Presence, Tauri, Electron or Holochain (spec 7.1 item 1). It names no agent key and no room concept beyond an opaque `room_key` string.
- iroh-live is a git dependency at the revision above, from `https://github.com/n0-computer/iroh-live`. The crate does not use the lowered `serde` floor. Stage 2 applies that as a `[patch]` in the stand-alone app's Cargo workspace.
- The crate lives at `crates/weave-live/` and is its own Cargo workspace (an empty `[workspace]` table), like `apps/standalone/src-tauri`. The root `Cargo.toml` excludes it.
- One endpoint and one node per `Session`. The endpoint key is new per session and is never stored. Two sessions in one process share nothing.
- Media is named by origin, not by link (spec Section 9 item 1). No public type names a connection.
- Video frames are I420 in both directions. Audio is 48 kHz mono `f32`, 960 samples per block.
- The crate does not use iroh-live tickets, gossip rooms or the n0 address lookup (spec 7.3).
- No new timeout. A failed dial or subscription ends by the library's own error. Three named constants exist, all declared not liveness. `PLAYOUT_DELAY_MIN` (60 ms) and `PLAYOUT_DELAY_MAX` (100 ms) are the player's hold, with the values of every Stage 0 run. `JOIN_INTERVAL` (1 s) is the keyframe interval, as in the spike.
- Decisions are pure functions with table tests and no mocks. A `match` over an enum has no wildcard arm.
- Run every command from the repository root as `nix develop .#irohLiveSpike -c <command>`. The test command for the whole crate is `cargo test --manifest-path crates/weave-live/Cargo.toml`.
- Commits carry no attribution lines. Stage files by name.

## Review Focus

1. A pushed video frame whose size differs from the configured size. Expected: `push_video` returns `Error::FrameSize` and sends nothing. Test in Task 3.
2. A push or a subscribe after `close`. Expected: `Error::Closed`, no panic. Test in Task 3.
3. A subscription to an origin that is not reachable. Expected: one `State(Failed { reason })` event, then the event stream ends. No frame event. Test in Task 5.
4. `set_max_height` below the lowest rendition. Expected: the lowest rendition plays. Test in Task 5 (`pick_rendition` table).
5. An audience change while a reader is connected. Expected: a removed reader stops receiving within 2 s and an added one starts within 2 s (Stage 0 measured 1 s). Test in Task 4.

## File Structure

```
crates/weave-live/
  Cargo.toml
  README.md
  src/lib.rs            re-exports, PROTOCOL, Error
  src/types.rs          I420Frame, AudioBlock, Origin, VideoConfig, SessionConfig
  src/ladder.rs         ladder_for (pure)
  src/rendition.rs      pick_rendition (pure)
  src/audience.rs       Audience (pure set with a change report)
  src/endpoint_plan.rs  endpoint_plan (pure): relay, lookup, direct paths
  src/path_kind.rs      path_kind (pure)
  src/session.rs        Session
  src/subscription.rs   Subscription, SubscriptionEvent, SubscriptionState
  tests/common/mod.rs   pattern frames, tone blocks, two_sessions()
  tests/exchange.rs     Task 3
  tests/audience.rs     Task 4
  tests/renditions.rs   Task 5
  tests/stats.rs        Task 6
```

---

### Task 1: Crate scaffold, types and the two pure ladders

**Files:**
- Create: `crates/weave-live/Cargo.toml`, `src/lib.rs`, `src/types.rs`, `src/ladder.rs`, `src/rendition.rs`
- Modify: root `Cargo.toml` (add `crates/weave-live` to `exclude`)

**Interfaces:**
- Produces:

```rust
pub const PROTOCOL: &str;                       // "moq-lite-07+iroh-live-87e698e"
pub struct I420Frame { pub width: u32, pub height: u32, pub data: Vec<u8>, pub capture_micros: u64 }
pub struct AudioBlock { pub samples: Vec<f32>, pub capture_micros: u64 }   // 960 samples
pub struct VideoConfig { pub width: u32, pub height: u32, pub fps: u32 }
pub struct Rung { pub name: String, pub width: u32, pub height: u32 }
pub fn ladder_for(source: &VideoConfig) -> Vec<Rung>;
pub fn pick_rendition(available: &[(String, u32)], max_height: u32) -> Option<String>;
#[derive(thiserror::Error)] pub enum Error { Closed, FrameSize { expected: (u32, u32), got: (u32, u32) }, AudioBlockSize { got: usize }, Bind(String), Publish(String), Subscribe(String) }
```

- [ ] **Step 1: Write `Cargo.toml`.** Package `weave-live`, version `0.0.0`, `publish = false`, empty `[workspace]`. Dependencies: `iroh = { version = "1.7", default-features = false }`, `iroh-live` (git, the pinned `rev`, `features = ["media"]`), `tokio = { version = "1", features = ["full"] }`, `bytes = "1"`, `n0-future = "0.3"`, `thiserror = "2"`. Features: `vaapi = ["iroh-live/vaapi"]`, `nvidia = ["iroh-live/nvidia"]`, no default features.
- [ ] **Step 2: Write the failing tests** as unit tests in `ladder.rs` and `rendition.rs`.

```rust
// ladder.rs
#[test] fn ladder_rungs_are_the_standard_heights_at_or_under_the_source() {
    let h = |w, h| ladder_for(&VideoConfig { width: w, height: h, fps: 30 })
        .iter().map(|r| (r.width, r.height)).collect::<Vec<_>>();
    assert_eq!(h(1280, 720), [(320, 180), (640, 360), (1280, 720)]);
    assert_eq!(h(640, 360), [(320, 180), (640, 360)]);
    assert_eq!(h(320, 180), [(320, 180)]);
    assert_eq!(h(854, 480), [(320, 180), (640, 360), (854, 480)]);   // the source is the top rung
    assert_eq!(h(160, 90), [(160, 90)]);                               // a source under 180 is its own rung
}
#[test] fn rung_names_are_the_height_with_p() {
    let names: Vec<_> = ladder_for(&VideoConfig { width: 1280, height: 720, fps: 30 }).into_iter().map(|r| r.name).collect();
    assert_eq!(names, ["180p", "360p", "720p"]);
}
// rendition.rs
#[test] fn picks_the_tallest_rendition_at_or_under_the_limit() {
    let a = [("180p".to_string(), 180), ("360p".into(), 360), ("720p".into(), 720)];
    assert_eq!(pick_rendition(&a, 720).as_deref(), Some("720p"));
    assert_eq!(pick_rendition(&a, 400).as_deref(), Some("360p"));
    assert_eq!(pick_rendition(&a, 180).as_deref(), Some("180p"));
    assert_eq!(pick_rendition(&a, 90).as_deref(), Some("180p"));     // under the lowest: the lowest
    assert_eq!(pick_rendition(&[], 720), None);
}
```

- [ ] **Step 3: Run.** `cargo test --manifest-path crates/weave-live/Cargo.toml`. Expected: FAIL, the functions do not exist.
- [ ] **Step 4: Implement** `types.rs`, `ladder_for`, `pick_rendition`, `Error` and `PROTOCOL`. Standard rungs are 320x180 and 640x360. If a standard rung's height is under the source height, the ladder has that rung. If not, it does not.
- [ ] **Step 5: Run.** Same command. Expected: PASS.
- [ ] **Step 6: Commit.** `git add Cargo.toml crates/weave-live && git commit -m "feat(weave-live): crate scaffold, frame types and the rendition ladder"`. Commit `crates/weave-live/Cargo.lock`.

### Task 2: Endpoint plan and `Session::open`

**Files:**
- Create: `src/endpoint_plan.rs`, `src/session.rs`, `tests/common/mod.rs`
- Modify: `src/lib.rs`, `src/types.rs`

**Interfaces:**
- Consumes: `VideoConfig`, `Error` (Task 1).
- Produces:

```rust
pub struct SessionConfig { pub room_key: String, pub relay_url: Option<String>, pub video: VideoConfig }
pub struct Origin { pub endpoint_id: String, pub relay_url: Option<String>, pub direct_addrs: Vec<std::net::SocketAddr> }
pub struct EndpointPlan { pub relay: Option<String>, pub n0_lookup: bool, pub direct_paths: bool }
pub fn endpoint_plan(relay_url: Option<&str>) -> EndpointPlan;
impl Session {
    pub async fn open(config: SessionConfig) -> Result<Session, Error>;
    pub fn endpoint_id(&self) -> String;
    pub fn origin(&self) -> Origin;        // this session as others address it, with its bound direct addresses
    pub async fn close(&self);
}
// tests/common/mod.rs
pub async fn open(room: &str, w: u32, h: u32, fps: u32) -> Session;   // relay_url: None
```

- [ ] **Step 1: Write the failing tests.**

```rust
// endpoint_plan.rs
#[test] fn the_plan_never_uses_the_n0_lookup_and_always_allows_direct_paths() {
    assert_eq!(endpoint_plan(Some("https://relay.example./")), EndpointPlan { relay: Some("https://relay.example./".into()), n0_lookup: false, direct_paths: true });
    assert_eq!(endpoint_plan(None), EndpointPlan { relay: None, n0_lookup: false, direct_paths: true });
}
// tests/exchange.rs
#[tokio::test] async fn two_sessions_in_one_process_have_different_endpoint_ids() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    assert_ne!(a.endpoint_id(), b.endpoint_id());
    assert_eq!(a.endpoint_id().len(), 64);
    assert!(!a.origin().direct_addrs.is_empty());
    a.close().await; b.close().await;
}
#[tokio::test] async fn a_bad_relay_url_is_a_bind_error() {
    let r = Session::open(SessionConfig { room_key: "r".into(), relay_url: Some("not a url".into()), video: VideoConfig { width: 320, height: 180, fps: 15 } }).await;
    assert!(matches!(r, Err(Error::Bind(_))));
}
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `Session::open` executes the plan in this order:
  - `EndpointConfig::default().apply(Builder::empty())`, then `clear_address_lookup()`.
  - A `MemoryLookup` that the session keeps. Task 3 adds origins to it.
  - If the plan has a relay, `RelayMode::custom([url])`. If not, relays are off.
  - `Node::new(endpoint, config)`, then `node.mount(Router::builder(endpoint)).spawn()`.
  - The broadcast name comes from a pure `broadcast_name(room_key) -> String`. It is the hex of the first 16 bytes of the key's SHA-256, so it is a legal path segment. Add `sha2 = "0.10"`.
  - Add the test of `broadcast_name`: two keys give two names, one key gives one name, and the name is 32 hex characters.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(weave-live): endpoint plan and Session::open`.

### Task 3: Publish and subscribe, the exchange test

**Files:**
- Create: `src/subscription.rs`, `tests/exchange.rs` (extend)
- Modify: `src/session.rs`, `tests/common/mod.rs`

**Interfaces:**
- Consumes: Task 2's `Session`, `Origin`.
- Produces:

```rust
impl Session {
    pub fn push_video(&self, frame: I420Frame) -> Result<(), Error>;
    pub fn push_audio(&self, block: AudioBlock) -> Result<(), Error>;
    pub async fn set_publishing(&self, audio: bool, video: bool) -> Result<(), Error>;
    pub fn subscribe(&self, origin: Origin, max_height: u32) -> Subscription;   // never blocks
}
pub enum SubscriptionState { Connecting, Connected, Failed { reason: String }, Closed }
pub enum SubscriptionEvent { State(SubscriptionState), Video(I420Frame), Audio(AudioBlock) }
impl Subscription {
    pub async fn next(&mut self) -> Option<SubscriptionEvent>;   // None after Failed or Closed
    pub fn set_max_height(&self, h: u32);
    pub fn close(&self);
}
// tests/common/mod.rs
pub fn pattern(w: u32, h: u32, n: u64) -> I420Frame;      // valid I420, capture_micros = now
pub fn tone(n: u64) -> AudioBlock;                         // 960 samples of 440 Hz
pub fn pump(s: &Session, w: u32, h: u32, fps: u32) -> tokio::task::JoinHandle<()>;   // pushes video and audio until aborted
pub async fn collect(sub: &mut Subscription, for_ms: u64) -> (Vec<SubscriptionState>, Vec<I420Frame>, usize /* audio blocks */);
```

- [ ] **Step 1: Write the failing tests** in `tests/exchange.rs`.

```rust
#[tokio::test] async fn b_receives_the_video_and_audio_that_a_pushes() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (states, frames, audio) = common::collect(&mut sub, 6000).await;
    assert!(matches!(states.first(), Some(SubscriptionState::Connecting)));
    assert!(states.iter().any(|s| matches!(s, SubscriptionState::Connected)));
    assert!(frames.len() >= 45, "got {}", frames.len());                // 6 s at 15 fps is 90
    assert!(frames.iter().all(|f| (f.width, f.height) == (320, 180) && f.data.len() == 320 * 180 * 3 / 2));
    assert!(audio >= 100, "got {audio}");                               // 6 s is 300 blocks
    pump.abort(); a.close().await; b.close().await;
}
#[tokio::test] async fn a_frame_of_the_wrong_size_is_refused() {
    let a = common::open("room", 320, 180, 15).await;
    a.set_publishing(false, true).await.unwrap();
    assert!(matches!(a.push_video(common::pattern(640, 360, 0)), Err(Error::FrameSize { expected: (320, 180), got: (640, 360) })));
    let mut bad = common::tone(0); bad.samples.truncate(100);
    assert!(matches!(a.push_audio(bad), Err(Error::AudioBlockSize { got: 100 })));
}
#[tokio::test] async fn nothing_is_published_until_set_publishing_and_nothing_works_after_close() {
    let a = common::open("room", 320, 180, 15).await;
    assert!(a.push_video(common::pattern(320, 180, 0)).is_ok());        // dropped, not an error: capture can start first
    a.close().await;
    assert!(matches!(a.push_video(common::pattern(320, 180, 0)), Err(Error::Closed)));
    assert!(matches!(a.set_publishing(true, true).await, Err(Error::Closed)));
}
#[tokio::test] async fn video_off_stops_frames_and_keeps_audio() {
    // a publishes both, b connects, then a.set_publishing(true, false):
    // in the 3 s after a 1 s settle, b receives 0 video frames and >= 50 audio blocks.
}
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Publish: `LiveLayout::default().publish(&node, &broadcast_name)` gives the `LocalBroadcast`. `set_publishing(_, true)` calls `VideoSource::push(format)` and `broadcast.set_video(source, encoding)`, where the encoding is `VideoEncoding::single` or `::ladder` of `ladder_for(&config.video)` with `config.join = JOIN_INTERVAL` on each rendition. `set_publishing(_, false)` calls `clear_video()`. Audio is the same with `AudioSource::push`, `AudioEncoding::voice()` and `clear_audio()`. A push while a kind is off is dropped.
  - Timestamps: `iroh_live::moq_net::Timestamp::from_micros(capture_micros)`.
  - Subscribe: add the origin to the session's `MemoryLookup` (`EndpointAddr::new(id)` with the relay URL and the direct addresses). Spawn one task per subscription. It emits `Connecting`, calls `node.subscribe_ticket(&BroadcastTicket::at(peer, layout.path(peer, &broadcast_name)?))`, then `remote_broadcast().catalog_within(..)` is not used: wait on `catalog()` until it is `Some`, emit `Connected`, then `play(PlayerConfig::default().with_latency(Delay { min: PLAYOUT_DELAY_MIN, max: PLAYOUT_DELAY_MAX }).with_audio(AudioMode::Decode))` and forward `video_frames()` (as `surface.to_i420()`) and `audio_frames()`. An error at any point emits `Failed { reason }` and ends the task. `close()` emits `Closed`.
  - The events go through a bounded channel of 8. If it is full, a video frame is dropped and a state event waits. Record the drop count for Task 6.
- [ ] **Step 4: Run.** Expected: PASS. If `b_receives...` gets frames but no `Connected`, the catalog watch is the defect, not the test.
- [ ] **Step 5: Commit.** `feat(weave-live): publish pushed media and read an origin's broadcast`.

### Task 4: Audience

**Files:**
- Create: `src/audience.rs`, `tests/audience.rs`
- Modify: `src/session.rs`

**Interfaces:**
- Produces:

```rust
pub struct AudienceChange { pub added: Vec<String>, pub removed: Vec<String> }
impl Audience { pub fn new() -> Self; pub fn replace(&mut self, ids: &[String]) -> AudienceChange; pub fn allows(&self, id: &str) -> bool; }
impl Session { pub fn set_audience(&self, endpoint_ids: &[String]) -> Result<(), Error>; }
```

- [ ] **Step 1: Write the failing tests.**

```rust
// audience.rs
#[test] fn replace_reports_exactly_what_changed() {
    let mut a = Audience::new();
    assert!(!a.allows("x"));                                            // empty audience: nobody reads
    let c = a.replace(&["x".into(), "y".into()]);
    assert_eq!((c.added, c.removed), (vec!["x".to_string(), "y".into()], vec![]));
    let c = a.replace(&["y".into(), "z".into()]);
    assert_eq!((c.added, c.removed), (vec!["z".to_string()], vec!["x".to_string()]));
    let c = a.replace(&["y".into(), "z".into(), "z".into()]);
    assert!(c.added.is_empty() && c.removed.is_empty());                // duplicates and no change
}
// tests/audience.rs: three sessions a, b, c in one room; a publishes and pumps.
#[tokio::test] async fn a_seat_outside_the_audience_reads_nothing() {
    // a.set_audience(&[b.id]). b's subscription: Connected and >= 20 frames in 4 s.
    // c's subscription: 0 frames in 4 s, and no Connected state.
}
#[tokio::test] async fn an_audience_change_takes_effect_within_two_seconds() {
    // a.set_audience(&[b.id]); b receiving. Then a.set_audience(&[c.id]).
    // c (subscribed again after the change) receives a frame within 2 s.
    // b receives 0 frames in the window from 2 s to 4 s after the change.
}
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The session holds `Arc<RwLock<Audience>>`. `Session::open` builds the node with `NodeConfig::default().with_policy(layout.policy().filter(move |request| audience.read().unwrap().allows(&request.peer().to_string())))`, as `audience` in the spike does. `set_audience` calls `replace` and then `node.reauthorize(id)` for each added and each removed id. The default audience is empty, so Task 3's tests must call `set_audience`: update `common::open` callers there in this task and say so in the commit.
- [ ] **Step 4: Run the whole crate.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(weave-live): a broadcast is readable by its audience only`.

### Task 5: Renditions and failure

**Files:**
- Create: `tests/renditions.rs`
- Modify: `src/subscription.rs`

**Interfaces:**
- Consumes: `pick_rendition` (Task 1), `Subscription::set_max_height` (declared in Task 3, a no-op until now).

- [ ] **Step 1: Write the failing tests.**

```rust
#[tokio::test] async fn the_height_limit_picks_the_rendition() {
    // a publishes 1280x720 at 15 fps with the ladder. b subscribes with max_height 180.
    // After Connected, every frame in the next 3 s is 320x180.
    // b's sub.set_max_height(720). Within 4 s a 1280x720 frame arrives, and no frame after it is smaller.
}
#[tokio::test] async fn an_unreachable_origin_fails_once_and_ends() {
    let b = common::open("room", 320, 180, 15).await;
    let gone = Origin { endpoint_id: "0".repeat(64), relay_url: None, direct_addrs: vec!["127.0.0.1:9".parse().unwrap()] };
    let mut sub = b.subscribe(gone, 180);
    let mut states = vec![];
    while let Some(e) = sub.next().await { if let SubscriptionEvent::State(s) = e { states.push(s) } else { panic!("media from nowhere") } }
    assert!(matches!(states.as_slice(), [SubscriptionState::Connecting, SubscriptionState::Failed { .. }]));
}
```

  If `"0".repeat(64)` is not a valid endpoint id, use the id of a session that was opened and closed.

- [ ] **Step 2: Run.** Expected: FAIL on the first test (frames are 1280x720). Record how long the second test takes. That time is the library's own dial limit. Write it in the crate README. Do not add a timeout.
- [ ] **Step 3: Implement.** After `Connected`, read the catalog's video renditions as `(name, height)`, call `pick_rendition`, and pass `RenditionMode::Pinned(name)` in `PlayerConfig::with_rendition`. `set_max_height` repeats the pick and calls `player.set_rendition`. A catalog update repeats the pick too.
- [ ] **Step 4: Run the whole crate.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(weave-live): the reader's height limit picks the rendition`.

### Task 6: Stats and path kind

**Files:**
- Create: `src/path_kind.rs`, `tests/stats.rs`
- Modify: `src/session.rs`, `src/subscription.rs`

**Interfaces:**
- Produces:

```rust
pub enum PathKind { Direct, Relay, Unknown }
pub fn path_kind(active: &[(bool /* is_ip */, bool /* is_relay */)]) -> PathKind;
pub struct PublishStats { pub video_frames_pushed: u64, pub audio_blocks_pushed: u64, pub encoder: Option<String>, pub source_fps: Option<f32> }
pub struct SubscriptionStats { pub path: PathKind, pub rendition: Option<String>, pub decoder: Option<String>, pub video_frames: u64, pub video_frames_dropped: u64, pub audio_blocks: u64, pub playout_delay_ms: Option<f64> }
impl Session { pub fn stats(&self) -> PublishStats; }
impl Subscription { pub async fn stats(&self) -> SubscriptionStats; }
```

- [ ] **Step 1: Write the failing tests.**

```rust
// path_kind.rs
#[test] fn an_active_ip_address_is_direct_and_a_relay_alone_is_relay() {
    assert!(matches!(path_kind(&[(true, false)]), PathKind::Direct));
    assert!(matches!(path_kind(&[(true, false), (false, true)]), PathKind::Direct));
    assert!(matches!(path_kind(&[(false, true)]), PathKind::Relay));
    assert!(matches!(path_kind(&[]), PathKind::Unknown));
}
// tests/stats.rs: after 4 s of the Task 3 exchange,
//   a.stats(): video_frames_pushed >= 45, audio_blocks_pushed >= 150, encoder == Some("openh264")
//   sub.stats(): path == Direct, rendition == Some("180p"), decoder == Some("openh264"), video_frames >= 30, audio_blocks >= 100
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Path: `endpoint.remote_info(peer)` and its active addresses, as `watch` in the spike does at `spikes/iroh-live/node/src/main.rs` ("path_samples"). Encoder and decoder names: `broadcast.status()` and `player.status()`. Delay: `player.stats().latency`.
- [ ] **Step 4: Run the whole crate.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(weave-live): publish and subscription stats with the path kind`.

### Task 7: README, spec markers, gate

**Files:**
- Create: `crates/weave-live/README.md`
- Modify: `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md` (Section 8, Stage 1 line), root `package.json` (`verify`)

- [ ] **Step 1: Write the README.** It has these parts: what the crate is, the pinned revision, the test command, and the public API in one code block. It gives the dial-failure time that Task 5 measured. Its "Not covered" list names a relay path, a hardware codec and a real network. The tests use direct loopback addresses only.
- [ ] **Step 2: Mark the spec.** On the Stage 1 line of Section 8, write "landed" with the date and the crate path. List each seam member of Section 7.2 that the crate's API changes. One example: `subscribe` takes an `Origin` with addresses, not an id string.
- [ ] **Step 3: Decide the gate.** The crate's tests need the `irohLiveSpike` shell, and a first build takes about ten minutes. So they do not go into `npm run verify`. Add a root script `test:weave-live` that runs the crate's test command, and name it in the README. This is a recorded intention, not a gate (working agreement 5). Stage 2 links the crate into the app and adds the CI job.
- [ ] **Step 4: Run** `nix develop .#irohLiveSpike -c cargo test --manifest-path crates/weave-live/Cargo.toml` three times. Expected: PASS each time. A test that fails once in three is a finding, not noise.
- [ ] **Step 5: Commit.** `docs(weave-live): README, spec markers and the test script`.

After Task 7 the stage gets an adversarial review (working agreement 9). A session that did not write the stage reads the diff from the plan's base commit.
