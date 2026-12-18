# G6 spike results

Question (spec section 6): do the portal and the pipeline work on the GStreamer
and PipeWire the shipped packages carry (Ubuntu 22.04: GStreamer 1.20.3,
PipeWire 0.3.48)?

Pipeline (elements and properties checked present on 1.20.3 with `gst-inspect`):

    pipewiresrc fd=<fd> path=<node> do-timestamp=true ! videorate drop-only=true max-rate=<N> !
      videoconvert ! videoscale ! video/x-raw,width=<w>,height=<h> ! jpegenc quality=60 !
      appsink name=sink sync=false max-buffers=1 drop=true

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

Each run prints four lines (`SRC CAPS`, `FRAMES`, `JPEG_MEDIAN`, `CPU_PERCENT`)
and writes `first.jpg` in the current directory. Rename it per run
(`mv first.jpg first-<session>-<artifact>-<moving|still>.jpg`) and look at it.

## Table (fill in)

| Session | Artifact | Screen | SRC CAPS | FRAMES | JPEG_MEDIAN | CPU_PERCENT | first.jpg shows the screen |
|---|---|---|---|---|---|---|---|
| Wayland | binary | moving | | | | | |
| Wayland | binary | still | | | | | |
| Wayland | AppImage | moving | | | | | |
| Wayland | AppImage | still | | | | | |
| X11 | binary | moving | | | | | |
| X11 | binary | still | | | | | |
| X11 | AppImage | moving | | | | | |
| X11 | AppImage | still | | | | | |

## Pass rule

Pass: in all four session-and-artifact combinations `FRAMES` is at least 40
with a moving screen, `first.jpg` shows the screen, and `CPU_PERCENT` is under
100 during the video. A still screen may give 1 frame (R2 is our code, Task 3).
On a fail, STOP: report to the owner with `RESULTS.md`; the spec changes before
any further task.

## Verdict

(empty until the owner has run it)
