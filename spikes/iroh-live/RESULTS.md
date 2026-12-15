# iroh-live Stage 0 results

## Summary

Every row is one run on one Linux machine on 2026-12-14, unless its section says otherwise. No raw output was stored. A value within a few percent of a bar is "at the bar", not a pass.

| Spike | Bar | Measured | Result |
| --- | --- | --- | --- |
| S1 build and exchange | builds in the nix shell, two nodes exchange media | builds in the new `irohLiveSpike` shell, 100 frames of 1280x720 received | pass |
| S1 one binary | builds into the stand-alone app's binary with the fork's Holochain, and both work | as published: no, `serde` version conflict. With the `serde` floor of iroh-live lowered by one patch version: builds, and iroh-live works beside a started conductor. Two such processes held a direct kitsune2 connection on iroh 1.7.0 and exchanged about 50 messages each way. No zome-level traffic was shown | fail |
| S1 relay | the Holochain iroh relay carries iroh-live | Moss production relay only, no IP path, no n0 lookup: 900 frames, delay p50 76 ms, p99 102 ms | pass |
| S2 out, 1280x720 at 30 fps | under one core, under 20 ms p99 | Tauri: 41 to 56% CPU, 11 to 16 ms with the canvas read. Electron: 74 to 86% CPU, send 11 to 18 ms, 21 to 23 ms with the canvas read | Tauri pass. Electron at the bar |
| S2 in, 8 streams at 320x180 | same | I420: Tauri WebSocket 56%, Tauri Channel 84%, Electron port 38%. RGBA: Tauri Channel 110%, p99 24 ms | pass with I420. Tauri Channel fails with RGBA |
| S2 in, 8 streams at 640x360 | same | Tauri WebSocket: 100% (I420), 120% (RGBA). Tauri Channel: 172 to 274%. Electron port: 97 to 98%, 16 ms | at the bar or over it |
| S2, both directions in one run | not in the plan | not run. The rows add up to 99% (Tauri) and 112% (Electron) at 320x180, before any codec | open |
| S3 hardware codec | loads on the three desktop systems | Linux NVIDIA (NVENC, NVDEC): loads, encode side 6% of one core, 30.0 fps received. VA-API, macOS, Windows: not run | one of three systems |
| S3 software fallback | cost recorded | encode 20% of one core, decode 8%, at 1280x720. The watcher received 27.1 to 28.1 fps of 30 on every software run. Cause not looked for | recorded |
| Hidden window | media continues | 30 fps with the window minimized in both shells. `document.visibilityState` was not logged, so the run does not show that the engine treated the page as hidden. Audio was not tested | open |
| S2b page codec, encoded frames across the boundary | not in the plan | Electron: out 48% with the encode included, in 8 x 640x360 33% with the decode included. iroh-live published Chromium's H.264 as it is, and a native watcher decoded it. WebKitGTK: 90% out, worse than the raw path | solves the cost in Electron. Receive side end to end not run |
| Whole call, Tauri on Linux, 4 people | not in the plan | 640x360 at 15 fps: 49% of one core with the page as the source, 38% with the engine as the source, all frames arrive. 1280x720 at 30 fps on every stream: 162 to 202%, rates missed | viable at call quality. Not at 720p and 30 fps for every tile |
| Two machines | not in the plan | LAN and a cell hotspot, 1280x720 at 30 fps with audio: connects, direct path after the first second, 26.0 to 27.1 fps, median delay 68 to 131 ms. Moss relay only, 640x360 at 15 fps: 15.0 fps, median 100 ms, p99 199 ms | works on these two network pairs. A network where hole punching fails was forced, not found |
| S4 forwarding | not a gate | the library's relay forwards without a codec at 1.75% of one core | works |
| S5 Moss binding | not a gate | Moss already hands a main-process `MessagePort` to a Tool frame | recommendation: `sidecar`, provisional |

Gate (S1, S2, S3): fail. S1 one binary fails as published. S3 is unproven on two of the three desktop systems. The spec's anti-goal 2 (Section 4) is the rule that applies.

What can change that, each a decision for the owner. The S1 item passes with a one-line change in a fork of iroh-live, and it does not apply to a sidecar process. S3 needs a run on macOS and on Windows (commands in S3 Codecs).

Facts for the design. The raw frame format is I420. In Tauri the WebSocket has more headroom than the `Channel` (56% against 84% at 8 streams of 320x180), and the `Channel` fails at 640x360. The Electron out path has no margin.

Delay figures have a floor. The player holds each frame 60 to 100 ms (`node/src/main.rs`, `with_latency`), so a path delay inside that hold does not show. The figures rule out delays of seconds. They do not show that a relay or a forwarding node adds nothing.

One measured fact goes against an assumption of the round, with two limits. On this desktop CPU the software codec costs 20% of one core to encode one 1280x720 rendition. Limit one: that path delivered 27 to 28 fps, not 30. Limit two: the design has three renditions. A run with `--ladder` and one watcher cost 19%, because iroh-live encodes only the rendition that a watcher reads (status: `180p: Idle, 360p: Idle, 720p: Encoding`). Watchers on different renditions were not run. No laptop or phone was measured.

## Revision

iroh-live `87e698e4270fb387bc92ee43e0bab2c2857b1104` (newest commit of the default branch on 2026-12-14).

## Machine

Unless a section says otherwise: AMD Ryzen 7 5800X (8 cores, 16 threads), NVIDIA GeForce GTX 1650, Pop!_OS 22.04, kernel 7.1.1, X11. Date 2026-12-14.

## S1 Build and exchange

Command: `nix develop .#irohLiveSpike -c cargo build --release --manifest-path spikes/iroh-live/node/Cargo.toml`, features `media`, `capture`, `pipewire`, and the default `openh264`.

- The `tauri` shell does not build it. The first error is a missing `libpipewire-0.3`. The new shell `irohLiveSpike` in `flake.nix` adds `pipewire`, `alsa-lib`, `libva`, `libdrm`, `libgbm`, `nasm`, `clang` and `LIBCLANG_PATH`. (`sysstat` is there for `pidstat`.) The build was not tried with each library removed, so the list is an upper bound.
- iroh version that iroh-live resolved: 1.7.0. Its manifest asks for `1.7.0`. The stand-alone app locks iroh 1.6.0.
- Clean release build: 3 min 36 s wall, 27 min of CPU time.
- Release binary, not stripped: 73 MB.
- Pair on one machine (`ilspike publish`, then `ilspike watch <ticket>`): 100 frames of 1280x720, exit 0, 4.0 s wall from process start to the last frame. The test pattern carries no capture time, so this run has no delay figure.

## S1 One binary

Crate: `spikes/iroh-live/with-holochain`, a copy of `apps/standalone/src-tauri` with iroh-live added. Command: `cargo build --manifest-path spikes/iroh-live/with-holochain/Cargo.toml` in the spike shell.

The pinned revision as published does not resolve. First error, in full:

```
error: failed to select a version for `serde`.
    ... required by package `iroh-live-node v0.1.0 (https://github.com/n0-computer/iroh-live?rev=87e698e4270fb387bc92ee43e0bab2c2857b1104#87e698e4)`
    ... which satisfies git dependency `iroh-live-node` of package `iroh-live v0.1.0 (...)`
    ... which satisfies git dependency `iroh-live` of package `ilspike-with-holochain v0.0.0 (...)`
versions that meet the requirements `^1.0.229` are: 1.0.230

all possible versions conflict with previously selected packages

  previously selected package `serde v1.0.228`
    ... which satisfies dependency `serde = "=1.0.228"` of package `holochain_serialized_bytes v0.0.57`
    ... which satisfies dependency `holochain_serialized_bytes = "=0.0.57"` (locked to 0.0.57) of package `holochain v0.7.1 (https://github.com/lightningrodlabs/holochain?tag=holochain-0.7.1-mdns.16#e0f5760e)`
```

Holochain pins `serde` to exactly 1.0.228. Seven iroh-live crates ask for 1.0.229 or newer. No lock file change can satisfy both.

Probe past the plan (ledger ruling): `with-holochain/relax-iroh-live.sh` makes a copy of the same revision with that floor lowered to 1.0.228, and the crate depends on the copy by path.

- With the lowered floor the lock file resolves with no other conflict, and the debug build passes (10 min 43 s wall for the first build).
- One iroh version in the lock file: 1.7.0. kitsune2 asks for `iroh = "1.5.0"`, so it moves up with iroh-live. Against the stand-alone app's lock file, 18 packages changed: `iroh`, `iroh-base`, `iroh-dns`, `iroh-relay`, `noq`, `noq-proto` and `noq-udp` went from 1.6.0 to 1.7.0, and the rest are cipher crates.
- Consequence: Holochain in that binary runs on an iroh version that the Moss fork does not ship. No Holochain test ran on it here.
- Not tried: an older iroh-live revision whose floor is 1.0.228 or lower.

Two endpoints in one process. The copy's `src/lib.rs` joins a space after the conductor is ready (so kitsune2 binds its endpoint), then binds an iroh-live endpoint and publishes the test pattern. Run: the debug binary with `ILSPIKE_RELEASE_NET=1` (release network configuration) and `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` set to an empty directory. No UI server ran, so the window showed no page.

- The space joined. The process held four UDP sockets besides mDNS: two for iroh-live (`0.0.0.0:39340`, `[::]:58540`, the ones it logged) and two others (`0.0.0.0:47355`, `[::]:54803`).
- `ilspike watch <ticket>` from a second process: 100 frames at 30.0 fps, exit 0.
- The app log shows no bind or socket error. Its warnings are `NoPeersForLocation` (no other agent in the space) and the software encoder notice.
- Two such processes, 2026-12-15. Command: two copies of the debug binary, each with `ILSPIKE_RELEASE_NET=1` and its own `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`, for 100 s on this machine. Both join the same space. Each prints `Runtime::dump_network_stats` every 10 s (`ILSPIKE net`).
  - Each seat held one kitsune2 connection, to the other seat's key, with `backend: "iroh"` and `is_direct: true`. At the last sample seat 1 counted 52 messages and 9148 bytes sent and 51 messages and 9208 bytes received. Seat 2 counted the same figures the other way round.
  - Both seats published their iroh-live ticket in the same run. No watcher read the tickets in this run.
  - Each seat logged `NoPeersForLocation` four times, all in its first second. Seat 1 logged one error: `sys_validation_workflow` "Error fetching missing dependency ... likely response timeout". An earlier run logged one `database is locked` error in `integrate_dht_ops_consumer`.
  - `blocked_message_counts` lists outgoing messages to three peer addresses: 1 to the other seat, and 5 to 6 each to two addresses of seats from earlier runs that no longer exist.
  - No control: the same two-seat run on the stand-alone app's own lock file (iroh 1.6.0) was not made, so the errors above are not attributed to iroh 1.7.0 or cleared of it.
  - Not shown: a zome call, a remote or direct signal, or a DHT read between the seats. The counts are transport messages.

## S1 Relay

`ilspike --relay-only <url>` sets `RelayMode::custom([url])` and `clear_ip_transports()` on the iroh endpoint builder. The endpoint then has no UDP socket (`bound sockets: []` in the log), so every path goes through the relay. Both options are iroh's. iroh-live adds none, and its `EndpointConfig::apply` leaves the builder open for them.

Command: `spikes/iroh-live/run-pair.sh "--relay-only https://bootstrap-relay.moss.social./ --no-n0" "" "--audio"`. Both processes on this machine, on a home connection. Software codec. The delay is from frame hand-over in `push` to the frame leaving the player in `watch`, read from a time code in the picture. The player's hold is 60 to 100 ms.

| Path | Frames | Median delay | p99 | Largest |
|---|---|---|---|---|
| Direct, same machine | 900 | 76 ms | 81 ms | 93 ms |
| Moss relay only, n0 address lookup | 900 | 85 ms | 100 ms | 188 ms |
| Moss relay only, no n0 address lookup | 900 | 76 ms | 102 ms | 126 ms |

- The Moss relay accepts iroh 1.7.0 endpoints and carries the media.
- The watcher received 27.6 to 28.1 frames per second of the 30 pushed, on every path. The cause was not looked for.
- The default endpoint preset publishes and resolves addresses through n0's DNS service (`MoqPreset`, `iroh-live-node/src/preset.rs`). `--no-n0` clears it: the watcher builds the publisher's address from the endpoint id and the relay URL. That run shows the carrier needs no n0 service when each seat announces its endpoint id and relay URL, which the design's `liveEndpoint` payload field can carry.
- A ticket holds the endpoint id and the path, not an address.

## S3 Codecs

Commands: `spikes/iroh-live/run-pair.sh "" "<push args>" "<watch args>" [binary]`. `ilspike push` hands over 1280x720 frames at 30 fps and 20 ms blocks of 48 kHz mono PCM. One `ilspike watch` reads 900 frames on the same machine. CPU is the 20 s mean of `pidstat -u -p <pid> 1 20`, where 100 is one core, and each process's figure includes its network and audio work.

- Software build: `cargo build --release` (openh264).
- Hardware build: `cargo build --release --features nvidia,vaapi --target-dir target-hw`, run with the driver's `libnvidia-encode.so.1` and `libnvcuvid.so.1` on `LD_LIBRARY_PATH` (driver 580.178.04).

| Build | Encoder | `push` CPU | Decoder | `watch` CPU | `watch` CPU with RGBA conversion | Frames per second received | Median delay |
|---|---|---|---|---|---|---|---|
| Software | openh264 | 20% (17% with I420 in) | openh264 | 7.6% | 8.8% | 27.1 to 27.7 | 69 ms |
| Hardware | nvenc | 6.1 to 6.4% | nvdec | 3.0% | 6.0% | 30.0 | 88 ms and 125 ms (two runs) |

- The software encoder reports 4.2 ms per frame (`EncodeStats.encode_time`) at 1.86 Mbit/s.
- On this CPU the software codec is inside the one-core bar by a factor of five on the send side. This is a desktop CPU from 2020. No laptop or phone was measured.
- The hardware path had more delay than the software path in both runs. The first hardware run had a p99 of 274 ms and a largest delay of 563 ms. The cause was not looked for.
- Without the driver libraries on the library path, the hardware build falls back to openh264 and logs one warning. The publisher status names the encoder that runs (`PublishStatus.renditions`), and the player status names the decoder (`PlayerStatus.decoder`).
- VA-API: not measurable on this machine (NVIDIA GPU with the proprietary driver). `not run`.
- RGBA in costs 0.84 ms per frame at hand-over (`Surface::rgba`, which converts to I420). I420 in costs 0.16 ms.

macOS and Windows, `not run`. The codec backends there need no feature (VideoToolbox, Media Foundation). On each system, in a checkout of this branch with Rust installed:

```
cd spikes/iroh-live/node
cargo build --release --no-default-features
./target/release/ilspike push --seconds 40          # terminal 1, prints a ticket
./target/release/ilspike watch <ticket> --frames 900 # terminal 2
```

Record from terminal 1 the `status` line (the encoder name) and the process's CPU from Activity Monitor or Task Manager. Record from terminal 2 the `summary` line (decoder, frames per second, delay). On Windows, `Surface::to_i420` of a GPU frame is not known to work, so add `--no-stamp` if `watch` fails.

## Audio push

`AudioSource::push(AudioFormat { sample_rate: 48_000, layout: audio::Layout::Mono })` returns a `FrameSender<audio::Frame>`. A frame is `audio::Frame::new(timestamp, bytes)` with interleaved little-endian `f32` samples. `ilspike push` sends 960-sample blocks, and `watch --audio` (`AudioMode::Decode`, `player.audio_frames()`) received 1613 to 1652 decoded audio frames in the time of 900 video frames. `AudioSource::ring(format)` is the same thing for a real-time callback: it never allocates or blocks. Encoding is Opus (`AudioEncoding::voice()`, 32 kbit/s by the stats).

Video: `VideoSource::push(VideoFormat { size, rate })` returns a `FrameSender<video::Frame>`. A frame is `video::Frame::new(timestamp, surface)`, and the surface is `Surface::rgba(&bytes, size)` or `Surface::I420(I420::new(size, bytes))`. The source keeps only the newest frame.

The broadcast re-anchors pushed timestamps: a wall-clock timestamp does not come out of the player. The spike carries the capture time as a time code in the picture. Stage 6a planned the same method.

## Audience change

Command: `ilspike audience --first <id1> --second <id2>` with two `ilspike watch <ticket> --retry` processes that hold those ids (`IROH_SECRET`). The audience is a filter on the layout's policy (`LiveLayout::policy().filter(..)`, `NodeConfig::with_policy`), and `Node::reauthorize(peer)` applies a change.

- First watcher, in the audience from the start: first frame at 0.6 s. Removed at 20.0 s: no frame after that (the 2 s read timeout fired at 21.9 s), and every later subscribe failed.
- Second watcher, outside the audience: ten subscribes failed, one per second. Added at 10.0 s: first frame at 10.7 s.
- The broadcast kept running for the watcher that stayed. So `setAudience` maps onto the public API.

## S2 Frame transport

The boundary is measured alone: neither shell links iroh-live. Commands, inside the spike shell:

```
cd spikes/iroh-live/shell-tauri/src-tauri && cargo build --release
../../run-shell.sh <test> target/release/ilspike-shell-tauri
cd spikes/iroh-live/shell-electron && npm install
../run-shell.sh <test> timeout 70 env -u LD_LIBRARY_PATH node_modules/.bin/electron .
```

Test names: `out-<rgba|i420>`, `in-<rgba|i420>-<streams>-<w>x<h>`, a `ws` prefix for the WebSocket variant (Tauri only), and a `-hidden` suffix. Each test runs 30 s at 30 fps, and the first 5 s are left out. CPU is the 12 s mean of `pidstat` over the app and every descendant process, where 100 is one core. Versions: tauri 2.13.1, wry 0.58.2, WebKitGTK 2.54.3, Electron 42.11.18 (the version in `../moss/package.json`).

Out: the page draws a 1280x720 canvas, reads it with `getImageData`, and sends it. "Send" is from the send call to the host's answer, which is the plan's added delay. "Total" adds the read and the I420 conversion.

In: the host makes N streams. The delay is from the host's send to the page's message handler. The page paints each frame with `putImageData` in the handler.

Bars: CPU under 100, delay p99 under 20 ms.

| Shell | Path | Test | CPU | Send p50 / p99 | Total p99 | Bar |
|---|---|---|---|---|---|---|
| Tauri | `invoke` with a raw body | out rgba | 44 (page 33, host 11) | 7 / 9 ms | 16 ms | pass |
| Tauri | `invoke` with a raw body | out i420 | 41 (page 33, host 8) | 4 / 6 ms | 12 ms | pass |
| Tauri | WebSocket | out rgba | 56 | 10 / 12 ms | 16 ms | pass |
| Tauri | WebSocket | out i420 | 43 | 4 / 5 ms | 11 ms | pass |
| Electron | `MessagePort` to a utility process | out rgba | 86 (renderer 57) | 12.5 / 18.1 ms | 23.4 ms | pass on send, by 2 ms |
| Electron | `MessagePort` to a utility process | out i420 | 74 (renderer 59) | 4.9 / 11.3 ms | 21.4 ms | pass on send |

| Shell | Path | Test | CPU | Delay p50 / p99 | Bar |
|---|---|---|---|---|---|
| Tauri | `Channel` | 1 x 320x180 rgba | 21 | 1.6 / 3.4 ms | pass |
| Tauri | `Channel` | 4 x 320x180 rgba | 62 | 4.4 / 8.0 ms | pass |
| Tauri | `Channel` | 8 x 320x180 rgba | 110 | 14.8 / 23.8 ms | fail |
| Tauri | `Channel` | 8 x 320x180 i420 | 84 | 5.0 / 10.6 ms | pass |
| Tauri | `Channel` | 8 x 640x360 rgba | 274 | 43.9 / 167.7 ms | fail |
| Tauri | `Channel` | 8 x 640x360 i420 | 172 | 29.7 / 56.2 ms | fail |
| Tauri | WebSocket | 8 x 320x180 rgba | 63 | 5.1 / 12.3 ms | pass |
| Tauri | WebSocket | 8 x 320x180 i420 | 56 | 2.0 / 14.3 ms | pass |
| Tauri | WebSocket | 8 x 640x360 rgba | 120 | 7.6 / 11.4 ms | fail on CPU |
| Tauri | WebSocket | 8 x 640x360 i420 | 100 | 6.2 / 13.0 ms | at the bar |
| Electron | `MessagePort` | 1 x 320x180 rgba | 10 | 1.0 / 1.0 ms | pass |
| Electron | `MessagePort` | 4 x 320x180 rgba | 23 | 1.0 / 1.0 ms | pass |
| Electron | `MessagePort` | 8 x 320x180 rgba | 38 | 1.0 / 2.0 ms | pass |
| Electron | `MessagePort` | 8 x 320x180 i420 | 38 | 2.0 / 4.0 ms | pass |
| Electron | `MessagePort` | 8 x 640x360 rgba | 97 | 3.0 / 16.0 ms | pass, at the bar |
| Electron | `MessagePort` | 8 x 640x360 i420 | 98 | 7.0 / 16.0 ms | pass, at the bar |

What the rows say:

- One 720p stream out passes in both shells.
- Eight streams in pass at 320x180 in both shells. At 640x360 they are at or over one core everywhere. Eight tiles of 360 lines is about 5.5 megapixels of paint per 1/30 s.
- Tauri's `Channel` is the expensive path for received frames: the host process alone used 117% for eight 640x360 RGBA streams. A localhost WebSocket halves the total. The plan did not ask for the WebSocket rows (ledger ruling).
- I420 costs the same or less than RGBA in every row, though the page converts in a plain loop. Its payload is 3/8 of the size. For the out direction the native side also takes I420 without a conversion (S3: 0.16 ms against 0.84 ms).
- Electron: a renderer cannot transfer an `ArrayBuffer` to a utility process through a `MessagePortMain`. The message arrives as `null`. The frame is copied.

Limits of these numbers:

- WebKitGTK ran without GPU acceleration here ("Disabled hardware acceleration because GTK failed to initialize GL"), and Electron logged `MESA-LOADER: failed to open dri`. Both paint paths are software paths on this machine in the nix shell. A machine with working GL can paint for less. Not measured.
- The out page reads a canvas. A product page that reads a camera has a different read cost (`createImageBitmap` on WebKitGTK, `MediaStreamTrackProcessor` on Chromium). Not measured.
- No decode, encode or network ran in the same process. S3 measured those alone. The sum for eight 320x180 software decodes plus this transport was not run as one test.
- WebKit rounds `performance.now()` to 1 ms.

Hidden page (window minimized from 12 s to 32 s, counted from 14 s to 30 s):

| Shell | Test | Rate while minimized |
|---|---|---|
| Tauri | out rgba, `invoke` | 30.0 fps at the host (`_NET_WM_STATE_HIDDEN` confirmed with `xprop`) |
| Tauri | out i420, WebSocket | 30.0 fps |
| Tauri | in 8 x 320x180 i420, `Channel` and WebSocket | 30.0 fps per stream |
| Electron, `backgroundThrottling: false` (as Moss) | out i420 | 30.2 fps |
| Electron, `backgroundThrottling: true` | out i420 | 29.9 to 30.2 fps (window state `Iconic` confirmed) |
| Electron, both | in 8 x 320x180 i420 | 30.0 fps per stream |

A minimized window on X11 did not slow the page's timers in either shell. Not tested: a window covered by another, a locked screen, macOS, Windows, and Android, where a background page is treated differently.

## S2b Encoded frames across the boundary

Run 2026-12-15, after the owner asked whether the cost of moving frames can be removed. Not in the plan. One run per row.

Idea: the page runs the codec with WebCodecs (`VideoEncoder`, `VideoDecoder`), and only H.264 access units cross the boundary. A 1280x720 frame is 1.4 MB as I420 and about 6 kB encoded. The native engine then carries encoded frames and has no codec.

Tests (`shell-tauri/dist/page.js`): `enc-out` draws the same 1280x720 canvas, makes a `VideoFrame` from it, encodes H.264 (Annex-B, 1.5 Mbit/s, realtime mode) and sends each access unit over the shell's frame path. `enc-in-<n>-<w>x<h>` runs n `VideoDecoder`s on one replayed 60-frame GOP at 30 fps, paints each frame with `drawImage`, and at the same time receives n x 30 messages of 6 kB per second over the shell's frame path. Same commands and CPU method as S2.

| Shell | Test | CPU, codec included | Before: transfer alone (S2) | Codec alone (S3, native software) |
|---|---|---|---|---|
| Electron | out 1280x720 | 48, encode p50 11.5 ms, p99 13.7 ms, send p99 0.6 ms | 74 to 86 | 20 |
| Electron | in 8 x 320x180 | 21, decode and paint p99 1.3 ms | 38 | not measured at this size |
| Electron | in 8 x 640x360 | 33, decode and paint p99 8.4 ms | 97 to 98 | not measured at this size |
| Tauri, WebKitGTK | out 1280x720 | 90, encode p50 22 ms, p99 31 ms | 41 to 56 | 20 |
| Tauri, WebKitGTK | in | the test did not run | 56 to 100 | |

- Electron: the page codec costs less than the raw transfer alone in every row, and that figure already contains the encode or the decode.
- WebKitGTK 2.54.3 has WebCodecs, and its H.264 encoder is OpenH264 through GStreamer. It costs more than the raw path plus the native encoder (90 against about 61). Its `encoder.flush()` did not settle in the test setup, and the decode test produced no result. Cause not found.
- Both engines ran without GPU acceleration in the nix shell (see S2 limits). Whether Electron's encoder here was a hardware encoder was not read. The CPU figure suggests software.

End to end, publish side. `ILDUMP=<file>` makes the Electron utility process write the access units of `enc-out` to a file. `ilspike push-annexb <file>` publishes them with `LocalBroadcast::set_encoded_video(EncodedVideo::AnnexB(..))`, 30 per second, and `ilspike watch <ticket> --frames 700 --no-stamp` reads them.

- The watcher decoded 700 frames at 30.0 fps with `openh264`. The publisher reported `encoder: "pre-encoded"`, 900 frames, 30 keyframes, 1506 kbit/s.
- The publisher process used 1.5% of one core.
- One warning: the keyframe interval of the file (2 s) is longer than the join interval that iroh-live declares (about 1 s). A product sets the keyframe interval to match.

Not done:

- The receive side end to end: reading encoded frames from a subscription without the player, and decoding them in the page. The library has the parts (`RemoteBroadcast::mux_source` for a remux without decoding, and the relay forwards without a codec, S4).
- Audio. WebCodecs has `AudioEncoder` (Opus). The pre-encoded audio input of iroh-live takes AAC only (`EncodedAudio::Aac`). PCM across the boundary is small (96 kB/s for mono 48 kHz), so audio can stay on the S3 push path.
- A camera as the source in place of a canvas, WKWebView on macOS, WebView2 on Windows, Android WebView, and a hardware encoder in any engine.
- A rendition ladder. The page then runs one encoder per rendition.

What this means for the design: in Chromium hosts (Moss, and WebView2 on Windows) the codec belongs in the page and the engine is a transport. In WebKitGTK the raw I420 path with the native codec is the cheaper one. The spec's Section 7.2 names WebCodecs as a later option, and this result moves it to the first choice for Electron.

## Whole call in one process

Run 2026-12-15, after the owner asked whether the approach is viable for the stand-alone app on Linux. Not in the plan. One run per row.

`call-tauri` is a Tauri shell that links iroh-live (no Holochain). It publishes one stream to three watchers and plays three remote streams, in one process tree. Command, inside the spike shell: `./run-call.sh <w>x<h> <fps> <page|native>`.

- `page`: the page draws a canvas, reads it, converts to I420 and hands each frame to the host with `invoke`. The host pushes it into iroh-live, which encodes with `openh264`.
- `native`: a host thread makes the frames. Nothing crosses from the page. This stands for a camera that the engine reads itself. The camera read itself is not in the number.
- In both: the host decodes three remote streams of the same size and rate (`openh264`), converts each frame to I420 and sends it to the page over a localhost WebSocket. The page converts to RGBA in a plain loop and paints with `putImageData`.
- The three remote publishers and the three watchers of our stream are `ilspike` processes on the same machine. Their CPU is not counted. No audio.

CPU is the 20 s mean over the app and all its processes, where 100 is one core (AMD Ryzen 7 5800X, software paint, see S2 limits).

| Call | Out | CPU total | Host | Web process | Network process | Rates |
|---|---|---|---|---|---|---|
| 4 people, 640x360 at 15 fps | page | 49 | 14 | 31 | 4 | all 15.0 fps |
| 4 people, 640x360 at 15 fps | native | 38 | 13 | 21 | 4 | all 15.0 fps |
| 4 people, 1280x720 at 30 fps | page | 202 | 62 | 111 | 29 | out 27.6 fps, watchers got 24.4, in 27 |
| 4 people, 1280x720 at 30 fps | native | 162 | 48 | 86 | 28 | watchers got 30.0, in 27 |

What the rows say:

- A four-person call at 640x360 and 15 fps costs half of one core with the page as the source, and under 40% with the engine as the source. Every frame arrived.
- The same call at 1280x720 and 30 fps on every stream costs two cores and misses its rates. The page side is the larger part: 86% of one core only to receive and paint three 720p streams.
- The host part (one encode, three decodes, iroh-live, the WebSocket) is 13% at call quality.
- The page's part is JavaScript colour conversion and a software paint. A GPU paint path (WebGL with the I420 planes as textures) removes the conversion loop. Not measured.

Not measured: the signals carrier on the same machine as a baseline. The camera of this machine is one that WebKitGTK cannot read (see `packages/signals-media/testbed/README.md`), so the signals testbed does not run video here.

## S4 Forwarding

Not a gate. Question: can a node pass a broadcast on without decoding it? Answer: yes, with the public API of the pinned revision.

The forwarding node was the library's own `iroh-live-relay` binary (built from the pinned revision, 4 min 15 s). Command: `spikes/iroh-live/run-via.sh <path to iroh-live-relay>`. The script starts the relay with `--auth-open --open-pulls`, starts `ilspike push` (1280x720, 30 fps, software H.264), and runs two watchers at the same time. One watcher is direct. The other uses `ilspike --via <relay endpoint id> watch <ticket>`.

How the watcher asks (in `node/src/main.rs`, `watch`): `node.attach_relay(RelayConfig::new("iroh://<relay id>/<ticket>"))`, then `node.subscribe(<ticket>, Reach::Relays)`. The relay pulls the ticket that the link URL names. A link made with `RelayConfig::iroh(<relay id>)` and no ticket in the URL connected, but the relay pulled nothing and the watcher received no frame.

| Measure | Through the relay | Direct |
| --- | --- | --- |
| Frames received | 900 | 900 |
| Frames per second | 27.9 | 27.9 |
| Delay p50 | 69.0 ms | 68.8 ms |
| Delay p99 | 100.6 ms | 100.6 ms |
| Delay max | 101.2 ms | 101.2 ms |

Relay CPU: 1.75% of one core (`pidstat`, 20 s mean) for one 1.86 Mbit/s broadcast and one watcher. The relay log shows `pulling remote broadcast` and no decoder. The relay crate depends on no codec crate (`iroh-live-relay/Cargo.toml`: the `moq-*` crates and `iroh-live-node`). The watcher did not dial the publisher: `Reach::Relays` gives the subscription no peer to dial (`iroh-live-node/src/route.rs`, `Reach::Relays => (None, true)`). The plan asked for a publisher audience that holds only the relay. That was not done.

Limits of this run. All three processes were on one machine, so the added network hop cost nothing. One broadcast and one watcher only. The second form in the library's tests, where the publisher attaches to the relay and watchers subscribe by path, was not run. The relay ran with open access, which is not a configuration for production.

What it means for the SFU plan: a volunteer node needs no codec. It can run the relay code, and a watcher chooses the route per subscription (`Reach::Relays` or direct), so the route can change without a change to the publisher.

## S5 Moss binding

Read in the Moss checkout at `3ae5522c`. No Moss code was changed or run. Paths are in the Moss repository.

The existing native seam, `captureAudioSources`, hop by hop:

1. The Tool frame asks the host page with a message (`iframes/applet-iframe/src/index.ts`, the `captureAudioSources` attach and `postMessageWithPorts`).
2. The host page handles it (`src/renderer/src/applets/applet-host.ts`, `appletMessageHandler`) and calls the main process (`src/preload/admin.ts`, `request-audio-sources`).
3. The main process opens a channel, `new MessageChannelMain()` (`src/main/index.ts:1623`), and starts the capture addon, `backend.openStream` (`src/main/audioSourceGrants.ts:345`).
4. The main process posts `port2` to the host page (`src/main/index.ts:1632`). The preload passes it into the page with `window.postMessage(..., event.ports)` (`src/preload/admin.ts:360`). The host page transfers it to the Tool frame (`applet-host.ts:131`).
5. Audio data then goes from the main process straight to the Tool frame on that port: `grant.port1.postMessage(mixToInt16(inputs))` (`src/main/audioSourceGrants.ts:431`). The frame turns it into a `MediaStreamTrack` (`libs/api/src/audio-source-capture.ts`).

Three answers:

- Can Moss hand a `MessagePort` from the main process to a Tool frame? Yes. Step 4 is that hand-over, in production today.
- How is the native addon packaged? `@lightningrodlabs/flexaudio` is a dependency (`package.json:108`) with one prebuilt package per platform. The main process loads it with a lazy `require` and treats a failed load as "not supported" (`src/main/audioCapture.ts:33-42`). `electron-builder.yml` has `asarUnpack: resources/**` and `npmRebuild: false`, and no rule for the addon. Not determined: how the `.node` file ends up outside the archive in a packaged build.
- How does Moss run child processes? `childProcess.spawn` for the conductor (`src/main/holochainManager.ts:161`) and lair (`src/main/lairKeystore.ts:16`, `:78`). The speech-to-text server is a third spawned binary (`src/main/asr/whisperServer.ts`). Binaries are in `resources/bins`, fetched with checksum checks. A quit handler stops them, and a detached watchdog stops them if Moss dies. Moss does not use `utilityProcess` (one mention, in a comment in `src/main/asr/broker.ts`, as a future plan).

Comparison:

| | addon in the main process | sidecar process |
| --- | --- | --- |
| Hops for a frame | engine to main-process JS, then one `MessagePort` to the Tool frame | engine to the Tool frame over a localhost WebSocket, or through the main process and then a port |
| Measured | `MessagePort`, 8 tiles at 640x360: 97% CPU, p99 16 ms (S2, Electron) | WebSocket in Electron: not measured. WebSocket in Tauri, 8 tiles at 640x360: 100 to 120% CPU, p99 11 to 13 ms (S2) |
| Crash | takes Moss down | Moss stays up and can restart it |
| Packaging | one N-API build per platform, plus the unanswered archive question | one binary per platform, same as the conductor |
| Same artifact in the stand-alone app | no. The app needs the crate in its own binary, which fails to build as published (S1 One binary) | yes. The Tauri app can start the same binary |

Recommendation: `sidecar`, provisional.

The fact that decided it: iroh-live and the fork's Holochain do not build into one binary as published (S1 One binary, the `serde` pin). A sidecar is the only form that is the same artifact in Moss and in the stand-alone app, and it removes that conflict. Moss already runs three binaries this way. A Tool frame already connects to a localhost WebSocket for the conductor (`iframes/applet-iframe/src/index.ts`, `ws://127.0.0.1:${appPort}`).

Limits of the deciding fact. The `serde` conflict exists only in the stand-alone app's binary. An addon in Moss never links Holochain. A third form, an addon in Moss plus a patched iroh-live in the stand-alone app, also works and keeps the measured `MessagePort` path. It costs a fork of iroh-live to maintain.

Costs of a sidecar that the table does not show:

- A localhost socket that carries decoded camera and microphone data needs authentication and an origin check, against other local processes and other Tool frames.
- The stand-alone app's CSP `connect-src` needs a new entry.
- One more binary per platform to sign, notarize, fetch with a checksum, start, stop and watch, in two hosts.

Cost of the recommendation: the frame path in Moss becomes a WebSocket, and that path was measured in Tauri only. Measure it in Electron before Stage 1 fixes the frame path. A port in a process other than the main process cannot take a transferred `ArrayBuffer` (S2, Electron: it arrived as `null`), so a relay of frames through the main process costs a copy.

## Two machines

Run by the owner on 2026-12-15. One end is this desktop on cable on a home network. The other end is a laptop, first on the same network by wifi, then on a phone hotspot on a cell network. Commands: `ilspike push --width <w> --height <h> --fps <f> --i420 --seconds 120` on one end and `ilspike watch <ticket> --frames <n>` on the other. Software codec. One run per row. The delay includes any difference between the two machines' clocks, and the player's hold is 60 to 100 ms.

| Networks | Publisher | Stream | Frames per second | Delay p50 / p99 / largest | Audio frames | Path samples |
| --- | --- | --- | --- | --- | --- | --- |
| Same LAN | desktop | 1280x720 at 30, no audio | 26.8 | 70 / 107 / 107 ms | not sent | not recorded |
| Same LAN | laptop | 1280x720 at 30, no audio | 27.1 | 68 / 110 / 110 ms | not sent | not recorded |
| Home and cell | desktop | 1280x720 at 30, audio | 26.8 | 104 / 317 / 405 ms | 1685 | not recorded |
| Home and cell | laptop | 1280x720 at 30, audio | 26.0 | 131 / 635 / 835 ms | 1735 | direct 29, relay 1 |
| Home and cell, Moss relay only (`--relay-only https://bootstrap-relay.moss.social./ --no-n0` on both ends) | laptop | 640x360 at 15, audio | 15.0 | 100 / 199 / 241 ms | 1514 | relay 15 |

- Every publisher reported all its frames handed over (3600 video frames, 6000 audio blocks, mean hand-over 0.16 to 0.21 ms).
- Path samples: `watch` reads `Endpoint::remote_info` every 30 frames and counts whether an active address is an IP address or a relay. The one relay sample was the first.
- Watcher CPU on the desktop (`top`, one sample per second): mean 8.7% of one core for 1280x720 on the LAN, 12.1% from the cell network, 5.8% for 640x360 through the relay.
- The 1280x720 runs received 26.0 to 27.1 fps of 30. The same-machine software runs in S3 received 27.1 to 28.1, so the network is not the cause. The watcher's CPU is low, so decode load is not the cause. Frames arrived 300 to 800 ms late and were still shown, so the player's 100 ms limit is not the cause. The whole-call watchers, which ran with `--no-stamp`, received 30.0. Cause not found.
- The home and cell pair allowed a direct path, and Moss connected directly on the same pair. A WebRTC call was not run on it. The relay-only row forces the case where hole punching fails. It does not show a network where it fails.
- Not run: 640x360 at 15 fps on a direct path between two machines, audio delay, more than one stream.

## Limits found in review

A session that did not write the spikes reviewed the branch on 2026-12-14. These limits apply to the sections above.

- S1 relay: `--no-n0` acts only together with `--relay-only` (`node/src/main.rs`, `bind`). "No n0 lookup" was shown only with no IP transport.
- S1 one binary: the two sockets not owned by iroh-live are assumed to be the conductor's. The committed `with-holochain/Cargo.toml` points at the relaxed copy. To see the published failure, point `iroh-live` at the git revision. The build needs `workdir/presence.happ` (`npm run build:happ`).
- S2: every row is one run. The in-test delay uses `Date.now()` in both shells, so its resolution is 1 ms in Electron too. The frame rate of the visible runs was not recorded. Rows have no codec in the same process.
- S2 hidden window: the Electron rate was the same with `backgroundThrottling` true and false. That fits a page that the engine never treated as hidden. The run does not tell the two cases apart.
- S3: the hardware delay was 88 ms in one run and 125 ms in a second, so run-to-run spread is large.
- S4: `iroh-live-relay` was built with `cargo build --release -p iroh-live-relay` in a clone of the pinned revision, inside the `irohLiveSpike` shell.
- Commands not recorded: the two-endpoint run, the exact arguments of each S3 row, how the audience test's keys were made, and the `ILTHROTTLE=1` Electron run. `shell-electron` has no lock file, so `^42.11.18` can resolve to a newer Electron.
