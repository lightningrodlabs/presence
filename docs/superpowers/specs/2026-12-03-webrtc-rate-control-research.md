# Send-rate control in WebRTC and related stacks: mechanisms and constants

Researched 2026-12-03. libwebrtc source was read from `webrtc.googlesource.com/src` at `refs/heads/main` on that date (fetched with `?format=TEXT`). Line numbers are not cited because they move. each link points to the file. `LS` = libwebrtc source, `D` = IETF draft/RFC.

Abbreviations: `LS:` prefix links below expand to `https://webrtc.googlesource.com/src/+/refs/heads/main/`.

- [trendline_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/trendline_estimator.cc), [trendline_estimator.h](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/trendline_estimator.h)
- [aimd_rate_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/remote_bitrate_estimator/aimd_rate_control.cc)
- [link_capacity_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/link_capacity_estimator.cc)
- [delay_based_bwe.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/delay_based_bwe.cc)
- [probe_controller.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc)
- [probe_bitrate_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_bitrate_estimator.cc)
- [alr_detector.h](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/alr_detector.h)
- [send_side_bandwidth_estimation.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/send_side_bandwidth_estimation.cc)
- [loss_based_bwe_v2.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/loss_based_bwe_v2.cc)
- [goog_cc_network_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/goog_cc_network_control.cc)
- [congestion_window_pushback_controller.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/congestion_window_pushback_controller.cc), [rate_control_settings.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/rtc_base/experiments/rate_control_settings.cc)
- [bitrate_settings.h](https://webrtc.googlesource.com/src/+/refs/heads/main/api/transport/bitrate_settings.h), [bitrate_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/bitrate_estimator.cc)
- [video_stream_adapter.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/call/adaptation/video_stream_adapter.cc), [balanced_degradation_settings.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/rtc_base/experiments/balanced_degradation_settings.cc), [quality_scaler.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/utility/quality_scaler.cc), [bitrate_constraint.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/video/adaptation/bitrate_constraint.cc), [video_stream_encoder.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_stream_encoder.cc)
- [peer_connection_factory.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/pc/peer_connection_factory.cc)

---

## 1. Google Congestion Control (GCC)

Two descriptions exist and they differ: the 2016 draft [draft-ietf-rmcat-gcc-02](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02) (expired, never an RFC. describes a receiver-side Kalman filter), and today's libwebrtc `goog_cc` (send-side, trendline filter). Where they differ both are given.

### 1a. Delay-based estimator

**Input.** Packets are grouped by send time into groups of `kSendTimeGroupLength = 5 ms` ([delay_based_bwe.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/delay_based_bwe.cc)). For each pair of groups, delay variation `d = recv_delta − send_delta`. Feedback comes from transport-wide-cc RTCP (per-packet arrival times), so the detector runs on every feedback message, not once per second.

**Trendline filter (libwebrtc)**. [trendline_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/trendline_estimator.cc):
- accumulated delay `acc += d`. smoothed `s = 0.9·s + 0.1·acc` (`kDefaultTrendlineSmoothingCoeff = 0.9`).
- window of the last `kDefaultTrendlineWindowSize = 20` (arrival_time, smoothed_delay) points. least-squares slope = trend. Source comment: "The delay trend can be seen as an estimate of (send_rate − capacity)/capacity."
- `modified_trend = min(num_deltas, kMinNumDeltas=60) · trend · threshold_gain(4.0)`.

**Overuse detector, adaptive threshold (libwebrtc):**
- initial threshold `12.5` (ms-equivalent). `k_up = 0.0087`, `k_down = 0.039`. `threshold += k·(|m| − threshold)·Δt`, `Δt` capped at 100 ms. clamp to `[6, 600]`.
- threshold not adapted when `|m| > threshold + kMaxAdaptOffsetMs (15)`. "Avoid adapting the threshold to big latency spikes, caused e.g., by a sudden capacity drop."
- **Overuse** signalled when `m > threshold` for more than `kOverUsingTimeThreshold = 10` ms AND `overuse_counter > 1` AND `trend >= prev_trend` (still growing). `m < −threshold` → underuse. otherwise normal.

**Draft-02 values** (§5.3–5.4): Kalman filter with `q = 10^-3`, `e(0)=0.1`, outlier clamp `3·sqrt(var)`. detector `del_var_th(0) = 12.5 ms`, `overuse_time_th = 10 ms`, `K_u = 0.01`, `K_d = 0.00018`, no update if `|m| − del_var_th > 15`, clamp `[6, 600]`. Note libwebrtc's `k_up/k_down` differ from the draft's (0.0087/0.039 vs 0.01/0.00018) because they are applied to the scaled trend, not the Kalman offset.

### 1b. AIMD rate controller. [aimd_rate_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/remote_bitrate_estimator/aimd_rate_control.cc)

States `Hold / Increase / Decrease`. Normal → Increase (from Hold). Overuse → Decrease. Underuse → Hold ("queues draining, don't increase yet").

**Decrease.** `new = β · measured_throughput − 5 kbps`, `β = kDefaultBackoffFactor = 0.85` (draft §5.5: β in [0.8, 0.95], 0.85 RECOMMENDED. `A_hat = β·R_hat` where `R_hat` is the *incoming (received) rate*, not the previous target). Never increases on overuse. After a decrease the controller goes to **Hold** "until the pipes are cleared". it re-enters Increase only after the detector reports Normal (that is, after an Underuse/drain phase ends).

**Increase cap.** `increase_limit = 1.5 · acked_throughput + 10 kbps`. the estimate cannot run away from what is actually delivered (draft: `A_hat < 1.5·R_hat`).

**Multiplicative vs additive increase. the "link capacity" memory.**
- `LinkCapacityEstimator` ([link_capacity_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/link_capacity_estimator.cc)): on every overuse decrease, `Update(acked_rate, α = 0.05)` (EWMA, that is, draft's "smoothing factor 0.95"). on a probe result, `Update(probe_rate, α = 0.5)`. Normalised variance `dev = (1−α)·dev + α·err²/est`, clamped `[0.4, 2.5]` (source comment: ≈14–35 kbit/s at 500 kbit/s). `UpperBound = est + 3·σ`, `LowerBound = est − 3·σ`, `σ = sqrt(dev·est)`.
- In Increase: if `acked_throughput > UpperBound` → `Reset()` the capacity memory (link got better). If memory exists → **additive** increase. if not → **multiplicative** increase.
- In Decrease: if `acked_throughput < LowerBound` → `Reset()` first (link got much worse. memory is stale), then record the new sample.
- **Multiplicative**: `α = 1.08^min(Δt_s, 1)`, increase `max(rate·(α−1), 1 kbps)` → ≤ 8 %/s.
- **Additive** (`GetNearMaxIncreaseRateBpsPerSecond`): frame size at 30 fps, packets of ≤1200 B, `response_time = 2·(RTT + 100 ms)`, increase = avg_packet_size / response_time per second, minimum `4000 bps/s`. Draft: "at most half a packet per response_time interval", `response_time = 100 ms + RTT`. At 1–2 Mbps this is ~10–20 kbit/s per second. that is, near the remembered ceiling GCC creeps.

There is **no decay timer** on the capacity memory. it is invalidated only by the two 3σ resets above (and `Reset()` on network route change).

### 1c. Loss-based controller. [send_side_bandwidth_estimation.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/send_side_bandwidth_estimation.cc)

Classic (v1): loss < `kDefaultLowLossThreshold = 2 %` → `new = 1.08 · min(rate over last kBweIncreaseInterval=1000 ms) + 1 kbps`. 2–10 % → hold. > `kDefaultHighLossThreshold = 10 %` → `rate · (1 − 0.5·loss)`, at most once per `kBweDecreaseInterval (300 ms) + RTT`. Draft §6 is the same except its increase factor is **1.05**, not 1.08. Final target = min(delay-based, loss-based).

LossBasedBweV2 ([loss_based_bwe_v2.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/loss_based_bwe_v2.cc)) is a maximum-likelihood fit over a window of `ObservationWindowSize = 15` observations of ≥ `250 ms` each, candidate factors `{1.02, 1.0, 0.95}`, `MaxIncreaseFactor 1.3`, `HoldDurationFactor 2.0`. **Unverified:** whether it is on by default in shipping Chrome. the source comment says the config is returned only when a field trial explicitly enables it, and Chrome's Finch state is not public.

---

## 2. Probing. [probe_controller.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc)

A probe "cluster" is a short paced burst (padding or RTX) at a target rate. the receiver's arrival times give a delivered rate.

**Call start.** Default start bitrate `kDefaultStartBitrateBps = 300000` ([bitrate_settings.h](https://webrtc.googlesource.com/src/+/refs/heads/main/api/transport/bitrate_settings.h)). Initial exponential probes at `p1 = 3.0×` and `p2 = 6.0×` start (900 kbps, 1.8 Mbps), each `initial_probe_duration = 100 ms` (otherwise `min_probe_duration = 15 ms`, `min_probe_packets_sent = 5`). If the measured result exceeds `further_probe_threshold = 0.7 ×` the probed rate, probe again at `step_size = 2×` the result. Wait for a result at most `kMaxWaitingTimeForProbingResult = 1 s`. Default probe ceiling `kDefaultMaxProbingBitrate = 5000 kbps` when the app sets no max. Optional "repeated initial probing" for the first `5 s`. So a link up to ~5 Mbps is located in roughly 1–3 probe rounds (~0.1 s of probing each, ≤1 s wait each), not by the 8 %/s ramp. The 300 kbps → 1.8 Mbps step happens in the first feedback round.

**Probe acceptance**. [probe_bitrate_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_bitrate_estimator.cc): valid only if ≥ `80 %` of probe packets and bytes arrive (`kMinReceivedProbesRatio`, `kMinReceivedBytesRatio`), send/receive interval ≤ `1 s`, receive/send ratio ≤ `2.0`. Result = `min(send_rate, receive_rate)`. if `receive_rate < 0.9 · send_rate` (`kMinRatioForUnsaturatedLink`) the link is saturated and the result is `0.95 · receive_rate` (`kTargetUtilizationFraction`). An accepted probe **sets** the delay-based estimate directly (`rate_control_.SetEstimate`, [delay_based_bwe.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/delay_based_bwe.cc)) and feeds the link-capacity memory at `α = 0.5`. If the probe result is far below current throughput, it is floored at `min(delay_estimate, 0.85 · acked_rate)` (`kProbeDropThroughputFraction`, [goog_cc_network_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/goog_cc_network_control.cc)).

**ALR probing.** When application-limited, periodic probes every `alr_interval = 5 s` at `alr_scale = 2×` the estimate. Enabled only when the stream requests it (`requests_alr_probing`; for screenshare via the `AlrExperimentSettings` screenshare default `"1.0,2875,80,40,-60,3"`, [alr_experiment.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/rtc_base/experiments/alr_experiment.cc)). not by default for camera video.

**Probe after a large drop (fast recovery).** If the estimate drops below `kBitrateDropThreshold = 0.66 ×` its previous value, and the detector later reports recovery (underuse → normal, `recovered_from_overuse`) within `kBitrateDropTimeout = 5 s`, while in ALR or ≤ `kAlrEndedTimeout = 3 s` after it, send one probe at `kProbeFractionAfterDrop = 0.85 ×` the pre-drop rate, at most every `kMinTimeBetweenAlrProbes = 5 s`. Source comment: "If the probe session fails, the assumption is that this drop was a real one."

---

## 3. Avoiding repeated overshoot (sawtooth) and ALR

GCC has no explicit hold-off timer between increases. Overshoot is limited by four mechanisms, all in [aimd_rate_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/remote_bitrate_estimator/aimd_rate_control.cc) unless stated:

1. **Decrease to the measured delivered rate, not one step down:** `0.85 × acked throughput`. The new rate starts below capacity by construction.
2. **Hold after decrease** until the detector stops reporting overuse/underuse. the queue drains before anything increases.
3. **Capacity memory (§1b)**: after the first congestion event the controller is in additive mode around `est ± 3σ` and approaches the old ceiling at roughly half a packet per `RTT+100 ms`. tens of kbit/s per second. Only exceeding `est + 3σ` without overuse (reset → multiplicative 8 %/s) lets it search higher.
4. **`increase_limit = 1.5 · acked + 10 kbps`**, and optionally `WebRTC-DontIncreaseDelayBasedBweInAlr` which freezes the estimate while app-limited.

**SCReAM** has the explicit "near last max" slowdown ([RFC 8298 §4.1.3](https://www.rfc-editor.org/rfc/rfc8298.html)): `scale_t = (target − target_bitrate_last_max)/target_bitrate_last_max; scale_t = max(0.2, min(1.0, (scale_t·4)²))`. ramp increments are multiplied by `scale_t`, so within ±~11 % of the last congestion point the ramp runs at 20 % speed. `target_bitrate_last_max` is updated when congestion is detected.

**ALR detection** ([alr_detector.h](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/alr_detector.h)): a budget refilled at `bandwidth_usage_ratio = 0.65 ×` the estimate. ALR starts when the unused budget exceeds `80 %`, stops when it falls below `50 %` (hysteresis). In ALR: periodic probing (if enabled), loss-based v2 ignores the acked rate (`NotUseAckedRateInAlr`), and the drop-recovery probe is allowed. The `1.5 × acked` cap is the always-on part: an app-limited sender cannot inflate its estimate beyond 1.5× what it actually delivers.

**BBR's analogue** ([draft-cardwell-iccrg-bbr-congestion-control-00](https://datatracker.ietf.org/doc/html/draft-cardwell-iccrg-bbr-congestion-control-00)): application-limited delivery-rate samples are discarded unless they exceed the current max.

---

## 4. Reaction to sudden capacity drops

- **Detection latency:** overuse needs the trend over ~20 packet groups (5 ms groups) above threshold for > 10 ms with ≥2 consecutive over-threshold samples ([trendline_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/trendline_estimator.cc)). the threshold does not adapt upward on spikes > threshold + 15. In practice detection is bounded by the feedback interval plus one window of packets. **Unverified:** the transport-cc feedback interval in current Chrome (I did not locate the constant in this pass). For receiver-side REMB, `GetFeedbackInterval` is clamp(80 B / (5 % of rate), 200 ms, 1000 ms) ([aimd_rate_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/remote_bitrate_estimator/aimd_rate_control.cc)).
- **Size of the cut:** one step to `0.85 × measured throughput − 5 kbps`. A capacity drop from 2 Mbps to 600 kbps gives ~505 kbps in one decision, because throughput is what the receiver measured.
- **Rate of repeated cuts** (`TimeToReduceFurther`): another decrease is allowed after `clamp(RTT, 10 ms, 200 ms)` since the last change, **or immediately** if the measured throughput is below `0.5 ×` the current estimate. Before any throughput measurement exists: halve every 200 ms ([delay_based_bwe.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/delay_based_bwe.cc)).
- **Throughput estimator time constants** ([bitrate_estimator.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/bitrate_estimator.cc)): `kInitialRateWindowMs = 500`, then `kRateWindowMs = 150` (bounded 150–1000).
- **Capacity memory:** a throughput below `est − 3σ` resets it, so a real step-down is not held back by the old ceiling.
- **Congestion window pushback (on by default)**. [rate_control_settings.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/rtc_base/experiments/rate_control_settings.cc) default trial string `"QueueSize:350,MinBitrate:30000,DropFrame:true"`. GoogCC computes a data window `= target_rate × (min of recent max-feedback-RTTs + 350 ms)`, min `2 × 1500 B`, averaged with the previous window ([goog_cc_network_control.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/goog_cc_network_control.cc) `UpdateCongestionWindowSize`). [congestion_window_pushback_controller.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/congestion_window_pushback_controller.cc): fill = outstanding bytes / window. fill > 1.5 → encode ratio ×0.9. > 1 → ×0.95. < 0.1 → reset to 1.0. else ×1.05 (cap 1.0). floor 30 kbps. With `DropFrame`, [video_stream_encoder.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_stream_encoder.cc) converts the reduction into dropping frames ("At maximum the congestion window can drop 1/2 frames"). This is the mechanism that bounds queue growth when feedback itself stalls. the delay detector cannot act without feedback, the window can.
- **SCReAM** ([RFC 8298](https://www.rfc-editor.org/rfc/rfc8298.html)): cwnd-limited sending (`bytes_in_flight` vs cwnd). RTP-queue delay > `RTP_QDELAY_TH = 0.02 s` → target ×`0.95`. loss → cwnd ×`BETA_LOSS 0.8`, target ×`BETA_R 0.9`, further losses ignored for one smoothed RTT (once-per-RTT backoff). MAY discard queued RTP packets when throughput becomes very low.

---

## 5. One encode, many receivers

- **libwebrtc mesh is per-receiver by construction.** `PeerConnectionFactory::CreatePeerConnection` creates a new `Call` for each PeerConnection (`CreateCall_s`, [peer_connection_factory.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/pc/peer_connection_factory.cc)). the `Call` owns the transport controller (GoogCC) and the send streams, so each peer gets its own BWE and its own encoder instance. A browser mesh of 3 peers encodes 3 times, each at that peer's rate. (Inference from the object ownership. I did not find a doc that states it in one sentence.)
- **RFC 7667** ([§3.4](https://www.rfc-editor.org/rfc/rfc7667.html)): in a mesh with one joint RTP session, congestion control must "use the most restricting path's properties". with independent sessions, the encoder bitrate "can also be tuned differently" per path. That is the lowest-common-denominator vs per-receiver choice, stated by the IETF. §3.7: an SFU receives simulcast or scalable streams and selects per receiving endpoint "based on ... available bitrate and desired layout", without re-encoding.
- **Jitsi Videobridge** (SFU, per-receiver allocation): [BandwidthAllocator.kt](https://github.com/jitsi/jitsi-videobridge/blob/master/jvb/src/main/kotlin/org/jitsi/videobridge/cc/allocation/BandwidthAllocator.kt) runs per receiver over that receiver's BWE, prioritises selected/on-stage sources, and `SingleSourceAllocation.improve()` steps one layer at a time ([SingleSourceAllocation.kt](https://github.com/jitsi/jitsi-videobridge/blob/master/jvb/src/main/kotlin/org/jitsi/videobridge/cc/allocation/SingleSourceAllocation.kt)). Config ([reference.conf](https://github.com/jitsi/jitsi-videobridge/blob/master/jvb/src/main/resources/reference.conf)): `bwe-change-threshold = 0.15` (re-allocation suppressed when BWE changed < 15 %. "to limit the resolution changes ... as often resolution changes can negatively impact user experience, at the risk of clogging the receiver pipe"), `max-time-between-calculations = 5 seconds`, `onstage-preferred-height-px = 360`, `onstage-preferred-framerate = 30`, `default-max-height-px = 180`, `allow-oversend-onstage = true`, `max-oversend-bitrate = 500 kbps` (screenshare only), `jvb-last-n = -1`. For screenshare it prefers resolution over framerate (`selectLayersForScreensharing`).
- **Temporal decimation is the cheapest "layer".** In simulcast/SVC the per-receiver choice includes temporal layers (frame-rate subsets). an SFU forwards for example every other frame to a weak receiver. With independently decodable JPEG clips the equivalent is free: send clip N to all targets, every k-th clip to a slow target.

---

## 6. BBR in brief

- **v1** ([draft-cardwell-iccrg-bbr-congestion-control-00](https://datatracker.ietf.org/doc/html/draft-cardwell-iccrg-bbr-congestion-control-00)): bottleneck bandwidth = windowed **max** of delivery-rate samples over `BtlBwFilterLen = 10` round trips. RTprop = windowed **min** RTT over `10 s`. ProbeRTT ≥ `200 ms`. Startup gain `2/ln 2 ≈ 2.89`. pipe "full" after 3 rounds with < 25 % growth. ProbeBW: eight-phase pacing-gain cycle `5/4, 3/4, 1, 1, 1, 1, 1, 1`, each ~one RTprop. App-limited samples are discarded unless they raise the max.
- **v3** ([draft-ietf-ccwg-bbr-07](https://datatracker.ietf.org/doc/html/draft-ietf-ccwg-bbr), Nov 2026): Startup pacing gain `2.77` (4 ln 2). Drain `0.5`. ProbeBW phases DOWN `0.90`, CRUISE `1.0`, REFILL `1.0`, UP `1.25` (cwnd gain 2.25). `MaxBwFilterLen = 2` ProbeBW cycles. full pipe = 3 non-app-limited rounds without reaching `1.25 × full_bw`. time between bandwidth probes `bw_probe_wait = 2 s + rand(0..1 s)`, also bounded by 62–63 rounds (Reno coexistence). `LossThresh = 2 %` per round. `Beta = 0.7`. `Headroom = 0.15` below `inflight_longterm`. ProbeBW_UP exits on full-pipe, on loss > 2 %, or on reaching `inflight_longterm`.
- **Fit to a 1 s feedback app.** The structure transfers: cruise at the max-filtered *delivered* rate (the receiver's reported rate), probe +25 % for one control interval, then drain at 0.9 for one interval so the probe's queue clears, wait 2–3 s randomised between probes, remember an "inflight_longterm"-style ceiling and stay 15 % under it after a probe fails. What does not transfer: BBR's control interval is one RTT (tens of ms) and its probe costs one RTT of extra queue. with 1 s reports a +25 % probe adds ~250 ms of queue on a saturated link before anyone knows, which on a shared ordered stream lands on voice. Loss-based exits do not apply (reliable stream: no loss, only delay).

---

## 7. SCReAM (RFC 8298) and NADA (RFC 8698)

Both Experimental RFCs.

**SCReAM** ([RFC 8298](https://www.rfc-editor.org/rfc/rfc8298.html)) is the closest match to an ack-clocked, window-limited sender:
- Self-clocking: `send_wnd = cwnd − bytes_in_flight` (+MSS when qdelay ≤ target). `bytes_in_flight` counts from the newest sent back to the highest acknowledged sequence. Media is not sent while the window is full. it waits in an RTP queue.
- Queue delay targets `QDELAY_TARGET_LO = 0.1 s`, `QDELAY_TARGET_HI = 0.4 s` (§4.1.1.1).
- Encoder coupling through the sender queue: RTP-queue delay > `0.02 s` → target ×`0.95`. `TX_QUEUE_SIZE_FACTOR = 1.0` subtracts queue size from the rate change. `RAMP_UP_SPEED = 200 kbps/s`, also `≤ target/2` per second. ramp scaled by the near-last-max factor (§3 above). MAY discard/skip frames when the queue grows fast.
- Feedback: 100–400 ms at low rates, ~20 ms at high rates. `min(50, max(2.5, rate/10000))` feedback packets/s (§4.2.2). 1 s feedback is outside its design range.

**NADA** ([RFC 8698](https://www.rfc-editor.org/rfc/rfc8698.html)):
- Composite signal `x = d_queue(warped) + DLOSS·(p_loss/PLRREF)² + DMARK·(p_mark/PMRREF)²`, `QTH = 50 ms`, `DLOSS = 10 ms`, `PLRREF = 0.01`.
- Accelerated ramp-up when no loss and queue < `QEPS = 10 ms`: `r_ref = max(r_ref, (1+γ)·r_recv)`, `γ = min(0.5, QBOUND(50 ms)/(rtt + DELTA(100 ms) + DFILT(120 ms)))`. ramp-up is a multiple of the **receive** rate, and its gain shrinks with the feedback interval.
- Gradual mode: `r_ref −= KAPPA·(δ/TAU)·(x_offset/TAU)·r_ref + KAPPA·ETA·(x_diff/TAU)·r_ref`, `KAPPA 0.5`, `ETA 2.0`, `TAU 500 ms`, `XREF 10 ms`. a PD controller on queuing delay: the *derivative* term reacts to rising delay before the level is high.
- Sender rate-shaping buffer: encoder rate `r_vin = r_ref − min(0.05·r_ref, 0.1·8·buffer_len·FPS)`. that is, a local send backlog lowers the encoder target directly.
- Feedback `DELTA = 100 ms`. intervals below 250 ms are stated not to break the loop. nothing said about 1 s.

---

## 8. UX under constrained bandwidth

**libwebrtc degradation**. [video_stream_adapter.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/call/adaptation/video_stream_adapter.cc), [balanced_degradation_settings.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/rtc_base/experiments/balanced_degradation_settings.cc), [quality_scaler.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/utility/quality_scaler.cc), [bitrate_constraint.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/video/adaptation/bitrate_constraint.cc):
- Preferences `maintain-framerate` (cut resolution), `maintain-resolution` (cut fps), `balanced`. W3C [mst-content-hint](https://w3c.github.io/mst-content-hint/): `motion` → maintain-framerate, `detail`/`text` → maintain-resolution. libwebrtc maps `balanced` to maintain-resolution for screenshare ([video_stream_encoder.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_stream_encoder.cc)).
- Steps: resolution down to `3/5` of pixels per step. fps down `×2/3`, up `×3/2`. fps floor `kMinFrameRateFps = 2`.
- Balanced default table (pixels → max fps): ≤320×240 → 7 fps. ≤480×360 → 10 fps. ≤640×480 → 15 fps.
- QP-driven quality scaler: sample `kMeasureMs = 2000` until the first downscale (fast ramp-up), then `×2.5` (5 s). needs `2·30` frames. frame-drop threshold 60 %.
- Upscale hysteresis: resolution may go up only if the encoder target bitrate ≥ the encoder's `min_start_bitrate_bps` for the next resolution.
- Encoder frame dropping under congestion-window pushback (§4). The decoder side keeps showing the last frame (freeze), it does not blank. **unverified as a single source statement**. it follows from frames simply not arriving.

**Jitsi (open source):**
- Connection quality ([ConnectionQuality.ts](https://github.com/jitsi/lib-jitsi-meet/blob/master/modules/connectivity/ConnectionQuality.ts)): with video sending, quality = `100 × upload_bitrate / target`, where target follows GCC's ideal ramp `800 kbps × 1.08^t` (capped `2500` kbps), evaluated only after `pcStatsInterval` (10 s). Loss-only mode: ≤2 % = 5 bars, ≤4 % = 70, ≤6 % = 50, ≤8 % = 30, ≤12 % = 10, else 0. loss ≥ 10 % caps quality at 30. **Asymmetric hysteresis:** the score may *drop* immediately but *rise* by at most `2` points per second.
- Track streaming status ([TrackStreamingStatus.ts](https://github.com/jitsi/lib-jitsi-meet/blob/master/modules/connectivity/TrackStreamingStatus.ts)): states `active`, `inactive` (bridge stopped forwarding on purpose. last-N or bandwidth. "not enough bandwidth"), `interrupted` (data stopped unexpectedly), `restoring`. Timeouts: no data for `rtcMuteTimeout = 10000 ms` (bridge. doc comment says 2000 as option default. the code constant is 10000) or `p2pRtcMuteTimeout = 2500 ms` (P2P) → interrupted. `outOfForwardedSourcesTimeout = 500 ms`. `restoringTimeout = 10000 ms`. The UI distinguishes "video paused to save bandwidth" (inactive) from "connection problem" (interrupted). the distinction that keeps users from thinking the call dropped.
- Last-N: the bridge forwards video only for the N most relevant sources. `jvb-last-n = -1` (unlimited) by default, plus load-based last-N reduction (`reference.conf`).

**Google Meet, Zoom:** closed source. I found no primary source for their degradation policy, freeze-vs-blank behaviour, or the "your connection is unstable" indicator thresholds. Not verified.

---

## Implications for an app-level sender on an ordered reliable stream with 1 s feedback

Context: JPEG clips over one ordered QUIC stream shared with voice. no loss, only delay. feedback = once-per-second receiver report (delay rise vs baseline, received bytes/rate, highest seq). one encode to 2–4 targets. current policy steps one level, probes every 6–8 s, remembers no ceiling, sawtooths every 60–100 s on a 1.5–2 Mbps receiver.

**Transfers directly**

1. **Decrease to a fraction of the receiver-measured rate, not one step down** (GCC `0.85 × acked`, §1b). The report already carries received rate. on congestion set the target bytes/s to `0.85 × received rate` and map that to (fps, size) in one move. One-step cuts are why a 3× capacity drop takes several windows.
2. **A ceiling memory with 3σ invalidation** (`LinkCapacityEstimator`, §1b). Record received rate at each congestion event into an EWMA (GCC α 0.05. with events minutes apart a larger α such as 0.2–0.5 is more appropriate. GCC uses 0.5 for probe results). Near it (`< est + 3σ`) increase slowly. above it, reset and search fast. a received rate below `est − 3σ` also resets. No decay timer is needed in GCC because the two resets cover both directions. This is the missing piece behind the sawtooth.
3. **Slow approach to the last max** (SCReAM `scale_t`, §3): scale the up-probe rate by `max(0.2, min(1, (4·(r − last_max)/last_max)²))`, that is, near the ceiling probe 5× less often or in smaller steps.
4. **Hold after a decrease until the queue has drained** (GCC Hold state, §1b. BBR ProbeBW_DOWN 0.9). With a reliable stream, "drained" is observable: the receiver's delay is back at baseline AND highest-seq-received has caught up with highest sent.
5. **Window on unacknowledged bytes sized from rate × (RTT + queue budget)** (congestion-window pushback, §4. SCReAM cwnd, §7). GCC uses `target × (RTT + 350 ms)` and drops frames when over it. This is the only mechanism here that works while feedback is late, which on an ordered stream is exactly when it matters. A budget below 350 ms is justified because the queue here also delays voice.
6. **Increase cap tied to delivered rate** (`1.5 × acked + 10 kbps`, §1b): never step up past 1.5× what the receiver reported receiving. and do not count windows where the sender was app-limited (camera/clip-limited, or held by the window) as evidence for an increase (ALR, §3).
7. **Probe acceptance by receive/send ratio** (§2): a probe window where received < 0.9 × sent says the link is saturated and capacity ≈ 0.95 × received. a measured ceiling, not just a pass/fail.
8. **Fast start by a measured jump, not by steps** (initial probes 3×/6×, then 2× while result > 0.7 × probe, §2). With 1 s feedback each probe costs a second, so 2–3 doublings from the 6 fps/192 px start find a 1.5–2 Mbps ceiling in ~3 s. keep the probe size bounded by the voice delay budget.
9. **Per-target decimation instead of lowest common denominator** (RFC 7667 §3.4, SFU temporal-layer selection, §5): encode once at the rate the best target supports (bounded by sender upload), and send every k-th clip to slower targets. JPEG clips are independent, so this costs nothing in decode. libwebrtc mesh is per-receiver anyway.
10. **UX hysteresis**: drop quality indicators immediately, raise slowly (Jitsi: ≤2 points/s). ignore estimate changes < 15 % for layout/quality changes (JVB). show "video paused for bandwidth" distinctly from "connection interrupted" with the interrupted state only after seconds of no data (Jitsi 2.5 s P2P / 10 s bridge). upscale only when the rate clearly exceeds what the next size needs (libwebrtc `BitrateConstraint`). Prefer fps cuts to size cuts when recognisability matters (`maintain-resolution`), with an fps floor (libwebrtc 2 fps).

**Does not transfer, or only partially**

- **The trendline/overuse detector itself** (§1a): it needs per-packet arrival times and feedback every tens of ms. 10 ms overuse time is meaningless at 1 s granularity. The receiver could run a trendline over per-clip arrival times and report its slope (a 20-sample slope over clips is feasible at 6–15 fps), which would give a delay *trend* earlier than a 400 ms level threshold. NADA's derivative term (§7) is the same idea.
- **Loss-based control** (§1c) and BBR's loss exits: there is no loss on a reliable stream. loss shows up as delay and head-of-line blocking.
- **Once-per-RTT reduction limit** (`clamp(RTT,10,200) ms`, §4): with 1 s reports the natural limit is once per report. GCC's override (cut again immediately if throughput < 0.5 × estimate) does transfer.
- **Padding probes**: probes here are real clips on the same ordered stream. every probe's excess queues ahead of voice. Probe cost on a saturated link ≈ probe excess × 1 s of feedback delay, so BBR's +25 % (≈ 250 ms of queue) is near the limit. smaller probes near the remembered ceiling (point 3) and the in-flight window (point 5) bound the damage.
- **Send-await timing as a signal**: none of these stacks uses socket write time. they use receiver timestamps. Consistent with the observation that send awaits are 2–3 ms until a transport window fills.

**Not verified from a primary source:** current Chrome transport-cc feedback interval. whether LossBasedBweV2 is enabled in shipping Chrome. Google Meet / Zoom degradation and indicator logic. the BBRv1 ACM Queue paper (HTTP 403. draft-00 used instead). that Chrome keeps the last frame rather than blanking on starvation (inferred, not stated in a source read here).
