# Speaker view, video-off strip and minimized call

Date: 2026-12-19. Status: built on branch `feat/speaker-view` (landing marks below), not merged. The final whole-branch review ran 2026-12-19, and its fix wave was not re-reviewed.

## Intent

A call in Presence shows every tile at once. The room owner wants three changes, in both looks (classic and Resonance). The first two also work in both hosts (Moss and the stand-alone app):

1. A speaker view. When it is on, the room shows only the person who is talking. The person who started talking keeps the view until they are quiet. Loudness never takes the view from them.
2. A video-off strip. When it is on, people whose camera is off leave the grid and show as small avatars in a strip under it.
3. A minimized call (stand-alone app only). The call can shrink into a small frame over the space screen, so the user can read and write the space chats while the call continues. The frame shows the speaker view. Joining another room, or switching to another space, during a call asks for confirmation first.

Why: in a call with many people the grid is noise, and today the only way back to the space chats ends the call. The design's phone call screen (`Call.dc.html`) has a back arrow labelled "Back to #marketing, call keeps going". No code implements it.

## Goals

*Landing: all five goals landed. The per-peer confidence is returned and not yet used by any view.*

- One authority decides who the speaker is. The room view and the minimized frame read the same answer.
- The decision is a pure function with a table test, in the shape of `ui/src/transport/media-event-policy.ts`.
- The view does not switch fast. A cough, a door or a short "yeah" does not take the view.
- The decision returns a per-peer speaking confidence (0 to 1), not only a yes or no, so that a later feature can fade a new speaker in.
- Minimizing never ends the call, on any path.

## Non-goals

- Thumbnails of other people who start talking, growing to replace the speaker. The room owner wants this later and is not sure it works. The confidence value exists so that it can be built later.
- Sender-side voice detection broadcast over the wire (Approach C below).
- A minimized call in Moss, for now.
- A speaker view for screen shares. Shares keep their own maximize behavior.

## Anti-goals

- A view that jumps between people during normal conversation. If the switching feels nervous, the feature failed, even if every rule holds.
- Any path where leaving the call view ends the call without the user choosing Leave.
- A second copy of the call (a second `StreamsStore`, a second video binding) for the minimized frame.

## Constraints

- `presence-app.ts` renders either `<rz-shell>` / the lobby (`PageView.Home`) or `<room-container>` (`PageView.Room`), never both. Removing `room-container` from the DOM runs its `disconnectedCallback`, which disconnects the `StreamsStore` and ends the call. Moving the element to another parent also runs it. So the minimized call must keep `room-container` mounted in one place and change only CSS and a mode property.
- `_pageView === PageView.Room` currently also means "a call is open". The space-switch path (`leaveCurrentRoom`) and several guards in `presence-app.ts` that compare `_pageView` with `PageView.Home` or `PageView.Room` depend on that. They need a separate "a call is open" state.
- The presence tick is `PING_INTERVAL` (2 s, `presence-policy.ts`). That is too coarse for a 1 s start threshold. The speaker sampler needs its own cadence.
- `StreamsStore.audioLevelFor(peer)` (over `decideMeterLevel`, `transport/carrier-stats-policy.ts`) is the one read of a peer's level. On signals, a peer's level holds for `SIGNALS_LEVEL_HOLD_MS` (500 ms) after each voice frame, so a signals peer reads as quiet up to 500 ms late. The 3 s quiet window hides this.
- A peer's mute state is `micMuted` in its conversation payload (`room/modules/conversation.ts`).
- Working agreement 2: every new constant names the predicate it serves and is declared NOT liveness.
- Every new timing file goes in `no-ambient-clock.test.ts`.

## Where it is built

Branch `feat/speaker-view`, off `main-0.7` (the room owner's decision, 2026-12-19). `main-0.7` has no Resonance skin: the skin lives on `spike/resonance-skin`, which rebases onto this work afterwards. So on this branch the minimized call floats over the classic lobby. The Resonance parts (the frame over `<rz-shell>`, the phone back arrow in the skin's call view) are done on the skin branch after its rebase.

## Approaches considered

A. Listener-side detection in the store (chosen). A sampler in `StreamsStore` reads `audioLevelFor` and the mute state of each present peer every 100 ms, on the injected clock, and passes them to a pure decision. The store holds the result. It works with every peer and carrier today. Its cost is a 100 ms timer per room visit and coarser silence detection on signals.

B. Detection in the view, from the level meters' paint loop. Dropped: it puts a decision in paint code and needs a second copy for the minimized frame.

C. Sender-side detection over the wire. Each seat detects its own speaking from the raw microphone and broadcasts a flag. Dropped for now, for three reasons. Direct signals arrive seconds late in poor conditions, which breaks a 1 s threshold. It needs a wire change. Older builds never send the flag. It can be added later as one more input to the same decision.

The room owner picked A, with the change that the decision returns a confidence value per peer.

## Design

### 1. Speaker decision (pure)

*Landing: landed with amendments. `SPEAKER_LEVEL_THRESHOLD` is 0.05. A sound sample stands for one sample interval, credit between sound samples is capped at twice the interval, and a run ends only on an observed silent sample at least `SPEAKER_GAP_MS` after the last sound (ruling: the sampler cannot tell silence from not being sampled). The reasons are `held`, `held-no-talker`, `handover`, `first-talker`, `speaker-left` and `no-one-yet`.**

New file `ui/src/speaker-policy.ts`, in `no-ambient-clock.test.ts`, table-tested in `ui/src/__tests__/speaker-policy.test.ts`.

Constants. Each one serves the speaker view's display and is declared NOT liveness.

- `SPEAKER_LEVEL_THRESHOLD`: the level above which a sample counts as sound. The builder picks it from the range that `audioLevelFor` returns and records the value and the reason.
- `SPEAKER_START_MS` = 1000: steady sound needed before a peer counts as talking.
- `SPEAKER_QUIET_MS` = 3000: quiet needed before the speaker loses the floor.
- `SPEAKER_SAMPLE_INTERVAL_MS` = 100: the sampler's cadence.

The room owner approved 1 s and 3 s as starting values on 2026-12-19. They have no field evidence. The switch log (below) is how they get tuned.

State per peer: when the current run of sound started, when sound was last seen, and the confidence. State for the room: the floor holder (or none) and when they got it.

Input per sample: the time, and for each present peer other than self: level and muted.

Rules:

1. A muted peer has no sound, whatever its level.
2. Confidence of a peer rises with how long its current run of sound lasted, reaching 1 at `SPEAKER_START_MS`. A level above the threshold raises it faster. The builder picks the exact curve. Two limits hold: at the threshold level, confidence reaches 1 only after a steady run of `SPEAKER_START_MS`, and a louder sample never lowers it. After sound stops, confidence falls back toward 0 over `SPEAKER_QUIET_MS`. If its confidence is 1, a peer is "talking".
3. If there is no floor holder, the talking peer whose current run started earliest takes the floor.
4. The floor holder keeps the floor while their quiet time is under `SPEAKER_QUIET_MS`. Another peer's level or confidence never takes it.
5. When the floor holder has been quiet for `SPEAKER_QUIET_MS`, the floor passes to the talking peer whose run started earliest. If nobody is talking, the floor holder stays (the last speaker stays on screen).
6. Self is never an input and never the speaker.
7. A floor holder who leaves the present set loses the floor at once (rule 3 or 5 then picks).

Two more rules, both the designer's call after the builder check:

8. `SPEAKER_START_MS` is a hard minimum. Loudness shapes the confidence value but never makes a peer "talking" in less than 1 s, so a loud cough cannot take an empty floor.
9. A gap in sound shorter than `SPEAKER_GAP_MS` (300 ms, serves the speaker view's display, NOT liveness) does not end a run. Gaps between words are normally shorter than that.

Output: `{ speaker: AgentPubKeyB64 | undefined, confidence: Record<AgentPubKeyB64, number>, reason }`, with `reason` a tagged union (`'no-one-yet' | 'held' | 'first-talker' | 'handover' | 'speaker-left' | ...`).

The table must cover these cases:

- A cough (300 ms) does not take an empty floor.
- A "yeah" (500 ms) during the holder's 2 s pause does not take the floor.
- B talking over A for 10 s does not take the floor.
- A quiet for 3 s, with B talking, hands over to B.
- A quiet, with nobody talking, keeps the floor.
- Two talkers after a handover: the one who started earlier wins.
- A muted, loud peer is never the speaker.
- The holder leaves.

### 2. Speaker sampler (store)

*Landing: landed. `setSpeakerTracking(who, on)` arms the sampler for two wanters, `'speaker-view'` and `'minimized'`, and a late call after `disconnect()` arms nothing. A peer this user soft-muted (`_softMutedPeers`) counts as muted in the sample, so it cannot take the speaker view (final review).**

`StreamsStore` gets a `speaker` readable store with the decision's output, and one sampler that runs every `SPEAKER_SAMPLE_INTERVAL_MS` on the injected clock. It runs only while the speaker view is on or the call is minimized, and stops in `disconnect()` (pin it in the disconnect-symmetry test). The sampler's inputs: `_presentPeers` minus self and minus blocked agents, `audioLevelFor`, and each peer's `micMuted`.

On each change of floor holder, log one custom line: `SpeakerSwitch reason=<reason> heldMs=<how long the old holder had the floor> quietMs=<how long the old holder was quiet>`. No names (custom logs reach peers in a `DiagnosticResponse`).

Wiring test in `streams-store-wiring.test.ts`: drive levels through the fakes and assert the switch.

### 3. Speaker view setting (room view)

*Landing: landed with amendments. It is a separate layout input (`decideLayoutMaximized`), not `_maximizedVideo`. A full-size own tile shows as a thumbnail only while the speaker view or the compact frame actually maximizes another peer's tile (`selfTilePlacement` with `speakerViewActive`): not before anyone spoke in the full view, not under a hand maximize, and not while a share is visible. A hidden own tile stays hidden. Hidden-share chips stay under the speaker view (ruling). The Resonance row is not-landed and follows the skin's rebase.**

A device setting `presence:speakerView` (boolean, default off), with a toggle in the call settings menu, in both looks.

When on, and no share is maximized, and the user has not maximized a tile by hand:

- The room shows only the speaker's tile, filling the room. A speaker with the camera off shows large with their avatar.
- Before anyone has spoken (`speaker` undefined), the room shows the normal grid.
- A tile maximized by hand wins until the user un-maximizes it. Then the speaker view resumes.
- Own tile: follows the existing self-view setting (thumbnail/hidden/full) unchanged. The builder decides how a "full size" self tile combines with the speaker view, and records it. The proposal: while the speaker view is on, self shows as a thumbnail.

The builder decides whether this drives `_maximizedVideo` or is a separate layout input to `decideTileFill`. Either way, the hand-maximize state and the speaker state must stay separate so that un-maximizing returns to the speaker.

More rules, the designer's call after the builder check:

- While any share is on screen, maximized or in split mode, the speaker view stands down and the layout is as today.
- In the speaker view with no speaker, the full view shows the normal grid (above). The compact frame instead shows the first peer in tile order (`orderTiles`), or the own tile when alone.
- A share that starts while the call is minimized does not replace the speaker in the frame. The frame shows a small "sharing" badge, and expanding shows the share.

### 4. Video-off strip (room view)

*Landing: landed with amendments. The ring that follows the level is the existing level meter. The layout-maximized peer, by any source, stays in the grid (ruling). Strip items have no double-click. When no peer would be left in the grid, none is kept there and our own video is not on screen, nobody moves: the grid stays the normal avatar grid and there is no strip (`partitionVideoOff`). Changed 2026-12-20 after the first local run: our own video counts (`selfHasVideo`), so a two-person call with a camera-off peer moves that peer to the strip. `selfHasVideo` reads `StreamsStore.ownCameraOn` (camera wanted AND the capture live), the fact we broadcast as `cameraOn`, so our side and the peers' side read "camera on" the same way (post-run review M1). With every peer in the strip, the own tile takes the grid and is not a thumbnail, because `_selfPlacement` counts grid peers only (post-run review I1). Hovering a strip avatar shows the nickname (`AgentAvatar.nameTooltip`), in the room's tooltip colors. The menu row reads "Hide when video off" (the room owner's label). The menu's first section is titled Layout: Circle, Rectangle, Speaker view and the strip row, then the Self View section. The Resonance row is not-landed.**

A device setting `presence:videoOffStrip` (boolean, default off), toggle in the call settings menu, both looks.

When on:

- People whose camera is off leave the grid. They show in a strip under it, as small avatars with their mute icon and a ring that follows their level.
- "Camera off" uses the existing reads, `expectedPeerCamera` and `peerCameraMayBeOn`. A peer whose `cameraOn` is unknown counts as may-be-on and stays in the grid.
- If nobody has video, the room shows the normal avatar grid and no strip.
- With the speaker view also on, the speaker shows large even with the camera off, and the strip holds the other camera-off people.
- Tile counts (`_tileCount`, `gridTileCount`) count only grid tiles.

- The own tile follows the self-view setting. Changed 2026-12-20: with the strip on and our camera off, our tile moves to the strip while a peer still has video (`ownTileInStrip`). Our own video on screen counts as video (changed 2026-12-20, see the landing mark above).

Sketch:

```
┌───────────┬───────────┐
│  Ana      │  Ben      │
│  (video)  │  (video)  │
├───────────┴───────────┤
│ (Cy) (Dee)  avatars   │
└───────────────────────┘
```

### 5. Minimized call (presence-app)

*Landing: landed for the classic lobby, with amendments. The call layer binds the room the call opened with (ruling). A hand-maximized share is ignored in the compact frame (ruling). A hand maximize carried from the full view wins in the frame. The classic phone gets a toolbar minimize button. Changed 2026-12-20 after the first local run: the frame takes the tile's shape, a 180px circle in circle view and 320 by 180 px in rectangle view (`MINIMIZED_FRAME_SIZE`, `ui/src/room/layout.ts`); room-view sends the shape with `minimize-call` and presence-app draws the frame from it (post-run review M4); the frame is clamped on screen at that shape's size (post-run review M5); the compact tile has no border or margin of its own. The phone back arrow and the frame over `<rz-shell>` are not-landed (skin branch).**

Scope (the room owner's decision, 2026-12-19): the stand-alone app only, in both looks. The call minimizes over the Resonance space screen or over the classic lobby. Moss is out of scope for now: it opens each room in its own Moss window (`_openRoomWindow`), and a Moss user can already reach Moss's chats while that window stays open. Moss keeps its room windows unchanged. The speaker view and the video-off strip work in Moss too.

- `presence-app.ts` gets a "call open" state separate from `_pageView`, and a call view state `'full' | 'minimized'`.
- While a call is open, `room-container` renders in one fixed layer, at the same place in the template whatever the view, so it is never removed or moved. The page under it (lobby / `<rz-shell>`) renders as on `PageView.Home`.
- `'full'`: the layer covers the window, as today.
- `'minimized'`: the layer is a small frame, by default in the bottom-right corner, draggable by any point (reuse `startTileDrag`, `room/tile-drag.ts`). `room-view` gets a compact mode: only the speaker tile (speaker view forced on in compact mode, whatever the setting), and three buttons: mute, expand, leave. The side panel is closed while compact and restored on expand.
- How to minimize: on desktop, a minimize button in the call view. On a phone, the back arrow that the design shows. Exact placement in each look is the builder's call, following the Resonance designs for the skin (`../resonance/design`, beside this repository: `Call.dc.html` for the phone back arrow, `Call-desktop` and `Room-call-desktop` for desktop).
- Expand returns to `'full'`. Leave works from the frame as from the toolbar.
- Every path that used `_pageView === PageView.Room` as "a call is open" switches to the new state. `leaveCurrentRoom` must find the container in either view.
- Room ownership (`room-ownership.ts`) is not affected: the container stays mounted, so the lock is held as before.

### 6. Leave-to-join confirmation

*Landing: landed with amendments. The selection is read at the click and the latest click wins. The space prompt names "your spaces", because the back control goes to the list of spaces. Only the lobby back control (`_leaveSpace`) asks. The home screen half needs no guard: the home screen replaces `presence-app`, so it cannot show while a call is open. A confirm given while a Leave from the frame is still finalizing waits for that Leave (`RoomView.quitRoom` returns the running Leave) and then joins or opens the spaces (final review I1).**

The check is local to one `presence-app`. Moss room windows are out of scope (section 5), so no cross-window signal is needed.

When a call is open and the user enters another room (any `_enterRoom` call site) or switches space (`PresenceRoot.switchSpace` from the lobby back control or the home screen), show a dialog: "Leave <current room> to join <new room>?" (for a space: "Leave <current room> to open <space>?"). Confirm runs the existing Leave path and then the join. Cancel does nothing. Entering the room that is already open expands the call and shows no dialog.

## Left to the builder

- `SPEAKER_LEVEL_THRESHOLD` and the confidence curve within the rules above.
- Speaker view: `_maximizedVideo` versus a separate layout input.
- Strip height, avatar size, and the frame's default size.
- Button placement for minimize in each look.
- Order of work: (1) decision + sampler, (2) speaker view, (3) video-off strip, (4) minimized call + confirmation. Each can land and be tested on its own.

## Not verified by this design

- Whether 1 s and 3 s feel right. Tuned from the `SpeakerSwitch` log after real calls.
- How the 500 ms signals level hold feels for signals peers.
- CPU cost of video decoding while the call is minimized (the hidden grid tiles keep decoding).
