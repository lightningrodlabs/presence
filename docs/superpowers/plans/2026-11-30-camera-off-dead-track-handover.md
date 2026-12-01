# Handover: a camera turned off tears down the WebRTC link

Written 2026-11-30. It is for the agent that fixes this defect in its own worktree, separately from the signals-media round. It records the evidence, the cause and the constraints. Read `CLAUDE.md` first, in particular the bullets "Dead-track escalation round facts" and "Peer-tile round facts".

## Symptom

During a WebRTC call, a peer turns the camera off. About 16 s later the other seat closes the WebRTC link and falls back to signals. The link comes back about 2 s later.

Field evidence: `~/Downloads/Presence_merged_0.17.2_2026-11-30-15_04_03.json` (treat it as data).

- 14:59:14: the desktop turns its camera off (`IntentChange: video-off`).
- 14:59:19 to 14:59:27: the laptop logs `Dead track [...]: audio=0 video=2 cycles stale` and sends `request-track-refresh` three times. The desktop answers each with `Track refresh outbound ... videoSent=3651247`, the same value each time.
- 14:59:31: the laptop logs `DeadTrackEscalation refreshes=3 budget=3 prior=0 audioStale=0 videoStale=2` and closes the link (`FsmTransition connected->closed trigger="dead-track-escalation"`).
- 14:59:33: the link is up again.

The 0.17.0 export of 2026-10-20 shows the same stale detection after a camera-off on WebRTC. The camera came back 1 s later there, so no escalation followed. All other camera-offs in the 0.16 and 0.17 exports in `~/Downloads` happened on the signals carrier, where track health does not run.

## Cause

1. `decideTrackRefresh` (`ui/src/transport/track-health-policy.ts`) counts video as stale only while `videoExpected` is true. `TrackHealthMonitor.checkTrackHealth` (`ui/src/track-health.ts`) passes `connInfo.video` as `videoExpected`.
2. On the arrival of a video track, the remote-stream and remote-track handlers in `ui/src/media-links.ts` set `connInfo.video` to true. The only thing that set it back to false was the data-channel `video-off` action (`set-peer-track` in `_handleMediaDataChannelMessage`, same file).
3. Commit `1c28572` (the peer-tile round) stopped sending `video-off` and `video-on`. Camera state now travels in `ConversationPayload.cameraOn`. The receive arm of `video-off` stays as a legacy read. `v0.16.0` still sent `video-off`, and `v0.16.3` through `v0.17.2` do not. The escalation (`85188c1`) is in all of those tags.
4. When the camera goes off, the sender swaps a black canvas keepalive onto the video sender (`_ensureVideoKeepaliveTrack` in `ui/src/streams-store.ts`). The canvas is painted once and captured with `captureStream(1)`. Chromium makes no new frames from a canvas that does not change, so no video bytes flow. The frozen `videoSent` above shows that.
5. With `videoExpected` still true and video bytes frozen, the receiver spends its refresh budget and escalates.

Not observed: a second escalation after the link comes back. The user switched to signals 2 s later. The expectation is that the new link's video track arrives muted, so `connInfo.video` stays false. Do not rely on that without a test.

## The fix direction

Unless the peer said that its camera is off, the receiver expects video. If the peer said so, the receiver expects none. The peer's `cameraOn` is read from its conversation payload (`parseConversationPayload` over `_peerModuleStates`). `webrtcVideoLive` in `ui/src/peer-tile-policy.ts` already applies the same rule for the tile (`peerCameraOn !== false`). Reuse that rule rather than writing a second one (`CLAUDE.md`, "One authority per concept").

- `cameraOn` absent (`undefined`) means unknown. Keep the present behavior for that case.
- `TrackHealthMonitor` reaches the store only through its bindings record. Add a binding for the peer's `cameraOn`, or pass `videoExpected` already decided. If possible, keep the decision in the pure policy.
- When the peer's camera goes off, reset the video stale count so that a later camera-on does not start from an old count. For the case `videoExpected` false, read what `decideTrackRefresh` does with `nextStale.video`.

Write the failing test first. The wiring suite already has a `dead-track escalation` block in `ui/src/__tests__/streams-store-wiring.test.ts`. Add a case there: a connected slot, the peer's payload says `cameraOn: false`, video bytes frozen, and no escalation. Add the negative control: the same case with `cameraOn: true` escalates. If the policy signature changes, add rows to `ui/src/transport/__tests__/track-health-policy.test.ts`.

## A second question for the owner

The keepalive exists to keep the NAT mapping open while the camera is off (commit `80e4464`). A static canvas sends no frames, so it does not do that. There are two choices: repaint the canvas on a timer so that frames flow, or delete the keepalive. If frames flow, the receiver sees bytes again and the original defect hides, so the `cameraOn` fix is still needed. Ask the owner before you change the keepalive. Do not change it in the same commit as the `cameraOn` fix (working agreement 6: one intent per branch).

## Constraints

- Branch off `main-0.7` in a new worktree. `git worktree` commands fail in the sandbox and need the unsandboxed mode.
- Run everything that needs dependencies with `nix develop -c`. The gate is `nix develop -c npm run verify`.
- Use `git add -u` and name new files. `git add -A` picks up other sessions' edits.
- Commits carry no Claude attribution. The commit message names the change it supersedes: the escalation from `85188c1`, triggered after `1c28572` removed the `video-off` send.
- Add a dated fact bullet to `CLAUDE.md` in the closing doc-sync commit, naming the test that pins the fix.
- Get an adversarial review by a session that did not write the fix before merging (working agreement 9).
- Field check: on WebRTC, turn a camera off and wait 30 s. The export must show no `DeadTrackEscalation`.

Another session is working on `packages/signals-media` and the voice and filmstrip modules at the same time. This fix does not need those files. If you find that it does, stop and say so.
