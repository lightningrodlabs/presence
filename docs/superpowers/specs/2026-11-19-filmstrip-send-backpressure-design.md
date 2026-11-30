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

#### One resource, two choices

The link has one limited resource, bytes per second on one ordered
stream. The 2026-11-19 runs support this. The cellular upload overloaded
at about 500 to 600 kbps on the wire in two shapes. One was 15 clips
per second of 6.5 KB. The other drained 4.5 clips per second of 16 KB. The message rate differed by a
factor of three, and the byte limit did not change.

The per-send cost does not limit fps on any measured link. Healthy
awaits were 3 to 13 ms on both machines. At 13 ms, the fps limit from
that cost alone is above 60, four times the 15 fps maximum. No measured link
limited fps for a reason other than bytes. The design does not plan
for such a link.

The fps and size still both change, because they share the one byte
budget. Two rules pick the point:

- **Size: voice comes first.** Every frame on a connection goes onto
  one ordered QUIC stream (kitsune2 `transport_iroh`,
  `connection_context.rs`: `send_data_frame` writes each frame onto the
  connection's single send stream, under a mutex). A voice frame thus
  waits behind the whole clip in front of it. The clip's transmit time,
  `bytes / capacity`, is added to our outgoing voice delay. While we
  send voice, the size is the largest whose transmit time is at most
  `FILMSTRIP_CLIP_DELAY_BUDGET_MS` = 60 ms. That is one voice batch,
  `VOICE_BATCH_FRAMES` 3 × 20 ms (`ui/src/room/modules/voice.ts`). A
  clip thus delays at most one batch, by at most one batch interval. If
  we send no voice (mic muted or off), the budget is
  `FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS` = 150 ms. It bounds the
  delay for pings and the video itself. Our clips never delay a remote
  peer's voice, because that voice travels on the peer's own stream.
- **Fps: fill what is left.** Voice gets its share first. If we send
  voice, the policy subtracts `FILMSTRIP_VOICE_RESERVE_BPS` from the
  capacity for video. That is 64 kbps:
  the 24 kbps Opus stream with JSON and base64 overhead, rounded up.
  The fps is the highest with `fps × awaitMs` at most
  `FILMSTRIP_BUSY_TARGET` (0.8), with the await computed from that
  reduced capacity.

The preference from before stays: if the fps at the chosen size is
below `FILMSTRIP_PREFERRED_MIN_FPS` (6), the policy tries smaller sizes,
down to the 128 px floor. With the voice budget, this rarely applies,
because the budget already keeps clips small.

Worked examples, while sending voice, with clip sizes from the measured
model (D3) and a per-send cost of 6 ms:

| Link | Size rule (60 ms) | Result |
|---|---|---|
| 400 kbps | none fits, 128 px floor (75 ms) | 8 fps · 128 px |
| 1 Mbps | 192 px (51 ms) | 12 fps · 192 px |
| 1.5 Mbps | 256 px (50 ms) | 12 fps · 256 px |
| 3 Mbps | 384 px (43 ms) | 15 fps · 384 px |
| wired LAN | 384 px (3 ms) | 15 fps · 384 px |

With voice first, the policy prefers smaller clips at a higher fps.
Large clips at a low fps hold our voice back longer per clip.

#### Voice sends are a congestion input

Voice also goes through `sendModuleData`. The controller times voice
sends the same way as clips. If any voice send in a window took
longer than `FILMSTRIP_VOICE_SLOW_MS` (two clip delay budgets, 120 ms),
the window is congested. Landed with amendment: a voice send behind one
in-budget clip waits up to one budget plus its own send, so the first
cut at one budget fired at the design's own operating points (final
review). Video then
steps down, also with no dropped clip. Video never delays the step
down for voice.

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
upload of 2026-11-19 (300 to 600 kbps), the rules give 6 to 12 fps at
128 px while sending voice.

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

A change of fps or size logs one `FilmstripRateChange` line. Its
fields are `from`, `to`, `reason`, `perSendMs`, `capacityBps`,
`busyFraction` and `dropped`. Landed with amendment: the line is a
custom log through `logCustomMessage`, like `FilmstripRx`, not a
`SIMPLE_EVENT_TAXONOMY` event. Custom logs reach peers in
`DiagnosticResponse` too. Field exports thus show the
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

### D6. Receiver feedback (added 2026-11-19, after the hotspot run)

The hotspot run disproved evidence item 1 for the start of an
overload. The laptop climbed from 6 fps at 192 px to 15 fps at 384 px
over about 35 s. Every send finished in 2 to 3 ms, and the window was 2
to 4 percent busy. Meanwhile the desktop's receive delay grew to about
12 s. Sends block only once the QUIC stream's flow-control window is
used up. kitsune2 keeps iroh's defaults, and noq 1.4.0's default
per-stream window is 1.25 MB. At the measured 264 kbps that is about 38
s of queue. The send await is a backstop, not an early signal.

The receiver sees the overload first. Each receiver of our clips
reports, once per second, what it received from us. The sender uses
the reports to step down early and to confirm each step up.

The report:

- Module id `video-filmstrip-rx`, sent only to the clip's sender. Older
  builds register no such module, so they ignore it. A separate id is
  required: an older receiver of the `video-filmstrip` module treats
  any payload that is not a stop as a clip.
- Fields: `rxBps` (bits per second of clip payload received in the
  window), `delayRiseMs` (the window's median transit minus the
  lowest window median of the last 60 s), `windowMs`. Transit is
  `receivedAt - payload.ts`, across two clocks. The clock offset is
  constant, so the rise is valid while the absolute value is not.
- A window closes on the first clip that arrives one second or more
  after it started. The receiver sends the report then. No clips means
  no report.

The sender, per stats window, combines the reports of its current
signals targets:

- `fresh`: every target reported in the last 3 s. The worst values
  count: the lowest `rxBps` and the highest `delayRiseMs`.
- `stale`: a target that reported before sent nothing for 3 s.
- `none`: some target never reported (an older build, or the first
  seconds of a call).

Policy changes in `decideFilmstripRate`:

- Congested by delay: `delayRiseMs` of at least
  `FILMSTRIP_DELAY_RISE_CONGESTED_MS` (400 ms). The received rate is
  then the link's capacity: it becomes a capacity sample, and the
  policy moves to the result of the two rules at 80 percent of it, so
  the queue drains.
- Congested by silence: `stale` steps fps and size down one step each.
- Steps up need confirmation: feedback `fresh`, `delayRiseMs` under
  `FILMSTRIP_DELAY_RISE_CLEAN_MS` (150 ms), and `rxBps` at least 85
  percent of the rate sent in the window. With `none`, the policy does
  not step above the start level (6 fps, 192 px). Drops, slow sends and
  slow voice still step down.
- A size step up that the capacity estimate already rules out is not
  made (the hotspot run showed `probe-size` then `over-budget` every 8
  to 13 s at 128 px). The policy tries fps instead, or holds.

All these constants are send-pacing controls on the filmstrip clock,
declared NOT liveness (working agreement 2).

What feedback does not fix, recorded:

1. Data already queued cannot be withdrawn. It drains at capacity minus
   the new rate. A modest overload takes 2 to 3 s to show through
   cellular jitter. The backlog after a failed step is thus about the
   excess rate times 3 s.
2. The report travels on the receiver's own upload, behind its own
   video. With both sides on slow links, each side's feedback waits
   behind the other side's queue.
3. Voice shares the ordered stream, so voice delay equals the queue
   depth during any transient. Only transport priority (a separate
   QUIC stream for voice in kitsune2) removes that. Not planned here.
   Trigger: an upstream kitsune2 change.
4. Rooms with an older peer get no probing above the start level.

## Landing status (2026-11-19, branch `feat/filmstrip-send-backpressure`)

- D1 landed with an amendment: `FILMSTRIP_SEND_STALL_MS` (5000 ms,
  `ui/src/room/modules/video-filmstrip.ts`) abandons a send that has
  not settled, so a send that never settles cannot hold the slot for
  the session. The abandoned send counts as a drop.
- D2 and D3 landed in `ui/src/room/modules/filmstrip-rate-policy.ts`
  (`decideFilmstripRate`). Send timings for voice and video have one
  home, `ui/src/room/modules/send-timing.ts`. The worker's stats
  message carries its measured window length (`windowMs`).
- D4 landed with the logging amendment above, in
  `ui/src/room/room-view.ts` (`_renderFilmstripRateControls`).
- Final-review amendments to D2. The per-send cost estimate is capped
  at `FILMSTRIP_PER_SEND_MAX_MS` (15 ms). Without the cap, a steady
  link read every await as per-send cost, and capacity never formed. A
  clip size over the voice budget is now cut on any window with an
  estimate (reason `over-budget`), not only on a congested one. A probe
  that survives three windows clears the probe backoff. Send timings
  keep at most `SEND_TIMINGS_MAX_SAMPLES` (200) per kind, and each
  capture start and stop discards them.
- D5 landed as declared.
- Deferred minors from the final review: two clamp implementations
  (`setRateMode` and the policy's `max-lowered` arm); the "now" readout
  is not reactive; `_renderCarrierSelector`'s doc comment now sits
  above the new method; the measured clip-size reference resets on each
  size change.
- D6 landed as written: `ui/src/room/modules/filmstrip-feedback-policy.ts`
  (`recordClipArrival`, `combineFeedback`), the feedback rules in
  `decideFilmstripRate`, and the `video-filmstrip-rx` module in
  `ui/src/room/modules/video-filmstrip.ts`. Not field-verified at
  landing.
- D6 amended by its review (second review, 2026-11-19), and checked in
  `filmstrip-feedback-link-sim.test.ts`, a closed loop over simulated
  264 kbps, 600 kbps and 1.5 Mbps links that fails on the first cut:
  - The receiver counts the chunk the sender sent. Decoded JPEG bytes
    are about 3/4 of it, so no step up was ever confirmed.
  - `fresh` keeps the reporting peers' worst values and flags
    `unreported`. One silent newcomer no longer hides another peer's
    rising delay. `none` means that no target reported.
  - The stale threshold scales with our clip interval
    (`feedbackStaleMs`).
  - A window open across a gap is dropped, and a stop resets it.
  - The policy holds while an old queue drains, which means we send
    less than arrives or the rise is falling.
  - What arrived is a capacity sample only while the queue grows. A
    confirmed window raises an existing estimate. An estimate expires
    after `FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS` (30) windows.
  - Size and fps probes respect the estimate. The policy makes one
    probe per `FILMSTRIP_PROBE_WATCH_WINDOWS` (6) windows. A rise past
    150 ms during the watch reverts the probe.
  - A cost of the probe spacing: an open link takes about 42 s, not 21
    s, from the start to the maximums.
- The field test was not run at landing.

### D7. An acknowledgement window (added 2026-11-19, after the mobile run)

Evidence. On the 2026-11-19 mobile run the laptop's upload carried
about 25 kbps. Every clip the desktop received between 17:33:14 and
17:34:37 had a capture time between 17:32:41 and 17:32:52. The laptop
logged `SignalCarrierDown` at 17:32:51.0, and the existing cadence
pause (`decideSignalsMediaCadence`) stopped its clips there. Detection
worked. But 11 s at the start rate had queued about 250 KB, and nothing
can withdraw queued data. The queue took two minutes to drain, and the
laptop's voice and pings waited behind it.

Decision. The sender bounds what is unacknowledged, before the send.

1. Each report carries `seq`, the highest clip seq received
   (`RxReport`, `filmstrip-feedback-policy.ts`). If no arrival closes
   a window, a timer closes it at its end (`closeIdleWindow`). A sender
   that holds clips back then still gets its ack.
2. `decideClipAdmission` (`filmstrip-ack-window.ts`) admits a clip if
   every target we wait for has it inside its window. A target with
   nothing outstanding always takes one clip. Per target, the window
   starts at `FILMSTRIP_INITIAL_WINDOW_BYTES` (4000). It doubles on a
   clean report that leaves half the window or less unacknowledged, up
   to `FILMSTRIP_MAX_WINDOW_BYTES` (1,000,000, under the QUIC stream
   window). A rise past the clean bound sets it to
   `FILMSTRIP_MAX_QUEUE_MS` (2000 ms) of what arrived. A target that
   has not acked within `FILMSTRIP_ACK_GRACE_MS` (10 s) of our first
   clip predates D7 and is not waited for.
3. A held-back clip consumes no seq and is not a policy drop. The rate
   policy gets the count (`RateWindow.heldBack`). Held-back clips with
   a fresh rise of 150 ms or more are congestion (`congested-window`):
   what arrived becomes the capacity estimate, and the draining hold
   does not apply. Any held-back clip blocks a step up
   (`window-limited`).
4. The receiver does not show a clip whose transit exceeds the lowest
   recent transit by more than `FILMSTRIP_STALE_DISPLAY_MS` (2000 ms,
   `clipStaleMs`). It still counts and acknowledges the clip, and the
   last shown frame stays up.

Coordination. The cadence pause stays the authority for turning
signals video off on a collapsed carrier. D7 bounds the damage before
that pause, or any report, can react. Both read the same carrier: the
pause reads the pong RTT, and D7 reads the receivers' acks.

Checked in `filmstrip-ack-link-sim.test.ts`, the same closed loop with
admission. Measured over 120 s, peak and settled queue:

| Video link | With the window | Without |
|---|---|---|
| 20 kbps | 5.6 s, 3.5 s | 158 s, 158 s |
| 40 kbps | 4.6 s, 1.0 s | 27 s, 23 s |
| 200 kbps | 1.4 s, 0.5 s | 2.2 s, 0.6 s |

The 5 Mbps link keeps 95% of its throughput (1395 against 1467 kbps).

Rulings made while landing it. These are not reviewed.
- The window first took its size from the reported rate. On an idle
  link that rate is only what we sent, so the simulation held a 5 Mbps
  link at 43 kbps, one clip per report. The window now grows per report.
- The first growth rule doubled on every clean report. Reports lag the
  queue by the queue's own length. The window grew while the queue was
  already 5 s deep, and the queue peaked at 10 s at 20 kbps. Growth now
  also requires that the pipe kept up.
- At 20 kbps one 128 px clip is 1.5 s of link time, so on such a link
  the clip size bounds the queue, not the window.

Interop. An older receiver sends no `seq`, so after the grace period
it is not waited for. An older sender ignores `seq` and reads an idle
report like any other report.

## Testing

- `filmstrip-rate-policy.test.ts`: table-driven, no mocks.
  - The link model: `perSendMs` follows the minimum of recent awaits.
    Sends whose transmit part is under 50 ms leave `capacity`
    unchanged.
  - The two rules: one row per line of the D2 worked-examples table,
    the same links with voice off (150 ms budget), the voice reserve,
    and a slow voice send that marks the window congested. Rows for the
    user's maximums and for the 128 px and 1 fps floors.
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

1. The 150 ms clip delay budget while not sending voice (D2). It is a
   judgment, not derived from a measurement.
2. Ramp speed (D2): three clean windows per step, about 21 s from the
   start to the default maximums.
