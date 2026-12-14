# iroh-live Stage 0 results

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
- Not shown: kitsune2 traffic between two such processes while iroh-live runs.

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
