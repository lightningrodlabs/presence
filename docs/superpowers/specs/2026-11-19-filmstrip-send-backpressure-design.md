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
default. In Auto, the policy picks the level (D3) all the time, within a
maximum the user sets. The user can turn Auto off and force a fixed fps
and size (D4).

A pure policy, `decideFilmstripRate`, in a new file
`ui/src/room/modules/filmstrip-rate-policy.ts`, runs once per stats
window. The controller applies its result through the existing worker
messages (`setFps`, `setCaptureSide`).

The policy measures capacity, not a fixed await threshold. With the D1
cap, one clip is in flight at a time. Its await is the time that clip
needs to cross the link, so `clipBytes / awaitMs` is a direct sample of
the sustainable rate. A fixed threshold fails here: a 16 KB clip takes about 330 ms on a 400 kbps upload. That is true
even if the link is not overloaded.

Inputs, one stats window (the worker's one-second window):

- `sends`: each resolved send's `bytes` and `awaitMs`.
- `dropped`: clips dropped by D1 in the window.
- `busyFraction`: the summed await time divided by the window length.
  If the sender always has a send waiting, it is near 1.
- `capacityBps`: the policy's running estimate, carried between
  windows. It is updated only from sends whose await is at least
  `FILMSTRIP_CAPACITY_SAMPLE_MIN_MS` (50 ms). A faster send shows only
  that the link has room, not how much.
- `level`, `maxLevel`, `cleanWindows`, `probeBackoff`.

Rules:

- **Congested window:** `dropped > 0` or `busyFraction >=
  FILMSTRIP_BUSY_CONGESTED` (0.9). The policy moves at once to the
  highest level whose nominal rate is at most
  `FILMSTRIP_CAPACITY_HEADROOM` (0.8) times `capacityBps`. This can skip
  several levels. With no capacity sample, it steps down one level.
- **Clean window:** `dropped === 0` and `busyFraction <
  FILMSTRIP_BUSY_CLEAN` (0.5).
- **Step up:** after `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` (3) clean
  windows in a row, move one level up, never above `maxLevel`. Each
  failed probe from the same level doubles the wait, up to 16 times
  the base. From the 6 fps, 192 px start, an open link reaches 15 fps,
  384 px in about 21 s.
- **Probe failure:** a congested window within three windows after a
  step up.
- **Hold:** anything else.

Output: a tagged union `{ action: 'down' | 'up' | 'hold', reason,
level, capacityBps, cleanWindows, probeBackoff }`, in the shape of
`ui/src/transport/media-event-policy.ts`.

All constants are send-pacing controls on the filmstrip send-await
clock, declared NOT liveness (working agreement 2). They decide what to
send, never whether a peer is present.

One send reaches every signals target, because `sendModuleData` takes
the whole target set. The await thus covers every copy, and the slowest
link sets the rate for the room. This is declared. See Not planned.

### D3. The ladder: size first, then fps

The rate in bytes per second is fps times bytes per clip. Both factors
cut it by similar amounts per step. Measured clip sizes, as JSON on the
wire: 6.4 KB at 192 px, 16 KB at 384 px. Doubling the side gives 2.5
times the bytes, not 4 times, so bytes per clip grow about as
side^1.32. One step down in size (384 → 320 → 256 → 192) saves 21 to 32
percent. One step down in fps (15 → 12 → 10 → 8 → 6) saves 17 to 25
percent.

So both factors help the throughput problem by about the same amount.
Size goes first for two reasons that fps does not share:

1. A smaller clip holds the shared queue for less time. Voice and
   pings wait behind the one clip in flight, so the clip's transmit
   time is their added delay. At 400 kbps that is 330 ms at 384 px and
   130 ms at 192 px. Halving fps leaves that delay unchanged.
2. A smaller clip has a shorter transmit time, so each frame arrives
   sooner after capture.

The order also has a perceptual side: smoothness against sharpness.
That is a judgment call, not a measurement, so it is listed in Open
questions. The ladder keeps fps at 10 or more until size reaches 192
px, and keeps 128 px as the size floor.

The ladder, with nominal wire rates from the size model:

| Level | fps | px | ~kbps on the wire |
|---|---|---|---|
| 12 | 15 | 384 | 1920 |
| 11 | 15 | 320 | 1510 |
| 10 | 15 | 256 | 1130 |
| 9 | 12 | 256 | 900 |
| 8 | 10 | 256 | 750 |
| 7 | 10 | 192 | 510 |
| 6 | 8 | 192 | 410 |
| 5 | 6 | 192 | 310 |
| 4 | 6 | 160 | 240 |
| 3 | 4 | 160 | 160 |
| 2 | 4 | 128 | 120 |
| 1 | 2 | 128 | 60 |

Level 5 (6 fps, 192 px) is the start level, the present default. The
nominal rates only rank the levels and give the congested rule a
target. The policy scales them by the measured bytes of recent clips at
the current size, because scene and lighting change JPEG size.

On the cellular uplink of 2026-11-19 (300 to 600 kbps), the 0.8
headroom gives a target of 240 to 480 kbps. The ladder settles at level
4 to 6.

### D4. The menu

The present fps and px selectors become one quality control:

- **Auto** (default): a "max" selector lists the ladder levels. The
  default max is level 12 (15 fps, 384 px). The room owner judged that
  level close to WebRTC video in the 2026-11-19 wired run. A user on a
  metered link lowers the max. Beside it, the row shows the current
  level, for example "now 8 fps · 192 px".
- **Fixed**: fps (1 to 15) and px (48 to 384) selectors, as today. The
  policy does not change the level. The D1 cap still applies, so a
  forced level that is too high for the link shows fewer clips per
  second, never a growing delay.

The selection is not persisted across sessions, the same as today.

A change of level logs one `FilmstripRateChange` event with `from`,
`to`, `reason`, `capacityBps`, `busyFraction` and `dropped`. The event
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

- `filmstrip-rate-policy.test.ts`: table-driven, no mocks. Each rule
  gets rows: congested by drops, congested by busy fraction, the jump to
  the capacity target, the one-step fallback with no sample, clean,
  hold, and the step up. More rows cover `maxLevel`, the floor, a failed
  probe that doubles the wait, and the backoff cap. A capacity row shows
  that fast sends (under 50 ms) leave the estimate unchanged.
- Replay rows feed the 2026-11-19 data. Cellular (`receiver5.txt`): the
  level falls below 384 px within two windows of the first overloaded
  window. Wired: the level climbs to the max and stays there.
- The ladder table: nominal rates strictly decrease with the level, and
  level 5 is 6 fps at 192 px.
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

1. The ladder's perceptual order (D3): size first down to 192 px with
   fps at 10 or more, then fps. Throughput gives no reason to prefer
   either. The queue-delay argument favors size first.
2. Ramp speed (D2): three clean windows per step, about 21 s from the
   start level to the default max.
