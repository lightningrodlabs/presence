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

### D2. Rate adaptation: Auto, on by default

The sender's quality setting gets an Auto mode, and Auto is the
default. In Auto, the policy picks fps and size all the time, each
within a maximum the user sets. The user can turn Auto off and force a
fixed fps and size (D4).

A pure policy, `decideFilmstripRate`, in a new file
`ui/src/room/modules/filmstrip-rate-policy.ts`, runs once per stats
window (the worker's one-second window). The controller applies its
result through the existing worker messages (`setFps`,
`setCaptureSide`).

#### The link model

With the D1 cap, one clip is in flight at a time, and its await is the
time that clip takes to leave. The policy models one send as:

    awaitMs = perSendMs + bytes / capacity

- `perSendMs` is the fixed cost of one send, whatever its size: the
  conductor call, framing, and anything else per message. The policy
  estimates it from the low end of recent awaits, the minimum over the
  last `FILMSTRIP_AWAIT_HISTORY` (20) sends.
- `capacity` is the sustainable rate in bytes per second. The policy
  updates it as a running average of `bytes / (awaitMs - perSendMs)`,
  using only sends whose transmit part is at least
  `FILMSTRIP_CAPACITY_SAMPLE_MIN_MS` (50 ms). A faster send shows that
  the link has room, not how much.

A fixed await threshold cannot do this job. A 16 KB clip takes about
330 ms on a 400 kbps upload. The link need not be overloaded for that.

#### Two constraints, one per dimension

Links differ in two ways, and each limits a different dimension.

- **Size** is limited by capacity. A clip's transmit time,
  `bytes / capacity`, is the delay it adds in front of voice and pings,
  which wait behind it in the shared queue. The size is the largest one
  whose transmit time is at most `FILMSTRIP_CLIP_DELAY_BUDGET_MS`
  (150 ms).
- **Fps** is limited by the whole await, the per-send cost included.
  The fps is the highest one with `fps × awaitMs` at most
  `FILMSTRIP_BUSY_TARGET` (0.8). The sender is then idle at least 20
  percent of the time, so the shared queue does not fill.

One preference joins them. Sometimes the fps at the chosen size
is below `FILMSTRIP_PREFERRED_MIN_FPS` (6). Then the policy tries
smaller sizes, down to the 128 px floor. It takes the first size that
reaches 6 fps. Below 6 fps motion reads as a slideshow, so 6 fps is
kept before sharpness above it.

Worked examples, with clip sizes from the measured model (D3) and a
per-send cost of 6 ms:

| Link | Size rule | Fps at that size | Result |
|---|---|---|---|
| 400 kbps | 192 px (128 ms) | 5, below 6 | 6 fps · 160 px |
| 1 Mbps | 384 px (128 ms) | 5, below 6 | 6 fps · 320 px |
| 1.5 Mbps | 384 px (85 ms) | 8 | 8 fps · 384 px |
| 3 Mbps | 384 px (43 ms) | 15 | 15 fps · 384 px |
| wired LAN | 384 px (3 ms) | 15 | 15 fps · 384 px |

A link with a large per-send cost and good capacity keeps 384 px at a
lower fps. A link with little capacity gets a smaller size first, then
a lower fps. The policy never goes above either of the user's maximums.

#### When it moves

- **Congested window:** `dropped > 0`, or the summed await time is at
  least `FILMSTRIP_BUSY_CONGESTED` (0.9) of the window. The policy
  moves at once to the result of the two constraints with the current
  estimates. A congested window has slow sends, so it nearly always
  has capacity samples. With no sample, it steps fps and size each one
  step down.
- **Clean window:** no drops, and the summed await is under
  `FILMSTRIP_BUSY_CLEAN` (0.5) of the window.
- **Step up:** after `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` (3) clean
  windows in a row. If the estimates allow a higher result, the policy
  moves to it. If the sends are too fast to give a capacity sample,
  the link has room the policy cannot measure, so it probes: one size
  step up to the maximum size, then one fps step up. From the 6 fps,
  192 px start, an open link reaches 15 fps, 384 px in about 21 s.
- **Probe failure:** a congested window within three windows after a
  step up. Each failed probe from the same result doubles the wait
  before the next one, up to 16 times the base.
- **Hold:** anything else.

Output: a tagged union `{ action: 'down' | 'up' | 'hold', reason, fps,
side, estimates, cleanWindows, probeBackoff }`, in the shape of
`ui/src/transport/media-event-policy.ts`.

All constants are send-pacing controls on the filmstrip send-await
clock, declared NOT liveness (working agreement 2). They decide what to
send, never whether a peer is present.

One send reaches every signals target, because `sendModuleData` takes
the whole target set. The await thus covers every copy, and the slowest
link sets the rate for the room. This is declared. See Not planned.

### D3. The steps and the clip-size model

Fps steps: 1, 2, 3, 4, 5, 6, 8, 10, 12, 15. Size steps: 128, 160, 192,
256, 320, 384 px. The policy moves only on these steps. The Fixed mode
of the menu offers the same values, plus the present 48, 64 and 96 px.

Measured clip sizes, as JSON on the wire: 6.4 KB at 192 px, 16 KB at
384 px. Doubling the side gives 2.5 times the bytes, not 4 times, so
the model is `bytes ≈ 6.4 KB × (side / 192)^1.32`. The model ranks the
sizes and gives the size rule a starting value. The policy scales it by
the measured bytes of recent clips, because scene and lighting change
JPEG size.

The start is 6 fps at 192 px, the present default. On the cellular
upload of 2026-11-19 (300 to 600 kbps), the rules give 6 fps at 128
to 256 px.

### D4. The menu

The present fps and px selectors become one quality control:

- **Auto** (default): two "max" selectors, one for fps and one for
  px, on the D3 steps. The default maximums are 15 fps and 384 px. The room owner judged that
  quality close to WebRTC video in the 2026-11-19 wired run. A user on a
  metered link lowers the max. Beside it, the row shows the current
  level, for example "now 8 fps · 192 px".
- **Fixed**: fps (1 to 15) and px (48 to 384) selectors, as today. The
  policy does not change the level. The D1 cap still applies, so a
  forced level that is too high for the link shows fewer clips per
  second, never a growing delay.

The selection is not persisted across sessions, the same as today.

A change of fps or size logs one `FilmstripRateChange` event. Its
fields are `from`, `to`, `reason`, `perSendMs`, `capacityBps`,
`busyFraction` and `dropped`. The event
is declared `emitted` in `SIMPLE_EVENT_TAXONOMY` (`ui/src/logging.ts`).
It reaches peers in `DiagnosticResponse`. Field exports thus show the
time and the reason of each move.

This replaces the 1–7 fps and 48–256 px menus. The comment on
`FILMSTRIP_FPS_OPTIONS` that calls 8 fps unreliable is deleted. It
predates the sampling fix in PR #10, which found that rates above 6 fps
snapped to 7.5, 10 or 15. The 2026-11-19 wired run carried 15 fps at
384 px with no loss and an encode cycle of 2 to 26 ms.

### D5. Scope: Presence only, declared divergence from the package

`packages/signals-media` holds a declared parallel copy of the
filmstrip sender (see the signals-media extraction facts in
`CLAUDE.md`). This round changes only Presence's copy. It is recorded
as a third declared divergence, beside clip-geometry validation and the
capture path. The wire format is unchanged, so
`scripts/check-signals-media-drift.mjs` is unaffected. The Presence
adoption round carries the cap and the policy into the package.

## Testing

- `filmstrip-rate-policy.test.ts`: table-driven, no mocks.
  - The link model: `perSendMs` follows the minimum of recent awaits.
    Sends whose transmit part is under 50 ms leave `capacity`
    unchanged.
  - The two constraints: one row per line of the D2 worked-examples
    table, plus a large per-send cost with high capacity, which must
    keep 384 px at a low fps. Rows for the user's maximums and for the
    128 px and 1 fps floors.
  - The moves: congested by drops, congested by busy fraction, the
    no-sample fallback, clean, hold, the step up, the probe order (size
    before fps), a failed probe that doubles the wait, and the backoff
    cap.
- Replay rows feed the 2026-11-19 data. Cellular (`receiver5.txt`):
  the result falls below 384 px within two windows of the first
  overloaded window. Wired: the result climbs to the maximums and
  stays there.
- Controller wiring (`video-filmstrip` tests): with a send that never
  resolves, a second clip is dropped and consumes no `seq`. Negative
  control: with the cap disabled, the same fake queues both clips. With
  a send that resolves, the next clip goes out.
- `no-ambient-clock.test.ts` pins `filmstrip-rate-policy.ts` with
  `FULL_PATTERNS`. The policy takes no time inputs at all.
- Field test: repeat the 2026-11-19 cellular run in Auto with the
  default max. Pass condition: the receiver's transit stays bounded (under 2
  s) and no clip arrives more than a few seconds after the sender turns
  video off.

## Not planned

- Receiver feedback. The send await carries the signal, so the
  receiver needs to send nothing. Trigger to revisit: a host where the
  await does not track the path (for example, a transport that resolves
  on enqueue).
- A cap for voice sends. Voice is small and benefits from D1 directly.
  Trigger: a field export that shows voice await growth with video off.
- Per-peer rates. One send carries every copy, so the slowest link sets
  the room's rate. Trigger: a room of three or more where one slow peer
  visibly degrades the others.
- Explaining the 10 to 20 percent clip loss seen on the cellular
  downlink at 1.5 Mbps. QUIC is reliable, so these gaps are not path
  loss. Recorded, not investigated.
- Changing JPEG quality. Size and fps are the two controls the user
  already has.
- Confirming finding 4 (conductor request ordering). It does not change
  this design. If a later design prioritizes voice over video inside
  the conductor, this finding matters.

## Open questions for the room owner

1. The preferred minimum of 6 fps (D2). It makes the policy give up
   size before it lets fps fall below 6. A higher value favors
   smoothness, a lower one favors sharpness.
2. The clip delay budget of 150 ms (D2). It is the maximum delay that one
   clip adds in front of voice. A smaller budget gives smaller
   clips at a higher fps.
3. Ramp speed (D2): three clean windows per step, about 21 s from the
   start to the default maximums.
