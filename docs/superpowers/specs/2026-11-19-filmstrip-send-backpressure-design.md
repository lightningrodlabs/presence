# Filmstrip send backpressure and rate adaptation

Date: 2026-11-19. Branch `feat/filmstrip-send-backpressure`, cut from
`fix/filmstrip-sampling` (PR #10), because this work drives the same
`setFps`/`setCaptureSide` paths that the sampling fix changed.

## Problem

The filmstrip sender sends every clip it encodes, whatever the link can
carry. Nothing bounds the queue. When the upload is slower than the
send rate, clips wait in a queue that grows without limit. The delay on
the receiver grows by about one second every second. Voice and presence
traffic wait in the same queue.

The only existing throttle is `decideSignalsMediaCadence`
(`ui/src/transport/signals-cadence-policy.ts`). It reads the pong-echo
RTT and the signal-carrier-down fact. Both react late. In the 2026-11-19 runs, the carrier went down only
after the queue held more than 70 clips. In one run, the ping RTT stayed
under 800 ms while the receiver's delay reached 11.8 s.

## Evidence (field, 2026-11-19)

Two machines over Holochain 0.7.1 direct signals, with a direct iroh
path and no path flapping. One machine was on wired home Internet. The
other was on a phone hotspot (cellular). The probe build was `exp/filmstrip-rate-ceiling`, commit `3e9d491`.
For each one-second stats window, it logged the `sendModuleData` await
times and the count of unresolved sends.

Cellular sender, from `receiver5.txt`:

| Setting | wire rate | avgAwait | inflight at window end |
|---|---|---|---|
| 6 fps, 192 px | ~240 kbps | 4–13 ms | 1 |
| 15 fps, 384 px, first 10 s | ~1.5 Mbps | 6–12 ms | 1–2 |
| 15 fps, 384 px, after that | ~1.5 Mbps | 787 → 2084 → 4030 → 5690 → 8448 ms | 9 → 15 → 30 → 52 → 83 |

Wired sender, the negative control: the same 1.5 Mbps toward the
cellular machine kept `avgAwait` at 3–8 ms for the whole run, because
that path carried it.

Conclusions the design depends on:

1. `sendDirectSignal` (`ui/src/room/room-client.ts`, through
   `StreamsStore.sendModuleData`) resolves only after the data has left
   the conductor. Its await time tracks the path. A sender can see its
   own backlog without any message from the receiver.
2. On a healthy path, at most one filmstrip send is unresolved at any
   moment, and each send resolves in under 50 ms (isolated spikes of
   about 45 ms seen on both machines).
3. Completions under overload arrived in batches of about 9 clips every
   2 s, about 600 kbps of base64 JSON. The receiver measured 300–500
   kbps. When the sender turned video off, the queued clips took about a
   minute to drain.
4. The cellular side logged `SignalCarrierDown` for 28 s, and the wired
   side for 20 s, both only after the queue built. Not confirmed, but
   consistent with the data: the conductor handles one app connection's
   requests in order, so pings and voice wait behind queued video.

Measured sizes, as JSON on the wire: about 6.5 KB per clip at 192 px
and about 16 KB per clip at 384 px.

## Decisions

### D1. A cap on filmstrip sends in flight

`VideoFilmstripController._handleClipFromWorker`
(`ui/src/room/modules/video-filmstrip.ts`) does not send a clip while a
previous filmstrip send is still unresolved. It drops the new clip and
counts the drop. The cap is `FILMSTRIP_MAX_SENDS_IN_FLIGHT = 1`.

The cap bounds the filmstrip's share of the queue to one clip: about
330 ms at 384 px over a 400 kbps upload. The receiver sees fewer clips
per second instead of growing delay, and voice and pings wait behind at
most one clip.

The cap replaces nothing. It is a new send-pacing control, declared NOT
liveness (working agreement 2). The cadence gate stays in front of it. When the carrier is down, the
gate is still the last resort.

A dropped clip consumes no `seq`. The receiver's loss counter counts
seq gaps, so a gap must mean a loss on the path, not a deliberate drop.

### D2. Rate adaptation below the user's choice

The fps and size the user picks become a ceiling, not a fixed rate. A
pure policy, `decideFilmstripRate` in a new file
`ui/src/room/modules/filmstrip-rate-policy.ts`, decides each stats
window whether to step the rate down, hold, or step it up. The
controller applies the result through the existing worker messages
(`setFps`, `setCaptureSide`).

Inputs, one stats window (the worker's one-second window):

- `sent`, `dropped`: clips sent and clips dropped by D1 in the window.
- `maxAwaitMs`: the longest send await that resolved in the window.
- `level`: the current position on the ladder (D3).
- `ceiling`: the user's fps and size.
- `cleanWindows`: consecutive windows that met the clean rule.
- `probeBackoff`: how many times a step up from this level failed.

Rules:

- **Congested window:** `dropped > 0` or `maxAwaitMs >=
  FILMSTRIP_AWAIT_CONGESTED_MS` (250 ms). Step down one level at once.
- **Clean window:** `dropped === 0` and `maxAwaitMs <
  FILMSTRIP_AWAIT_CLEAN_MS` (100 ms).
- **Step up:** after `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` (10) clean
  windows in a row, doubled for each failed probe from the same level,
  up to a cap of 4 doublings. Never above the ceiling.
- **Probe failure:** a congested window within
  `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` windows after a step up counts as
  a failed probe.
- **Hold:** anything else.

Output: a tagged union `{ action: 'down' | 'up' | 'hold', reason,
level, cleanWindows, probeBackoff }`, in the shape of
`ui/src/transport/media-event-policy.ts`.

All thresholds are send-pacing controls on the filmstrip send-await
clock, declared NOT liveness. They decide what to send, never whether a
peer is present.

The 250 ms congested threshold sits above the measured healthy maximum
(about 45 ms) and well below the first overloaded window (787 ms). The D1 cap keeps one clip in flight. If the path is slow, that clip's
await grows, so the await signal still works after drops begin.

### D3. The ladder

One ordered list of (fps, size) levels, from the ceiling down. Steps go
down by fps first to 6 fps, then by size to 128 px, then by fps to 2
fps. Rationale: below 6 fps motion reads as a slideshow, and below 128
px a face is hard to read, so each is given up last.

The ladder is generated from the ceiling, so a user who picks 4 fps at
96 px gets a ladder that starts there. The policy never raises fps or
size above what the user picked.

The ordering is a recommendation, open to the room owner (see Open
questions).

### D4. What the user sees

- The settings row keeps the user's choice as the selected value.
- When the adapted level is below the ceiling, the row shows the
  current level beside it, for example "sending 6 fps · 192 px (link
  limited)".
- A change of level logs one `FilmstripRateChange` event, with `from`,
  `to`, `reason`, and the window's `sent`, `dropped` and `maxAwaitMs`.
  The event is declared `emitted` in `SIMPLE_EVENT_TAXONOMY`
  (`ui/src/logging.ts`). It reaches peers in `DiagnosticResponse`.
  Field exports thus show when and why the rate moved.

### D5. Scope: Presence only, declared divergence from the package

`packages/signals-media` holds a declared parallel copy of the
filmstrip sender (see the signals-media extraction facts in
`CLAUDE.md`). This round changes only Presence's copy. It is recorded
as a third declared divergence, beside clip-geometry validation and the
capture path. The wire format is unchanged, so
`scripts/check-signals-media-drift.mjs` is unaffected. The Presence
adoption round carries the cap and the policy into the package.

## Testing

- `filmstrip-rate-policy.test.ts`: table-driven, no mocks. Each rule
  gets rows. The rules are congested by drops, congested by await,
  clean, hold, and step up after the clean run. More rows cover the
  ceiling, the floor, a failed probe that doubles the wait, and the
  backoff cap. A replay row feeds the 2026-11-19 cellular windows from
  `receiver5.txt`. It asserts that the level drops within two windows
  of the first overloaded window.
- Ladder generation: rows for the default ceiling (6 fps, 192 px), a
  high ceiling (15 fps, 384 px), and a ceiling already at the floor.
- Controller wiring (`video-filmstrip` tests): with a send that never
  resolves, a second clip is dropped and consumes no `seq`. Negative
  control: with the cap disabled, the same fake queues both clips. With
  a send that resolves, the next clip goes out.
- `no-ambient-clock.test.ts` pins `filmstrip-rate-policy.ts` with
  `FULL_PATTERNS`. The policy takes no time inputs at all.
- Field test: repeat the 2026-11-19 cellular run at a 15 fps, 384 px
  ceiling. Pass condition: the receiver's transit stays bounded (under 2
  s) and no clip arrives more than a few seconds after the sender turns
  video off.

## Not planned

- Receiver feedback. The send await carries the signal, so the
  receiver needs to send nothing. Trigger to revisit: a host where the
  await does not track the path (for example, a transport that resolves
  on enqueue).
- A cap for voice sends. Voice is small and benefits from D1 directly.
  Trigger: a field export that shows voice await growth with video off.
- Changing JPEG quality. Size and fps are the two controls the user
  already has.
- Confirming finding 4 (conductor request ordering). It does not change
  this design. If a later design prioritizes voice over video inside
  the conductor, this finding matters.

## Open questions for the room owner

1. Ladder order (D3): fps first to 6, then size, then fps. Or size
   first?
2. Ship the wider menus? With D1 and D2, the experiment's 8–15 fps and
   320/384 px options become safe to offer, because the link limits the
   rate automatically. A comment on `FILMSTRIP_FPS_OPTIONS` calls 8 fps
   unreliable. That comment predates the sampling fix in PR #10. The fix
   found that rates above 6 fps snapped to 7.5, 10 or 15. Today's wired run
   carried 15 fps at 384 px with no loss.
3. Default ceiling: keep 6 fps at 192 px, or raise it once adaptation
   protects slow links?
