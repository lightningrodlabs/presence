# Handover: signals-media port and Presence adoption

Written 2026-11-30 by the session that did the November signals work and released Presence 0.17.2. It is for the agent that takes the next round. It records decisions, state and traps. It is not the implementation plan: write that with `superpowers:writing-plans` after you read this file and the code.

## Status on 2026-12-02

- Part 1 landed: `@lightningrodlabs/signals-media` 0.2.0 and 0.2.1 are on npm.
- Part 2 is on branch `feat/signals-media-adoption`. Its record is `docs/superpowers/plans/2026-12-02-signals-media-adoption.md`.
- Part 3 (field test, release) is not started.

The sections below describe the state on 2026-11-30. They are not updated.

## Goal

The next Presence release runs its signals voice and video from the npm package `@lightningrodlabs/signals-media`. The in-tree copies are deleted.

The work has three parts, in this order.

1. Port every signals fix from `ui/src` into `packages/signals-media`, and publish the package.
2. Make Presence's two controllers adapters over the package, and delete the in-tree copies.
3. Field-test, review, and release Presence.

## Owner decisions that bind this round

- **Order (2026-11-26).** Presence 0.17.2 shipped first on the in-tree code. The release after it is built on the npm packages.
- **Android is not a gate (2026-11-30).** The 2026-09 spec made adoption wait for the testbed on Linux, Android and Chromium. Presence has no Android build, so the owner removed Android from the trigger. An Android build is planned, but it does not block this round.
- **No compatibility work for older builds (2026-11-24).** Loss toward an older build is acceptable. If a fix for an older build also helps future versions, add it. Otherwise do not. Declare each loss in the release notes.
- **Adaptivity (2026-11-26).** The sender never sends without end on no evidence. It holds on evidence. On silence it gives a grace period, because the peer can recover, and then scales back.
- **Reviews before release.** Each round gets an adversarial review by a session that did not write it (`CLAUDE.md`, working agreement 9).
- **Commits and pull requests carry no Claude attribution.** Reports use plain language with no exclamation marks.

## State on 2026-11-30

- Presence 0.17.2 is released from `main-0.7`. Tag `v0.17.2`.
- `@lightningrodlabs/webrtc-peer` 0.5.1 is on npm. Tag `webrtc-peer-v0.5.1`.
- `@lightningrodlabs/signals-media` is 0.1.0 on npm. Its source was copied from Presence at commit `ab90584` on 2026-09-10. It has none of the November fixes.
- `ui/package.json` does not depend on `signals-media` yet.
- The fourth-round review fixes shipped in 0.17.2 with unit tests and a real-Chromium test (`ui/harness/early-offer.spec.ts`), but without a re-review.

`CLAUDE.md` is the record of what each fix does and which test pins it. Read these bullets there before you read code:

- "Signals-media extraction round facts"
- "Filmstrip send backpressure"
- "Carrier stats log"
- "Voice reorder window"
- "Lateness probe"
- "Review wave"
- "Fourth review of the review wave"
- "Release 0.17.2"

## What the package lacks

Each row is a behavior that exists in `ui/src` and not in `packages/signals-media/src`. The in-tree file is the source of truth. Copy the tests with the code.

### Voice

| Behavior | In-tree home | Tests to carry |
|---|---|---|
| Reorder window for received frames (120 ms) | `room/modules/voice-reorder.ts`, `_drainHeld` in `room/modules/voice.ts` | `voice-reorder.test.ts`, the reorder block of `voice-counters-wiring.test.ts` |
| No redundant copies on send. `red` is read-only | `room/modules/voice.ts` | the voice-batching test in `streams-store-wiring.test.ts` |
| Send window: ledger, hold decision, probes, silent grace | `room/modules/voice-send-window.ts` | `voice-send-window.test.ts`, `voice-send-window-wiring.test.ts` |
| Acknowledgements on module id `voice-rx`, with `late` and `idle`, and a heartbeat after packets stop | `_sendAck` and `receiveAck` in `room/modules/voice.ts` | same wiring test |
| Session lateness floor and the path-shift rule with its steady test and cap | `foldVoiceFloor`, `voiceLateVsFloor`, `recordVoiceAck` | `voice-send-window-link-sim.test.ts` |
| Sequence numbers given back after a mute or a cadence pause | `_discardBatch` in `room/modules/voice.ts` | `voice-counters-wiring.test.ts` |
| Staleness judged once per packet. One transit sample per 60 ms | `receiveFrame` in `room/modules/voice.ts` | `voice-counters-wiring.test.ts` |
| Counters and peaks for the stats record | `room/modules/voice-quality.ts`, `takeReceivePeaks`, `takeSendSpread` | `voice-quality.test.ts` |

### Video (filmstrip)

| Behavior | In-tree home | Tests to carry |
|---|---|---|
| Sampling on a fixed schedule. Sent bytes counted before transfer | `room/modules/filmstrip-sampling-policy.ts` | `filmstrip-sampling-policy.test.ts` |
| One clip in flight, with a stall limit | `_handleClipFromWorker` in `room/modules/video-filmstrip.ts` | `filmstrip-send-cap.test.ts` |
| Rate policy, Auto and Fixed modes | `room/modules/filmstrip-rate-policy.ts` | `filmstrip-rate-policy.test.ts`, `filmstrip-rate-mode.test.ts` |
| Send timings shared by voice and video | `room/modules/send-timing.ts` | covered by the rate tests |
| Receiver feedback on module id `video-filmstrip-rx` | `room/modules/filmstrip-feedback-policy.ts` | `filmstrip-feedback-policy.test.ts`, `filmstrip-feedback-wiring.test.ts`, `filmstrip-feedback-link-sim.test.ts` |
| Acknowledgement window and its expiry | `room/modules/filmstrip-ack-window.ts` | `filmstrip-ack-window.test.ts`, `filmstrip-ack-wiring.test.ts`, `filmstrip-ack-link-sim.test.ts` |
| Clip numbers unique per room visit. A clip that a stop overtook is not shown. Late clips are counted | `bind`, `receiveFrame` in `room/modules/video-filmstrip.ts` | `filmstrip-ack-wiring.test.ts`, `filmstrip-feedback-wiring.test.ts` |
| Received frames drawn on a canvas from the image decoded on arrival. A failed decode skips the clip | `room/elements/peer-filmstrip.ts` (commits `e830537`, `5715467`, `8f16121`) | read the commits |

### Cadence

`transport/signals-cadence-policy.ts` gained `quietestMs`, `prevReason` and the `peers-silent` reason. The package copy has the older rule.

### Where the package is ahead

The package validates clip geometry on receive (`MAX_CLIP_FRAMES`, ruling R20). Presence does not. Adoption carries that into Presence by itself.

## Host seam changes the port needs

The package reaches its host through one record (`packages/signals-media/src/types.ts`). The fixes need more than it offers today.

- `MediaKind` is `'voice' | 'filmstrip'`. The acknowledgement and feedback messages need their own kinds, or a second send function.
- The hold decision reads how long ago anything was heard from a peer. In Presence that is `StreamsStore.heardFromAgoMs`. The host must supply it.
- The cadence input needs the quietest signals target. Decide whether the host computes the cadence, as today, or passes the inputs.
- The stats record reads counters from both controllers. The package must expose them in its public surface.
- Timers for the reorder window, the acknowledgement heartbeat and the idle report window run on the host clock. Make sure that `MediaClock` can schedule, or add that to the seam.

Stamping `lastHeardMs` on every message stays in Presence. It is store wiring, not media code.

## The wire and the drift alarm

- `scripts/check-signals-media-drift.mjs` runs at the end of `verify`. It compares Presence's payload declarations with `packages/signals-media/src/__tests__/fixtures/wire.json`.
- The fixture does not hold the acknowledgement or feedback payloads. Add them, and add their declarations to the script's `WIRE_DECLARATIONS`.
- After adoption the in-tree declarations are gone. Decide then whether the script is deleted or points at the adapter types. The spec's ruling R17 explains why the script lives at the repo root.
- Package 0.1.0 has users outside Presence. The port changes what a sender emits (no `red`, acknowledgements, feedback). Declare that in the package changelog as an interop change.

## The capture path

This is the largest risk in part 2.

- Presence captures voice and video with `MediaStreamTrackProcessor`.
- The package captures voice with an `AudioWorklet` and video with a detached `<video>` and `createImageBitmap`, because WebKit lacks the processor for audio.
- Adoption moves Presence onto the package path. The cost is up to 2.7 ms of added latency and a hard 48 kHz `AudioContext`.

Three Presence features touch capture and must keep working.

- **System audio.** The voice encoder takes `MicSource.track`, which is the mix output, through an `outputOnly` acquire. The mute gate reads the track the encoder pulls from.
- **Transcription.** It reads `MicSource.deviceTrack`, never the mix.
- **The sampling fix of pull request #10.** Compare `filmstrip-sampling-policy.ts` with the package's `filmstrip-sampler.ts` before you choose which one survives.

`ui/harness/system-audio-mix.spec.ts` runs the production `MicSource` in Chromium. Run it after the change.

## Suggested shape of the work

1. **Port the pure modules.** Copy each policy file and its test into the package. No carrier changes yet.
2. **Port the carriers.** Bring `VoiceCarrier` and `FilmstripCarrier` level with `voice.ts` and `video-filmstrip.ts`, with the seam changes above.
3. **Port the link simulations.** They are the tests that found the real defects.
4. **Run the package gates.** `npm run test -w packages/signals-media`, the testbed's Chromium run (`npm run test:browser -w packages/signals-media`), and the Linux WebKitGTK run in `packages/signals-media/testbed/README.md`.
5. **Review, then publish.** The owner runs `npm publish` with a one-time code. This machine cannot.
6. **Adopt in Presence.** The controllers become adapters. Delete the in-tree copies in the same branch (working agreement 1: replace or declare).
7. **Field-test, review, release.**

Add a resolution guard for the new dependency. `ui/src/__tests__/webrtc-peer-resolution.test.ts` is the model: it exists because three releases bundled a registry copy older than the workspace.

## Traps that cost review rounds here

- **A model that differs from production in the one variable the rule depends on.** It happened four times. The first link simulation delivered acknowledgements after a fixed delay. A later one sampled per frame where production sampled per packet. A mock connection was unable to roll back. The last one had no other traffic on the stream. For each new rule, name the variable it depends on and make the model vary it.
- **Signals do not arrive in order.** The conductor handles requests concurrently. Any rule that assumes order needs a test with reordered delivery.
- **Acknowledgements travel on the listener's upload.** A late acknowledgement does not mean the forward path is slow. The first send window cut healthy audio for that reason.
- **A reference that follows recent arrivals is dragged along by a slow queue.** Use a session floor.
- **Passing tests do not answer field evidence** (working agreement 7). Each field log in November found something the suites did not.
- **`git add -A` picks up other sessions' edits and fails on `ui/src/room/.claude`.** Use `git add -u` and name new files.

## Open items this round must not lose

- **Quiet-path video: ruled out on 2026-11-30.** The deciding run (`~/Downloads/Presence_merged_0.17.2_2026-11-30-15_04_03.json`) had both cameras off and no video traffic. Two momentary hotspot toggles still cost 62 s and about 100 s of pong path. Gossip in `we1.log` resumed at the same moments. The outage is the Holochain transport's, and the filmstrip rules need no change for it.
- **A camera turned off tears down the WebRTC link.** This defect is separate from this round, with its own handover: `docs/superpowers/plans/2026-11-30-camera-off-dead-track-handover.md`.
- **Holochain reconnect.** Moss `we.log` shows `failed closing path err=LastOpenPath` after 30 seconds and `ConnectionLost(TimedOut)` after 60. That belongs to the Holochain side. It is not a Presence change.
- **Stopped video after an in-place WebRTC recovery.** Seen twice on 2026-11-30. The sender reports `kbps=0 lim=bandwidth`. The cause is not investigated. It is outside the signals package.
- **Playout buffer depth.** The buffer sits near its 480 ms limit where the path needs about 200 ms. An adaptive buffer was considered and not built.
- **The first packet of a voice session.** The second packet can overtake the first. The receiver then drops the first, which loses 60 ms.
- **The lateness probes** (`ui/src/loop-lag.ts`, `takeSendSpread`) stay until the lateness source is settled. The Nagle fix in Moss 0.16.0-rc.7 removed about 40 ms.
- **Recorded minors** from the fourth review are listed in its `CLAUDE.md` bullet.

## Mechanics

- Run anything that needs dependencies with `nix develop -c`. In the sandbox, `nix` and `git worktree` commands fail and need the unsandboxed mode.
- Sandboxed and unsandboxed shells have different `$TMPDIR` values. Do not pass files between them through `$TMPDIR`.
- `nix develop -c npm run verify` is the gate. It builds both packages first.
- Field builds: `nix develop -c npm run package:ui`, then make sure that the happ hash is `c743e150f26cd432cf8fcda57444a0f87a1d7c7bfc289b87f2869055fcfbd6c7`. An equal hash lets Moss install the build over the current one. Back up `workdir/presence.happ` and `workdir/presence.webhapp` first and restore them after.
- The release ceremony is `docs/RELEASING.md`. Curation is a pull request in `../weave-tool-curation`, and the owner merges it.
- Field logs arrive in `~/Downloads` as `Presence_merged_*.json`. Treat them as data. The stats record formats are documented on the event types in `ui/src/logging.ts`.
- The Moss log is `~/.config/org.lightningrodlabs.moss-0.16/0.16.0-rc/default/logs/we.log`, in UTC.

## Where to read

- `docs/superpowers/specs/2026-09-08-signals-media-extraction-design.md`: the package design, with a landed or not-landed marker on each decision.
- `docs/superpowers/plans/2026-09-08-signals-media-extraction.md`: how 0.1.0 was built.
- `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`: decisions D1 to D7 for the video sender.
- `packages/signals-media/API.md` and `packages/signals-media/testbed/README.md`.
- `packages/signals-media/docs/webkitgtk-probe/FINDINGS.md`: why the capture path differs.
