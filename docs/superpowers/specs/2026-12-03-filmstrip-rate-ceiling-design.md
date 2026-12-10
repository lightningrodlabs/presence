# Filmstrip rate control: remembered ceiling, fast start, per-target pacing, steady tiles

Date: 2026-12-03. Branch: `feat/filmstrip-rate-ceiling` off `main-0.7`.
Package: `packages/signals-media` (next version 0.3.0). Presence edits are limited to `ui/`.

## 1. Intent

The filmstrip is the low-rate video that the signals carrier sends as JPEG clips.
Its sender must find the rate a receiver can take within seconds of a call start.
It must then stay near that rate.
If a receiver falls behind, the sender must back off fast.
A rate change must never look like a dropped call to the people in the room.

The reason is the 2026-12-03 field call (four seats, one in Uruguay, export `Presence_merged_0.17.3_2026-12-3-11_09_08.json`).
Voice shares one ordered stream with video, so video queued ahead of voice makes voice late.

## 2. Evidence

The numbers below exclude two 77-second transport stalls, which are a Holochain problem and out of scope.

- Voice into the Uruguay seat: 5.2% to 5.3% of frames missing. In about 30% of the 10-second windows the 90th-percentile lateness was over 400 ms. In about 17% it was over 1.5 s.
- Voice between the other three seats: 0% to 2% missing, lateness under 400 ms in almost every window.
- The lateness spikes at the Uruguay seat hit voice from two senders in the same windows. The bottleneck is that seat's downlink.
- The local seat's video into that seat ran at up to 12 fps and 2.3 Mbps. The `FilmstripRateChange` lines show a cycle of 60 to 100 s: climb one step every 6 to 8 s to 15 fps at 384 px, congest, drop, climb again.
- Each cycle made voice 1 to 8 s late at the Uruguay seat.

Three causes are in the code today:

1. `decideFilmstripRate` (`packages/signals-media/src/filmstrip-rate-policy.ts`) counts congestion as a failed probe only within `FILMSTRIP_PROBE_WATCH_WINDOWS` (6) of a step. Congestion that comes later leaves `probeBackoff` at 0. A probe that lasts 6 windows clears the backoff.
2. The policy keeps no record of the rate at which a receiver congested. Its only capacity estimate comes from the sender's own send awaits (2 to 3 ms), so it measures the sender's upload.
3. After congestion, `recordReport` (`filmstrip-ack-window.ts`) sets the ack window to `FILMSTRIP_MAX_QUEUE_MS` (2 s) of the arrival rate. Up to 2 s of video can queue ahead of voice.

On the receiving side, two rules make a short video gap look like a lost peer:

4. If `filmstripLive` is false, `describePeerTile` (`ui/src/peer-tile-policy.ts`) shows the avatar. `filmstripLive` reads the media-flowing window (`MEDIA_LIVE_WINDOW_MS`, 3 s).
5. `FilmstripCarrier` clears a peer's display after `RECEIVE_INACTIVITY_TTL_MS` (5 s) without a clip (`filmstrip-carrier.ts`).

## 3. Goals, non-goals, anti-goals

Goals:

- G1. At a capture start, reach 80% of a receiver's capacity in 5 s or less.
- G2. After the first congestion, hold a rate under the receiver's ceiling. Repeated overshoot (the sawtooth) stops.
- G3. On a sudden drop, cut within one report (about 1 s). Keep video queued ahead of voice to about 1.5 s in the worst case. Keep it to about 0.3 s in the steady state.
- G4. A receiver's processing backlog does not leave a low ceiling behind after the receiver recovers.
- G5. A slow receiver gets fewer clips. The other receivers keep the full rate.
- G6. While audio is flowing, a video rate change or a video gap shows no avatar flip and no alarming copy.

Non-goals:

- The 77-second per-pair transport stalls.
- A second encode at a smaller size (Approach B below). Its trigger is recorded in section 12.
- Voice send pacing. `voice-send-window.ts` is unchanged.
- Any wire change.

Anti-goals:

- Video that is safe only because it is always slow. A strong link must still reach 15 fps at 384 px.
- A frozen picture that looks live. A held frame must be visibly a held frame after a short time.
- A new liveness source. The presence predicate and the media-flowing predicate are not touched.

## 4. Constraints

- The transport is reliable and ordered per peer connection (one QUIC stream in kitsune2). A sent clip cannot be withdrawn. Loss appears as delay.
- Feedback is one `RxReport` per second per receiver: `rxBps`, `delayRiseMs`, `windowMs`, `seq` (`filmstrip-feedback-policy.ts`). The send await carries no information until a transport window fills.
- One encode feeds every target. Each clip is one `host.send` call with a list of targets (Presence: one `sendDirectSignal`).
- Receivers on 0.2.x must keep working with a 0.3.0 sender, and the reverse.
- Repo rules (`CLAUDE.md`): decisions are pure functions with table tests, each threshold names its predicate, each change names what it replaces.

## 5. Research summary

The full report with sources is in section 14. These mechanisms carry over from WebRTC's congestion control (GCC, in libwebrtc), SCReAM (RFC 8298) and BBR:

| Mechanism | Source | Use here |
|---|---|---|
| Cut to 0.85 × the rate the receiver measured, then hold until the queue drains | GCC AIMD controller | D3 |
| Remember the rate at each congestion. Near that rate, climb slowly. Clearly away from it, climb fast | GCC `LinkCapacityEstimator`, SCReAM | D2 |
| Never raise the estimate far above the delivered rate (GCC: 1.5 ×, here 2 × so that the start can double). Do not learn from windows where the sender was limited by itself | GCC, ALR | D2 |
| Start with multiplied probes, accept a probe from the receiver's measured rate | libwebrtc `ProbeController` | D1 |
| If the delivered rate is under half the estimate, cut again at once | GCC | D3 |
| Limit unacknowledged bytes to rate × (round trip + 350 ms) | GCC congestion-window pushback | D4 |
| Measure capacity from the delivery rate while a queue exists, with a maximum filter | BBR | D3 |
| One shared stream follows its most restricted path, so select per receiver | RFC 7667 §3.4, simulcast layer selection | D5 |
| Quality indicators drop at once and rise slowly. "Stopped to save bandwidth" is a different state from "interrupted" | Jitsi | D7, D8 |

Three mechanisms do not carry over:

- The per-packet delay-trend detector. It needs feedback every few tens of ms.
- Loss-based control. This transport has no loss.
- BBR's periodic 1.25 × probe. Each probe queues ahead of voice.

## 6. Approaches

For one encode and several receivers:

- A. Frame rate per target (chosen by the room owner, 2026-12-03). One encode at the size and rate the strongest target can take. A slower target gets fewer of the clips. No second encode.
- B. A second, smaller encode for slow targets. More motion for a slow seat, at the cost of a second encode per frame and a second send call. Not chosen. Trigger in section 12.
- C. The weakest target sets the rate for all (today). Rejected: one weak seat lowers video for the room.

For the rate control:

- Patch: lengthen the probe watch and stop clearing the backoff. Rejected as the whole answer: it slows the sawtooth and does not remove its cause, which is the missing ceiling memory.
- Rebuild the receiver-feedback half of the policy on the GCC mechanisms in section 5 (chosen).

A refinement of A made while writing this design: no fixed groups. Each target has its own byte allowance. A clip goes to every target whose allowance covers it. That is still one encode and one send call per clip, so two rates and four rates cost the same.

## 7. Design

### 7.1 Parts

| Part | File (all in `packages/signals-media/src/`) | Role |
|---|---|---|
| Target link policy | new `filmstrip-target-link.ts` | Pure. One state per target. Report in, allowed rate and reason out. Owns the ceiling memory (D1, D2, D3). |
| Target pacer and window | `filmstrip-ack-window.ts` (changed) | Pure. Per target: does this clip go to this target now? (D4, D5) |
| Encode level policy | `filmstrip-rate-policy.ts` (reduced) | Pure. Picks the one (fps, side) from the strongest allowed rate and the sender's own upload limits (D6). |
| Carrier | `filmstrip-carrier.ts` | Executes the three decisions. Holds the display (D7). |
| Tile | `ui/src/peer-tile-policy.ts`, `ui/src/room/elements/peer-filmstrip.ts`, `ui/src/streams-store.ts` | Background and copy (D8). |

### 7.2 D1: fast start

Status (2026-12-03): landed with amendment. Before its first report a target has one clip in flight, and the first report gives a first rate sample (the `first-ack` event). The class of a window in which the sender sent under 80% of the allowance applies in `search` and `hold` only. See 8.1. Amended 2026-12-07 (8.3): that class is deleted, a raise is capped at twice the received rate instead, and a slow first clip also sets `ceilingBps`.

A target with no ceiling is in phase `search`.
It starts at the rate of `FILMSTRIP_START` (6 fps at 192 px, about 300 kbps).
After each clean report its allowed rate doubles.
A clean report meets two conditions.
The delay rise is under `FILMSTRIP_DELAY_RISE_CLEAN_MS` (150 ms).
The received rate is at least 90% of the rate sent to that target in the report's window.
The allowed rate never exceeds 2 × the last reported received rate (`FILMSTRIP_RX_CAP_FACTOR`).
In `search` the encode level follows the allowed rate at once. It can move several steps of size and frame rate in one decision, and the size hold of 7.7 does not apply.
In some windows the sender sends less than 80% of the allowed rate to that target.
The causes are a camera limit, a pacer hold, or an encode level below the allowance.
Such a window is not clean and not congested. It changes nothing.
The search ends at the first congestion (D3) or at the maximum level.

### 7.3 D2: the ceiling memory

Status: Superseded 2026-12-07 by section 8.3: the text below records the first cut, which was replaced before any publish. Status of the first cut (2026-12-03): landed with amendment. A sample at or above the rate from before the episode is discarded. A tried rate is stored after the cap at the maximum level.

Each target's state holds `ceilingBps`, or null.
A congestion episode (D3) gives one sample.
The first sample sets the ceiling. A later sample moves it by a weight of 0.3 (`FILMSTRIP_CEILING_SAMPLE_WEIGHT`).

With a ceiling, the phase is `hold`:

- The allowed rate is 0.9 × the ceiling (`FILMSTRIP_CEILING_HOLD_FRACTION`).
- After `FILMSTRIP_CEILING_PROBE_WAIT_MS` (30 s) with no congested report, the policy tries the ceiling × 1.15 (`FILMSTRIP_CEILING_PROBE_STEP`).
- The try runs until `FILMSTRIP_CEILING_PROBE_WATCH_WINDOWS` (8) clean reports arrive with no congested report among them. Then it survived.
- Amended 2026-12-07 (section 8.2): a neutral report changes nothing. Before, it restarted the wait and the watch, and under jitter the wait never ended.
- An episode (D3) that starts during the try fails the try. An episode that starts within one base wait (30 s) after the try survived fails it too. In the second case the ceiling goes back to its value from before the try, and then takes the episode's sample.
- An episode that starts later than that is a plain episode. It updates the ceiling and restarts the wait at its current length.
- A failed try doubles the wait, up to 8 minutes (`FILMSTRIP_CEILING_PROBE_WAIT_MAX_MS`). The episode's sample updates the ceiling as usual.
- A try that survives sets the ceiling to the tried rate and resets the wait to 30 s.
- Two tries in a row that survive mean the link improved. The ceiling is dropped and the phase is `search` again, starting from the current rate.

The memory has no timer. It lasts for the capture session.
If the target leaves the target set, the memory is dropped with the target's ledger.

### 7.4 D3: congestion, the cut, and the episode

Status: Superseded 2026-12-07 by section 8.3: the text below records the first cut, which was replaced before any publish. Status of the first cut (2026-12-03): landed with amendment. A cut never raises the rate. A silence event also counts from the send of the oldest unacknowledged clip. A gap in our sending longer than the receiver's window limit is not clean time. The bounds of S3 are not met (8.1).

A congested report meets one of these conditions:

- the delay rise is at or over `FILMSTRIP_DELAY_RISE_CONGESTED_MS` (400 ms),
- the delay rise is at or over 150 ms and the received rate is under 90% of the sent rate,
- the target reported before and has now been silent past the existing stale bound (`feedbackStaleMs`).

On the first congested report, an episode starts for that target:

- The allowed rate becomes 0.85 × the reported received rate (`FILMSTRIP_CUT_FRACTION`). On silence there is no report, so the allowed rate halves once per stale window, down to `FILMSTRIP_MIN_TARGET_BPS`.
- While the episode runs, a further report whose received rate is under half the allowed rate cuts again at once. Otherwise the rate holds.
- The queue test runs after a report is applied. Take the oldest unacknowledged clip in the target's ledger. If it is older than `ackLagMs + FILMSTRIP_QUEUE_BUDGET_MS`, a queue exists. D4 defines both terms.
- The episode ends at the first report that has a delay rise under 150 ms and no queue by that test.
- The ceiling sample is the highest `rxBps` among the episode's reports at which a queue existed. That is the delivery rate while the link was the limit. If no report of the episode had a queue, the episode gives no sample. After a bandwidth drop it is the new capacity. After a processing backlog the catch-up burst is fast, so the sample is not low (G4).
- After the episode the allowed rate is 0.9 × the updated ceiling, and not above the allowed rate from before the episode. An episode with no sample and no ceiling resumes `search` from 0.85 × the rate from before the episode.

Known limit, declared: the receiver's delay baseline is the lowest window transit of the last 60 s (`FILMSTRIP_DELAY_BASELINE_MS`). Since 2026-12-07 a window's transit is that of its fastest clip, not its median (section 8.2). A queue that stands for more than 60 s becomes the baseline. The queue test on the ledger does not drift, which is why the drain test uses both.

Correction (final review, 2026-12-03): the queue test drifts too. `ackLagMs` is the smallest of the last 10 samples, so a queue that stands for about 10 reports is taken into the lag, and the test then reads no queue.

Known limit, declared: two senders into one receiver each learn their own share of its downlink. When one of them changes its rate, the other finds out through a failed or a surviving try. No coordination is added.

### 7.5 D4: the window on unacknowledged bytes

Status (2026-12-03): landed with amendment. `ackLagMs` is the smallest of the last 10 samples (`FILMSTRIP_ACK_LAG_SAMPLES`), clamped to 1000 ms (`FILMSTRIP_ACK_LAG_MAX_MS`). `FILMSTRIP_ACK_GRACE_MS` stays, for the target with no first report (8.1). The measured worst case after a halving is 1.2 to 1.7 s, not 1.5 s.

This replaces the doubling window and `FILMSTRIP_MAX_QUEUE_MS`.

For each target: `windowBytes = allowedBytesPerSec × (FILMSTRIP_FEEDBACK_WINDOW_MS + ackLagMs + FILMSTRIP_QUEUE_BUDGET_MS)`.

- `FILMSTRIP_FEEDBACK_WINDOW_MS` is the existing 1 s report interval. Acknowledgements arrive once per report, so about 1 s of sent data is unacknowledged with no queue at all.
- `ackLagMs` stands for the round trip. For each report, take the time from the send of the newest clip it acknowledged to the report's arrival. `ackLagMs` is the smallest of the recent values, clamped to 0 to 1000 ms.
- `FILMSTRIP_QUEUE_BUDGET_MS` is 300 ms.
- The floor stays `FILMSTRIP_INITIAL_WINDOW_BYTES` and the ceiling stays `FILMSTRIP_MAX_WINDOW_BYTES`.
- A target with nothing outstanding always admits one clip, as today.

Consequence, declared: with reports once per second, a sudden halving of a link can queue about 1.5 s of video before the cut lands. A shorter report interval is the next lever. It needs no wire change, and it is not part of this work. The simulation in section 9 measures the figure.

### 7.6 D5: per-target pacing

Status (2026-12-03): landed with amendment. A target that sends no reports gets one clip in its first 10 s and the start rate after that. Amended 2026-12-09: such a target keeps one clip in flight and gets one clip per `FILMSTRIP_ACK_STALL_MS` (10 s); `FILMSTRIP_ACK_GRACE_MS` is deleted. In that day's field log a target whose ping was unanswered for 128 s was sent the start rate and had 384 KB unacknowledged. The sent rate of a report is measured from the ledger (8.1).

Admission becomes per target. It replaces the rule that every target must have room before a clip goes out.

For each sampled clip and each target, the pacer admits the clip under two conditions:

- the target's window (D4) has room for it,
- the target's byte allowance covers it. The allowance fills at the target's allowed rate. It holds at most `FILMSTRIP_QUEUE_BUDGET_MS` of that rate plus one clip.

The clip is sent once, to the list of targets that admitted it. A clip that no target admits consumes no `seq` and is counted as held back, as today.
A target whose allowed rate is under one clip per second at the current size still gets one clip per second. Section 7.7 bounds the size for that case.

Consequences, declared:

- A slow target sees gaps in `seq`. The receiver's count of lost clips from `seq` gaps (`clipsLost`, `filmstrip-carrier.ts`) no longer means loss. It is deleted, with the `loss` field of the receive stats. The count of late clips stays. A 0.2.x receiver shows the gaps as loss in its statistics record. No behavior reads that number.
- The acknowledgement rules of `filmstrip-ack-window.ts` are per target already and are unchanged. Those rules drop older reports and clamp a report to the highest `seq` sent to that target.
- The targets a clip waited for under `FILMSTRIP_ACK_GRACE_MS` no longer freeze each other. A target that sends no reports (a build before the receiver feedback) gets the start rate and never more. Amended 2026-12-09: such a target keeps one clip in flight and gets one clip per `FILMSTRIP_ACK_STALL_MS` (10 s); `FILMSTRIP_ACK_GRACE_MS` is deleted. In that day's field log a target whose ping was unanswered for 128 s was sent the start rate and had 384 KB unacknowledged.

### 7.7 D6: the one encode level

Status (2026-12-03): landed with amendment. The upload cap clamps the maximums given to `chooseEncodeLevel`, so the frame rate still moves under the cap. The cap does not rise to a level that the send-await estimate rules out.

`decideFilmstripRate` keeps its sender-upload half: the in-flight cap, `congested-drops`, `congested-busy`, `congested-voice`, the clip transmit-time budget from the send-await estimate, and the fixed mode. Its receiver-feedback half is deleted.
That half is the probe ladder, `probeBackoff`, `probeFrom`, `draining` and the `combineFeedback` input.
It also includes the reasons `congested-delay`, `congested-silence`, `congested-window`, `window-limited`, `probe-failed`, `unconfirmed`, `estimate-allows`, `probe-size` and `probe-fps`.

Its new input is the highest allowed rate over the targets. The level follows these rules:

- Frame rate absorbs rate changes. Size changes are rare.
- At the current size, the frame rate is the lowest step whose rate covers the input, up to the user's maximum. The pacer of 7.6 trims each target to its allowance. Amended while planning: with the highest step that fits, the strongest target sends under 80% of its allowance between two steps, and D1 then sees no clean report.
- If the current size gives under 4 fps (`FILMSTRIP_SIZE_DOWN_FPS`), the size steps down.
- If the next size gives at least 8 fps (`FILMSTRIP_SIZE_UP_FPS`), the size steps up. The last size change must be at least `FILMSTRIP_SIZE_CHANGE_MIN_MS` (10 s) old.
- A clip must not block a target's voice for long. The rule applies to each target that has a ceiling. The clip's transmit time at that target's ceiling must be under `FILMSTRIP_CLIP_BLOCK_MAX_MS` (250 ms). If it is not, the size steps down for everyone, without the 10 s hold. This is the one way a very slow target still lowers the picture for the room. The clip model of `filmstrip-rate-policy.ts` gives the limits. 384 px needs a ceiling of about 0.5 Mbps. 256 px needs about 0.3 Mbps, and 192 px about 0.2 Mbps. A target in `search` has no ceiling, and the window of D4 protects it.
- Cost, declared: a slow target's voice can be up to 250 ms late behind one clip. The voice playout buffer absorbs that.

The sender-upload half keeps one release rule, added while planning because the deleted probe ladder did this before. After a step down for `congested-drops`, `congested-busy` or `congested-voice`, the level stays capped at the lowered level. The cap rises one step after `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` clean windows. Each repeat doubles that wait, up to `FILMSTRIP_PROBE_BACKOFF_MAX`.

In fixed mode the level is pinned, and D4 and D5 still pace each target.

### 7.8 D7: the receiver keeps the last frame

Status (2026-12-03): landed. The held frame also drops the peer's published video stats row. A callback that throws counts as false.

`FilmstripHost` gains one optional member: `videoExpected?(peer): boolean`.
When the display-hold timer (`RECEIVE_INACTIVITY_TTL_MS`) fires and the host answers true, the carrier keeps the frame and re-arms the timer.
It still resets the rest of that peer's receive state, as the clear does today: `lastSeq`, the stop record and the feedback window. A sender that restarted its `seq` is then accepted.
With no such member, or with any other answer, it clears the display as today.
A stop payload clears at once, as today.

The carrier also exposes the age of the held frame per peer (`shownFrameAgeMs(peer)`, or null with no held frame).

Presence answers true under three conditions. The peer is in the present set. Its conversation payload says `cameraOn === true`. The peer has no connected WebRTC slot. A camera turned off without a stop payload therefore clears within one timer period. So does a held frame of a peer that moved to WebRTC.

### 7.9 D8: the tile

Status (2026-12-03): landed with amendment. The input is `filmstripShownAgeMs` (the age of the held frame, null for none), which carries both `filmstripShown` and the age for the 10 s notice. The result carries `videoHeld`, and `<peer-filmstrip>` dims its canvas with the class `held`.

- `describePeerTile` takes a new input `filmstripShown` (the carrier holds a frame for the peer). If `filmstripShown` is true and `peerCameraOn !== false`, the background is `filmstrip`. `filmstripLive` stays an input of `peer-link-policy.ts` and of the silence stamps. Declared: `filmstripShown` is a paint input, not liveness.
- `FILMSTRIP_HELD_NOTICE_MS` is 10 s. It is a paint timer, not liveness. If the held frame is older than that and audio is flowing or muted, the tile dims the canvas. The tile also shows the existing `VIDEO_PACED_COPY` (`video paused — slow connection`) with attention `none`. Before that, the tile shows the frame with nothing added.
- A tile that never had a frame keeps today's rule (avatar, the copy after `INTENT_DIFF_GRACE_MS`).
- The audio arms of `describePeerTile` are unchanged. A peer whose audio is not flowing still gets the `no audio — reconnecting…` line. The held frame does not hide that.
- No copy and no glyph for a change of frame rate or size.
- The sender's own `camera-paced` badge is unchanged.

Text sketch of a tile whose video stalled while audio plays:

```
0 to 10 s:   [ last frame, as it was        ]   meter moving
after 10 s:  [ last frame, dimmed           ]   meter moving
             video paused — slow connection
camera off:  [ avatar                       ]
```

### 7.10 Forensics

Status (2026-12-03): landed with amendment. The `vtx` part is `vtx unacked=<bytes>/<window> allow= ceil= phase=`: with a separate `window=` field the record of a four-peer room exceeded the export budget pinned in `ui/src/__tests__/carrier-stats-log.test.ts`. `FilmstripRateChange` lost its `held=` field. Amended 2026-12-07 (8.3): the field is `ph=`, the phases are `search` and `track`, and the window is printed as whole bytes.

- `FilmstripRateChange` stays for the encode level. A new custom line `FilmstripTarget [peer] from=<bps> to=<bps> phase=<search|track> reason=<...> ceil=<bps|->` is logged on each change of a target's allowed rate of 15% or more, and on each phase change.
- The `vtx` part of the `CarrierStats` record (`ui/src/carrier-stats-log.ts`) gains `allow=`, `ceil=` and `phase=` for the target. The `vrx` part loses `loss=`.

## 8. Replace or declare

| New | Replaces |
|---|---|
| Target link policy (D1 to D3, as replaced by 8.3) | The receiver-feedback half of `decideFilmstripRate`, `combineFeedback`, the probe ladder and its constants |
| Window from rate and time (D4) | The doubling window and `FILMSTRIP_MAX_QUEUE_MS` in `recordReport` |
| Per-target admission (D5) | The all-targets rule of `decideClipAdmission` |
| `filmstripShown` for the tile background (D8) | `filmstripLive` in that one place |
| `videoExpected` re-arm (D7) | Nothing. The timer and its clear stay for hosts without the member |

New thresholds and the predicate each serves. None is a liveness predicate.

| Constant | Value | Serves |
|---|---|---|
| `FILMSTRIP_CUT_FRACTION` | 0.85 | filmstrip send pacing |
| `FILMSTRIP_CEILING_SAMPLE_WEIGHT` | 0.3 | filmstrip send pacing |
| `FILMSTRIP_CEILING_SAMPLE_MIN_REPORTS` (2026-12-07) | 2 | filmstrip send pacing |
| `FILMSTRIP_CEILING_HOLD_FRACTION` | 0.9 | filmstrip send pacing |
| `FILMSTRIP_CEILING_PROBE_STEP` | 1.15 | filmstrip send pacing |
| `FILMSTRIP_CEILING_PROBE_WAIT_MS`, `_MAX_MS` | 30 s, 8 min | filmstrip send pacing, on the report clock |
| `FILMSTRIP_CEILING_PROBE_WATCH_WINDOWS` | 8 | filmstrip send pacing |
| `FILMSTRIP_MIN_TARGET_BPS` | 30 kbps, about one 128 px clip per second | filmstrip send pacing |
| `FILMSTRIP_QUEUE_BUDGET_MS` | 300 ms | filmstrip send pacing (voice delay budget) |
| `FILMSTRIP_CLIP_BLOCK_MAX_MS` | 250 ms | filmstrip send pacing (voice delay budget) |
| `FILMSTRIP_RX_CAP_FACTOR` | 2 | filmstrip send pacing |
| `FILMSTRIP_RX_CLEAN_RATIO` | 0.9 | filmstrip send pacing (the 90% of 7.2 and 7.4) |
| `FILMSTRIP_SENDER_LIMITED_FRACTION` | 0.8 | filmstrip send pacing (the 80% of 7.2) |
| `FILMSTRIP_MIN_CLIP_INTERVAL_MS` | 1 s | filmstrip send pacing (the one clip per second of 7.6) |
| `FILMSTRIP_SIZE_DOWN_FPS`, `_UP_FPS`, `FILMSTRIP_SIZE_CHANGE_MIN_MS` | 4, 8, 10 s | encode level choice |
| `FILMSTRIP_HELD_NOTICE_MS` | 10 s | paint (tile copy and dim) |

The rows named `FILMSTRIP_CEILING_*` and `FILMSTRIP_SENDER_LIMITED_FRACTION` were deleted on 2026-12-07. Section 8.3 has the table for the policy that replaced them.

All values are starting points. The simulations in section 9 decide the final ones. A changed value is recorded in this document.

Final constants (2026-12-03): every value in the table landed unchanged. Three constants were added while building, all for filmstrip send pacing and none a liveness predicate: `FILMSTRIP_ACK_LAG_SAMPLES` (10), `FILMSTRIP_ACK_LAG_MAX_MS` (1000 ms) and `FILMSTRIP_START_BPS` (the rate of `FILMSTRIP_START` from the clip model, about 307 kbps). `FILMSTRIP_ACK_GRACE_MS` (10 s) and `FILMSTRIP_INITIAL_WINDOW_BYTES` (4000) stay from 0.2.x. The log rule for `FilmstripTarget` lines uses a private 15% step (`TARGET_LOG_STEP`, forensics only).

### 8.1 What the simulations changed and found (2026-12-03)

No value in the table changed. The simulations added five rules. Each has a row in a table test.

- A cut never raises the rate. The cut is the lower of the current rate and 0.85 times the received rate (`decideTargetLink`).
- A ceiling sample at or above the rate from before the episode is no sample. The link was not the limit in that episode (`endEpisode`).
- Before its first report, a target has one clip in flight (`decideTargetAdmission`). `FILMSTRIP_INITIAL_WINDOW_BYTES` and `FILMSTRIP_ACK_GRACE_MS` stay for this rule. A target that sends no report for 10 s after its first clip is taken as one that sends none. It then has an allowance and no window. Amended 2026-12-09: such a target keeps one clip in flight and gets one clip per `FILMSTRIP_ACK_STALL_MS` (10 s); `FILMSTRIP_ACK_GRACE_MS` is deleted. In that day's field log a target whose ping was unanswered for 128 s was sent the start rate and had 384 KB unacknowledged. Without this rule a 20 kbps link queued 585 s of video in the simulation, because nothing bounds a target before its first report.
- The first report gives a first rate sample: the one clip's size over its crossing time. The start rate drops to twice that sample and never rises from it (the `first-ack` event of `decideTargetLink`). The wait for the first report is no part of the sent rate (`applyReport`).
- The sent rate is the bytes a report newly acknowledges over the time in which we sent them (`sentRate` in `filmstrip-targets.ts`). The plan's counter of bytes sent since the last report compared two different time spans.

Measured results, from `filmstrip-target-link-sim.test.ts`:

| Case | Bound in section 9 | Measured |
|---|---|---|
| S1 slow target, queue | 400 ms | 490 ms for about 2 s at each try above the ceiling, 4 tries in 10 minutes. Under 400 ms at all other times. Since 2026-12-07: 590 ms for about 3 s at each try |
| S1 slow target, rate | 70% to 95% of the free 1 Mbps | 90% |
| S2 start | 1.6 Mbps in 5 s | met |
| S3 peak queue | 1.5 s | 1.17 s to 1.72 s, by where the drop falls in the report window. Since 2026-12-07: 1.35 s to 1.96 s |
| S3 drain | under 400 ms in 4 s | in 5 s |
| S4 stall of 2 s | 80% of the rate by 72 s | 100%, at every phase of the report window. Since 2026-12-07 also for stalls of 3, 5 and 8 s |
| S5 link improves | 1.28 Mbps by 300 s | met, at about 281 s |
| Slow links, 20 to 600 kbps | settled queue under 2 s | 0.8 s to 1.5 s |

Three bounds are not met: the S1 queue, the S3 peak and the S3 drain. The test file holds each as a `test.fails` case with the bound unchanged, and holds the measured value in a passing case beside it. No constant meets them. The queue budget was tried from 150 to 300 ms, the try step from 1.07 to 1.15, and the cut fraction from 0.7 to 0.85. The cause is the 1 s report interval: the sender learns of a queue one to two reports after it starts. This is a question for the room owner (section 12, "A shorter report interval").

Two more findings, not fixed:

- Fixed 2026-12-07 (section 8.2, the rule of two queued reports). A receiver stall of 3 s or more is read as a slower link. The silence rule halves the rate. The reports of the catch-up then show a queue at that cut rate, and the ceiling takes it as a sample. Measured: the ceiling falls from 1000 to 724 kbps. The tries above the ceiling repair it, 15% per try. The S4 case holds this as its negative control, now with `ceilingSampleMinReports: 1`.
- The ceiling sample reads up to one clip high, because the receiver's window closes on an arrival. On a 264 kbps link the sample was 293 kbps. The target then holds at the link's full rate with a standing queue of about 1 s, and stays in the episode phase for long spans. The 100 kbps link shows the same.

Final review (2026-12-03), three fixes, each with a test that failed first:

- A slow target beside fast ones never got a ceiling. The encode followed the strongest target, every clip was large, and the slow target's episode never ended. The clip-block rule of 7.7 had no rate for it. Measured before the fix: 6.4 s of queue at a 20 kbps target beside two 10 Mbps targets. Now a target in an episode with no ceiling counts with its cut rate (`targetDemand`). Measured after: peak 1.8 s at 20 kbps, 1.1 s at 100 kbps, 0.8 s at 264 kbps. The room's size is then 128 px for the first two, by the declared rule of section 13.
- A pause in our sending counted toward the wait before a try when the first report after it acknowledged one clip (`sendingGapMs` in `filmstrip-targets.ts`).
- A ceiling sample is never under `FILMSTRIP_MIN_TARGET_BPS` (`endEpisode`).

### 8.2 Robustness (2026-12-04, before the review; fixes 2026-12-07)

The room owner asked how brittle the design is: it has many constants, and its simulations had no noise. `src/__tests__/filmstrip-target-link-robustness.test.ts` answers with three measurements. `link-sim.ts` gained optional noise for them: each clip and each report is late by an independent exponential time, from a seeded generator. A mean of 115 ms gives a median of 80 ms, the figure of the 2026-11-24 field logs for voice. The model is not validated against a field log, and it has no clumps.

1. The constants. Each of the 14 numeric members of `TargetLinkParams` was moved alone, to both ends of its valid range. On a clean link every value keeps the bounds of the field replay, of the halving and of a 300 kbps link. One exception: a start rate of twice the default leaves a 300 kbps link 3.5 s behind. The constants outside `TargetLinkParams` (the window formula, the encode level choice) were not varied.
2. Noise. This is where the design is brittle.
   - A steady link at the field jitter: the median run of 40 uses 89% to 98% of the link. The worst uses 64%.
   - At 1.5 times the field jitter, 4 to 16 of 40 runs use under 70%. At about twice, the median run uses 33% to 49%, and a 5 Mbps link with no congestion at all can fall to 4%.
   - The cause: the noise makes a report window's delay rise pass 150 ms and its received rate read low. The policy starts an episode and cuts to 0.85 times that low reading. If the ledger calls the target queued (the report itself was late), the episode stores a ceiling far under the link. The ceiling memory then holds the false value, and tries above it fail on the same noise.
   - Recovery after a real dip (5 Mbps, 20 s at a lower rate): 63 to 86 s with no jitter. With the field jitter the median is 320 s after a dip to 100 kbps and 751 s after a dip to 300 kbps. After a dip to 1 Mbps most runs do not recover in 15 minutes.
3. The size of a drop. The queue after a sudden drop is in proportion to the drop. From 2 Mbps: 1.7 s (by 2), 4.6 s (by 4), 10.3 s (by 8), 22 s (by 16). The sender holds about one report interval of data at the old rate, and that data crosses at the new rate. No constant changes this. The report interval and the rate before the drop set it.

On 2026-12-04 none of this was fixed. The figures of finding 2 above are the record of that day.

**Fixes, 2026-12-07.** The room owner asked for the four levers to be tried: a congestion signal that needs two reports in a row, another delay baseline, a ceiling that ages, and a try that does not double its wait. Each was measured alone and in combination with the tests of this section, 20 to 40 seeds per case. A second noise model was added for the trials: delivery in clumps (`SimNoise.clumpGapMeanMs`), where what is ready waits for the next release instant and arrives together.

What the trials showed:

| Lever | Result |
|---|---|
| Two congested reports in a row | Helps a steady link. Costs 400 ms of queue on a clean halving and on the field replay. Not needed once the three changes below are in. Not landed |
| No doubling of the wait | No effect at all. The wait was never the blocker. A neutral report restarted the wait, jitter makes neutral reports, and the wait never ended. Not landed |
| A ceiling that ages (120 s) | Fixes the recovery. Puts a link that has a true ceiling into a sawtooth again (1.8 s of queue on the field replay). Not landed |
| Another baseline (20th percentile of the window medians) | Helps in part. The window's fastest clip does more. Not landed |

Three changes landed. Each went red first.

1. The receiver reports the transit of a window's fastest clip, not the window's median (`windowReport`, `filmstrip-feedback-policy.ts`). A queue makes every clip late. Jitter and clumps make some clips late and leave the fastest one near the link's own transit.
2. A neutral report changes nothing (`decideTargetLink`). The wait before a try and the watch of a try end on a congested report only.
3. An episode gives a ceiling sample only if two of its reports showed a queue (`FILMSTRIP_CEILING_SAMPLE_MIN_REPORTS`, `endEpisode`). One late report or one stalled window shows a queue once.

Measured after, default constants, 40 seeds per case, share of the link used after the first 30 s:

| Case | 0.3 Mbps | 1 Mbps | 5 Mbps |
|---|---|---|---|
| Jitter at the field figure (115 ms mean): median, worst | 95%, 82% | 95%, 87% | 98%, 97% |
| Jitter at 1.5 times: median, worst | 91%, 84% | 91%, 79% | 95%, 94% |
| Jitter at about twice (250 ms): median, worst | 85%, 74% | 84%, 67% | 91%, 68% |
| Jitter at about three times (350 ms): median, worst | 76%, 63% | 72%, 3% | 86%, 2% |
| Clumps, mean gap 115 ms: median, worst | 93%, 83% | 92%, 84% | 94%, 93% |
| Clumps, mean gap 250 ms: median, worst | 75%, 67% | 75%, 53% | 80%, 46% |
| Clumps, mean gap 500 ms: median | 50% | 44% | 41% |
| Field jitter and 5% of reports lost: median, worst | 89%, 80% | 86%, 72% | 93%, 82% |

Recovery after a dip of 20 s from 5 Mbps, with the field jitter, 10 seeds: 60 to 73 s (dip to 1 Mbps), 89 to 93 s (300 kbps), 93 to 113 s (100 kbps). That is the time of the run with no jitter.

A receiver stall of 3, 5 or 8 s no longer lowers the ceiling (finding of section 8.1).

Cost, on a clean link. The fastest clip shows a growing queue a part of a window later than the median did. The field replay's queue at a try is 590 ms (was 490 ms) and lasts about 3 s (was 2 s). The halving's peak is 1.35 to 1.96 s (was 1.17 to 1.72 s). A 300 kbps link's peak is 2.0 s (was 1.3 s), because tries are no longer put off by neutral reports. With jitter the median peak queue of a 0.3 to 1 Mbps link over 5 minutes is 0.7 to 0.95 s (was 0.3 to 0.5 s) for the same reason.

Still open:

- The margin ends at about twice the field figure. At three times, some runs collapse (worst 2% to 3% of a 1 or 5 Mbps link). The noise models are not validated against a field log. A `CarrierStats` export of a call would place the field on this scale.
- Clumps with a mean gap of 250 ms or more cost a quarter of the link or more. The reports arrive late in clumps too, and the window of unacknowledged bytes fills while they wait. This is the window (7.5), not the rate policy, and it was not changed. The test holds the bound as a `test.fails` case.
- Finding 3 (the queue in proportion to the drop) is unchanged: 1.9 s (by 2), 5.0 s (by 4), 10.7 s (by 8), 22 s (by 16).
- A variation of the new constant: with three queued reports for a sample the field replay's queue passes 1 s. One report is the behavior of 2026-12-04.
- A sender with these changes and a receiver without the first one (a 0.2.x receiver, which reports the median) was not measured.

### 8.3 The plain controller (2026-12-07, after the review)

Two sessions that did not write the branch reviewed it on 2026-12-07. Their main finding was about the state machine of D2 and D3, not about a constant. It had states that a wrong reading put it in and that it did not leave. After a drop by 8 the ceiling stayed above the link, and the video was over 1 s behind for 473 of 481 s. Under jitter the tests asserted the share of the link only, so a run that kept its share with a standing queue passed.

The room owner chose to replace the state machine and keep the rest. Kept: per-target pacing (D5), the window (D4), the encode level choice (D6), the held frame (D7), the tile (D8), and the fastest-clip report of 8.2. Replaced: the ceiling memory of 7.3 and the episode of 7.4, with every constant named `FILMSTRIP_CEILING_*` and `FILMSTRIP_SENDER_LIMITED_FRACTION`. The three fixes of 8.2 that changed `decideTargetLink` went with it.

The policy (`decideTargetLink`, `packages/signals-media/src/filmstrip-target-link.ts`, table in `filmstrip-target-link.test.ts`):

- The state is the phase (`search` or `track`), the allowed rate, `ceilingBps` and `congestedRxBps`.
- A report has one of four classes. Congested: a delay rise of 400 ms or more, or a rise of 150 ms or more with a received rate under 90% of the sent rate. Uneasy: a rise of 150 ms or more with no shortfall. Draining: a shortfall or a queue on the ledger, with no rise. Clean: the rest.
- One congested report lowers the rate by 3% and stores its received rate. In `track` that rate is also the new `ceilingBps`.
- A second congested report in a row cuts the rate to 0.85 times the mean received rate of the two. That mean is `ceilingBps`, and the phase is `track`. A cut never raises the rate.
- Any other report between two congested ones clears the stored rate. One late report cannot cut.
- An uneasy report lowers the rate by 3%. A draining report changes nothing.
- A clean report doubles the rate in `search`. In `track` it raises the rate by 8%, or by 1.5% while the rate is between 0.9 and 1.2 times `ceilingBps`. Every raise is capped at twice the received rate.
- The first acknowledgement: if the first clip's crossing time shows under half the start rate, the rate and `ceilingBps` become twice what it shows. The phase stays `search`.
- Silence (`tickTargets`, `filmstrip-targets.ts`): every silence gives up the unacknowledged clips. The first silence after a report does no more (amended 2026-12-10, section 8.5: the target then has one clip in flight until a report acknowledges a clip we hold). A second one with no report between halves the rate. Amended 2026-12-10 (review of that day): after a silence the target has one clip in flight until it reports again, because a reopened full window sent 400 KB in 10 s to a target that went dark at 1 Mbps. A first report for a clip already given up changes nothing, because it set the target acknowledging at the start rate with no first-acknowledgement bound.

`ceilingBps` is no longer a ceiling. It is the rate the target is known to take. It picks the size of the raise, and it feeds the clip-block rule of 7.7 as the larger of itself and the allowed rate.

Other changes of the same day, each with a test that was red first:

- `applyReport` ignores a report from a target that was sent no clip in this capture.
- The size hold of 7.7 applies to a top target in `search` once it is at the maximum rate.
- In fixed mode the carrier measures its clip size, so the targets' maximum rate fits the clips it sends.
- The `vtx` part of the `CarrierStats` record prints the window as whole bytes and names the phase `ph=`.

Constants. All serve filmstrip send pacing. None is a liveness predicate.

| Constant | Value |
|---|---|
| `FILMSTRIP_CUT_FRACTION` | 0.85 |
| `FILMSTRIP_EASE_FRACTION` | 0.03 |
| `FILMSTRIP_RAISE_FAR_FRACTION` | 0.08 |
| `FILMSTRIP_RAISE_NEAR_FRACTION` | 0.015 |
| `FILMSTRIP_NEAR_LOW_FRACTION`, `FILMSTRIP_NEAR_HIGH_FRACTION` | 0.9, 1.2 |
| `FILMSTRIP_RX_CAP_FACTOR` | 2 |
| `FILMSTRIP_RX_CLEAN_RATIO` | 0.9 |
| `FILMSTRIP_MIN_TARGET_BPS` | 30 kbps |

The two raise rates were measured, not assumed. One rate gave either 45% of the seconds over 400 ms behind or a recovery of 90 s. Each of the constants was moved alone to both ends of its range, and every variation keeps the bounds of the suite.

Measurements. `filmstrip-target-link-sim.test.ts` holds the clean link and `filmstrip-target-link-robustness.test.ts` holds noise with 20 seeds per case. Both use `sim-metrics.ts`, which measures the share of the link and the time the video was behind. A bound that is wanted and not met is a `test.fails` case beside the measured value. The noise models are still not validated against a field log.

- Steady link, field jitter (mean 115 ms): the median run uses 96% to 98% of the link and the worst uses 93%. The video is over 1 s behind in 1% of the seconds at most. At 250 ms: 85% to 91%, the worst 77%.
- S1, the field replay: the slow target gets 97% of its free capacity, with a peak queue of 853 ms. It is over 400 ms behind in 26% of the seconds. The bound of 400 ms is not met.
- S3, the halving: peak 2.1 s, under 1 s again within 4 s. The bound of 1.5 s is not met.
- A drop by 4: peak 5.2 s. A drop by 8: peak 11 s, under 1 s again within 15 s. Before: over 1 s behind for 473 of 481 s.
- S4, a receiver stall of 2 to 5 s: the rate stays at 83% or more. A stall of 8 s halves it once, and it is back within 10 s.
- S5, the link doubles: 1.28 Mbps after 13 s.
- A dip to 300 kbps for 20 s: back within 29 s (1 Mbps) and 45 s (5 Mbps), at any time in a call. With field jitter: 44 s and 63 s.
- A 20 kbps target beside fast ones: peak queue 1.8 s. A 264 kbps target beside fast ones: one size change in the run.
- 30 minutes at 1 Mbps: 99% of the link, peak 590 ms. No drift.

Declared limits, not fixed:

- The policy finds the limit by passing it. On links of 300 kbps to 1 Mbps a clip is over 400 ms behind in 26% to 45% of the seconds.
- The queue after a drop is in proportion to the drop.
- A link that alternates between 1 Mbps and 2 Mbps every 10 s gets 62% to 69% of what it could carry.
- Clumps with a mean gap of 250 ms: 75% to 81% of the link.
- Lost reports: the receiver sends no report while no clip arrives. With 10% lost the median run uses 84% to 90% of the link, with 20% lost 75% to 80%. No field log shows a lost signal. Amended 2026-12-10: with one clip in flight after a silence, 10% lost gives a median of 83% to 89%, and 20% lost a median of 65% to 75% with a worst run of 21% at 1 Mbps.
- At 30 kbps and under, the video is often over 1 s behind.
- The first clip rule of 7.6 (one clip in a silent target's first 10 s) holds for clips of 2 KB or more. Smaller clips fit the initial window more than once.
- A held frame that is dimmed stays dimmed for up to 5 s after the peer's `cameraOn` goes false with no stop message.
- A held frame is not dimmed while an audio status line shows on the tile.

### 8.4 Review of the plain controller (2026-12-07)

A session that did not write section 8.3 reviewed it. It found no Critical defect and no state the controller cannot leave. Each of 14 rule mutations turned a test red. It found three Important defects, and the fix work found a fourth. Each fix had a test that was red first.

1. Fixed. A slow target near a clip size limit moved the size for the whole room 9 to 36 times in 210 s. The rates in the suite (20, 100, 264, 600 kbps) sat between the limits. Two rules: a size above the current one is gained only when each known rate is 25% over that size's limit (`FILMSTRIP_CLIP_BLOCK_UP_FRACTION`, 0.8, serves the encode level choice, NOT liveness). And a top target in `search` does not skip the 10 s size hold while the clip-block rule holds the size under the maximum. Measured after, 10 seeds per rate from 150 to 540 kbps at the field jitter: 0 to 8 changes, a median of 4 or under. Cost: the room regains the top size only when the slow target takes about 0.64 Mbps.
2. Fixed, found during 1. A larger clip takes longer to cross. The receiver reads that as a delay rise with no shortfall, and the 3% ease lowered a healthy 540 kbps target to 165 kbps in 50 s. In `track` an ease now stops at 0.9 times `ceilingBps`.
3. Fixed. `seq` continues across captures. A late report of the last capture opened the full window of the new one and skipped the first-acknowledgement reading. `applyReport` ignores a report below the first seq sent to the target (`TargetState.firstSentSeq`).
4. Declared, not fixed. Reports that arrive 2 s late leave a target 50% of a 1 Mbps link and 76% of a 300 kbps link, with `silence-cut` in the log on a healthy forward path. Every other simulation delays a report by 100 ms. The lever is `FILMSTRIP_ACK_LAG_MAX_MS` (1 s). A value of 3 s met the case and failed five others: a forward queue reads as report delay, so the window grows with the queue. The sender cannot tell the two apart from the ledger alone. A field log decides whether this matters: a slow seat's upload carries its reports. `filmstrip-target-link-sim.test.ts` holds the case as `test.fails` beside the measured values.

Minor findings, recorded and not fixed:

- A report with no measurable sent rate, and a silence, do not clear the stored congested rate. Two congested reports with a pause between them still cut once.
- On links of 30 to 50 kbps the rate settles above the link and the video is over 1 s behind in 11% to 81% of the seconds. The limit of 8.3 says "30 kbps and under".
- After 120 s at 40 kbps, a link that goes to 1 Mbps takes 76 s to send 800 kbps.
- The simulation keeps the maximum rate constant. In production it follows the measured clip size.
- The phase field is `ph=` in the `vtx` part and `phase=` in the `FilmstripTarget` line.
- With 20% of reports lost the worst of 20 runs at 300 kbps now uses 59% of the link (60% before the size margin).

### 8.5 Review after the rebase (2026-12-10)

A fourth session reviewed the fixes of 8.4 and the no-acknowledgement rule of 2026-12-09, after the branch was rebased onto trunk `f3e5aa0`. It found no Critical finding and judged the branch safe to ship for live testing.

Important, both fixed with a failing test first, not re-reviewed:

1. A target that reported and then went dark was sent a full window at each silence. Fixed: after a silence the target has one clip in flight until it reports again (`tickTargets`).
2. A first report for a clip already given up set the target acknowledging at the start rate, with no first-acknowledgement bound. Fixed: such a report changes nothing (`applyReport`).

Minor, recorded and not fixed:

- A target that acknowledges nothing stays at the start rate in `search` and can be the top of `targetDemand`, so the encode runs at a higher rate than any target is sent. The cost is encode time.
- "One clip in flight" is a 4000-byte window (`FILMSTRIP_INITIAL_WINDOW_BYTES`), so clips under 2000 bytes go two at a time.
- The receiver deletes its window after a 5 s gap (`_resetPeerReceiveState`), so a receiver that gets clips more than 5 s apart always reports a delay rise of 0.

Not checked by that review: the Chromium harness, the browser testbed, a real conductor, and whether one dead peer holds the conductor's multi-agent send.

Status (2026-12-10): the package is at 0.3.0 on the branch and is not published. Four sessions reviewed the work (8.4, 8.5). A fifth session re-reviewed the fixes of 8.5 the same day (below). By the owner's decision of 2026-12-10 the branch merges after the review of 8.5 and the field check of section 9 runs on the published Presence version.

Re-review (2026-12-10, a fifth session, over the two fixes above): no Critical, one Important, fixed with a failing test first and not re-reviewed. After a silence, any report set the target acknowledging again, also a report for a clip given up at that silence. A deep queue that drains sends such reports about once a second, so the full window reopened and no silence was a second one (measured by the reviewer with synthetic reports: 1.1 MB sent in 30 s, the rate never halved). Fixed: a report that acknowledges no clip we hold, from a target with one clip in flight, changes nothing (`applyReport`). This rule contains fix 2 above. Minor, not fixed: the second `acking: false` in `tickTargets` is redundant and no test pins it; an out-of-range first report (a receiver that holds an old high-water mark) is ignored until the receiver resets its window; a clip older than `FILMSTRIP_ACK_STALL_MS` that no later send expired can still be a first acknowledgement, with a very low rate as the result.

The same day the branch was rebased onto trunk `4d21ed6`. `npm run verify`, the ui Chromium harness (`npm run test:harness -w ui`) and the package's browser testbed (`npm run test:browser -w packages/signals-media`) passed on the rebased branch.

## 9. Testing

- Table tests, no mocks, for the target link policy, the pacer and window, and the reduced encode level policy. Both new policy files join the package's `no-ambient-clock.test.ts`.
- Closed-loop link simulations, in the style of `filmstrip-feedback-link-sim.test.ts`. The policy constants are one parameter object with the values of section 8 as defaults. Each new case has a negative control that turns one mechanism off through that object and fails the assertion. For S1 the control turns the ceiling memory off. No copy of the 0.2.2 policy is kept.
  - S1, the field replay: three targets, one with a 1.5 Mbps downlink that a second sender also loads with 0.5 Mbps. The assertions cover 10 minutes after the first 30 s. No video queue is over 400 ms at the slow target. Its rate is between 70% and 95% of the free capacity. The other targets are at the maximum level.
  - S2, start: 80% of a 2 Mbps capacity within 5 s, and the peak queue recorded.
  - S3, sudden halving: the peak queue and the time to drain recorded, and asserted at 1.5 s and 4 s.
  - S4, processing backlog: the receiver delivers nothing for 2 s and then catches up. Within 10 s the allowed rate is back at 80% of its earlier value.
  - S5, link improves: capacity doubles. The rate reaches 80% of the new capacity within 3 minutes.
- Carrier tests: a clip goes to the admitting subset in one `host.send`. If no target admits, no `seq` is consumed. `videoExpected` true keeps the frame, false clears it.
- Presence: new rows in `peer-tile-policy.test.ts` for `filmstripShown`, the held notice, and audio silence over a held frame. Render pins for the dim class. The host-seam block of `streams-store-wiring.test.ts` gains `videoExpected`.
- Field check, manual: a call with the Uruguay seat. The `FilmstripTarget` lines and the `arx late=` percentiles answer whether the sawtooth is gone.

## 10. Interop

- No wire change. A 0.2.x receiver's reports drive a 0.3.0 sender in full.
- A 0.2.x receiver that gets fewer clips shows `loss` in its statistics record. In Presence 0.17.3 it falls back to the avatar after 3 s without a clip, as today.
- A 0.2.x sender into a 0.3.0 receiver behaves as today. The held frame applies to it as well.
- A target that sends no reports gets one clip per `FILMSTRIP_ACK_STALL_MS` (amended 2026-12-09; before, the start rate).

## 11. Release

`signals-media` 0.3.0 (new optional host member, deleted exports, behavior changes listed in its CHANGELOG), then a Presence point release. No happ change.

## 12. Left to the builder, and not planned

Left to the builder:

- The exact state shape and reason names of the target link policy.
- How `ackLagMs` is measured from the ledger.
- The dim style of the held frame.
- Which deleted exports need a CHANGELOG row.

Not planned, with triggers:

- Approach B, a second smaller encode. The trigger is a field log in which the size rule of 7.7 lowers the room's picture for one seat for most of a call. The worker's measured encode time must also allow it.
- A shorter report interval. The trigger is S3 or a field log that shows the 1.5 s worst case to be a problem.
- A receiver-side delay trend (the slope of clip transit times) as an earlier signal: same trigger.
- Coordination between senders into one receiver.

## 13. Decisions made by the author, for the room owner to check

- Per-target allowances instead of two fixed groups (section 6).
- A very slow target (a ceiling under about 0.5 Mbps) still lowers the clip size for everyone, through the 250 ms rule of 7.7. Above that, a slow target's voice can be up to 250 ms late behind one clip.
- Superseded 2026-12-07 (8.3): no tries. In `track` each clean report raises the rate by 8%, or by 1.5% near the last congested rate. A link that doubled is followed within 13 s (S5).
- The held frame stays as long as the peer is present with its camera on, dimmed after 10 s.
- The receiver's lost-clip counter is deleted.

## 14. Sources

The research report of 2026-12-03 lists every source with links:

- draft-ietf-rmcat-gcc-02
- the libwebrtc `goog_cc` sources: `aimd_rate_control.cc`, `link_capacity_estimator.cc`, `probe_controller.cc` and the congestion-window pushback
- RFC 8298 (SCReAM), RFC 8698 (NADA) and RFC 7667
- the BBR drafts
- the Jitsi sources for the quality indicator
 The report is `docs/superpowers/specs/2026-12-03-webrtc-rate-control-research.md`.

Not verified from a primary source: the behavior of Meet and Zoom, and whether a starved WebRTC receiver keeps its last frame.
