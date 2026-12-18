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

## Table (fill in)

| Session | Artifact | Screen | SRC CAPS | SRC_DMABUF | SRC_BUFFERS | FRAMES | JPEG_MEDIAN | CPU_PERCENT | first.jpg shows the screen | pipewire/spa loaded from |
|---|---|---|---|---|---|---|---|---|---|---|
| Wayland | binary | moving | | | | | | | | |
| Wayland | binary | still | | | | | | | | |
| Wayland | AppImage | moving | | | | | | | | |
| Wayland | AppImage | still | | | | | | | | |
| X11 | binary | moving | | | | | | | | |
| X11 | binary | still | | | | | | | | |
| X11 | AppImage | moving | | | | | | | | |
| X11 | AppImage | still | | | | | | | | |

## Pass rule

Pass: in all four session-and-artifact combinations `FRAMES` is at least 40
with a moving screen, `first.jpg` shows the screen, and `CPU_PERCENT` is under
100 during the video. A still screen may give 1 frame (R2 is our code, Task 3).
On a fail, STOP: report to the owner with `RESULTS.md`; the spec changes before
any further task.

## Verdict

(empty until the owner has run it)
