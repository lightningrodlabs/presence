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
