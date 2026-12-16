# iroh-live as a third media carrier: design

Date: 2026-12-10. Line: `main-0.7`. Size: a project of several stages, each with its own plan and branch.

Sources: the iroh-live documentation at `https://iroh.live/docs/` as read on 2026-12-10, and the Presence code on `main-0.7` at `3d50e8e`. Section 12 lists every claim about iroh-live and says which ones Stage 0 checked.

Stage 0 ran on 2026-12-14 on one Linux machine, with iroh-live at `87e698e`. Its record is `spikes/iroh-live/RESULTS.md`. The gate failed. See Section 8.

## 1. Intent

Presence carries audio and video in two ways today. If its negotiation succeeds, WebRTC carries full media. The signals carrier (Opus voice and JPEG clips over Holochain direct signals) carries the rest.

The owner wants a third carrier, iroh-live. iroh-live is a Rust library that sends live media over QUIC between iroh endpoints. The owner gave these reasons:

1. WebRTC hole punching fails in many situations where iroh and its relays connect.
2. A Holochain app already depends on iroh and its relay servers. A carrier on iroh needs no STUN or TURN servers and no configuration for them.
3. The owner expects iroh-live to give a much better picture and sound than the signals carrier.
4. If measurements show that it works better than WebRTC, a call can hold more peers before it needs another solution for fan-out.

Reasons 3 and 4 are assumptions. This design treats them as questions that Stage 6b answers with measurements.

## 2. Goals

- G1. Two Presence seats exchange camera video and microphone audio over iroh-live, in Moss and in the stand-alone app, on Linux, macOS and Windows.
- G2. One Rust wrapper crate serves both hosts. Presence sees one host seam.
- G3. Encoding and decoding use hardware codecs where the platform has them.
- G4. The page stays the one owner of capture. `MicSource`, mute, the system-audio mix, transcription and the capture reconciler do not change.
- G5. A measurement method and a report compare the three carriers on the same links. Every public claim cites the report.
- G6. The design does not block a later dynamic SFU. An SFU (selective forwarding unit) is a node that receives a stream once and forwards it to many viewers. Section 9 lists what this round does for it.

## 3. Non-goals

- N1. Screen share over iroh-live. It stays on WebRTC. Trigger to revisit: Stage 6b shows iroh-live video is at least as good as WebRTC video.
- N2. The SFU itself, and any forwarding of one peer's media by another peer.
- N3. Browser seats through a media relay. No Presence host is a plain browser today.
- N4. Removal of WebRTC or of the signals carrier. That decision follows the Stage 6b report.
- N5. Interop with builds that do not have the carrier. Such a peer is reached by WebRTC or signals as before.
- N6. iOS. The iroh-live documentation says nobody built it there.

## 4. Anti-goals

- A second owner of the microphone or the camera.
- A carrier that works on only some hosts. If Stage 0 shows that the Linux stand-alone app cannot use it, the round stops and the owner decides.
- A claim of benefit without a measurement behind it.
- A fourth parallel liveness model. The carrier reuses the present predicate and the existing clocks.

## 5. Constraints

- C1. iroh-live is a preview. Its API and wire protocol can change. It is not on crates.io, so the wrapper pins a git revision. The owner accepted this for Presence.
- C2. A web page cannot be an iroh endpoint. The carrier runs in host code.
- C3. The wrapper needs its own iroh endpoint. In Moss the conductor is a separate process, and its endpoint is not reachable. In the stand-alone app the conductor is in process, but kitsune2 does not expose its endpoint. What the carrier shares with Holochain is the relay servers and their addresses.
- C4. The stand-alone app links the Moss Holochain fork. The wrapper's iroh version and the fork's iroh version must build into one binary.
- C5. Repository rules: replace or declare, no threshold without a named predicate, decisions in pure functions, one authority per concept, adversarial review per stage.

## 6. Approaches

Three approaches were put to the owner on 2026-12-10.

- A, local relay. The wrapper runs iroh-live's media relay on loopback, and the page uses the `@moq/publish` and `@moq/watch` elements over WebTransport. Least code. Rejected for two reasons. It depends on WebTransport, which the documentation says Safari lacks, so the Linux stand-alone app (WebKitGTK) is unlikely to work. The documented certificate pinning also needs an `http:` page.
- B, native engine. The page captures and pushes raw audio and video across the seam. The wrapper encodes, sends, receives and decodes. The page draws and plays what comes back. Works on every host and uses hardware codecs. Cost: raw frames cross a process boundary.
- C, transport only. The wrapper carries frames that the page encodes with WebCodecs. Rejected: no hardware codec guarantee, and WebCodecs is weak on WebKitGTK.

The owner chose B: hardware codecs are the source of the benefit, and a carrier that does not work on all platforms has no use. Stage 0 measured the software codec on one desktop CPU at 20% of one core for a 1280x720 encode, at 27 to 28 fps delivered (`spikes/iroh-live/RESULTS.md`, Summary). The choice of B does not rest on hardware codecs alone on such a machine.

## 7. Design

### 7.1 Parts

```
Presence page (ui/)                Host process                         Network
-------------------                ------------                         -------
MicSource, CameraSource  --raw-->  host binding  -->  weave-live crate  --iroh/QUIC-->  peer
canvas, AudioContext    <--raw--   (Tauri plugin        (iroh-live node,
LiveLinks, decideCarrier            or Moss addon)       codecs, ladder)
        |
   PresenceHost.liveMedia  (the one seam)
```

1. `weave-live`, a Rust crate (name is the builder's call). It owns one iroh endpoint and one iroh-live node per session, which is one room visit. The endpoint key is new for each session and is not stored (the design's call). So an endpoint id does not link a user across rooms, groups or Tools, and two sessions in one host process share nothing. The crate has no knowledge of Presence, Tauri or Electron.
2. Two bindings over the crate: a Tauri plugin for `apps/standalone`, and a Moss binding. Stage 0 picks the form of the Moss binding: a native Node addon or a sidecar process. The design's call is an addon, following `@lightningrodlabs/flexaudio`. Stage 0 recommends a sidecar process instead, used by both hosts, because the crate does not build into the stand-alone app's binary as published. If the owner accepts it, the diagram above, goal G2 and Stages 2 and 4 change (`spikes/iroh-live/RESULTS.md`, S5 Moss binding). The owner decides.
3. The seam: `LiveMediaApi` in `@theweave/api`. If the binding did not load, Moss does not attach it. `PresenceHost.liveMedia?` (`ui/src/host/host.ts`) carries it, and the stand-alone host implements the same interface over the Tauri plugin.
4. The Presence carrier: an owner object `LiveLinks` (`ui/src/live-links.ts`), built on the pattern of `MediaLinks`, plus pure policies.

### 7.2 The seam

The seam speaks about broadcasts and origins, not about connections. That choice is for Section 9.

```ts
interface LiveOrigin { endpointId: string; relayUrl?: string; directAddrs: string[] }
interface LiveMediaApi {
  /** One session per room visit. */
  open(opts: { roomKey: string; video: { width: number; height: number; fps: number } }): Promise<LiveSession>;
}
interface LiveSession {
  /** This node's iroh endpoint id. Presence announces it to peers. */
  readonly endpointId: string;
  /** Names the linked iroh-live revision. */
  readonly protocol: string;
  /** This seat as others address it. A snapshot. */
  origin(): Promise<LiveOrigin>;
  /** Who can read our broadcast. Replaces the previous list. Nobody at first. */
  setAudience(endpointIds: string[]): Promise<void>;
  setPublishing(kinds: { audio: boolean; video: boolean }): Promise<void>;
  /** 960 samples of 48 kHz mono. Never throws. */
  pushAudio(samples: Float32Array): void;
  /** One I420 frame of the size given at `open`. Never throws. */
  pushVideo(frame: RawVideoFrame): void;
  /** Read one origin's broadcast. `via` is absent in this round. */
  subscribe(origin: LiveOrigin, opts: { maxHeight: number }): LiveSubscription;
  stats(): Promise<LivePublishStats>;
  close(): Promise<void>;
  /** Called once if the session ends for a reason other than `close()`. */
  onLost(cb: (reason: string) => void): void;
}
interface LiveSubscription {
  on(event: 'state' | 'video' | 'audio', cb): void;
  setMaxHeight(h: number): void;   // the tile's size picks the rendition
  stats(): Promise<LiveSubscriptionStats>;
  close(): void;
}
```

This block is the interface as Stage 2 built it (`ui/src/host/live-media.ts`). It differs from the first design in these ways:

- `open` takes the video size and rate, because the session publishes one size.
- `origin()` is new, and `subscribe` takes that origin, not an id alone. A reader needs the origin's relay URL and addresses, because the n0 address lookup is off.
- `pushAudio` takes no capture time. The broadcast re-anchors timestamps, so the time does not arrive.
- A subscription has no `stats` event. Its `stats()` is a call.
- `onLost` is new. The session ends if the socket to the host ends.
- A request that the host refuses rejects with a `LiveError` that carries the host's code.
- The interface lives in the Presence repository until the Moss binding (Stage 4) moves it to `@theweave/api`.

Rules for the seam:

- The page pushes audio from `MicSource`'s output track, through the same `AudioWorklet` capture that the signals voice carrier uses. So mute, the system-audio mix and device changes need no new code path.
- The page pushes video from the camera track. The sampler is the builder's call after Stage 0 (`MediaStreamTrackProcessor` where it exists, the signals-media sampler elsewhere).
- The wrapper returns decoded video frames at or under `maxHeight`, and decoded PCM. The page draws frames on a canvas and plays PCM through the shared `AudioContext`. Playing through the page keeps the audio output selection (`applyAudioSink`), the level meters, and the browser's echo cancellation reference.
- The wrapper encodes only while a subscriber exists (iroh-live does this itself).
- Target picture (the design's call): the top rendition is 1280x720 at 30 fps, with lower renditions at 360 and 180 lines. This matches what WebRTC sends from a typical camera, so the Stage 6b comparison is fair.
- Declared host optimization, not in this round: on a Chromium host the wrapper can hand encoded frames to a WebCodecs decoder in the page. Trigger: Stage 0 or Stage 6b shows that returning decoded frames for many peers costs too much. Stage 0 did not fire it at small tiles: moving and painting 8 streams at 320x180 cost 38% of one core in Electron and 56% in Tauri, with no decoder in the process. At 640x360 the same cost 97 to 100% of one core, so a call with large tiles for 8 peers fires it (`spikes/iroh-live/RESULTS.md`, S2 Frame transport).
- Frame format and path, from Stage 0 (`spikes/iroh-live/RESULTS.md`, S2 Frame transport). The format is I420 in both directions: it is 2.7 times smaller than RGBA and the encoder takes it with no conversion. In Tauri the path is a localhost WebSocket. It has more headroom than the Tauri `Channel` (56% of one core against 84% at 8 streams of 320x180), and the `Channel` fails the S2 bar at 640x360. In Electron a `MessagePort` passes. A `MessagePort` path from a sidecar process to a Tool frame was not measured.

### 7.3 Addressing and admission

- Each seat announces its endpoint in its conversation payload: additive field `liveEndpoint` with `{ protocol, endpointId, relayUrl?, directAddrs }` (`ui/src/live-endpoint.ts`). It goes through `CONVERSATION_PAYLOAD_WRITES` and the wire-contract fixture. The conductor stamps the sender of every direct signal, so the mapping from agent to endpoint id is authenticated by Holochain.
- Landed in Stage 3 (decisions of the Stage 3 plan, which supersede the text above where they differ): there is no capability string. `caps` declares what a build can parse, and every seat of one build declares the same list. The carrier depends on the host, so the announcement `liveEndpoint`, which carries the protocol, is the declaration (decision 1). The seat announces the endpoint one time, after the session opens, and withdraws it after a lost session (decision 2).
- A peer's `directAddrs` list is bounded when it is parsed (`parseLiveEndpoint`, `ui/src/__tests__/live-endpoint.test.ts`). The bridge bounds it again. See `MAX_DIRECT_ADDRS` in `crates/weave-live-bridge/src/control.rs`. The test is `an_origin_with_too_many_addresses_is_refused`.
- Presence does not use iroh-live's gossip rooms or tickets. The roster stays Presence's own. Each seat publishes one broadcast at a path derived from its endpoint id and the room key.
- The audience of a seat's broadcast is the set of endpoint ids announced by present peers. On each change of that set, `LiveLinks` calls `setAudience`. A node outside the audience cannot read the broadcast.
- The host gives the wrapper the relay addresses. Verified 2026-12-14: the Moss production iroh relay carries iroh-live media with no IP path and no n0 address lookup (`spikes/iroh-live/RESULTS.md`, S1 Relay). Both hosts pass the relay URL of the Holochain network configuration. The wrapper names that relay as its only relay and turns the n0 DNS lookup off. Direct paths stay on. The spike showed the lookup-free case only with direct paths off. Because no lookup service is used, `liveEndpoint` carries the endpoint id and the relay URL.

### 7.4 Carrier decision

`carrierFor` (`ui/src/transport/carrier-coverage.ts`) decides today between WebRTC and signals. This design replaces it with `decideCarrier`, in the same file, with one more arm. `carrierFor` is deleted. Landed in Stage 3: `decideCarrier` (pinned by `decideCarrier — one carrier owns each present peer` in `ui/src/transport/__tests__/carrier-coverage.test.ts`).

```
decideCarrier({ webrtcSlot, liveLink, preference }) →
  | { carrier: 'live',    reason: 'live-connected' }
  | { carrier: 'webrtc',  reason: 'webrtc-connected' }
  | { carrier: 'signals', reason: 'no-attempt' | 'not-yet-connected' }
```

- The invariant does not change: signals carries every present peer that has no connected media carrier. Handover is make-before-break in both directions.
- `decideLiveEligibility` (new, beside `decideWebrtcEligibility`) is the one answer to "can this link use iroh-live". Its conditions: the host has the seam, the peer announced the same `protocol`, and the user did not turn the carrier off.
- `preference` is a user setting in `LocalIntent`, written through `_applyIntent`, and announced in the conversation payload as `mediaPreference`. Its values are `webrtc-first` and `live-first`. The default is `webrtc-first` until the Stage 6b report exists (the design's call).
- `decideMediaAttempt` (new, pure) picks which media carrier a link attempts. Both seats compute the same answer from the two announced preferences. If the two preferences differ, `live-first` wins, because it is the choice a user made by hand.
- Decisions of the Stage 3 plan, written here as built:
  - The live receive state on the wire is `PeerLinkSnapshot.liveRx`: `connecting`, `connected` or `failed`, or absent (decision 3). `failed` stays until the seat subscribes to that peer again, and the other seat reads it as the end of the live attempt. A reader of `liveRx` goes through `parseLiveRx`, because a received snapshot is not validated.
  - Fallback is symmetric through that report (decision 4). A seat whose WebRTC attempt ended moves to iroh-live and reports `connecting`, and the other seat reads the report and follows. No new wire field carries the attempt.
  - When every eligible carrier ended for a link, the ended marks are cleared and the link attempts the first carrier again (decision 5). The pace is the carriers' own ends: the FSM's `failed` phase and the subscription failure.
  - The carrier mode "Signals" turns both media carriers off (decision 6). `ConversationPayload.webrtcDisabled` keeps its name. It is the user's switch only (`!localIntent.webrtc.enabled`). A host without WebRTC does not broadcast it as true, and the caps filter says that the host has no WebRTC.
  - A host without `RTCPeerConnection` does not declare the `sdp-fsm` capabilities, so peers attempt only iroh-live with that seat (decision 7).
  - A change of the preference does not close the old carrier at once. It acts at the next tick of `LiveLinks` or the next pong. Signals carries the link until the new carrier connects (decision 8).
  - A lost session ends the carrier for the room visit, and the link falls back to WebRTC and signals (decision 9). A second session after a loss is not built.
  - The session opens at 640x360 and 15 fps, by the owner's decision of 2026-12-15 on call quality. A viewer asks for at most 360 lines (decision 10).
  - The stats record has no bitrate, because the seam counts frames and blocks and not bytes (decision 12).
  - Review items 9 and 10 of Stage 2 are measurements, and their own text assigns them to Stage 6a (decision 13).
- Fallback: if the first carrier's attempt ends without a connection, the link attempts the other carrier. For WebRTC the end is the FSM's `failed` phase. For iroh-live the end is the wrapper's subscription failure. No new timeout. With the default, a link where WebRTC fails moves to iroh-live, which is the case of reason 1.
- On a host without WebRTC the only media carrier is iroh-live. Presence never runs both media carriers to one peer at once, except during a handover.
- `LiveLinks` keeps per-peer state on `PeerRecord`, with its own `resetPeerRecord` arm and its own rows in `closeCleanupPlan`.
- Liveness. A live link is two independent subscriptions, one per direction, where a WebRTC slot is one two-way connection. So "connected" has two halves, and the design's call is:
  - Receive half: our subscription to the peer holds a session and read the peer's catalog (the list of its tracks). It also received a first audio block on the current handle. `decideLiveRx` (`ui/src/live-link-policy.ts`) decides it. Until the first audio block the half is `connecting`. This rule came from the final fix wave of 2026-12-15 (finding I4). Before it, the catalog alone counted, and a frozen link reconnected into silence in a loop. A muted peer still sends audio blocks, so it still connects.
  - Send half: the peer reports its receive half for our broadcast in its pong, as an additive field of `PeerLinkSnapshot`.
  - `decideCarrier` returns `live` for a peer only if both halves are true. Until then signals carries the peer. This prevents the one-way audio that `_signalsTargets` had before Phase 1. The send set and the stats and tile carrier read this answer. Playout reads our half only (below).
  - The frozen-link rule reuses the media-flowing predicate and the track-health poll clock. No new liveness window.
  - Landed in Stage 3: audio is the link's heartbeat. This is the heartbeat ruling of Tasks 12 and 13. It supersedes decisions 10 and 11 of the plan. It also replaces the old sentence that applied the rule only while the peer's microphone or camera was on. `LiveCapture` (`ui/src/live-capture.ts`) publishes audio whenever the session publishes. When no microphone output is wanted, or the track ended, it pushes one silent block each `LIVE_AUDIO_HEARTBEAT_MS` (1000, serves the frozen predicate, under `MEDIA_LIVE_WINDOW_MS`, not liveness). A muted microphone track is still a live track. Its silent blocks go out at the full rate, and the heartbeat sends nothing then. `decideLivePublishing` returns `audioSource: 'mic' | 'silence'` (`describe('decideLivePublishing')` in `ui/src/__tests__/live-capture.test.ts`). `decideLiveFrozen` (`ui/src/live-link-policy.ts`) reads audio only, so stalled audio tears the link down and stalled video never does. The final fix wave deleted its microphone and camera inputs (finding M8). The same window, counted from the subscribe time, also bounds a half that stays `connecting` (finding I3). Past it the row is `live-fail`, and the `LiveFrozen` event names `connect-timeout`. No new constant serves it. The reason: the peer's payload lags its audio by a signals round trip, so without the heartbeat a peer that mutes during a signals stall loses a healthy link.
  - Declared limits of the heartbeat: frozen video with flowing audio is not torn down. A page whose timers are throttled (hidden or muted) can miss the heartbeat and lose the link. Pings are throttled the same way.
  - A link is live only when both halves report `connected`. The peer's half arrives as `liveRx` in its pong and has no freshness bound (Task 11 ruling). A bound on the pong age drops a working call at every signals stall, and it covers only a double fault. Declared limit: after a peer's subscription to us fails, we keep sending it live audio only, with no signals audio, until its next pong arrives. During a signals stall that is one-way silence for the length of the stall. The mitigation is an immediate pong when our own `liveRx` report changes. Since the final fix wave (finding I2), `LiveLinks.onPong` ignores a report from a pong whose `moduleStatesAt` stamp is older than the last applied one. A pong with no stamp is applied as before.
  - Playout keys on our receive half. This is finding I2 of the final fix wave of 2026-12-15, and it supersedes the Task 14 ruling. The Task 14 rule played live audio, painted live frames and muted the WebRTC `<video>` only while `decideCarrier` said `live`. That answer needs both halves. So the second seat to see both halves stayed silent until the first seat's pong arrived.
  - As built, `decideLivePlayout` (`ui/src/transport/carrier-coverage.ts`) is the one playout answer. A peer plays live when our half is `connected` and the peer has no connected WebRTC slot. The sound, the paint and the tile's `<video>.muted` read it through `LiveLinks.playsLive` and `StreamsStore.livePlayoutFor`.
  - While we play a peer live, its signals voice is muted. `StreamsStore._syncSignalsVoiceMute` computes soft mute or live playout through `decideSignalsVoiceMute`. It is the only writer of `VoiceCarrier.setPeerMuted` (pinned in `ui/src/__tests__/soft-mute.test.ts`). The wiring is pinned in the `playout keys on our receive half (final review I2 and I4)` block of `ui/src/__tests__/streams-store-wiring.test.ts`.
  - Remaining window, declared: signals voice frames that were already scheduled when live playout starts still play. That overlap lasts up to the depth of the signals playout buffer. When our half drops, the peer sends live only until our pong reaches it. That gap is silence, not doubled audio.
  - The live part of a peer's state is reset by three arms of `resetPeerRecord` (`ui/src/peer-record.ts`, pinned in `ui/src/__tests__/peer-record.test.ts`): `live-close`, `live-fail` and `live-leave`. `live-leave` is `live-close` plus the media-leave clears, so a rejoining peer does not find a closed handle. The rows of `closeCleanupPlan` that name them are pinned by `closeCleanupPlan — the live rows` and `closeCleanupPlan — live-only arms` in `ui/src/transport/__tests__/close-cleanup-policy.test.ts`.

iroh-live is not a `PeerTransport`. That interface is shaped for SDP signals and `MediaStream`s. The header comment of `ui/src/transport/types.ts` says so since Stage 3 and names `ui/src/live-links.ts`.

### 7.5 What the user sees

- The tile renders live video through the same canvas path as the filmstrip, and `describePeerTile` gains no carrier names in its copy.
- The details overlay names the carrier and the iroh path type (direct or relayed).
- The connection menu gains the carrier preference.
- Landed in Stage 3: the tile paints live video on a canvas while `decideCarrier` says `live`. The details overlay shows the carrier and the path. The preference is in the connection menu.
- `statsFor` and the `CarrierStats` log record gain a `live` part: rendition, bitrate, frame rate, delay, path type, and codec with hardware or software. As built, the record has no bitrate (decision 12). The part is in `CarrierStats` and `SignalsTraffic`, and the formats are on the two event types in `ui/src/logging.ts`. The `fps` marks are pruned once per record pass (the `passEnded` binding of `CarrierStatsLog`, `ui/src/carrier-stats-log.ts`, pinned in `ui/src/__tests__/carrier-stats-log.test.ts`).

### 7.6 Measurement (Stages 6a and 6b)

The method is part of the design, because claims depend on it.

- Each carrier reports the same measures per peer in the `CarrierStats` record. The host adds CPU use of the page and of the wrapper. The measures:
  - time from join to first audio and to first video frame
  - setup success, or failure with its reason
  - end-to-end delay
  - frame rate and frame height shown
  - audio lost, in milliseconds
  - upload and download rate
- End-to-end delay is measured the same way for all three carriers, with no change to WebRTC or to the signals carrier. The synthetic camera draws a time code into each frame and the synthetic microphone emits a click on a known schedule. The receiving page reads the time code from the drawn frame and detects the click at playout. The two machines' clocks are compared before each run.
- The rig runs on a host that has all three carriers. That host is a development build of Moss on Linux (Electron). The Linux stand-alone app has no WebRTC, so it gives the iroh-live and signals numbers for WebKitGTK only.
- A script drives two or more seats with the synthetic sources, under shaped links (`tc netem`: rate, delay, loss) and under a matrix of NAT types. The same script runs each carrier in turn.
- The rig reads CPU use from the operating system, per process. No host seam member is added for it.
- The instrumentation (synthetic sources, time code reader, click detector, the script) is its own stage.
- Room size runs: 2, 4, 6, 8, 12 seats, to find where each carrier's upload and CPU per seat pass a stated limit.
- The report is `docs/measurements/<date>-carrier-comparison.md`. It states the build, the machines, the links, the numbers, and what was not measured.

One fact for claim 4 in Section 1: iroh-live rooms are full mesh, as WebRTC is. Each seat still sends to every other seat. The expected gain is that iroh-live encodes each rendition once for all viewers and each viewer picks a size, where browser WebRTC encodes per connection. The report shows if that gain exists and how large it is.

## 8. Stages

Each stage is one or more branches with its own plan, review and doc sync.

- Stage 0, spikes (throwaway code, a written result per spike). The round continues only if S1 to S3 pass.
  - Result, 2026-12-14 (`spikes/iroh-live/RESULTS.md`, Summary): the gate fails. S1 passes for the build, the exchange and the relay, and fails for one binary as published. S2 passes per direction at 320x180 tiles and is at the CPU bar at 640x360. Both directions in one run were not measured. S3 is proven on one of the three systems (Linux with an NVIDIA card). S4 works. S5 recommends a sidecar process, provisionally. Anti-goal 2 applies: the owner decides whether the round continues, and on what change.
  - Owner's decision, 2026-12-15, after further runs that day (`spikes/iroh-live/RESULTS.md`, "Whole call in one process", "Two machines", and the two-seat run in "S1 One binary"): the round continues, with the gate recorded as failed. The stand-alone app comes first, at call quality (640x360 at 15 fps measured at 38 to 49% of one core for a four-person call on one desktop). 1280x720 at 30 fps on every tile is not a target for that host as built. The `serde` conflict is resolved by a copy of iroh-live with its `serde` floor lowered to 1.0.228, applied as a `[patch]` in the stand-alone app's Cargo workspace. The wrapper is a crate linked into the stand-alone app, not a sidecar. The Moss binding (Stage 4) waits for a measurement of the page codec's receive side. Stage 1's plan is `docs/superpowers/plans/2026-12-15-iroh-live-stage-1-weave-live-crate.md`.
  - S1. Build iroh-live at a pinned revision in the nix shell. Two nodes exchange media. Build it into the same binary as the fork's Holochain. Test the Holochain iroh relays with it.
  - S2. Cost of raw frames across the seam, both directions, in Tauri on WebKitGTK and in Electron: 1280x720 at 30 fps out, and 8 decoded streams at tile size in. Pass means under one CPU core and under 20 ms added delay. These two limits are spike bars, not product thresholds.
  - S3. Hardware codec use on the three desktop systems, and the cost of the software fallback.
  - S4. For Section 9: can a node forward a broadcast it subscribed to, without decoding? Result is recorded, not gating.
  - S5. Moss binding form: addon or sidecar, and how frames reach a Tool frame.
- Stage 1, `weave-live` crate with tests against two in-process nodes. Landed 2026-12-15 at `crates/weave-live` (its `README.md` lists the rules it keeps and what its tests do not cover). Changes to the seam of Section 7.2, for Stages 2 and 3 to carry: `subscribe` takes an origin with its endpoint id, relay URL and direct addresses, not an id alone. `setAudience` limits who reads us and never whom we read. A subscription has no `stats` event, and its `stats()` is a call. `pushVideo` takes the size given at `open`. Received frames carry no capture time. A subscription to an unreachable origin fails after 30 s, the library's dial limit. A subscription is `Connected` only after the origin published at least once. A reader that the origin removed from its audience gets `Failed` and must subscribe again after it is admitted again, so Stage 3 must not drive the audience from a predicate that flaps. A slow reader loses frames and audio blocks, which are counted.

  Open items from the Stage 1 review (2026-12-15), in the order of their effect. The owner ruled on 2026-12-15 that these are not all minor. Each is fixed in the stage named, with a test that fails first.

  Stage 2 fixes these before the plugin exposes the seam to a page:

  1. `subscribe` trusts the relay URL that the origin names (`crates/weave-live/src/session.rs`). A peer can make our endpoint contact any host. Accept only the session's own relay URL. Done 2026-12-15: an origin that names another relay is refused (`tests/lifecycle.rs`).
  2. `Session` has no `Drop`. A session dropped without `close()` leaves its endpoint and node alive while a subscription lives. Close on drop. Done 2026-12-15 (`tests/lifecycle.rs`).
  3. `set_audience` compares id strings and skips an id it cannot parse. An id in another letter case never matches. Parse each id, compare the parsed ids, and return an error for an id that does not parse. Done 2026-12-15: `Error::BadId`, and nothing changes (`tests/audience.rs`).
  4. `set_publishing` can turn video on and then fail on audio, and it returns an error with video left on. Apply both or neither. Done 2026-12-15 in the code. No test makes audio fail, so no test shows the rollback.
  5. One frame that fails conversion ends the whole subscription (`crates/weave-live/src/subscription.rs`). Drop that frame and count it. Done 2026-12-15 in the code (`video_frames_failed`). No test makes a frame fail conversion.
  6. The tests assert the software codec `openh264`, so they fail under the `vaapi` and `nvidia` features. Stage 2 turns hardware codecs on, so the assertion must follow the feature. Done 2026-12-15: the assertion runs only without a hardware feature (`tests/stats.rs`). The suites were not run with `vaapi` or `nvidia`.
  7. The timing tests use fixed windows. Two failed at a load average of 118. Replace each fixed window with a wait for the condition and a long limit, before any CI job runs the tests. Done 2026-12-15: every wait is for a condition with a 30 s limit. The suite passed at a load average of 60.
  8. `PROTOCOL` is hand-written. Add a test that reads the pinned revision from `Cargo.toml` and compares it. Done 2026-12-15 (`src/lib.rs`, test `protocol_names_the_pinned_revision`).
  9. Delete what nothing reads: `EndpointPlan.n0_lookup`, `EndpointPlan.direct_paths` and `Error::Subscribe`. Add a test that shows the n0 lookup is off. Deleted 2026-12-15. The test of the n0 lookup is not done: no test in one process can show that no query is made, and the crate's README says so.

  Stage 3 fixes this one, because the tile and the log read it:

  10. The player report updates only when a video frame arrives. An audio-only subscription reports no decoder and no delay, and Stage 6a needs both. Done in Stage 3 (Task 1, `crates/weave-live/tests/stats.rs`).
- Stage 2, the bridge and the stand-alone host's `liveMedia`. Landed 2026-12-15 on branch `feat/iroh-live-carrier`. The plan is `docs/superpowers/plans/2026-12-15-iroh-live-stage-2-bridge-and-standalone-host.md`. It is not a Tauri plugin crate. The parts are:
  - `crates/weave-live-bridge`: a WebSocket server on 127.0.0.1 that serves one `weave-live` session for each connection. Its `README.md` lists its rules and what its tests do not cover.
  - `ui/src/host/live-media.ts` (the seam), `ui/src/host/live-wire.ts` (the binary format) and `ui/src/host/live-media-client.ts` (the client over a socket).
  - `apps/standalone/src-tauri/src/live.rs`: with the cargo feature `live`, the app starts one bridge on the conductor's relay. The command `live_endpoint` gives the page the bridge's address and token. The feature is off by default, and a build without it answers `null`.
  - `ui/src/host/standalone-host.ts`: the host has `liveMedia` only if `live_endpoint` names a bridge on this machine.
  - The `[patch]` in `apps/standalone/src-tauri/Cargo.toml` takes iroh-live from `lightningrodlabs/iroh-live`, branch `presence-serde-228`.
  - Nothing reads `PresenceHost.liveMedia` yet. Stage 3 adds the carrier that uses it.

  Stage 2 was reviewed on 2026-12-15 by a session that did not write it. It found no Critical and three Important findings.

  Merge gate, passed 2026-12-15: two seats of the stand-alone app on the new lock, and one seat against a Moss node. The lock moves every build of the app to iroh 1.7.0, and the plan made this run a condition of the stage.

  - Two seats with each other: passed. The owner ran two dev seats with the `live` feature on one machine on 2026-12-15, on a local `kitsune2-bootstrap-srv`. The seats connected to each other in a room, and video sent over the signals carrier arrived. That carrier rides Holochain direct signals, so the run exercised the Holochain transport on iroh 1.7.0.
  - One seat against a Moss node on the production network: passed. The owner ran the binary of `npm run build:standalone:live` on 2026-12-15, joined a production Moss group by share code and entered a room with a Moss seat on Presence 0.17.5. The owner reported that the call worked. The log exported from that call shows one Holochain connection to the Moss seat, direct, with `bootstrap-relay.moss.social.` as the home relay (`NetworkLink`, `direct=1`), signals video in both directions, and no failed ping send. In the same binary the page's console opened the bridge's socket and a session on that relay.

  Fixed on the branch, each with a test that failed first, and not re-reviewed:

  - The bridge bounded nothing before the hello and gave a handshake to any web page. It now refuses a web site's origin, holds at most `MAX_CONNECTIONS` connections, and gives a connection `HELLO_TIMEOUT` to upgrade and say hello (`crates/weave-live-bridge/tests/bridge.rs`).
  - A size, rate or height that was not whole made the bridge refuse the request, and `setMaxHeight` hid the refusal. The client now rounds them (`ui/src/host/__tests__/live-media-client.test.ts`).

  Open items from that review. Each is fixed in the stage named, with a test that fails first.

  Stage 3 fixes these, because it is the first code that a call depends on:

  1. Quitting the app, or `Bridge::stop()`, does not close sessions before it returns. A reader keeps a frozen picture until the library's idle timeout. Close the sessions, and call `stop()` when the app exits. Done: the bridge keeps a registry of sessions and `stop()` closes them (`stop_closes_a_registered_session_before_it_returns`, `crates/weave-live-bridge/src/server.rs`). The app calls `stop()` at exit under a named time budget.
  2. `open` accepts a size that cannot be pushed: above 1920x1080, or an odd size. The result is a black broadcast with no error. Refuse it at `open`. Done (`open_refuses_a_size_it_cannot_push`, `crates/weave-live/tests/lifecycle.rs`).
  3. The two codecs disagree on a frame with an odd size. The bridge sends it and the page discards it without a count. Use one rule in both, with a fixture case. Done: both refuse a side that is zero or odd (`crates/weave-live-bridge/src/wire.rs`, `crates/weave-live-bridge/fixtures/wire.json`).
  4. The page discards a bad binary message, and media for an unknown subscription, without a count. Count both in `stats`. Done (`counts a bad binary message and media for an unknown subscription` and `counts a video message of an odd size as a bad message`, `ui/src/host/__tests__/live-media-client.test.ts`).
  5. A callback that throws when the session ends stops the others. The remaining subscriptions and `onLost` are never told. Catch for each callback. Done (`a state callback that throws at session end does not stop the others` and `a lost callback that throws does not stop the next one`, `ui/src/host/__tests__/live-media-client.test.ts`).
  6. `onLost` registered after the loss never runs. `close()` has no limit on its wait for the reply. Done (`onLost registered after the loss runs at once with the reason` and `resolves when LIVE_CLOSE_TIMEOUT_MS runs out and closes the socket`, same file).
  7. The origin's `directAddrs` list has no limit, and Stage 3 takes it from a peer. Limit the count. Done: `MAX_DIRECT_ADDRS` in the bridge and the cap in `parseLiveEndpoint`.
  8. The page's send buffer has no limit, and `LiveSocket` does not expose `bufferedAmount`. A page that pushes faster than the bridge reads sends stale frames late. Done: `LIVE_SEND_BUFFER_MAX_BYTES` in `ui/src/host/live-media-client.ts` bounds the buffer, and a video push above it is skipped and counted (`skips a video push above the send buffer limit and counts it, and sends audio`, with its negative control `sends a video push at the limit (negative control: nothing is skipped under it)`, `ui/src/host/__tests__/live-media-client.test.ts`).
  9. One queue of 16 messages holds audio and video for every subscription, and the newest message is dropped whatever its kind. Measure whether a short stall of the page drops audio that a person hears. Stage 6a needs the answer. Waits for Stage 6a.
  10. The wire carries no time. The bridge stamps media when it arrives, so jitter of the page's main thread reaches remote audio. Measure it in Stage 6a. Waits for Stage 6a.

  Fix these before a release build turns the `live` feature on:

  11. The token compare is not constant-time, and `LiveEndpoint` prints the token in its `Debug` form.
  12. `Bridge` has no `Drop`. A bridge dropped without `stop()` keeps its port.
  13. `connectStandaloneHost` accepts a URL that starts with `ws://127.0.0.1:` and names another host after an `@`. Parse the URL and compare the host name.
  14. The CSP entry `ws://127.0.0.1:*` is in builds without the feature. Apply it only to `live` builds.
  15. `PROTOCOL` names the upstream revision, and the app links the fork's commit. The pin test reads only the crate's manifest.

  Smaller, with no stage: the error codes `bad-media` and `closed` never reach a page. The bridge never removes an ended subscription from its map. It encodes a frame before it knows that the queue has room. `audio_blocks_dropped` also counts audio in another format. An unknown state name ends the page's subscription and leaves the bridge's running. The fake socket throws on a closed socket and a real one does not. The page's tests do not hold two requests and the stats field names of `control.json`.
- Stage 3, Presence carrier: `decideCarrier`, `decideLiveEligibility`, `LiveLinks`, tile, stats, wire fields. Built against a fake host in the wiring suite, then run on Stage 2. Landed 2026-12-15 on branch `feat/iroh-live-carrier`. The plan is `docs/superpowers/plans/2026-12-15-iroh-live-stage-3-presence-carrier.md`. The parts:
  - Decisions: `decideCarrier`, `decideLiveEligibility` and `decideMediaAttempt` (`ui/src/transport/carrier-coverage.ts`). `decideLiveSubscription`, `decideLiveFrozen` and `liveRxReport` (`ui/src/live-link-policy.ts`). `decideLivePublishing` (`ui/src/live-capture.ts`).
  - Owner: `LiveLinks` (`ui/src/live-links.ts`), built over the `LiveMediaApi` seam. The wiring suite runs it against a fake host (`the live carrier (Task 10)` and `(Task 11)` blocks of `ui/src/__tests__/streams-store-wiring.test.ts`).
  - Send and receive paths: `LiveCapture` (`ui/src/live-capture.ts`), `LivePlayout` (`ui/src/live-playout.ts`) and the frame conversion (`ui/src/live-frames.ts`).
  - Wire: `liveEndpoint` and `mediaPreference` in `ConversationPayload`, and `liveRx` in `PeerLinkSnapshot`.
  - View: the tile, the details overlay, the preference in the connection menu and the live part of the stats record.
  - Review items of Stage 1 and Stage 2 that Stage 3 owned are marked done in this section, each with its test. Items 9 and 10 of Stage 2 (measurements) wait for Stage 6a. Stage 1 review item 10 was done in Stage 3 (Task 1). The test of the n0 lookup in Stage 1 item 9 is still open.
  - Reviewed per task by sessions that did not write it. The final whole-branch review ran 2026-12-15, by a session that did not write the branch. It found no Critical and six Important findings, which one wave fixed. The fix wave (commits `5364819..02d3a95`) was re-reviewed once on 2026-12-15 by a session that did not write it. It found no Critical and no Important finding, and seven Minor ones, which are not fixed. Every finding was addressed.
  - Findings I2 and I4 of that wave are in Section 7.4 (playout, our receive half). Finding I3 is there too (the connect bound). The others follow.
  - I1: the carrier row shows the user's switch on a host without WebRTC. `StreamsStore.carrierMode` reads `localIntent.webrtc.enabled` (`ui/src/__tests__/carrier-mode.test.ts`, `ui/src/__tests__/connection-menu.test.ts`).
  - I3: `Session::set_audience` (`crates/weave-live/src/session.rs`) skips an endpoint id that does not parse, admits the rest, and returns the skipped ids. The bridge reply carries them as `skipped`, and `LiveLinks` logs them (`crates/weave-live/tests/audience.rs`).
  - I5: `LiveLinks` logs one `LiveLink` custom line per change of attempt, receive half and peer report, per peer (`formatLiveLinkLine`). Before any stats, the live stats part prints `vf=-` and `ab=-`.
  - I6: the camera and microphone gestures run the live sender reconcile (`LiveLinks.reconcileSender`), so camera-off releases the live camera in the same turn.
  - Minors: `decideAudioLink` reads the live arm first (M1). A sync throw in the tick or in a handle close stops nothing else (M2, M3). A pong without data still reaches the pong drive (M5). `PEER_LINK_FIELDS` (`ui/src/transport/wire-contract.ts`) and the fixture's `peerLink` list declare the pong link fields (M10).
  - End-to-end: `ui/live-bridge/live-bridge.e2e.test.ts` has two cases of an audio-only origin. With audio published and nothing pushed, the reader reached `connected` (observed 2026-12-15). With one silent block pushed each second, the reader also reached `connected`. So an origin that pushes nothing does connect a reader on this revision. The heartbeat serves the frozen-link rule and not the connection.
- Stage 4, Moss binding, `LiveMediaApi` in `@theweave/api`, Moss release.
- Stage 5, field run by the owner on two seats per host.
- Stage 6a, measurement instrumentation and rig (Section 7.6).
- Stage 6b, measurement run and report. Then the owner decides the default preference and N1 and N4.

Stages 2 and 3 can run at the same time. Stage 6a can start after Stage 3. Stage 6b needs the Moss binding of Stage 4 in a development build of Moss. It does not need a Moss release.

Base branch. Every stage branches from `main-0.7`. `apps/standalone` is on that line since PR #30 (observed 2026-12-14), so S1 and Stage 2 build on it directly. S2 runs in a throwaway Tauri shell.

## 9. Prepared for a dynamic SFU

The long-term plan is that nodes with spare bandwidth and CPU volunteer to forward media as a room grows, for all carriers. This round does not build that. It makes these choices so that the SFU round adds to the design without reshaping it:

1. Media is named by origin, not by link. The seam's `subscribe(origin)` and the path of a broadcast name the agent whose media it is. Tiles, stats and `PeerRecord` state key on the origin agent. A later `via` option on `subscribe` selects a forwarder without a change to any consumer.
2. Audience is separate from viewers. A seat lists who can read its broadcast. In the SFU round that list can hold one forwarder in place of every peer. This is what cuts the fan-out.
3. One encode per rendition. The ladder is what lets a forwarder serve viewers of different capacity without transcoding.
4. The carrier decision is one function per peer. The SFU round extends `decideCarrier`'s result with the route (direct or through a named forwarder). The route arm is not added now, because nothing would use it.
5. Capabilities are declared in the payload. A volunteer forwarder announces a capability there, as the carrier does.
6. The measurements of Stage 6b give the room size at which each carrier needs a forwarder, which is the input the SFU round's selection policy needs.

Recorded for the SFU round, not decided here: MoQ has no end-to-end encryption, so a forwarder can read the media it forwards. iroh-live's route table already lets a subscription move between a direct session and a relay link without a break, which is the mechanism a forwarder would use. A WebRTC SFU is a separate build with the same route decision above it.

## 10. Declared changes

- A parallel carrier is added (working agreement 1). Reason: Section 1. What retires the parallelism: the owner's decision after the Stage 6b report (N4).
- `carrierFor` is replaced by `decideCarrier`.
- Additive wire fields: `ConversationPayload.liveEndpoint`, `ConversationPayload.mediaPreference` and the live receive state `PeerLinkSnapshot.liveRx`. Older builds ignore all three. The capability `iroh-live:<protocol>` of the first design is not built (decision 1 of the Stage 3 plan).
- `ConversationPayload.webrtcDisabled` keeps its name and now covers both media carriers: the user's switch "Signals" turns both off. A host without WebRTC declares no `sdp-fsm` capability and does not broadcast `webrtcDisabled` as true.
- A change of the media preference closes the old carrier at the next tick of `LiveLinks` or the next pong, not at once. Signals carries the link until the new carrier connects.
- A seat's iroh endpoint id is visible to the room's peers, and the seat's IP address is visible to peers it connects to directly. The same is true for WebRTC today.
- Two seats on different iroh-live protocol versions do not use the carrier with each other.
- Since Stage 2, the lock of the stand-alone app holds iroh 1.7.0 in place of 1.6.0, for every build, with the `live` feature on or off. So the app's Holochain transport (`kitsune2_transport_iroh`) runs on iroh 1.7.0, and Moss runs on the version that its own lock holds.
- Since Stage 2, the stand-alone app's CSP allows `ws://127.0.0.1:*` in `connect-src`. The page can open a WebSocket to any port of this machine.
- A seat's origin holds its relay URL and its local network addresses. Stage 3 sends the origin to the room's peers, so each peer in the room learns those addresses.
- With the `live` feature, any program on the machine can connect to the bridge's port. Only a connection that sends the token gets a session. The app gives the token to its main window only.
- Known limits of the fix wave, declared and not fixed (recorded 2026-12-15):
  - On a stand-alone build with neither WebRTC nor the live seam (the default Linux build), the carrier row shows "WebRTC" as the choice while only signals carries the call. `carrierMode()` (`ui/src/streams-store.ts`) returns the user's switch, and `ui/src/room/room-view.ts` renders the row.
  - After a pong reports that the peer's receive half failed, or that the peer left live, we keep playing the peer's live media and keep its signals voice muted until our next tick closes the handle. That is up to one presence tick of silence in one direction. `decideLivePlayout` (`ui/src/transport/carrier-coverage.ts`) keys on our half.
  - The connect bound: a receive half that stays `connecting` is ended as `connect-timeout` by `decideLiveFrozen` (`ui/src/live-link-policy.ts`). It measures from the time of our subscription (`liveSubscribedAtMs`) against `MEDIA_LIVE_WINDOW_MS` (3 s), and it ends the link at the second stale tick (`STALE_CYCLES_REFRESH_THRESHOLD`, 2). On a host with WebRTC the link falls back to WebRTC. On a host without WebRTC the link subscribes again and can cycle while the peer does not admit us, with a `LiveFrozen` event and `LiveLink` lines per cycle, and signals carries the call.
  - Behavior changes of the wave: an audience id that does not parse is skipped and reported (`Session::set_audience`, `crates/weave-live/src/session.rs`), and a peer's signals voice is muted while we play its live audio (`StreamsStore._syncSignalsVoiceMute`, Section 7.4).

## 11. Left to the builder

- Crate, package and file names.
- Raw frame format and the IPC mechanism per host: decided by S2, see Section 7.2.
- Moss binding form: S5 recommends a sidecar process. If the owner accepts it, Section 7.1 changes: the wrapper is one binary that both hosts start, not a crate linked into each host.
- Where the crate lives (own repository is the design's call, because Moss and Presence both consume it).
- Test layout, inside the repository's rules.

## 12. Not verified

These come from the documentation or from inference. Stage 0 checks each one.

- That WebKitGTK can move raw frames fast enough. Verified 2026-12-14 for a localhost WebSocket at 8 streams of 320x180. The Tauri `Channel` passes at 320x180 with I420 and fails with RGBA and at 640x360 (S2 Frame transport). Each row is one run. WebKitGTK ran without GPU acceleration in that run.
- That the Holochain iroh relays work with iroh-live's iroh version. Verified 2026-12-14 (S1 Relay).
- That iroh-live and the fork's Holochain build into one binary. Not true as published: `holochain_serialized_bytes` pins `serde` to 1.0.228 and iroh-live asks for 1.0.229 or newer. With that one floor lowered in a copy of iroh-live, the binary builds on iroh 1.7.0 and both endpoints run in one process (S1 One binary). Holochain network traffic on iroh 1.7.0 was not checked.
- Which hardware codecs load on each system. Verified 2026-12-14 for Linux with NVIDIA (NVENC and NVDEC, and only with the driver libraries on the library path). Linux VA-API, macOS and Windows: not checked (S3 Codecs).
- That the browser's echo cancellation covers audio played through the page's `AudioContext` on each host. Not checked.
- That iroh-live lets the application push PCM audio. Verified 2026-12-14: `AudioSource::push` (Audio push).
- That the audience of a broadcast can change while it is published. Verified 2026-12-14: a removed watcher is cut and an added one gets frames within 1 s (Audience change).
- That iroh connects where WebRTC hole punching fails (reason 1). Not checked. Stage 6b measures it.
- That a node can forward a broadcast without a codec, for Section 9. Verified 2026-12-14 with the library's relay binary on one machine (S4 Forwarding).
- A two-seat run of the branch at `02d3a95`. Not run (observed 2026-12-15).

Not run for Stage 2, observed 2026-12-15:

- A build of the stand-alone app without the `live` feature, on the new lock. Both runs of 2026-12-15 used the feature (Section 8, Stage 2): two dev seats with each other on a local relay, and one seat with a Moss seat on the production relay. Each is one run on one machine, and the Moss link was direct, so traffic through the relay between the two iroh versions is not checked.
- The app with the `live` feature in a window. Run by the owner on 2026-12-15 in one dev seat (`npm run start:standalone:live`, Linux, WebKitGTK): from the page's console, `live_endpoint` named the bridge, the page opened the socket, and `hello` and `open` were answered with a 64-character endpoint id and an origin on the dev relay. So the dev page's `Origin` is admitted and the dev build lets the page open `ws://127.0.0.1`. The same passed in the binary of `npm run build:standalone:live` (`tauri build --debug`, the release CSP, the production relay). Not run: the page's own client (`liveMediaOver`) in a window, media through the socket in a window, and a build with the release profile.
- The release CSP with the bridge. The conf was read by a test (`ui/src/__tests__/standalone-csp.test.ts`). No release build was started.
- The bridge on a relay. Every test runs two bridges on one machine with no relay.
- The `live-vaapi` and `live-nvidia` features.
- The fork's commit was built only through the app's lock, on one machine.
- The `Origin` header that WKWebView and WebView2 send to the bridge. The bridge refuses `null`. If a webview sends `null` for the app's page, the carrier does not start in the app. WebKitGTK is admitted in a dev build and in a `tauri build --debug` binary (the item above).
- That WKWebView and WebView2 let the app's page open `ws://127.0.0.1`. WebKitGTK does, under the release CSP.

Section names in this list are sections of `spikes/iroh-live/RESULTS.md`.

Not run for Stage 3, observed 2026-12-15:

- A two-seat run of the carrier. No call used iroh-live between two Presence seats. The owner's run steps are in the Stage 3 report. Every claim about the tile, the sound and the fallback rests on the node suites and the fake host of the wiring suite.
- The browser halves of the send path: the `AudioWorklet` capture, the camera sampling and the canvas paint, in a real page.
- The voice worklet URL (`voiceCaptureWorkletUrl`, `packages/signals-media`, changelog "Unreleased", not published) in a built page.
- A page whose timers are throttled (hidden or muted) against the heartbeat. Section 7.4 declares the limit.
- A subscription that fails while signals is stalled, in a field run. Section 7.4 declares the limit.
- Hardware codec features (`vaapi`, `nvidia`), a relay path between two seats, macOS and Windows.
- The `live` feature of the stand-alone app in a release profile build.
- The Rust suites ran at Task 2 and again in the gates of Task 17. No task between them changed Rust (checked with `git log` over `crates` and `apps`). The final fix wave changed `crates/weave-live` and `crates/weave-live-bridge` (finding I3), and the Rust suites ran again in its gates.
