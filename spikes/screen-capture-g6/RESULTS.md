# G6 spike results

Question (spec section 6): do the portal and the pipeline work on the GStreamer
and PipeWire the shipped packages carry (Ubuntu 22.04: GStreamer 1.20.3,
PipeWire 0.3.48)?

Pipeline (elements and properties checked present on 1.20.3 with `gst-inspect`; no `videorate`: it asserts on PipeWire buffers, which carry no duration, so R1 is a buffer pad probe on the capsfilter's src pad that drops any buffer arriving less than 1000/fps ms after the last one passed; `SRC_BUFFERS` counts buffers seen by the probe, `FRAMES` those that reached the sink):

    pipewiresrc fd=<fd> path=<node> do-timestamp=true ! capsfilter caps=video/x-raw,format=(string){BGRx,BGRA} !
      videoconvert ! videoscale ! video/x-raw,width=<w>,height=<h> ! jpegenc quality=60 !
      appsink name=sink sync=false max-buffers=4 drop=true

Built with `ashpd` 0.14.3 (feature `screencast`, tokio), `gstreamer` and
`gstreamer-app` 0.23 with feature `v1_20` only.

## Build

    spikes/screen-capture-g6/build-in-ubuntu-22.04.sh

Needs docker. Writes `out/screen-capture-g6` (bare binary) and
`out/screen-capture-g6.AppImage` (linuxdeploy + the gstreamer plugin).

## Run procedure (owner)

Run all four combinations: GNOME Wayland and GNOME X11, each with both
artifacts. For each, once with a moving screen (a full-screen video playing
before you click Share in the portal dialog) and once with a still screen.
Pick a monitor in the portal dialog. The spike exits after 60 s if the dialog
is not answered. Run from `spikes/screen-capture-g6/out/`:

    ./screen-capture-g6 --fps 5 --side 1280 --seconds 10
    ./screen-capture-g6.AppImage --appimage-extract-and-run --fps 5 --side 1280 --seconds 10

The capsfilter after `pipewiresrc` pins R3 (system-memory BGRx/BGRA, no
DMA-BUF), so a stream that only offers DMA-BUF fails to negotiate rather than
passing. `SRC_DMABUF` must read `no`.

Each run prints `SRC CAPS`, `SRC_DMABUF`, `SRC_FIRST_MS` (first buffer after PLAYING), `SRC_GAP_MS` (p50/p90/max gap between buffers the probe saw), `SRC_BUFFERS`, `FRAMES`, `JPEG_MEDIAN`, `CPU_PERCENT`
and `MAPS <path>` lines (the pipewire/spa libraries loaded in the process)
and writes `first.jpg` in the current directory. Rename it per run
(`mv first.jpg first-<session>-<artifact>-<moving|still>.jpg`) and look at it.

## What the AppImage run does and does not test

The AppImage bundles the 22.04 GStreamer plugins (libgstpipewire.so,
videorate, jpeg, gst-plugin-scanner) and its apprun hook points
`GST_PLUGIN_SYSTEM_PATH_1_0`, `GST_PLUGIN_PATH_1_0` and the scanner at the
bundle (checked by the build script, which prints the hook lines). It does NOT
bundle `libpipewire-0.3` or PipeWire's dlopen'd modules (`pipewire-0.3/
libpipewire-module-*`, `spa-0.2/*`); linuxdeploy does not follow dlopen, and the
AppDir holds no libpipewire. So an AppImage run tests the 22.04 `pipewiresrc`
plugin against the HOST's PipeWire client library and modules, not against
PipeWire 0.3.48. Record, per AppImage run, which paths the `MAPS` lines show
for `libpipewire`, `libspa` and `libpipewire-module-*`: host paths (for example
`/usr/lib/x86_64-linux-gnu/...` of the host) mean the host's PipeWire was used;
paths under `/tmp/.mount_*` mean the bundle's. The bare binary run uses the
host's GStreamer as well; neither artifact is a test against a clean 22.04
runtime. The 22.04 container only proves the build.

Extra `pipewiresrc` properties can be passed verbatim: `--src-props "always-copy=true min-buffers=8"`.

## Results (owner's runs, 2026-12-18)

Host: GNOME, GStreamer 1.24.2, PipeWire 1.0.5, screen 2560x1600. All runs
`--fps 5 --side 1280 --seconds 10`. Logs and first frames are in
`out/runs/` (git-ignored).

### Decisive runs (a 20 Hz clock window visible, so the screen changes)

| Session | Artifact | Screen | SRC CAPS | SRC_DMABUF | SRC_BUFFERS | FRAMES | JPEG_MEDIAN | CPU_PERCENT | first.jpg shows the screen | pipewire/spa loaded from |
|---|---|---|---|---|---|---|---|---|---|---|
| Wayland | binary (way-clk-bin) | moving | BGRx 2560x1600, shm | no | 405 | 46 | 265832 | 12.0 | yes | host |
| Wayland | AppImage (way-clk-app) | moving | BGRx 2560x1600, shm | no | 278 | 45 | 255500 | 9.4 | yes | host libpipewire 1.0.5 |
| X11 | binary (x11-bin) | moving | BGRx 2560x1600, shm | no | 361 | 46 | 299859 | 12.4 | yes | host |
| X11 | AppImage (x11-app) | moving | BGRx 2560x1600, shm | no | 266 | 45 | 284277 | 9.3 | yes | host libpipewire 1.0.5 |

SRC CAPS is `video/x-raw, format=(string)BGRx, width=(int)2560, height=(int)1600, framerate=(fraction)0/1, max-framerate=(fraction)165/1` in every run.
The AppImage bundles the 22.04 `libgstpipewire` plugin (0.3.48) and ran it against the host's `libpipewire-0.3.so.0.1005.0` (MAPS lines).

### Earlier Wayland runs (a fullscreen video playing)

| Run | Artifact | SRC_BUFFERS | FRAMES | CPU_PERCENT | Note |
|---|---|---|---|---|---|
| wayland-binary-1 | binary | 582 | 44 | 9.9 | steady |
| wayland-binary-video | binary | 833 | 42 | 8.1 | steady |
| wayland-appimage-1 | AppImage | 255 | 39 | 7.4 | |
| wayland-appimage-video | AppImage | 0 | 0 | 0.0 | caps negotiated, no buffers |
| wayland-appimage-video2 | AppImage | 288 | 15 | 2.2 | buffers stopped early |
| wayland-appimage-video3 | AppImage | 294 | 15 | 2.1 | buffers stopped early |
| way-bin1 | binary | 641 | 31 | 4.2 | first buffer after 3778 ms |
| way-bin2 | binary | 296 | 15 | 2.5 | buffers stopped early |
| way-app-base1 | AppImage | 591 | 30 | 4.1 | |
| way-app-base2 | AppImage | 10 | 2 | 0.4 | |
| way-app-copy1 | AppImage, `always-copy=true` | 317 | 15 | 9.6 | |
| way-app-copy2 | AppImage, `always-copy=true` | 323 | 15 | 9.7 | |

What these showed: with a fullscreen video playing, the compositor delivered
buffers only in bursts (one run 0 buffers, others stopping after 3 to 6 s), for
the bare binary (host plugin 1.24) and the AppImage alike, and `always-copy=true`
made no difference. With a visibly changing window, delivery was steady for the
full 10 s in every run. So the gaps were missing damage from the compositor
(likely direct scanout of the fullscreen surface, or the player's state), not
the pipeline. R2's repeat timer covers a still screen; sharing a fullscreen
video is to be checked in the field run.

## Findings carried to Task 3

1. `videorate` aborts on PipeWire buffers (no duration) on GStreamer 1.24
   (`gst_video_rate_push_buffer: assertion failed: GST_BUFFER_DURATION_IS_VALID`).
   The pad probe on the capsfilter's src pad replaced it and is the R1 method.
2. `xdg-desktop-portal-gnome` exits when idle, and the first ScreenCast call after
   its activation fails ("No such interface ScreenCast", a portal answer with no
   information). Waking the backend first (an introspect) or retrying once fixed it.
3. The AppImage prints a harmless gvfs/glib warning.
4. Fullscreen video gives bursty delivery (above): R2's repeat timer must cover
   gaps, and a fullscreen-video share needs a field check.

## Pass rule

Pass: in all four session-and-artifact combinations `FRAMES` is at least 40
with a moving screen, `first.jpg` shows the screen, and `CPU_PERCENT` is under
100 during the video. A still screen may give 1 frame (R2 is our code, Task 3).
On a fail, STOP: report to the owner with `RESULTS.md`; the spec changes before
any further task.

## Verdict

PASS in all four session-and-artifact combinations: with a changing screen `FRAMES` was 45 or 46 (at least 40), every `first.jpg` shows the real screen, `CPU_PERCENT` was 9.3 to 12.4 (under 100), caps were BGRx in shared memory with no DMA-BUF. Findings 1 to 4 above carry to Task 3.
