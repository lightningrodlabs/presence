# Room Hearth: a chat panel for each room

Date: 2026-12-15. Branch `feat/room-hearth`, cut from `fix/standalone-webkit-fixes` @ `20c101d`.
Worktree `../presence-room-hearth`.

## Status

2026-12-15: Tasks 1 to 10 of the plan landed on `feat/room-hearth`
(`20c101d..142f8ed`), each reviewed by a session that did not write it. Not
merged. The whole-branch adversarial review ran on 2026-12-15: three reviewers
by area plus a claim check, by sessions that did not write the branch. It
found no Critical and eleven Important (ten from the three reviewers, one from
the claim check). The final fix wave fixed them. One re-review of the wave, by
a session that did not write it, found them addressed, with Minor findings
that the `CLAUDE.md` bullet records. The wave ends with the commit `docs: room Hearth
round, final-review fixes`. Each Goal and each call below carries its mark. What was not verified, what is
declared and what is recorded but not fixed are listed in the "Room Hearth"
fact bullet of `CLAUDE.md`.

Each section below marks what the owner decided ("decided") and what is the
author's call ("call"). A call can be changed in review without reopening the
design.

## Intent

The stand-alone Presence app has no Moss around it, so it has no Hearth: the
place where the members who are online write to each other. This round gives
each Presence room its own Hearth as a side panel, with the capabilities the
Moss Hearth has. In Moss the group already has a Hearth, so the room Hearth is
available there and off by default.

A lobby or greenroom feature comes soon after this round. The room Hearth must
work there without a redesign, so people can write before they join a call.

## Goals

1. A member writes text in a room's Hearth, and the members who are reachable
   on that room receive it. The sender sees who confirmed it.
   Mark: landed (`room-hearth.ts`; the marks by `decideAckMark`, `hearth-ack-mark.ts`).
2. When a peer is heard from, each message it did not confirm is sent again.
   Mark: landed (`hearth-unconfirmed.ts`, `room-hearth.ts`).
3. Each person keeps the room's messages on their own device for a number of
   days they choose, 1 to 30, default 1. (Decided: same rule as Moss.)
   Mark: landed with a change: the panel's menu offers 1, 3, 7, 14 and 30
   days (`elements/hearth-panel.ts`); storage clamps 1 to 30 (`hearth-storage.ts`).
4. `@` opens a popup to pick a member. A mention of me is marked.
   Mark: landed (`hearth-mentions.ts`, `elements/hearth-mention-popup.ts`).
5. A pasted image is scaled and sent inside the message.
   Mark: landed (`elements/hearth-image-scale.ts`, `elements/hearth-input.ts`).
6. A file is offered in a message. Its bytes go only to a member who accepts
   it, in chunks, with progress. The result must match the hash in the offer.
   Mark: landed with a change: saving returns a tagged `SaveFileResult`
   (`ui/src/host/host.ts`), and the sender bounds requests per transfer and
   per requester (`hearth-file-shares.ts`).
7. Dictation into the input, on a host that has local models. (Decided: the
   stand-alone app gains that service later. The control keys on the
   service, not on the host kind.)
   Mark: landed with a change: `start` takes an optional `AbortSignal`, and a
   muted call track is refused (`hearth-dictation.ts`). Not run against a real
   speech service.
8. The panel is on in the stand-alone app. In Moss it is off until the user
   turns it on.
   Mark: landed (`hearth-enabled.ts`); the Moss switch is in the call
   settings menu (`ui/src/room/room-view.ts`), see the Panel section.

## Non-goals

- No DNA or zome change. No new signal type. No capability.
- No delivery to a member who is offline. As in Moss, the Hearth is for the
  people who are there. A span in which this device could not receive is
  shown as a cut in the timeline.
- No shared history. History is per device.
- No lobby or greenroom UI in this round, and no Hearth outside an open room.
  The round only makes sure that the Hearth code does not depend on a call.
- No OS notifications. The room toolbar shows an unread count (see Panel).
- No extraction into a shared package with Moss (see Approaches).

## Anti-goals

- A file transfer or an image must not make signals voice late for the people
  in the call.
- A hostile peer must not be able to make us render raw markup, store without
  bound, or send without bound.
- A room Hearth message must not leave the room's cell.

## Constraints found in the code

- `Message` traffic rides Holochain direct signals: `RoomClient.sendMessage`
  (`ui/src/room/room-client.ts`), msgpack `{ msg_type, payload }`, 1 MiB
  ceiling, `DIRECT_SIGNAL_SEND_TIMEOUT_MS` (5 s). `RoomClient.onSignal` is
  the one receiver and filters by cell.
- A `sendDirectSignal` request waits for its slowest target (CLAUDE.md,
  "Module broadcasts go to present peers"). A send to an agent that is not
  reachable holds the request for the timeout.
- kitsune2 writes all frames of a connection onto one ordered stream
  (CLAUDE.md, "Filmstrip send backpressure"). Hearth bytes queue in front of
  voice and pings to the same peer.
- `StreamsStore` exists only during a call (`StreamsStore.connect`, built by
  `room-container.ts` on join). `handleModuleData` (`ui/src/streams-store.ts`)
  ignores a module id that is not registered.
- A lobby member is invisible to others today: the lobby listens passively
  (`PassivePresenceTracker`) and sends nothing. `RoomClient.pingBackend` has
  no caller.
- Persisted data: `localStorage` through `deps.storage`, and IndexedDB for
  transcripts (`ui/src/room/transcripts/store.ts`). The per-room key is
  `roomTranscriptKey(dnaHashB64, roleName)`.
- Profiles come through `ProfilesView` (`ui/src/host/host.ts`). In the
  stand-alone app the profile exchange fills them, and it runs only
  inside a call. A lobby Hearth can show a key with no name. (Declared. The
  greenroom round decides whether the exchange moves out of the call.)
- UI strings already use `msg()` from `@lit/localize`.

## Approaches

1. **Port into Presence (picked by the owner).** The pure parts of the Moss
   Hearth are copied into `ui/src/hearth/` with their tests. The elements are
   written for Presence. Messages ride `ModuleData`. Cost: a second copy that
   can drift from Moss.
2. **Shared package**, as `signals-media` was. One copy. But the Moss Hearth
   changed on 2026-12-13 and is still moving. The Moss elements use Moss
   internals in 34 places. Moss needs its own adoption round before the
   package pays off. Not picked. The port is written against one host record
   (below), so a later extraction moves files and does not redesign them.
3. **Add the foyer DNA role.** Evaluated at the owner's request and rejected.
   The foyer zome only relays (`send_message` calls `send_remote_signal`).
   Presence's direct signals do that with no zome call. A new role changes the
   happ bytes. That means a `HAPP_CHANGE=1` release, a separate install in
   Moss, and a new DNA for stand-alone share codes.

**Declared parallel copy (working agreement 1).** `ui/src/hearth/` is a second
implementation of code in the Moss repository, copied at Moss commit
`3ae5522c`. The sources are `src/renderer/src/groups/foyer*.ts`, `stream.ts`,
`file-transfer/` and `elements/foyer-*.ts`. Each copied file
names its source file and that commit in its header. What retires the copy: a
shared package that both adopt. Trigger: the Moss Hearth going two months
without a wire or storage change, or the third fix that must be made in both.

## Design

### Shape

```
ui/src/hearth/
  hearth-payload.ts      parse of everything a peer sends (pure)
  hearth-stream.ts       messages and acks of one room (from Moss stream.ts)
  hearth-unconfirmed.ts  resend of what a peer did not confirm
  hearth-history.ts      retention, cuts, timeline (pure + storage seam)
  hearth-attachment.ts   image and file-offer checks (pure)
  hearth-mentions.ts     mention matching (pure)
  hearth-reach-policy.ts who a message goes to (pure)
  hearth-file-*.ts       offers, shares, chunked download, pacing
  room-hearth.ts         RoomHearth, the owner of one room's Hearth
  hearth-host.ts         HearthHost, the record RoomHearth is built over
  hearth-storage.ts      localStorage + IndexedDB implementation
  elements/              hearth-panel, hearth-stream, hearth-input, ...
```

`RoomHearth` is one class over an injected `HearthHost` record, like the
owners in `ui/src/` (`MediaLinks`, `PresenceLoop`). It does not import
`StreamsStore`, `RoomStore` or any element.

```ts
interface HearthHost {
  myPubKey: AgentPubKeyB64;
  roomKey: string;                       // roomTranscriptKey(...)
  clock: Clock;                          // ui/src/clock.ts
  send(to: AgentPubKeyB64[], chunk: HearthChunk): Promise<void>;
  onChunk(listener: (from: AgentPubKeyB64, chunk: unknown) => void): () => void;
  /** Agents this user blocked. Their chunks are dropped and they are no target. */
  isBlocked(agent: AgentPubKeyB64): boolean;
  /** All agents of the room's cell, self excluded. */
  roomAgents(): AgentPubKeyB64[];
  /** Peers whose media is on the signals carrier right now; [] with no call. */
  signalsMediaTargets(): AgentPubKeyB64[];
  profiles: ProfilesView;
  storage: HearthStorage;
  dictation?: HearthDictation;           // present iff the host has local models
  log(line: string): void;
}
```

Call: the production record is built in ONE place, `hearthHostFor(roomClient,
roomStore, host, logger)` in `hearth-host.ts`. It subscribes to
`RoomClient.onSignal` itself and filters `msg_type === 'ModuleData'` with
`moduleId === HEARTH_MODULE_ID` (`'hearth'`). It does not go through
`StreamsStore`, so it works with no call. `signalsMediaTargets` is a settable
slot that `room-container.ts` fills while a call is open.
Mark: landed with a change: `hearthHostFor` takes one input record (room
client, room agents, room key, clock, storages, nickname readers, dictation,
log), not `(roomClient, roomStore, host, logger)`; the slot is filled from
`StreamsStore._signalsTargets` (`hearth-host.ts`, `room-container.ts`).

Call: where a `RoomHearth` lives in this round. `room-container.ts` builds it
with the room's `RoomClient` and stops it when the container goes away (Leave,
or removal). After Leave nothing pings, confirms or stores. `RoomOwnership`
already lets one pane hold a room, so the history has one writer. `RoomHearth`
takes only the `HearthHost` record, so the greenroom round can build it
earlier and keep it across the call with no change inside `ui/src/hearth/`.
Mark: landed (`room-container.ts`); a start that throws does not stop the
join (`room-container-hearth.test.ts`).

Call: blocked agents. `isBlocked` reads the same stored block list the call
uses (`blockedAgents`). A chunk from a blocked agent is dropped before the
parse result is used, and a blocked agent is never a target.
Mark: landed (`hearth-host.ts` reads `blockedAgents` from session storage;
`room-hearth.ts`).

### Wire

Every Hearth chunk is the `chunk` of a `ModuleData` message with module id
`hearth`. No row is added to `SIGNAL_MSG_TYPES`. A build without the round
ignores the id (`handleModuleData`), which is the declared interop: an older
peer neither shows nor confirms a message, so the sender sees it unconfirmed.

```ts
type HearthChunk =
  | { t: 'Msg'; created: number; text: string; attachment?: Attachment }
  | { t: 'Ack'; created: number }
  | { t: 'Ping'; created: number }
  | { t: 'FileReq'; fileId: string; transferId: string; offset: number; length: number }
  | { t: 'FileChunk'; transferId: string; offset: number; bytes: string /* base64 */ }
  | { t: 'FileGone'; transferId: string };
```

`parseHearthChunk` (`hearth-payload.ts`) is the ONE read of a received chunk:
unknown in, tagged union out, never throws. It keeps the Moss rules
(`MAX_RECEIVED_CHARACTERS`, `MAX_CLOCK_DIFFERENCE_MS`, `parseAttachment` with
the WebP size read from the bytes and `cleanFileName`). The sender is
`from_agent`, which the conductor stamps. A fixture
`fixtures/hearth-wire.json` and a test pin the six shapes, as
`wire-fixture.test.ts` does for signals media.

Call: the stream id of Moss (`_all`) is dropped. A room has one stream.
Mark: landed (`hearth-stream.ts`).

### Who a message goes to

The predicate is **hearth-reachable**: a room agent that sent us a Hearth
chunk of any kind within `HEARTH_REACHABLE_MS` (26 s, the Moss
`OFFLINE_THRESHOLD`). A peer on an older build, or a Moss member with the
Hearth off, sends no Hearth chunk, so it is never a target and nothing is
sent to it again. The predicate serves Hearth send targets, resend and the
mention popup. It is declared NOT presence: nothing outside `ui/src/hearth/`
reads it, and it does not feed `_presentPeers`.

- `RoomHearth` sends `Ping` to `roomAgents()` every `HEARTH_PING_INTERVAL_MS`
  (8 s) and does not wait for the send. This is what makes a lobby member
  visible. The ping cost is one small direct signal per room agent per
  interval. An unreachable agent can hold the request for 5 s, and for that
  reason nothing waits for it.
- `decideHearthTargets(snapshot)` (`hearth-reach-policy.ts`, pure, table
  tested) returns the targets of a `Msg`. Its input carries the reachable
  set and a `scope` field. This round has one scope, `'room'`: every
  hearth-reachable agent. (Decided: whether a "call" has its own boundary is
  open and can become an option. A second scope is one more arm here.)
- `Ack` and file chunks go to one peer.

Acks, resend and "heard from" are the Moss logic (`UnconfirmedMessages`) on
the injected clock: a Hearth chunk from a peer marks its unconfirmed
messages as wanted, with the Moss backoff (`RESEND_AFTER_MS` 5 s, doubling to
5 min).

### History

`HearthHistory` is the Moss `FoyerHistory` on the injected clock. It keeps the
Moss limits: `MAX_STORED_MESSAGES` 500, `MAX_STORED_CHARACTERS` 200,000 and
`MAX_STORED_IMAGES` 100. It keeps the cut rule: a silence between two beats
longer than `HEARTH_REACHABLE_MS - HEARTH_PING_INTERVAL_MS` is a cut.

`hearth-storage.ts` keeps text, acks and cuts in `localStorage` under keys
prefixed with the room key. It keeps images in IndexedDB, in a store beside
the transcripts one. Retention is one number per device for all rooms. That
is a call, because Moss keeps one per group. The key is `hearthRetentionDays`,
clamped 1 to 30, default 1, set in the panel's menu. At page start,
`removeExpiredHearthHistories` drops rooms last alive longer ago than the
retention.
Mark: landed with a change: `removeExpiredHearthHistories` runs at each room
join (`room-container.ts`), not at page start; images are in their own
IndexedDB database `presence-hearth` (`hearth-image-store.ts`).

Call: the stand-alone app has one `localStorage` per install, and Moss gives
each Tool its own origin, so the Moss "one busy foyer must not fill shared
storage" limits carry over unchanged.
Mark: landed (`hearth-history.ts`).

### Images

As Moss: on paste, scale to at most 1280 px on the long side, encode WebP,
at most 300 KB, hold above the input until Send. Receivers accept only
`data:image/webp;base64` whose own header gives a legal size.

Call: while any target is in `signalsMediaTargets()`, the sender scales an
image to at most `HEARTH_IMAGE_SIGNALS_MAX_BYTES` (60 KB) and 640 px, because
the whole message is one signal on the stream that carries that peer's voice.
`decideImageLimits` (`hearth-attachment.ts`, pure) is the one read. Declared:
a peer whose media moves to signals after the send still gets the larger
image on a resend.
Mark: landed (`decideImageLimits`, `hearth-attachment.ts`).

Risk, to test first in the image step: it is possible that WebKitGTK and
WKWebView do not encode WebP from a canvas (`toBlob('image/webp')` falls back
to PNG). If the stand-alone webview cannot, the sender does not offer image
paste there and the row says so. Receiving still works. No second image format is added to
the wire in this round.
Mark (risk): landed with a change: a webview that cannot encode WebP refuses
the paste with a line (`elements/hearth-input.ts`); not checked in WebKitGTK.

### Files

As Moss: a `Msg` carries a `FileOffer` (`fileId`, `name`, `size`, `sha256`,
at most 100 MB). The receiver asks chunk by chunk (`FileReq`, which names `offset` and
`length`, at most 128 KiB), the sender
answers (`FileChunk`, 128 KiB before base64) or `FileGone`. The file is
assembled in memory and counts only if its SHA-256 equals the offer's. The
offer stays downloadable while the sender's `RoomHearth` lives.

Pacing is new, because here the bytes share a stream with voice:

- `decideFileChunkSend(snapshot)` (`hearth-file-pacing.ts`, pure, table
  tested) is the ONE authority, and both ends run it on their own state.
- The receiver chooses the chunk size, because only it knows its own carrier.
  With its media on WebRTC or with no call, it asks for 128 KiB with 4
  requests open (the Moss window). With its media on signals, it asks for
  `HEARTH_FILE_SIGNALS_CHUNK_BYTES` (16 KiB) with 1 request open. The size
  can change between requests. This differs from the Moss download code,
  which fixes the size for both ends.
- The sender answers a request at once, unless the requester is in its
  `signalsMediaTargets()`. Then it answers one request at a time, with
  `HEARTH_FILE_SIGNALS_GAP_MS` (250 ms) after each send settles.
  Both constants serve Hearth send pacing, declared NOT liveness.
- Declared: a transfer during a signals call is slow by design (about 64
  KB/s). The offer row says "slower during this call" in that state.

Saving a received file: in Moss, a download through the page. In the
stand-alone app, a new optional `saveFile?(name, bytes)` on `PresenceHost`,
beside `saveTextFile` (Tauri refuses `data:` navigation). On a host with neither, the offer row is shown and Accept is
disabled with the reason.

### Mentions and text

`hearth-mentions.ts` is the Moss `mentions` and its tests. The popup lists
hearth-reachable members that have a nickname. Text renders as text nodes
with links detected, never as HTML (Moss `foyer-text.ts`).
Mark: landed with a change: a link opens only through the host's
`openExternal`, for http and https (`isOpenableLink`,
`elements/hearth-text.ts`). Moss has an opener. The stand-alone app has
none yet, so there a link is plain text (`hearth-panel-render.test.ts`).

### Dictation

`HearthDictation` is `{ start(onText): Promise<stop> }` built over
`PresenceHost.localModels`. The input's attach menu shows "Dictate" iff
`HearthHost.dictation` exists. If no call is open, it opens the microphone itself. If a call is open, it
reads the call's device track. Builder: read how
`ui/src/room/modules/transcription.ts` pulls the device track, and reuse its
session setup. Do not open a second ASR session while transcription runs.
In that state the menu row is disabled with the reason.

### Panel

`room-view`'s side panel has tabs `assets | people`. It gains `hearth`.

```
+-----------------------------------+
| [assets] [people] [hearth •3]  ⋮  |
+-----------------------------------+
| -- could not receive 14:02-14:31 --|
| Ana  14:40                         |
|   see the doc?            ✓✓       |
| you  14:41                         |
|   [image]                 ✓        |
| Ben  14:42                         |
|   📎 notes.pdf 2.1 MB  [Accept]    |
+-----------------------------------+
| @                                  |
| [ write to the room…     ] [+] [➤] |
+-----------------------------------+
```

- `⋮` holds "Keep messages for N days" and, in Moss, the on/off switch.
  With the Hearth off in Moss, the tab is not shown and the switch is in the
  settings panel only.
- A toolbar button opens the panel on the Hearth tab and shows the unread
  count (messages received while the tab was not shown). A mention of me
  colors it.
- `_effectivePanelMode` gains the rule: `hearth` only when the Hearth is
  enabled.

Enabled: `hearthEnabled(host.kind, storage)` (pure). Stand-alone: true.
Moss: the stored per-device switch `hearthEnabledInMoss`, default false. The
switch is in the panel's `⋮` menu and in the room's settings panel. (Decided: usually off in Moss.)
Mark: landed with a change: the on/off switch is a row of the call settings
(gear) menu, because room-view has no settings panel case; the panel's menu
holds only a "Turn off" item in Moss (`ui/src/room/room-view.ts`).
If the Hearth is disabled, no `RoomHearth` is created for the room. Nothing
is sent, confirmed or stored. Declared: a Moss member with the Hearth off shows as
unconfirmed to a stand-alone member who writes.

`<hearth-panel>` takes a `RoomHearth` as its one property and reads nothing
else, so the greenroom can mount it.
Mark: landed with a change: it also takes `saveFile` and a `menu` slot
(`elements/hearth-panel.ts`).

### Logging and privacy

Message text, file names and nicknames never go into `PresenceLogger`: the
log reaches peers in a `DiagnosticResponse`. The Hearth logs counts and
states only (`HearthSend targets=3`, `HearthFile state=done bytes=…`).

### Clock and thresholds

Every file in `ui/src/hearth/` that is not an element goes into
`no-ambient-clock.test.ts`. `created` is the sender's wall clock on the wire
(a cross-peer stamp, the declared exception). Named constants and what they
serve:

| Constant | Value | Serves |
|---|---|---|
| `HEARTH_PING_INTERVAL_MS` | 8 s | hearth-reachable |
| `HEARTH_REACHABLE_MS` | 26 s | hearth-reachable |
| `RESEND_AFTER_MS` / max | 5 s / 5 min | resend pacing, NOT liveness |
| `HEARTH_FILE_SIGNALS_GAP_MS` | 250 ms | file send pacing, NOT liveness |
| `HEARTH_FILE_SIGNALS_CHUNK_BYTES` | 16 KiB | file send pacing |
| retention, storage limits | as Moss | storage bounds |
| `MAX_STREAM_MESSAGES` | 2 × `MAX_STORED_MESSAGES` | memory bound, NOT liveness (added in the final fix wave, `room-hearth.ts`) |
| `HISTORY_SAVE_COALESCE_MS` | 1 s | write coalescing, NOT liveness (added in the final fix wave, `room-hearth.ts`) |

## Testing

- Copied Moss tests come with their files and must pass unchanged in what
  they assert.
- Table tests for `parseHearthChunk`, `decideHearthTargets`,
  `decideFileChunkSend`, `hearthEnabled`.
- `room-hearth.test.ts` drives the real `RoomHearth` over a fake
  `HearthHost` on the fake clock: send, ack, resend on heard-from, ping
  cadence, a cut, retention expiry, a file transfer end to end with a
  sender that goes away (ends in an error with Retry), and a wrong hash
  (rejected). Each mock that guards a rule has a negative control.
- A two-instance test: two `RoomHearth`s wired back to back.
- Render pins for the panel tab rule, the Moss switch, the unread count and
  that text renders as text (a `<script>` payload stays text).
  Mark: landed in the final fix wave
  (`ui/src/hearth/__tests__/room-view-hearth-render.test.ts`,
  `hearth-panel-render.test.ts`).
- `view-teardown-symmetry.test.ts` gains the panel's subscriptions.
- Review focus, from the Moss plan: hostile attachments; Enter with the
  popup open or during IME composition; `@Anna` must not match Ann.

## Steps

One branch, four reviewable steps, each leaving `npm run verify` green:

1. Text: wire, reach, acks, resend, history, retention, panel, toolbar
   button, the Moss switch.
2. Mentions and images.
3. Files with pacing and saving.
4. Dictation.

The closing doc-sync commit adds the round's fact bullet to `CLAUDE.md`.

## Left to the builder

- Element structure and CSS inside `elements/`, following `room-view`'s
  panel styles.
- Exact copy of every string.
- Whether `hearth-storage.ts` shares the IndexedDB database with transcripts
  or opens its own.
- The in-memory limit on concurrent downloads.

## Not verified by this design

- Direct-signal throughput for 128 KiB chunks between two real conductors.
- WebP encoding in the stand-alone webviews.
- Any of it in Moss or in the stand-alone app: node suites only until the
  owner's runs.
