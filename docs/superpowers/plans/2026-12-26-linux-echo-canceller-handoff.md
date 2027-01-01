# Echo cancellation for the Linux stand-alone app: handoff

Future work, by the owner's decision of 2027-01-01. Another session builds
it. Nothing in this document is built. It records what was measured, the
design those measurements support, and the open decisions. Written
2026-12-26, updated 2027-01-01.

Until it is built, a user on loudspeakers can prevent the howl with a
headset, or with a speakerphone that cancels echo in its own hardware. The
Jabra Speak 710 does.

## The problem

In the Linux stand-alone app, a seat that uses loudspeakers sends its own
playback back to the room. With two seats this becomes a howl.

The cause is the webview. WebKitGTK reports `echoCancellation: true` in a
track's settings and removes nothing. Measured on WebKitGTK 2.50.4 with
`apps/standalone/scripts/echo-cancel-probe.py`: the page's own sound is at
-22.8 dB in its microphone track with the constraint off and with it on.
A reviewer read the WebKit source and found no echo code on its main
branch, so the engine will not fix this.

Linux stand-alone is the only confirmed gap. Moss (Electron) and Windows
(WebView2) run Chromium, which cancels echo. That is not measured with a
non-default output. Android is not measured. The macOS stand-alone app
also has echo, see "macOS has echo too". Build the PipeWire design for
Linux only.

## The design

The app owns a small PipeWire client process:
`pipewire -c <generated conf>`. The conf loads
`libpipewire-module-echo-cancel` with `monitor.mode = true`. The module
then creates one new source. Its input is the chosen microphone. Its
reference is everything that plays on the chosen output device. The page
opens that source by exact device id.

Why this design:

- It moves no stream and creates no virtual sink. WirePlumber 0.4 saves a
  moved stream's target as a rule. Every app of the same `media.role`
  shares that rule. A design that moves playback writes rules for other
  apps.
- The reference is the output's whole mix, so a second program on the same
  output is cancelled too.
- The nodes belong to the child process. If the process dies, they vanish.
- WebKitGTK captures through `pipewiresrc`, a native PipeWire stream marked
  `node.dont-reconnect`. WirePlumber 0.4.17 refuses to relink it, so the
  capture cannot be moved to a canceller from outside. The page must open
  the canceller's source itself.

A conf that works on PipeWire 1.0.3 is the `CONF` string in
`apps/standalone/scripts/echo-monitor-probe.py`. Its key part:

```
{ name = libpipewire-module-echo-cancel
    args = {
        monitor.mode = true
        library.name = aec/libspa-aec-webrtc
        capture.props = { node.name = ... target.object = "<microphone source name>" }
        sink.props    = { node.name = ... target.object = "<output sink name>" }
        source.props  = { node.name = ... node.description = "<label>" }
    }
}
```

## What was measured

All with `apps/standalone/scripts/echo-monitor-probe.py`, PipeWire 1.0.3,
WebKitGTK 2.50.4, WirePlumber 0.4.17, on one machine, 2026-12-26.

Silent loop of null sinks:

| Case | Bare | With canceller | Cut |
|---|---|---|---|
| Page's own sound | -23.7 dB | -120 dB | 96 dB |
| Another program on the same output | -25.8 dB | -86.1 dB | 60 dB |
| Sound that is not on the output | -25.8 dB | -25.9 dB | 0.1 dB |

In a room:

| Output, microphone | Case | Bare | With canceller | Cut |
|---|---|---|---|---|
| Line-out speakers, C920 | Page's own sound | -18.3 dB | -49.9 dB | 32 dB (room silence is -40 dB) |
| Line-out speakers, C920 | Another program on the speakers | -12.0 dB | -32.6 dB | 21 dB |
| Line-out speakers, C920 | Sound from a second loudspeaker | -22.7 dB | -23.3 dB | 0.6 dB |
| Jabra Speak 710 out and mic | Page's own sound | -54.7 dB | -57.7 dB | 3 dB |
| Jabra out, C920 | Page's own sound | -28.1 dB | -34.7 dB | 7 dB |

Other facts from the runs:

- `target.object` in `sink.props` sent the reference to a sink that was
  not the default.
- After `kill -9` of the child, the source and its nodes were gone within
  1.5 s. No run left anything on the sound server.
- When the canceller dies, the page's track stays `live` and delivers
  silence. No `ended` event fires. `devicechange` fires, and the source is
  no longer listed.
- The child used about 2% of one core.
- In the room the cut took about 1 s to appear.
- The Jabra cancels in its own hardware. The canceller adds cost there and
  no cut.

Not measured:

- Double talk in a room. An older digital run with the pulse
  `module-echo-cancel` showed about 12 dB cut of the near voice during
  double talk.
- Added delay.
- A howl between two real seats.
- Whether the nix dev shell's WebKitGTK 2.52 lists the canceller's source.
  The probe uses the system WebKit. Run this in `npm run start:standalone`.
- The AppImage and plain PulseAudio systems.
- Two programs were already playing on the line-out during the room runs,
  so those bare levels include them.

## What to build

Branch off `main-0.7`, one intent: echo cancellation on Linux stand-alone.
The chosen output's sink name comes from
`apps/standalone/src-tauri/src/audio_output.rs`, which merged into
`main-0.7` with PR #82.

1. Rust, `apps/standalone/src-tauri/src/`, a new module beside
   `audio_output.rs`.
   - Pure functions with tests: build the conf text from a microphone
     source name, a sink name and a label. Decide on or off from the two
     device names (see "Decisions").
   - Start the child with `LD_LIBRARY_PATH` removed, as `sound_tool` in
     `audio_output.rs` does. The nix dev shell sets it, and system binaries
     do not start with it.
   - Make the child die with the app. `kill -9` of the app must not leave
     it. Use `PR_SET_PDEATHSIG` in a `pre_exec`, and kill it in `Drop`.
     Copy the `pactl subscribe` watcher in `audio_output.rs`, which does
     both. Linux ties that signal to the thread that started the child, not
     to the process. Start the child from a thread that lives as long as
     the child, or the child dies early.
   - Run the commands off the main thread, and put a time limit on each
     external program. The review of PR #82 found both defects there.
   - Start the child again after it ends, for example after a sound server
     restart. Hold one lock across "read the choice" and "apply it".
   - Wait until the source is listed before the command returns its label.
   - If the chosen microphone or output changes, restart the child.
   - Commands in `lib.rs`, `build.rs` and `capabilities/default.json`, as
     the audio output commands are.
   - If `pipewire` or the module is missing, or the sound server is not
     PipeWire, return "not available". The page then changes nothing.
2. Page, a new optional seam on `PresenceHost` (`ui/src/host/host.ts`),
   copied into `StreamsStoreDeps` by `StreamsStore.connect`, as
   `audioOutputs` is. Moss does not supply it.
   - The seam maps a chosen microphone to the source the page must open.
     The page then finds that source in `enumerateDevices()` by label and
     opens it with `deviceId: { exact }`. `MicSource`
     (`ui/src/mic-source.ts`, `_openOrDefault`, `_audioConstraints`,
     `changeDevice`) is the one place the microphone opens.
   - The microphone menu must not list the canceller's source as a device
     the user can pick. It must keep showing the real microphone as chosen.
   - Reopen on loss. The track gives no `ended` event, so act on
     `devicechange`. If the canceller's source is no longer listed, reopen
     the real microphone, and ask the host to start the canceller again.
   - Order on a device change: start the new canceller, open its source,
     swap the track, then stop the old one. Stopping first leaves a silent
     track.
3. Transcription and Hearth dictation read `MicSource.deviceTrack`. With
   the canceller on, that track is the processed one. Declare this.
4. Tests red first. Pure decisions table-tested. The store wiring in
   `streams-store-wiring.test.ts` with a fake host seam and a negative
   control. Extend `echo-monitor-probe.py` or keep it as the manual
   measurement. It is not a gate.
5. A CLAUDE.md fact bullet in the closing doc-sync commit, then an
   adversarial review by a session that did not write the branch.

## macOS has echo too

On 2027-01-01 the owner reported echo in the macOS stand-alone app. The
echo was there on the build of PR #83, and also after a restart. The app
forgets the output choice at a restart. Sound then plays through
`AudioContext.destination`, as it did before PR #83. Thus the output bridge
of PR #83 is not the cause.

This is one report by ear. The devices, the level and the macOS version
were not recorded. Nobody measured what WKWebView cancels.

The app does ask for it. `MicSource._audioConstraints`
(`ui/src/mic-source.ts`) sets `echoCancellation: true` on every platform.
The PipeWire design does not apply to macOS. Measure these before a design:

1. Read `getSettings().echoCancellation` on the microphone track.
2. Play a tone in the page and measure its level in the microphone track,
   with the constraint on and then off. Do this for sound from
   `AudioContext.destination`, from the bridge and from a WebRTC `<audio>`
   element. `apps/standalone/scripts/macos-audio-output-probe/` has the
   parts, but its page asks for the microphone with echo cancellation off.
3. Repeat with the output and the microphone on one device, and on two.

If only the WebRTC sound is cancelled, the gap is in how signals voice
plays. If nothing is cancelled, the gap is in the webview.

## Lessons for the next session

- The mouse freeze seen during a howl is not Presence and not CPU load. The
  kernel log showed over-current on USB hub port `3-3`, which disconnects
  the Logitech receiver. Move the receiver to another port before a room
  test.
- WirePlumber writes probe streams into
  `~/.local/state/wireplumber/restore-stream`. Old lines there can send a
  later run to the wrong device. Give each probe stream a unique name, and
  remove its lines after the run with WirePlumber stopped.
- A room run does not need a listener. The probe plays a tone and measures
  its level in the microphone track. Measure the room's silence first,
  because it limits the cut that a run can show.

## Decisions for the owner

All three are open. The author recommends: on by default with a switch, off
when the microphone and the output are the same device, and the plain
microphone with a short notice when the canceller cannot start.


- On by default, or a switch in the microphone menu. A canceller on a
  headset costs voice quality during double talk and gives nothing.
  Headphones can be detected on an analog jack port and not on a USB
  device.
- Off when microphone and output are the same device (the Jabra case).
  The measurements support this rule. The match can read the device serial
  in the two node names.
- If the canceller cannot start, what the user sees.

## Known risks

- A real two-seat room was not tested. The second-seat cut of 21 dB left
  chirps at -32.6 dB.
- USB microphone and USB output run on different clocks. The Jabra out
  with C920 case cut only 7 dB.
- The module's defaults differ between PipeWire versions and from
  PulseAudio. On PipeWire 1.0.3 high-pass, noise suppression and voice
  detection are on, and gain control is off. Set `aec.args` explicitly.
- Only PipeWire 1.0.3 was tried.
