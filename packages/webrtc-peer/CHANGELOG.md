# Changelog

## Unreleased

- **Fixed:** an offer that gets no answer is sent again. `RTCPeer` resends
  its unanswered offer, the same description, after `OFFER_RESEND_FIRST_MS`
  (2 s) and then at doubling waits up to `OFFER_RESEND_MAX_MS` (16 s), for
  as long as it still waits for that answer (`offerResendDelayMs`, all three
  exported). Field log 2026-12-23: the starting side had no local media, so
  the answering side's tracks travelled in an offer of its own, sent right
  after its answer; that offer arrived 5 ms ahead of the answer, the
  starting side (impolite, still waiting for the answer) ignored it as a
  collision, and the answering side stayed in `have-local-offer`:
  `connected`, no media, with no recovery. A lost offer ended the same way.
  The same description and not a rollback with a new offer: probed
  2026-12-23 in Chromium 156 and WebKit 27.2, the new offer orders its
  media sections differently and fails against the late original.
- **Added:** the repeat rule. A peer that receives an offer it has already
  answered sends that answer again and changes nothing, whatever
  signaling state its `RTCPeerConnection` is in. The memory belongs to that
  one connection (see Declared). Without it, a second copy that reached a polite peer while its own
  offer was out was taken for a collision: the peer rolled back an offer
  the remote had already applied, and the link stuck with media-section
  order errors (reproduced in Chromium, `ui/harness/early-offer.spec.ts`,
  the slow round trip control). An offer is identified by the session id
  and version of its SDP origin line (`sdpOrigin`, `originKey`, exported),
  which the copy with gathered candidates keeps.
- **Added:** two guards on the same origin line. An offer of a lower
  version than a description already applied from the same remote
  connection is dropped before the collision rules (`isStaleRemoteOffer`):
  applied late, such an offer silently undid a newer one in the probe. An
  answer carries `re`, the origin of the offer it answers (`AnswerInit`),
  and an answer to another offer than the one out is dropped
  (`isAnswerToAnotherOffer`). `re` is removed before the browser sees the
  description. An answer without `re`, and a description without an origin
  line, are handled as before.
- **Added:** `offerResend` on `RTCPeerOptions`, `PeerConnectionFSMOptions`
  (`() => boolean`) and `ConnectionManagerOptions`
  (`(remoteAgent) => boolean`), asked at each resend time; absent means
  always. A remote on 0.5.1 or earlier has no repeat rule, so a host that
  can still meet one should answer from what the remote declares.
- **Fixed:** a send that throws does not end the resend. An offer whose
  first send threw is watched like any other, and a resend that throws is
  reported as an `error` event, not logged as sent, and tried again at the
  next wait. A host `offerResend` that throws counts as no, is reported as
  one `error` event per peer, and is asked again at the next resend time.
- **Added:** the FSM's transition log records, as same-state entries, an
  ignored colliding offer, a polite yield, each resend (`Resent unanswered
  offer`), a repeated offer answered again, a dropped old offer and a
  dropped answer to another offer. Of each kind the first
  `NEGOTIATION_NOTE_FIRST` (3) per peer session are logged, then one in
  `NEGOTIATION_NOTE_EVERY` (16). The 2026-12-23 export could not say an
  offer had been ignored.
- **Declared:** there is no give-up and no teardown: a peer whose offer is
  never answered sends one message per 16 s for the life of that
  `RTCPeerConnection`, in FSM states `disconnected` and `failed` too, until
  the peer is replaced or destroyed. A resend that arrives after the remote
  closed its side (its `leave` lost) is taken there for a new connection,
  as a late first copy already was. Only the offer answered last is
  remembered, so a copy of an older answered offer is dropped as old and
  gets no answer. The origin line's behaviour (constant id per connection,
  version rising with each description made) was probed in Chromium and
  WebKit only. There is still no per-signal sequence number. An FSM in
  `disconnected` answers any offer on a fresh peer, which remembers
  nothing, so a second copy that arrives then is answered as a new offer
  and the offerer can receive two different answers that name the same
  offer. A polite peer whose first offer is out still rolls it back for an
  offer that overtook its answer, though the remote had answered it;
  observed in Chromium, the link then fails DTLS and comes back by a full
  reconnect (older than this release). An offer that was applied but whose
  answer could not be made is ignored by an impolite peer on every later
  copy.
- **Fixed:** a late `leave` no longer closes an FSM it was not meant for.
  `ConnectionManager` closes the FSM on a `leave` only when the leave comes
  from the remote FSM this FSM latched (`remoteConnectionId`), or when there
  is none yet, and when its epoch is not lower than the FSM's. A leave at a
  higher epoch closes the FSM whatever its sender. Otherwise it drops the
  leave and logs `Dropped stale leave`. `closeConnection` now stamps the
  closing FSM's epoch on its `leave`. Field log 2026-12-16: leaves arrived
  13 to 16 s after the remote closed its links, and a leave that late from
  a replaced remote FSM (a re-share, a Reconnect, or a peer closing its old
  FSM toward a restarted one) closes the new link. Declared: while the FSM
  has latched a remote FSM, a leave at the same or no epoch from any other
  remote FSM is ignored, also a real leave from a remote FSM the latch has
  since moved away from (the latch is trusted on first sight); the FSM then
  ends by its own failure or the host's close. A leave from a sender on
  0.5.1 or earlier carries no epoch, so it still closes an FSM that has
  latched no remote yet. After a restart onto a clock that reads earlier,
  a late leave from the old era carries the higher epoch and closes the new
  link once.

## 0.5.1 — 2026-11-30

- **Fixed:** a peer built in answer to a remote signal makes no offer of its
  own before the remote offer is applied (`RTCPeerOptions.awaitRemoteOffer`,
  set by `PeerConnectionFSM` for every remote-initiated signaling entry). A
  trickle candidate that overtook its offer made the answering side offer
  its constructor's data channel; rolling that offer back leaves Chromium
  with a stale data-channel mid, its answer rejects the offerer's data
  channel ("Rejected data channel transport with mid=1"), and both sides
  re-offer without end. Field log 2026-11-24: 226 offers per side in 16 s,
  then a data-channel-stall teardown of a link with healthy audio.
  Reproduced against Chromium 156.
- **Added:** a negotiation-loop budget. More than
  `NEGOTIATION_LOOP_MAX_OFFERS` (8) offers of our own within
  `NEGOTIATION_LOOP_WINDOW_MS` (2 s) stops the peer offering and emits the
  new `negotiation-loop` peer event; the FSM reports it as an error event
  and goes straight to a full reconnect (new `ReconnectContext.retryReason`
  value `'negotiation-loop'`, which `DefaultReconnectPolicy` maps to
  `full-reconnect`). A custom `ReconnectPolicy` with an exhaustive switch
  over `retryReason` needs the new arm. A trip in `signaling` gives the attempt up for the ordinary retry, so no
  state keeps a peer that has stopped offering (for a trip while
  `reconnecting`, see below). `NEGOTIATION_LOOP_MAX_OFFERS`,
  `NEGOTIATION_LOOP_WINDOW_MS` and `decideOfferBudget` are exported. The hold on a remote-initiated
  peer ends only when a remote description was actually applied, not
  when a stale answer was swallowed.
- **Fixed:** both sides starting a full reconnect at the same moment. A
  failure both sides see together (data-channel stall, negotiation loop)
  made each take the other's crossing offer for a new remote session and
  discard the peer that had just offered; both then waited out the
  connection timeout (7 s in the field log). The polite side now waits
  `SYMMETRIC_RECONNECT_YIELD_MS` (1.5 s, exported) before its own first
  attempt for `data-channel-stall` and `negotiation-loop` (not for
  `dtls-failed` or `ice-closed`, which can cross the same way).
- **Changed:** an offer from the same remote FSM at a peer session higher
  than the one the current peer negotiated with is the remote's full
  reconnect, and is answered on a fresh peer, in `reconnecting` and in
  `connected` (new valid transition `connected -> signaling`). Before,
  such an offer was handed to the old RTCPeerConnection.
- **Fixed:** signals of a remote peer session that has been left behind
  are dropped: one below the session the current peer already exchanged a
  description with, and, right after our own full reconnect, one at a
  session an earlier peer of ours already exchanged with. Handed on, a
  late offer of the remote's old peer lowered the session the FSM
  compares with (the next ordinary offer then tore down a healthy link),
  or made the FSM discard the peer it had just offered from.
- **Changed:** when our peer has exchanged nothing yet and an offer of a
  new remote session crosses it, only the polite side rebuilds; the
  impolite side keeps its peer. Before, both rebuilt, and each ended up
  holding a description from a peer the other had destroyed. The same
  rule now also covers `connecting`.
- **Changed:** a negotiation loop while `reconnecting` goes through the
  reconnect policy, so it is counted and ends in `failed` when the
  attempts run out.
- **Fixed:** the crossing rule when a candidate arrives before the
  crossing offer. The candidate set the remote-connection latch, the
  offer then no longer looked like a new remote, and it was handed to the
  peer that had just offered: the rollback the hold above exists to
  avoid. A polite side that is `reconnecting` on a peer that has
  exchanged no description now answers any offer on a fresh peer,
  whatever the latch holds.
- **Fixed:** remote candidates are no longer lost to the order they
  arrive in. A candidate of a remote peer session the FSM holds no
  description from is kept and handed to the peer once that session's
  offer or answer has been applied. Before, a candidate ahead of a
  crossing offer went to the peer about to be replaced, and the
  answering peer's candidates ahead of its answer reached a peer still
  ignoring a colliding offer, which ignores candidates with it; either
  left one side with nothing to check until the connection timeout.
  Against Chromium 156 with every signal delayed 20 to 250 ms, both
  sides fully reconnecting at once with no yield (`dtls-failed`):
  22 of 30 runs took over 3 s or ended in the data-channel rejection
  before these two fixes, 0 of 70 after.
- **Fixed:** the session a peer negotiated at is not carried over to a
  different remote FSM, whose sessions start again; carried over, the new
  FSM's signals were dropped as left behind.

## 0.5.0 — 2026-08-11

- **Changed:** disconnected auto-retry uses exponential backoff with jitter
  from the reconnect policy's pacing fields, replacing flat 500-2000ms
  jitter. `min(maxDelayMs, baseDelayMs * 2^attempt) + random(0..jitterMs)`,
  read from the `ReconnectPolicy` instance's own `baseDelayMs`/`maxDelayMs`/
  `jitterMs` (`DefaultReconnectPolicy` defaults: 300/7000/1000ms — falls back
  to `DEFAULT_RECONNECT_OPTIONS` for a policy that omits them). A dead relay
  drove 11 back-to-back retry sessions in 144s in the field (2026-08-11),
  each re-flooding candidates; backoff spaces them 0.3s -> 7s.
- **Changed:** outbound trickle candidates are filtered (active-TCP/discard-port
  dropped, exact per-m-section duplicates deduped) via the exported
  `shouldTrickleCandidate` predicate. Candidate batching (multiple candidates
  per signal) is deferred — it changes the signal payload shape and needs a
  capability gate.
- **Fixed:** the disconnected-state retry-limit give-up was an illegal
  transition (logged BLOCKED and left a dead FSM in disconnected);
  disconnected → failed is now a valid edge, so the manager emits
  connection-closed through the normal path.
- **Fixed:** equal-epoch session-staleness deadlock — the remote peerSessionId
  counter is now scoped to the remote FSM's connectionId; a recreated remote
  FSM re-latches instead of having its answers/candidates dropped as stale,
  with tombstones preventing resurrected dead-session signals
  (WEBRTC_RECONNECT_IDENTITY.md §7 step 4, defect D2).

## 0.4.0

Banks the Phase 3–Round 3 library changes (0.x semver: breaking → minor).

- **`ConnectionManager` now forwards FSM `error` events** (`ManagerEventType`
  gains `'error'`). They were dropped silently before: negotiation exceptions
  (`setLocalDescription`/`setRemoteDescription` throwing mid-handshake) and
  data-channel errors were emitted by `RTCPeer`, re-emitted by the FSM, and
  died at the manager boundary, so their root-cause text never reached any
  consumer log. Forwarded verbatim as forensics — errors are symptoms, not
  verdicts; the FSM still owns recovery and terminality is still communicated
  by the `failed` phase. `data` is either the underlying exception or the
  `{ blocked: true, ... }` record of a refused transition (which consumers may
  choose to ignore: blocked transitions are already visible on the
  `onTransition` stream with a `BLOCKED:` trigger).

- **BREAKING: `TransitionRecorder` removed** (with `TransitionRecorderOptions`).
  Exported since 0.1.0, never constructed by any consumer outside its own test.
  Capture `onTransition` entries yourself if you need a portable record.
- **BREAKING: `ConnectionConfig.diagnostics` removed**, along with the `DIAG:`
  entries it gated on the `onTransition` stream. The flag was never set by any
  consumer and the one consuming app dropped `DIAG:` entries unconditionally.
  Real connection events (ICE state, dropped stale signals, new peer sessions,
  establishment timeline) are unaffected.

## 0.3.0

Connection-lifecycle work (see the consuming app's `WEBRTC_CONNECTION_PLAN.md`).

- **BREAKING (semantics): `connected` now means media-ready (ICE + DTLS), not
  ICE + DTLS + data-channel-open.** Media (RTP) flows on ICE+DTLS and remote
  track availability is driven by `track` events, not the data channel, so the
  channel no longer gates the phase. A stuck channel is recovered in place by the
  data-channel watchdog without holding the call in `connecting`. Consumers that
  treated `connected` as "data channel is open" must switch to the new
  `dataChannelReady` signal. (Supersedes the DC-gating investigation doc.)
- **`ConnectionViewModel.dataChannelReady: boolean`** — new field exposing
  data-channel-open as a separate signal from `phase`. `true` only when
  `connected` and the channel is open.
- **Buffered `RTCPeer.send()`.** Messages sent while the data channel is closed
  (connected-but-DC-pending, or mid in-place recreate) are buffered (bounded
  FIFO, oldest dropped on overflow) and flushed in order on open — control/
  state-sync messages are delayed, not silently dropped.
- **`establishment-timeline` event** (FSM + `ConnectionManager`) — one structured
  record per connect with per-stage ms (ICE / DTLS / connected / data channel),
  `wasReconnect`, and `peerSessionId`. New `EstablishmentTimeline` type exported.
- **`ConnectionConfig.iceCandidatePoolSize`** — passthrough to
  `RTCConfiguration` to pre-gather candidates (default 1); trims establishment
  latency on slow signaling paths. Omitted from the RTCConfiguration when unset.
- Status strings updated so a live call never reports `"Opening data channel..."`.
- **Fix: `connection-state-changed` now fires only on actual phase changes.**
  `ConnectionManager` previously emitted it from the `onTransition` log stream, so
  same-state sub-phase entries (ICE blips, in-place data-channel recreate,
  dropped-signal notes) surfaced as spurious `connected->connected` "state
  changes" — making consumers re-run on-connect side effects (re-add tracks →
  renegotiation, re-tag carrier, re-apply sender params) repeatedly on a live
  call. Now gated on `fromState !== toState`; the view model still updates on
  every entry.

## 0.2.0

Reconnection, packaging, and spec-correctness improvements over the initial
0.1.0 extraction.

- **Configurable reconnection.** `DefaultReconnectPolicy`'s tuning knobs
  (`maxAttempts`, `iceRestartMaxAttempts`, `baseDelayMs`, `maxDelayMs`,
  `jitterMs`) are now documented constructor options; defaults are exported as
  `DEFAULT_RECONNECT_OPTIONS`. `maxAttempts: Infinity` retries until the caller
  closes the connection.
- **`connectionState === 'failed'` is attributed and recoverable.** The aggregate
  is mapped to the actual failed transport (ICE vs DTLS) by reading the
  underlying states: ICE failures retry via ICE restart, DTLS failures via full
  reconnect. `failed` is reached only on retry exhaustion — not on the first
  transport failure. (Previously: treated as terminal.)
- **End-of-candidates.** Trickle ICE emits an end-of-candidates marker
  (`{candidate: ''}`) on gathering completion (RFC 8838) so the remote can
  finalize its checklist promptly.
- **Tiered consumption.** `@lightningrodlabs/webrtc-peer/core` exposes just the
  `RTCPeer` wrapper (~620 lines); the FSM and manager tiers tree-shake out when
  unused (`sideEffects: false`). See README "Footprint & tiers".
- **Diagnostics gate.** `config.diagnostics` (default `false`) gates verbose
  `DIAG:` instrumentation; real connection events are always emitted. Failure
  transitions also embed the raw `ice=…`/`dtls=…` states in the `trigger`
  string, alongside the structured `TransportSnapshot`.
- **SFU markers reserved.** `ConnectionRole`'s `sfu-*` values are documented as
  reserved/unstable markers for planned SFU support (no behavior yet). See
  ROADMAP.md.
- **ESM correctness.** Relative imports now carry `.js` extensions, so the
  package resolves under Node/Deno native ESM as well as bundlers.

## 0.1.0

Initial extraction from the Presence project.

- `RTCPeer` — thin Perfect-Negotiation wrapper over `RTCPeerConnection`.
- `PeerConnectionFSM` — single-peer connection lifecycle state machine.
- `ConnectionManager` — multi-peer orchestration with signal routing and an
  aggregate view model.
- `DefaultReconnectPolicy` — two-tier (ICE-restart then full-reconnect) backoff.
- `TransitionRecorder` — ring buffer for the `onTransition` forensic stream.
- Injectable `Logger`; the library never writes to `console` on its own.
- No runtime dependencies.
