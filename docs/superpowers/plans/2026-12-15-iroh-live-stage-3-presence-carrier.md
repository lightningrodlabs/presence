# iroh-live Stage 3: Presence Carrier Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A call in the stand-alone app carries audio and video between two seats over iroh-live, with signals and WebRTC as before.

**Architecture:** Pure decisions pick the carrier of a link (`decideCarrier`) and the carrier a link attempts (`decideMediaAttempt`). Other pure decisions say what a live link does next. One owner object, `LiveLinks`, executes them over the `LiveMediaApi` seam of Stage 2. Per-peer state lives on `PeerRecord`. The store's wiring suite runs the owner against a fake host.

**Tech Stack:** TypeScript, Lit, vitest (ui workspace). Rust, tokio (the two `weave-live` crates). `@lightningrodlabs/signals-media` for `VoiceCapture`, `FilmstripSampler` and `decidePlayout`.

**Spec:** `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Sections 7.3 to 7.5, 8 (Stage 3 and the open review items assigned to it), 9 and 10.

## Global Constraints

- Work in the worktree `presence-iroh-live`, branch `feat/iroh-live-carrier`. Stage files by name. Never run `git add -A`.
- Commit messages carry no attribution lines.
- Run ui commands as `nix develop -c bash -c 'cd ui && npx vitest run <path>'`. Run the Rust suites as `nix develop .#tauriLive -c npm run test:weave-live`. The gate is `nix develop -c npm run verify`.
- Every decision is a pure function: a plain object in, a tagged union with a `reason` out, table tests, no mocks. Every `switch` over a union is exhaustive.
- One authority per concept. `carrierFor` is deleted in the task that adds `decideCarrier`.
- No new liveness window. A new constant names what it serves and says that it is not liveness.
- A fake that a test depends on has a negative control. If the fake cannot show the defect, that test fails.
- No status line and no tile copy names a carrier.
- New wire fields are additive. Older builds ignore them. Interoperation with older builds is not a goal, and each effect is declared in the spec.
- Each code step is red first: write the test, run it, see it fail for the stated reason, then write the code.
- `ui/src/live-links.ts`, `ui/src/live-link-policy.ts`, `ui/src/live-endpoint.ts`, `ui/src/live-frames.ts`, `ui/src/live-capture.ts` and `ui/src/live-playout.ts` use the injected clock only. Task 10 adds them to `PINNED_FILES` of `ui/src/__tests__/no-ambient-clock.test.ts`.

## Decisions this plan makes

The spec leaves these open or states them in a form the code cannot take. Task 17 writes each one into the spec.

1. No capability string. The spec names a capability `iroh-live:<protocol>` in `caps`. `caps` declares what a build can parse, and every seat of one build declares the same list. The carrier depends on the host. The announcement `liveEndpoint`, which carries the protocol, is the declaration.
2. `liveEndpoint` is `{ protocol, endpointId, relayUrl?, directAddrs }`. The seat announces it one time, after the session opens. After a lost session, the seat withdraws it.
3. The live receive state on the wire is `PeerLinkSnapshot.liveRx`: `'connecting' | 'connected' | 'failed'`, or absent. `'failed'` stays until the seat subscribes to that peer again. The other seat reads it as the end of the live attempt.
4. Fallback is symmetric through that report. A seat whose WebRTC attempt ended moves to iroh-live and reports `connecting`. The other seat reads the report and follows. No new wire field carries the attempt.
5. When every eligible carrier ended for a link, the ended marks are cleared and the link attempts the first carrier again. The pace is the carriers' own ends: the FSM's `failed` phase and the subscription failure.
6. The carrier mode "Signals" turns both media carriers off. `ConversationPayload.webrtcDisabled` keeps its name and now means that a seat turned its media carriers off.
7. A host without `RTCPeerConnection` does not declare the `sdp-fsm` capabilities. Peers then attempt only iroh-live with that seat.
8. A change of the preference closes the old carrier at once. Signals carries the link until the new carrier connects.
9. A lost session ends the carrier for the room visit. The link falls back to WebRTC and signals.
10. The session opens at 640x360 and 15 fps (the owner's decision of 2026-12-15 on call quality). A viewer asks for at most 360 lines.
11. Audio is published from the session's start and pushed only while a link attempts iroh-live. Video is published while the camera is wanted and live and a link attempts iroh-live.
12. The stats record has no bitrate. The seam counts frames and blocks, not bytes.
13. Open review items 9 and 10 of Stage 2 are measurements. Their own text assigns the measurement to Stage 6a. This plan does not do them.

## Review Focus

1. A peer announces an endpoint id that does not parse. The seat still admits the other peers to its audience. Test in Task 4 (`parseLiveEndpoint`) and Task 11.
2. The session is lost during a call. Every live link is on signals within one tick, the endpoint leaves the payload, and WebRTC is attempted. Test in Task 11.
3. One seat's subscription fails and the other seat's subscription works. Both seats move to the other carrier. No link stays on signals. Test in Task 5 (`decideMediaAttempt`) and Task 12.
4. A host without the live seam sees the FSM's `failed` phase. WebRTC is attempted again as before this stage. Test in Task 12.
5. A present peer leaves the present set and returns. The seat removed it from the audience, and that ended its subscription. The link recovers through a new subscription. Test in Task 12.

## File Structure

Created:

- `ui/src/live-endpoint.ts`: the announced endpoint, its bounds, its parser, the preference type.
- `ui/src/live-link-policy.ts`: audience, subscription, frozen-link and report decisions.
- `ui/src/live-frames.ts`: RGBA to I420 and back.
- `ui/src/live-links.ts`: the owner object `LiveLinks`.
- `ui/src/live-capture.ts`: the send path (`LiveCapture`).
- `ui/src/live-playout.ts`: audio playout (`LivePlayout`).
- `ui/src/room/elements/peer-live-video.ts`: the tile's canvas for live video.
- Tests beside each, under `ui/src/__tests__/`.

Modified:

- Under `ui/src/transport/`: `carrier-coverage.ts`, `carrier-stats-policy.ts`, `close-cleanup-policy.ts`, `wire-contract.ts`, `types.ts`.
- Under `ui/src/`: `types.ts`, `intent.ts`, `peer-record.ts`, `presence-policy.ts`, `peer-link-policy.ts`, `peer-tile-policy.ts`, `carrier-stats-log.ts`, `logging.ts`.
- The store: `store-deps.ts`, `store-deps.testing.ts`, `streams-store.ts`, `media-links.ts`, `presence-loop.ts`.
- The views: `room/modules/conversation.ts`, `room/room-view.ts`, `room/elements/agent-connection-status-icon.ts`.
- The host seam: `host/live-media.ts`, `host/live-media-client.ts`, `host/live-wire.ts`.
- Outside `ui/src`: `fixtures/wire-contract.json`, the two crates, `apps/standalone/src-tauri/src/lib.rs`, the spec and `CLAUDE.md`.

---

### Task 1: `weave-live` refuses a size it cannot push, and reports without video

Covers Stage 1 item 10 and Stage 2 item 2.

**Files:**
- Modify: `crates/weave-live/src/session.rs`, `crates/weave-live/src/subscription.rs`, `crates/weave-live/src/types.rs`
- Test: `crates/weave-live/tests/lifecycle.rs`, `crates/weave-live/tests/stats.rs`

**Interfaces:**
- Produces: `Error::BadConfig(String)`. `Session::open` returns it for a width above 1920, a height above 1080, a zero or odd width or height, or a rate of zero.
- Produces: `SubscriptionStats.decoder` and `playout_delay_ms` are set for a subscription that received audio only.

- [ ] **Step 1: Write the failing tests**

In `tests/lifecycle.rs`, test `open_refuses_a_size_it_cannot_push`: `Session::open` with video 641x360, 640x361, 1922x1080, 640x0 and fps 0 each return `Err(Error::BadConfig(_))`. 640x360 at 15 opens.

In `tests/stats.rs`, test `an_audio_only_subscription_reports_its_player`: the origin publishes audio only and pushes blocks. The reader waits (30 s limit) until `stats().audio_blocks > 0`, then until `stats().playout_delay_ms.is_some()`.

- [ ] **Step 2: Run and see both fail**

Run: `nix develop .#tauriLive -c npm run test:weave-live`
Expected: FAIL. The first test opens 641x360 with no error. The second reaches the 30 s limit.

- [ ] **Step 3: Implement**

`Session::open` refuses a bad size before it builds the endpoint. In `subscription.rs`, read the player's report on a count of video frames or audio blocks, whichever arrives.

- [ ] **Step 4: Run and see the suite pass**

Run: `nix develop .#tauriLive -c npm run test:weave-live`
Expected: PASS, every test.

- [ ] **Step 5: Commit**

```bash
git add crates/weave-live
git commit -m "fix(weave-live): refuse an unpushable size at open, report the player without video"
```

### Task 2: the bridge closes sessions on stop, limits addresses, and has one odd-size rule

Covers Stage 2 items 1, 3 and 7.

**Files:**
- Modify: `crates/weave-live-bridge/src/server.rs`, `connection.rs`, `control.rs`, `wire.rs`, `fixtures/wire.json`, `fixtures/control.json`
- Modify: `apps/standalone/src-tauri/src/lib.rs`, `apps/standalone/src-tauri/src/live.rs`
- Modify: `ui/src/host/live-wire.ts`
- Test: `crates/weave-live-bridge/tests/lifecycle.rs`, `ui/src/host/__tests__/live-wire.test.ts`

**Interfaces:**
- Produces: `Bridge::stop()` returns after every session closed.
- Produces: `pub const MAX_DIRECT_ADDRS: usize = 8` in `control.rs`. A `subscribe` whose origin holds more is refused with `bad-request`.
- Produces: one rule for both codecs. A video message whose width or height is odd or zero is `bad`. `fixtures/wire.json` gains the case `videoOddSize` with `expect: "bad"`.

- [ ] **Step 1: Write the failing tests**

`tests/lifecycle.rs`, test `stop_closes_sessions_so_a_reader_fails_at_once`: seat A opens through the bridge and publishes. Seat B (a plain `weave_live::Session`) subscribes and reaches `Connected`. `bridge.stop().await` returns. B's subscription reports `Failed` within 5 s. The library's idle timeout is longer than 5 s, which makes this the negative control.

`control.rs` unit test `an_origin_with_too_many_addresses_is_refused`: nine addresses parse to `None`.

Both codec suites read the new fixture case. Rust: `wire.rs` test over `fixtures/wire.json` expects `bad`. TypeScript: `live-wire.test.ts` expects `decodeMedia` to return `{ kind: 'bad' }` and `encodeVideo` to throw for 3x2.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop .#tauriLive -c npm run test:weave-live` and `nix develop -c bash -c 'cd ui && npx vitest run src/host/__tests__/live-wire.test.ts'`
Expected: FAIL. The reader stays `Connected` past 5 s. Nine addresses parse. The Rust codec accepts the odd frame.

- [ ] **Step 3: Implement**

The server keeps a handle to each connection's session and closes each one in `stop()`. In `apps/standalone/src-tauri/src/lib.rs`, replace `.run(tauri::generate_context!())` with `.build(...)` and `.run(|app, event| ...)`. On `RunEvent::Exit`, take the bridge out of `LiveBridge` state and block on `stop()`.

- [ ] **Step 4: Run and see the suites pass**

Run the two commands of Step 2, then `nix develop .#tauriLive -c bash -c 'cd apps/standalone/src-tauri && cargo test --features live'`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add crates/weave-live-bridge apps/standalone/src-tauri/src ui/src/host/live-wire.ts ui/src/host/__tests__/live-wire.test.ts
git commit -m "fix(live-bridge): close sessions on stop, limit origin addresses, one odd-size rule"
```

### Task 3: the page client counts what it drops and survives a throwing callback

Covers Stage 2 items 4, 5, 6 and 8.

**Files:**
- Modify: `ui/src/host/live-media.ts`, `ui/src/host/live-media-client.ts`, `ui/src/host/live-media.testing.ts`
- Test: `ui/src/host/__tests__/live-media-client.test.ts`

**Interfaces:**
- Produces: `LivePublishStats` gains `pageBadMessages: number`, `pageUnknownSub: number` and `pageSkippedPushes: number`.
- Produces: `LiveSocket` gains `readonly bufferedAmount: number`.
- Produces: `export const LIVE_SEND_BUFFER_MAX_BYTES = 1_048_576`. It bounds the page's send queue (about three 640x360 frames). Not liveness. A video push above it is skipped and counted. Audio is always sent.
- Produces: `export const LIVE_CLOSE_TIMEOUT_MS = 2000`. It bounds the wait of `LiveSession.close()` for the bridge's reply. A teardown budget, not liveness.
- Produces: `liveMediaOver` takes optional `timers: { setTimeout, clearTimeout }`, default `globalThis`.

- [ ] **Step 1: Write the failing tests**

```ts
it('counts a bad binary message and media for an unknown subscription', async () => {
  // deliver 3 bytes, then a valid audio message with sub 99
  expect(await statsOf(session)).toMatchObject({ pageBadMessages: 1, pageUnknownSub: 1 });
});
it('a callback that throws at session end does not stop the others', () => {
  // two subscriptions; the first state callback throws; socket closes
  expect(secondStates.at(-1)).toEqual({ state: 'failed', reason: 'the session ended' });
  expect(lost).toEqual(['socket closed']);
});
it('onLost registered after the loss runs', () => { /* close socket, then onLost(cb) */ expect(cb).toHaveBeenCalledTimes(1); });
it('close() resolves after LIVE_CLOSE_TIMEOUT_MS with no reply', async () => { /* manual timers */ });
it('skips a video push above the send buffer limit and counts it', async () => {
  socket.bufferedAmount = LIVE_SEND_BUFFER_MAX_BYTES + 1;
  session.pushVideo(frame); session.pushAudio(block);
  expect(socket.sentBinary).toHaveLength(1); // the audio
  expect((await statsOf(session)).pageSkippedPushes).toBe(1);
});
```

`FakeLiveSocket` gains a writable `bufferedAmount`, default 0. Negative control: with `bufferedAmount` at 0 the same pushes send two messages.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/host/__tests__/live-media-client.test.ts'`
Expected: FAIL, five tests, on missing fields and on the uncaught throw.

- [ ] **Step 3: Implement in `live-media-client.ts`**

Wrap each callback call in `try`/`catch` that logs with `console.error`. Keep the loss reason and call a late `onLost` callback at once.

- [ ] **Step 4: Run and see the file pass, then `tsc`**

Run the command of Step 2, then `nix develop -c bash -c 'cd ui && npx tsc --noEmit'`.
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add ui/src/host
git commit -m "fix(live-client): count dropped media, isolate callbacks, bound close and the send queue"
```

### Task 4: wire fields

**Files:**
- Create: `ui/src/live-endpoint.ts`, `ui/src/__tests__/live-endpoint.test.ts`
- Modify: `ui/src/room/modules/conversation.ts`, `ui/src/transport/wire-contract.ts`, `ui/src/types.ts`, `fixtures/wire-contract.json`
- Test: the existing wire-contract snapshot test

**Interfaces:**
- Produces, in `live-endpoint.ts`:

```ts
export const LIVE_DIRECT_ADDRS_MAX = 8;       // bounds one payload. Not liveness.
export const LIVE_ENDPOINT_TEXT_MAX_CHARS = 256; // bounds protocol, relay URL and each address. Not liveness.
export type LiveEndpointV1 = { protocol: string; endpointId: string; relayUrl?: string; directAddrs: string[] };
export function parseLiveEndpoint(raw: unknown): LiveEndpointV1 | null;
export function liveEndpointOf(protocol: string, origin: LiveOrigin): LiveEndpointV1;
export function originOf(e: LiveEndpointV1): LiveOrigin;
export type MediaPreference = 'webrtc-first' | 'live-first';
export const DEFAULT_MEDIA_PREFERENCE: MediaPreference = 'webrtc-first';
export function parseMediaPreference(raw: unknown): MediaPreference | undefined;
export type LiveRxState = 'connecting' | 'connected' | 'failed';
export function parseLiveRx(raw: unknown): LiveRxState | undefined;
```

- Produces: `ConversationPayload.liveEndpoint?: LiveEndpointV1` and `mediaPreference?: MediaPreference`. `parseConversationPayload` fills them through the two parsers. `PeerLinkSnapshot.liveRx?: LiveRxState`. `PeerLinkSnapshot.carrier` and `AudioLinkState` are not changed in this task.

- [ ] **Step 1: Write the failing tests**

`live-endpoint.test.ts`, a table for `parseLiveEndpoint`:

| input | result |
|---|---|
| valid, id of 64 lower-case hex characters | the same object |
| id in upper case | id in lower case |
| id of 63 characters, id with `g`, id not a string | `null` |
| protocol empty, protocol of 257 characters | `null` |
| `relayUrl` `ftp://x`, `relayUrl` a number | `relayUrl` absent |
| `directAddrs` with 12 strings | the first 8 |
| `directAddrs` with a number and a 300-character string | both left out |
| `directAddrs` absent | `[]` |
| `null`, a string, an array | `null` |

`parseMediaPreference('live-first')` is `'live-first'`, and `'x'` and `undefined` are `undefined`. `parseLiveRx` accepts the three states only. `originOf(liveEndpointOf(p, o))` equals `o` for an origin within the bounds.

In the conversation payload test file, a payload with a bad `liveEndpoint` parses with the field absent, and the rest of the payload is kept.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/live-endpoint.test.ts'`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement**

Add `'liveEndpoint'` and `'mediaPreference'` to `CONVERSATION_PAYLOAD_WRITES` and `CONVERSATION_PAYLOAD_READS`. Add both to `fixtures/wire-contract.json`. Update the wire-contract snapshot with `-u` only for those two names.

- [ ] **Step 4: Run and see the suites pass**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/live-endpoint.test.ts src/transport src/room/modules && npx tsc --noEmit'`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-endpoint.ts ui/src/__tests__/live-endpoint.test.ts ui/src/room/modules/conversation.ts ui/src/transport/wire-contract.ts ui/src/types.ts fixtures/wire-contract.json ui/src/transport/__tests__
git commit -m "feat(wire): liveEndpoint, mediaPreference and liveRx, additive"
```

### Task 5: `decideCarrier`, `decideLiveEligibility`, `decideMediaAttempt`

**Files:**
- Modify: `ui/src/transport/carrier-coverage.ts`, `ui/src/transport/carrier-stats-policy.ts`, `ui/src/presence-policy.ts`, `ui/src/streams-store.ts`, `ui/src/media-links.ts`
- Test: `ui/src/transport/__tests__/carrier-coverage.test.ts`, `carrier-stats-policy.test.ts`, `ui/src/__tests__/presence-policy.test.ts`

**Interfaces:**
- Consumes: `LiveEndpointV1`, `MediaPreference`, `LiveRxState` (Task 4).
- Produces, in `carrier-coverage.ts`:

```ts
export type LiveLink = { rx: LiveRxState | undefined; peerRx: LiveRxState | undefined };
export function liveConnected(link: LiveLink | undefined): boolean; // both halves 'connected'
export type CarrierDecision =
  | { carrier: 'live'; reason: 'live-connected' }
  | { carrier: 'webrtc'; reason: 'webrtc-connected' }
  | { carrier: 'signals'; reason: 'no-attempt' | 'not-yet-connected' };
export function decideCarrier(s: {
  webrtcSlot: WebrtcSlot | undefined; liveLink: LiveLink | undefined; preference: MediaPreference;
}): CarrierDecision;

export type LiveEligibilityInputs = {
  hostHasSeam: boolean; sessionProtocol: string | undefined; conversationActive: boolean;
  mediaDisabled: boolean; peerEndpoint: LiveEndpointV1 | null;
};
export type LiveEligibility =
  | { eligible: true; reason: 'eligible' }
  | { eligible: false; reason: 'no-host-seam' | 'no-session' | 'conversation-inactive' | 'media-disabled' | 'peer-no-endpoint' | 'protocol-mismatch' };
export function decideLiveEligibility(s: LiveEligibilityInputs): LiveEligibility;

export type MediaAttemptInputs = {
  myPreference: MediaPreference; peerPreference: MediaPreference | undefined;
  webrtcEligible: boolean; liveEligible: boolean;
  ended: { webrtc: boolean; live: boolean }; peerLiveRx: LiveRxState | undefined;
};
export type MediaAttempt = {
  attempt: 'webrtc' | 'live' | 'none'; order: MediaPreference; clearEnded: boolean;
  reason: 'first' | 'fallback' | 'all-ended-restart' | 'none-eligible';
};
export function decideMediaAttempt(s: MediaAttemptInputs): MediaAttempt;
```

- Produces: `computeSignalsTargets({ presentPeers, openConnections, liveLinks, preference })`, where `liveLinks: Record<string, LiveLink>`. `WebrtcEligibilityInputs` gains `hostHasWebrtc: boolean`, with the reason `'host-lacks-webrtc'`. It also gains `attempt: 'webrtc' | 'live' | 'none'`. An attempt other than `'webrtc'` gives the reason `'attempting-other-carrier'`. `isMediaLive` gains `liveConnected: boolean`. `PresentPeersSnapshot` gains `liveLinks`.
- Produces: `carrierFor` and `CarrierCoverage` are deleted. `PeerStats.carrier` is `'live' | 'webrtc' | 'signals'` and its `reason` is the new union. `PeerStatsSnapshot`, `SignalsRttFoldInputs` and `MeterLevelInputs` gain `liveLink` and `preference`.

Rules of `decideMediaAttempt`, in order:

1. If either preference is `live-first`, `order` is `live-first`. Otherwise it is `webrtc-first`.
2. The candidates are the eligible carriers, in that order. With none, return `none` and `none-eligible`.
3. If `ended.live` is set or `peerLiveRx === 'failed'`, iroh-live counts as ended.
4. If `ended.webrtc` is set, WebRTC counts as ended. If `order` is `webrtc-first` and `peerLiveRx` is `connecting` or `connected`, WebRTC also counts as ended.
5. Return the first candidate that did not end. The reason is `first` for the first candidate and `fallback` for the second.
6. If every candidate ended, return the first candidate with `clearEnded: true` and `all-ended-restart`.

- [ ] **Step 1: Write the failing tests**

`decideCarrier` table: live both halves connected gives `live`. WebRTC connected gives `webrtc`. Both connected gives the first of `preference`. A slot not connected, or a link with one half, gives `signals`, `not-yet-connected`. Neither gives `signals`, `no-attempt`. `rx: 'connected'` with `peerRx: undefined` gives `signals` (the one-way audio guard).

`decideLiveEligibility` table: one row per reason, in the order of the union.

`decideMediaAttempt` table, at least these rows:

| my / peer pref | eligible w / l | ended w / l | peerLiveRx | attempt, reason, clearEnded |
|---|---|---|---|---|
| w / w | y / y | n / n | none | webrtc, first, false |
| w / l | y / y | n / n | none | live, first, false |
| w / undefined | y / y | n / n | none | webrtc, first, false |
| w / w | y / y | y / n | none | live, fallback, false |
| w / w | y / y | n / n | connecting | live, fallback, false |
| l / l | y / y | n / n | failed | webrtc, fallback, false |
| l / l | y / y | n / y | connected | webrtc, fallback, false |
| w / w | y / y | y / y | none | webrtc, all-ended-restart, true |
| l / l | y / y | y / n | failed | live, all-ended-restart, true |
| w / w | y / n | y / n | none | webrtc, all-ended-restart, true |
| w / w | n / y | n / n | none | live, first, false |
| w / w | n / n | n / n | none | none, none-eligible, false |

The row `y / n, ended webrtc` is Review Focus 4: a host without the seam attempts WebRTC again. The rows with `failed` are Review Focus 3.

`decideWebrtcEligibility`: two new rows, one per new reason. `computeSignalsTargets`: a present peer with a connected live link is not a target, and a peer with `rx` only is a target. `isMediaLive`: `liveConnected: true` alone is live.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/transport/__tests__/carrier-coverage.test.ts'`
Expected: FAIL, `decideCarrier` is not exported.

- [ ] **Step 3: Implement, and move every caller of `carrierFor`**

The callers are `statsForPeer`, `foldSignalsRtt` and `decideMeterLevel` in `carrier-stats-policy.ts`, and `computeSignalsTargets`. In `streams-store.ts` and `media-links.ts`, pass `liveLinks: {}`, `liveLink: undefined`, `preference: DEFAULT_MEDIA_PREFERENCE`, `hostHasWebrtc: true` and `attempt: 'webrtc'` at each call site. Task 10 and Task 12 replace these constants. `grep -rn carrierFor ui/src` returns nothing after this step, comments included.

- [ ] **Step 4: Run the ui suite and `tsc`**

Run: `nix develop -c bash -c 'cd ui && npx vitest run && npx tsc --noEmit'`
Expected: PASS. No behavior changed for a store without live links.

- [ ] **Step 5: Commit**

```bash
git add ui/src/transport ui/src/presence-policy.ts ui/src/__tests__/presence-policy.test.ts ui/src/streams-store.ts ui/src/media-links.ts
git commit -m "feat(carrier): decideCarrier replaces carrierFor, with live eligibility and the media attempt"
```

### Task 6: the preference in `LocalIntent`

**Files:**
- Modify: `ui/src/intent.ts`, `ui/src/streams-store.ts`
- Test: `ui/src/__tests__/intent.test.ts`, `ui/src/__tests__/intent-write-sites.test.ts`, `ui/src/__tests__/streams-store-wiring.test.ts`

**Interfaces:**
- Produces: `LocalIntent.media: { preference: MediaPreference }`. Gesture `{ type: 'media-preference'; preference: MediaPreference }`. `initialLocalIntent` reads the stored key `mediaPreference` through `parseMediaPreference`, default `DEFAULT_MEDIA_PREFERENCE`.
- Produces: `StreamsStore.setMediaPreference(p: MediaPreference): Promise<void>`. It calls `_applyIntent`, stores the key in `storage.local`, and writes `mediaPreference` through `_syncConversationPayload`. `_initialConversationPayload` carries `mediaPreference` from `localIntent`. `StreamsStore.mediaPreference` is a getter.

- [ ] **Step 1: Write the failing tests**

`intent.test.ts`: the gesture sets the field and changes nothing else (full-object `toEqual`). `initialLocalIntent` with stored `'live-first'` and with a bad stored value.

`intent-write-sites.test.ts`: add `setMediaPreference` to `ALLOWED_CALL_SITES`. It is a user gesture entry point.

Wiring suite, block `the media preference`: a store whose `local` holds `mediaPreference: 'live-first'` announces it in its first conversation payload. `setMediaPreference('live-first')` on a default store sends a `ModuleState` whose payload holds it.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/intent.test.ts src/__tests__/intent-write-sites.test.ts'`
Expected: FAIL on the missing gesture.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the three files and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/intent.ts ui/src/streams-store.ts ui/src/__tests__/intent.test.ts ui/src/__tests__/intent-write-sites.test.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "feat(intent): the media carrier preference, announced in the payload"
```

### Task 7: `PeerRecord` fields, reset arms and cleanup rows

**Files:**
- Modify: `ui/src/peer-record.ts`, `ui/src/transport/close-cleanup-policy.ts`, `ui/src/media-links.ts`
- Test: `ui/src/__tests__/peer-record.test.ts`, `ui/src/transport/__tests__/close-cleanup-policy.test.ts`

**Interfaces:**
- Produces, on `PeerRecord`:

```ts
liveSub: LiveSubscription | undefined;      // the handle. Live session.
liveSubEndpointId: string | undefined;      // the endpoint the handle reads
liveRx: LiveRxState | undefined;            // our receive half, and what we report
livePeerRx: LiveRxState | undefined;        // the peer's last report about us
liveLastAudioMs: number | undefined;        // store clock, last audio block
liveLastVideoMs: number | undefined;        // store clock, last video frame
liveStaleCycles: number;                    // frozen-link polls in a row
liveStats: LiveSubscriptionStats | undefined;
mediaAttempt: 'webrtc' | 'live' | 'none' | undefined;
mediaEnded: { webrtc: boolean; live: boolean };
```

- Produces: the reset arm `'live-close'`. It clears `liveSub`, `liveSubEndpointId`, `liveRx`, both stamps, `liveStaleCycles` and `liveStats`. The reset arm `'live-fail'` clears the same fields, except that `liveRx` becomes `'failed'`. `'media-leave-residue'` also clears `livePeerRx`, `mediaAttempt`, `mediaEnded` and `liveRx`. Every other arm leaves the new fields as they are.
- Produces: `CloseCleanupTarget` gains `'live'`. Rows, with every field not named at its `NONE` value:

| via | outcome | reason | closeTransport | clearSlot | recordReset | emitCarrierSwitch |
|---|---|---|---|---|---|---|
| close-event | live | `live-fail` | none | true | `live-fail` | true |
| close-event | superseded | `live-close-superseded` | none | false | none | false |
| close-event | no-slot | `live-close-duplicate` | none | false | none | false |
| stale-teardown | live | `live-frozen` | before-slot-clear | true | `live-fail` | true |
| stale-teardown | superseded, no-slot | `live-frozen-unreachable` | none | false | none | false |
| peer-leave | live | `live-leave` | before-slot-clear | true | `media-leave-residue` | false |
| peer-leave | no-slot | `live-leave-no-slot` | none | false | `media-leave-residue` | false |
| peer-leave | superseded | `live-leave-unreachable` | none | false | none | false |

For this target, `closeTransport` means "close the subscription" and `clearSlot` means "delete the peer's entry of the live link store". `LiveLinks` (Task 11) is the one executor of these rows. `MediaLinks.applyCloseCleanup` narrows its `ctx` parameter to `CloseCleanupContext & { target: Exclude<CloseCleanupTarget, 'live'> }`, so a live row cannot reach it.

The media peer-leave rows already reset with `media-leave-residue`. The live peer-leave rows name the same arm, so a leave that runs both is idempotent.

- [ ] **Step 1: Write the failing tests**

`peer-record.test.ts`: one full-object `toEqual` per new arm from a record with every live field set, and one per existing arm showing the live fields untouched. `close-cleanup-policy.test.ts`: the table above, one row per case.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/peer-record.test.ts src/transport/__tests__/close-cleanup-policy.test.ts'`
Expected: FAIL on the unknown arm and target.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/peer-record.ts ui/src/transport/close-cleanup-policy.ts ui/src/media-links.ts ui/src/__tests__/peer-record.test.ts ui/src/transport/__tests__/close-cleanup-policy.test.ts
git commit -m "feat(peer-record): live link state, its reset arms and cleanup rows"
```

### Task 8: live link decisions

**Files:**
- Create: `ui/src/live-link-policy.ts`, `ui/src/__tests__/live-link-policy.test.ts`

**Interfaces:**
- Consumes: `LiveEndpointV1`, `LiveRxState`, `LiveState` (`host/live-media.ts`), `STALE_CYCLES_REFRESH_THRESHOLD`.
- Produces:

```ts
export const LIVE_VIDEO = { width: 640, height: 360, fps: 15 } as const; // the session's size. Not liveness.
export const LIVE_VIEW_MAX_HEIGHT = 360;                                  // what a tile asks for. Not liveness.

export function computeLiveAudience(s: {
  presentPeers: string[]; endpointOf: (peer: string) => LiveEndpointV1 | null; sessionProtocol: string;
}): string[]; // endpoint ids, sorted, no duplicates, same protocol only

export type LiveSubAction =
  | { action: 'subscribe'; reason: 'attempt-live' }
  | { action: 'resubscribe'; reason: 'endpoint-changed' }
  | { action: 'close'; reason: 'attempt-moved' | 'no-endpoint' | 'no-session' }
  | { action: 'hold'; reason: 'subscribed' | 'not-attempting' | 'failed-awaiting-attempt' };
export function decideLiveSubscription(s: {
  sessionOpen: boolean; attempt: 'webrtc' | 'live' | 'none';
  peerEndpointId: string | undefined; subEndpointId: string | undefined; rx: LiveRxState | undefined;
}): LiveSubAction;

export type LiveSubEvent =
  | { action: 'set-rx'; rx: 'connecting' | 'connected' }
  | { action: 'fail'; reason: string }      // mark live ended, run the close-event row
  | { action: 'ignore'; reason: 'closed-by-us' };
export function foldLiveSubState(state: LiveState): LiveSubEvent;

export type LiveFrozen =
  | { action: 'ok'; staleCycles: 0; reason: 'flowing' | 'nothing-expected' | 'not-connected' }
  | { action: 'count'; staleCycles: number; reason: 'audio-stale' | 'video-stale' }
  | { action: 'teardown'; reason: 'audio-frozen' | 'video-frozen' };
export function decideLiveFrozen(s: {
  rxConnected: boolean; connectedSinceMs: number | undefined;
  peerMicOn: boolean; peerCameraOn: boolean;
  lastAudioMs: number | undefined; lastVideoMs: number | undefined;
  staleCycles: number; now: number; windowMs: number;
}): LiveFrozen;

export function liveRxReport(s: { rx: LiveRxState | undefined }): LiveRxState | undefined;
```

Rules. `decideLiveSubscription`: `attempt === 'live'` with a session, an endpoint and no handle gives `subscribe`. The exception is `rx === 'failed'`, which gives `hold`, `failed-awaiting-attempt`. The attempt moves on the same tick, because `mediaEnded.live` is set. A handle on another endpoint id gives `resubscribe`. A handle with any other attempt gives `close`, `attempt-moved`.

`foldLiveSubState`: `connecting` and `connected` give `set-rx`. `failed` gives `fail` with its reason. `closed` gives `ignore`, because only our own `close()` produces it.

`decideLiveFrozen`: the age of an expected kind counts from its last arrival, or from `connectedSinceMs` with no arrival. If that age is above `windowMs`, the kind is stale. `peerMicOn` expects audio and `peerCameraOn` expects video. A stale kind counts one cycle. At `STALE_CYCLES_REFRESH_THRESHOLD` cycles the action is `teardown`. The caller passes `MEDIA_LIVE_WINDOW_MS`, and the caller runs on the track-health poll. No new window.

- [ ] **Step 1: Write the failing tests**

One table per function. Rows that must be present:

- `computeLiveAudience`: a peer with no endpoint and a peer on another protocol are left out. Two peers with one id give one entry. The result is sorted.
- `decideLiveSubscription`: one row per reason of the union.
- `decideLiveFrozen`: muted peer with its camera off gives `nothing-expected` at any age. Mic on, last audio 1 s old gives `flowing`. Mic on, last audio 4 s old with 0 cycles gives `count`, 1. The same with 1 cycle gives `teardown`, `audio-frozen`. Camera on with audio flowing and video 4 s old counts `video-stale`. Connected 1 s ago with nothing received gives `flowing`. Not connected gives `not-connected`.

- [ ] **Step 2: Run and see it fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/live-link-policy.test.ts'`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run and see it pass**

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-link-policy.ts ui/src/__tests__/live-link-policy.test.ts
git commit -m "feat(live): pure decisions for audience, subscription and the frozen link"
```

### Task 9: frame conversion

**Files:**
- Create: `ui/src/live-frames.ts`, `ui/src/__tests__/live-frames.test.ts`

**Interfaces:**
- Produces:

```ts
export function i420Bytes(width: number, height: number): number; // width * height * 3 / 2
export function rgbaToI420(rgba: Uint8ClampedArray, width: number, height: number, out: Uint8Array): void;
export function i420ToRgba(i420: Uint8Array, width: number, height: number, out: Uint8ClampedArray): void;
```

Both use the BT.601 limited-range integer formulas. Chroma is the mean of each 2x2 block on the way in and is repeated on the way out. Both throw on an odd size or a buffer of the wrong length.

- [ ] **Step 1: Write the failing tests**

A 4x2 frame of pure white gives Y 235 and U, V 128, within 1. Pure black gives Y 16. Pure red gives Y 81, U 90, V 240, within 2. A round trip of a 4x4 frame of four flat 2x2 colors returns each channel within 3. Alpha out is 255. A 3x2 size throws. An `out` one byte short throws.

- [ ] **Step 2: Run and see it fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/live-frames.test.ts'`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement with plain loops**

- [ ] **Step 4: Run and see it pass**

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-frames.ts ui/src/__tests__/live-frames.test.ts
git commit -m "feat(live): RGBA and I420 conversion for the page"
```

### Task 10: `LiveLinks`, the session and the announcement

**Files:**
- Create: `ui/src/live-links.ts`
- Modify: `ui/src/store-deps.ts`, `ui/src/store-deps.testing.ts`, `ui/src/streams-store.ts`, `ui/src/presence-loop.ts`, `ui/src/room/modules/conversation.ts`, `ui/src/__tests__/no-ambient-clock.test.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts`, block `the live carrier`

**Interfaces:**
- Consumes: Tasks 4 to 8.
- Produces, in `store-deps.ts`: `liveMedia?: { api: LiveMediaApi; roomKey: string }` and `hostWebrtc?: boolean` (absent means true). `StreamsStore.connect` takes `liveMedia` from the host (`Pick` gains `'liveMedia'`) with the room key, and sets `hostWebrtc` from `typeof RTCPeerConnection !== 'undefined'`.
- Produces, in `store-deps.testing.ts`:

```ts
export class FakeLiveSub implements LiveSubscription {
  origin: LiveOrigin; maxHeight: number; closed: boolean; statsValue: LiveSubscriptionStats;
  emitState(s: LiveState): void; emitVideo(f: RawVideoFrame): void; emitAudio(a: Float32Array): void;
}
export class FakeLiveSession implements LiveSession {
  audiences: string[][]; publishing: { audio: boolean; video: boolean }[];
  audioPushed: number; videoPushed: number; subs: FakeLiveSub[]; closed: boolean;
  originValue: LiveOrigin; lose(reason: string): void;
}
export class FakeLiveMedia implements LiveMediaApi {
  sessions: FakeLiveSession[]; opens: { roomKey: string; video: LiveVideoConfig }[];
  failNextOpen?: Error;
  constructor(endpointId: string, protocol?: string);
}
```

`makeFakeDeps` takes `opts.liveMedia?: FakeLiveMedia` and `opts.hostWebrtc?: boolean`.

- Produces, in `live-links.ts`:

```ts
export type LiveLinksBindings = {
  liveMedia: { api: LiveMediaApi; roomKey: string } | undefined;
  now: () => number;
  logger: Pick<PresenceLogger, 'logCustomMessage' | 'logAgentEvent'>;
  presentPeers: () => string[];
  peerPayload: (peer: string) => ConversationPayload | null;
  peerRecord: (peer: string) => PeerRecord | undefined;
  ensurePeerRecord: (peer: string) => PeerRecord;
  setPeerRecord: (peer: string, r: PeerRecord) => void;
  announce: (endpoint: LiveEndpointV1 | undefined) => void; // writes or removes liveEndpoint in our payload
  // Task 11 adds: attempt inputs and the WebRTC close. Task 13 adds: the sender. Task 14 adds: the playout.
};
export class LiveLinks {
  constructor(bindings: LiveLinksBindings);
  readonly _liveLinks: Writable<Record<string, LiveLink>>; // read by _signalsTargets and _presentPeers
  get sessionProtocol(): string | undefined;                // set while a session is open
  start(): Promise<void>;    // opens the session, announces, publishes audio. Never rejects.
  tick(): void;              // the presence tick. Task 10: the audience.
  stop(): Promise<void>;     // closes subscriptions and the session
}
```

- Produces, in the store: `readonly liveLinks: LiveLinks`, built beside `mediaLinks`. `_startMediaControllers` calls `void this.liveLinks.start()`. `PresenceLoop.onPresenceTick` reaches `liveLinks.tick()` through a binding. `_teardownTransports` awaits nothing new: it calls `void this.liveLinks.stop()`. `_signalsTargets` and `_presentPeers` read `liveLinks._liveLinks` and `mediaPreference`, replacing the constants of Task 5. If `deps.hostWebrtc === false`, `_initialConversationPayload` filters `CAP_SDP_FSM` and `CAP_SDP_FSM_SCREEN` out of `caps`, and `webrtcGloballyDisabled` is true.

Behavior of `start()`: with no `liveMedia`, return. Call `api.open({ roomKey, video: LIVE_VIDEO })`. On a rejection, log `Live session open failed: <message>` and return. Read `origin()`. Call `setPublishing({ audio: true, video: false })`. Call `announce(liveEndpointOf(protocol, origin))`. Register `onLost`: log `Live session lost: <reason>`, call `announce(undefined)`, and drop the session (Task 11 adds the link teardown).

Behavior of `tick()`: with a session, compute `computeLiveAudience`. If the joined list changed, call `setAudience`. A rejected `setAudience` is logged, and the next tick sends the list again.

- [ ] **Step 1: Write the failing tests**

In the wiring suite, block `the live carrier`, with a helper `makeStartedLive(opts)` that builds `FakeLiveMedia('aa'.repeat(32))` into `makeFakeDeps`:

```ts
it('opens one session for the room and announces its endpoint', async () => {
  // after start and a flush:
  expect(live.opens).toEqual([{ roomKey: ROOM_KEY, video: { width: 640, height: 360, fps: 15 } }]);
  expect(myConversation(started)?.liveEndpoint).toEqual({ protocol: live.protocol, endpointId: 'aa'.repeat(32), relayUrl: RELAY, directAddrs: [ADDR] });
  expect(live.sessions[0].publishing).toEqual([{ audio: true, video: false }]);
});
it('a host without the seam announces nothing and opens nothing', ...);
it('a failed open announces nothing and the store still starts', ...);
it('the audience is the endpoint ids of present peers on our protocol', async () => {
  // peer B announces a valid endpoint, peer C a bad id, peer D another protocol; all three present
  expect(live.sessions[0].audiences.at(-1)).toEqual(['bb'.repeat(32)]);
});
it('does not send the audience again when it did not change', ...);
it('a lost session withdraws the endpoint', async () => {
  live.sessions[0].lose('bridge gone');
  expect(myConversation(started)?.liveEndpoint).toBeUndefined();
});
it('a host without WebRTC declares no sdp-fsm capability', ...); // hostWebrtc: false
it('disconnect closes the session', ...);
```

The bad-id row is Review Focus 1.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/streams-store-wiring.test.ts -t "the live carrier"'`
Expected: FAIL, `FakeLiveMedia` and `liveLinks` do not exist.

- [ ] **Step 3: Implement**

Add the six new files of the Global Constraints to `PINNED_FILES` with `FULL_PATTERNS` as each one comes to exist. This task adds `live-links.ts`, `live-link-policy.ts`, `live-endpoint.ts` and `live-frames.ts`.

- [ ] **Step 4: Run the ui suite and `tsc`**

Run: `nix develop -c bash -c 'cd ui && npx vitest run && npx tsc --noEmit'`
Expected: PASS. The construction, intent-write-sites and settings-path suites pass unmodified.

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-links.ts ui/src/store-deps.ts ui/src/store-deps.testing.ts ui/src/streams-store.ts ui/src/room/modules/conversation.ts ui/src/presence-loop.ts ui/src/__tests__/no-ambient-clock.test.ts ui/src/__tests__/streams-store-wiring.test.ts
git commit -m "feat(live): LiveLinks opens the session, announces the endpoint and sets the audience"
```

### Task 11: subscriptions, the two halves and the carrier

**Files:**
- Modify: `ui/src/live-links.ts`, `ui/src/streams-store.ts`, `ui/src/media-links.ts`, `ui/src/peer-link-policy.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts`, block `the live carrier`

**Interfaces:**
- Consumes: Tasks 5, 7, 8, 10.
- Produces, on `LiveLinksBindings`: `conversationActive: () => boolean`, `mediaDisabledWith: (peer: string) => boolean` (the global switch, the per-peer switch, or the peer's `webrtcDisabled`), `webrtcEligibleIgnoringAttempt: (peer: string) => boolean`, `myPreference: () => MediaPreference`, `closeWebrtc: (peer: string, reason: string) => void` (the store's `disconnectFromPeerVideo`).
- Produces, on `LiveLinks`:

```ts
attemptFor(peer: string): 'webrtc' | 'live' | 'none'; // runs decideMediaAttempt, applies clearEnded, stores rec.mediaAttempt
onPong(peer: string, ownLink: PeerLinkSnapshot | undefined): void; // folds liveRx into rec.livePeerRx
onPeerLeave(peer: string): void;                       // the peer-leave rows
liveLinkFor(peer: string): LiveLink | undefined;
liveRxReportFor(peer: string): LiveRxState | undefined; // for peerLinkFor
```

- Produces: `MediaLinks` sets `ensurePeerRecord(peer).mediaEnded.webrtc = true` where it routes the `failed` phase. `drivePong` and `handleInitRequest` pass `hostHasWebrtc` and `attempt: liveLinks.attemptFor(peer)` to `decideWebrtcEligibility`, through two new `MediaLinksBindings` members. `buildPeerLinkSnapshot` takes `liveRx`. If it is defined, the snapshot carries it. `handlePongUi` calls `liveLinks.onPong(peer, pong.peerLinks?.[me])` before the media drive. `handleLeaveUi` calls `liveLinks.onPeerLeave(peer)`.

Behavior of `tick()`, after the audience, for each present peer and each peer that holds a handle:

1. `attempt = attemptFor(peer)`. If the attempt changed from `webrtc` to another value and a WebRTC slot exists, call `closeWebrtc(peer, 'attempt-live')`.
2. Run `decideLiveSubscription` and execute it. `subscribe` calls `session.subscribe(originOf(endpoint), { maxHeight: LIVE_VIEW_MAX_HEIGHT })`, stores the handle and its endpoint id, sets `liveRx = 'connecting'`, and registers the `state` callback. `close` calls `sub.close()` and resets with `live-close`.
3. A `state` event from a handle that is not the record's current handle is `superseded`. For the current handle, run `foldLiveSubState`. `fail` sets `mediaEnded.live = true`, then runs the `close-event` row.
4. After every write, publish `{ rx: rec.liveRx, peerRx: rec.livePeerRx }` to `_liveLinks`. A record with neither has no entry.
5. If `decideCarrier`'s answer for the peer crosses into or out of `live`, log `CarrierSwitch`. The detail is `signals->live` or `live->signals reason="<row reason>"`.

On `onLost`: for each peer with a handle, set `mediaEnded.live = true` and reset with `live-fail`. Clear `_liveLinks`.

- [ ] **Step 1: Write the failing tests**

Add a helper `liveSeatPong(peer, { endpoint, preference, liveRx })` that delivers the peer's conversation payload and a pong whose `peerLinks[me].liveRx` is given. Tests:

```ts
it('live-first: subscribes to a present peer and sends no InitRequest', ...);
it('the link is live only when both halves are connected', async () => {
  sub.emitState({ state: 'connected' });
  expect(targets()).toContain(PEER);            // our half only: still on signals
  await liveSeatPong(PEER, { liveRx: 'connected' });
  expect(targets()).not.toContain(PEER);
  expect(started.store.statsFor(PEER).carrier).toBe('live');
});
it('reports its receive half in the pong link snapshot', ...); // connecting, then connected
it('webrtc-first: no subscription while WebRTC is attempted', ...);
it('webrtc-first: the FSM failed phase moves the link to iroh-live', async () => {
  media.emitPhase(PEER, 'conn-1', 'failed'); await presenceTick(started);
  expect(live.sessions[0].subs).toHaveLength(1);
  // and an InitRequest from the peer is now ignored
});
it('webrtc-first: a peer that reports liveRx makes us follow', ...); // closeConnection called with 'attempt-live'
it('a subscription failure marks the attempt ended and reports failed', async () => {
  sub.emitState({ state: 'failed', reason: 'dial' }); await presenceTick(started);
  expect(started.store.peerLinkFor(PEER).liveRx).toBe('failed');
  expect(sentOfType('InitRequest')).toHaveLength(1); // live-first falls back to WebRTC
});
it('a peer that reports failed ends our live attempt', ...);
it('a host without the seam attempts WebRTC again after failed', ...); // Review Focus 4, InitRequest count grows as before
it('a lost session puts every live link on signals and attempts WebRTC', ...); // Review Focus 2
it('a state event from a replaced subscription changes nothing', ...);
it('a peer leave closes the subscription and clears the ended marks', ...);
it('a changed endpoint id closes the old subscription and opens a new one', ...);
```

Negative control for the fake: `it('the fake subscription can fail after it connected')` drives `connected` then `failed` and asserts the carrier left `live`. Without it, no test shows that the fake can break a live link.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c bash -c 'cd ui && npx vitest run src/__tests__/streams-store-wiring.test.ts -t "the live carrier"'`
Expected: FAIL, no subscription is opened.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS. The existing wiring blocks pass unmodified: a store with no `liveMedia` attempts WebRTC on every link.

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-links.ts ui/src/streams-store.ts ui/src/media-links.ts ui/src/peer-link-policy.ts ui/src/__tests__/streams-store-wiring.test.ts ui/src/__tests__/peer-link-policy.test.ts
git commit -m "feat(live): subscriptions, the two-half liveness and the fallback between media carriers"
```

### Task 12: the frozen link, the stats poll and the present set

**Files:**
- Modify: `ui/src/live-links.ts`, `ui/src/streams-store.ts`, `ui/src/presence-loop.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts`, block `the live carrier`

**Interfaces:**
- Consumes: `decideLiveFrozen` (Task 8), the `stale-teardown` row (Task 7).
- Produces: `LiveLinks.checkHealth(): Promise<void>`. The ping cycle calls it where it calls `checkTrackHealth`, through a `PresenceLoop` binding, and does not wait for it. One poll runs at a time.
- Produces: `rec.liveConnectedSinceMs: number | undefined` on `PeerRecord`, stamped from the store clock on the `set-rx` event `connected`, and cleared by `live-close`, `live-fail` and `media-leave-residue`. Update the full-object pins of Task 7.

Behavior of `checkHealth()`, for each peer whose `liveRx` is `connected`: read `sub.stats()` into `rec.liveStats` (a rejection keeps the old value). Run `decideLiveFrozen` with `peerMicOn = payload.micMuted === false`, `peerCameraOn = payload.cameraOn === true` and `MEDIA_LIVE_WINDOW_MS`. `count` writes `liveStaleCycles`. `teardown` sets `mediaEnded.live = true`, logs `LiveFrozen` detail `<reason>`, and runs the `stale-teardown` row. The `audio` and `video` callbacks of a subscription stamp `liveLastAudioMs` and `liveLastVideoMs` from the store clock.

- [ ] **Step 1: Write the failing tests**

```ts
it('a connected link whose peer has the microphone on and sends no audio is torn down after two polls', ...);
// assert: sub.closed, liveRx report 'failed', the peer is a signals target again
it('audio blocks keep the link', ...);         // emitAudio between polls: never torn down
it('a muted peer with its camera off is never frozen', ...); // negative control for the rule
it('a live-carried peer stays present through a pong outage', ...); // advance past PRESENT_STALENESS_MS with blocks arriving
it('a peer that left the audience and returned gets a new subscription', async () => {
  // Review Focus 5: peer leaves present, audience drops it, its sub fails;
  // peer returns; after the all-ended restart or the other carrier's end, subs has a second entry
});
it('the stats poll stores the path and the decoder', ...);
```

Add `LiveFrozen` to `SIMPLE_EVENT_TAXONOMY` as `emitted`, with its format documented on the type in `ui/src/logging.ts`. Update the taxonomy snapshot for that one name.

- [ ] **Step 2: Run and see them fail**

Expected: FAIL, the link is never torn down.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-links.ts ui/src/streams-store.ts ui/src/presence-loop.ts ui/src/peer-record.ts ui/src/logging.ts ui/src/__tests__
git commit -m "feat(live): the frozen-link rule on the track-health poll, and the stats poll"
```

### Task 13: the send path

**Files:**
- Create: `ui/src/live-capture.ts`, `ui/src/__tests__/live-capture.test.ts`
- Modify: `ui/src/live-links.ts`, `ui/src/streams-store.ts`, `ui/src/store-deps.testing.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts`

**Interfaces:**
- Consumes: `VoiceCapture`, `FilmstripSampler` (signals-media), `rgbaToI420`, `LIVE_VIDEO`.
- Produces:

```ts
export type LiveSender = {
  reconcile(want: { audio: boolean; video: boolean }, session: LiveSession): void; // idempotent
  stop(): void;
};
export function decideLivePublishing(s: {
  sessionOpen: boolean; anyLiveAttempt: boolean; micOutputWanted: boolean; cameraWantedAndLive: boolean;
}): { audio: boolean; video: boolean; reason: 'no-session' | 'no-live-attempt' | 'publishing' };
export type LiveCaptureDeps = {
  acquireMic: (onTrackChanged: (t: MediaStreamTrack | null) => void) => MicHandle | null; // outputOnly, id 'live'
  acquireCamera: (onTrackChanged: (t: MediaStreamTrack | null) => void) => CameraHandle | null; // id 'live'
  audioContext: () => AudioContext | null;
  workletModuleUrl: string;
  makeCanvas: (w: number, h: number) => { drawImage(b: ImageBitmap): void; rgba(): Uint8ClampedArray };
  timers: SamplerTimers;
};
export class LiveCapture implements LiveSender { constructor(deps: LiveCaptureDeps); }
```

`LiveLinksBindings` gains `sender: LiveSender`, `micOutputWanted: () => boolean` (`mic.wanted || mic.includeSystemAudio`) and `cameraWantedAndLive: () => boolean`. `makeFakeDeps` gives a recording `FakeLiveSender`. `StreamsStoreDeps` gains `liveSender?: LiveSender`. `static connect` builds the `LiveCapture`. A store with no `liveSender` uses a sender that does nothing.

Behavior. `tick()` ends with `decideLivePublishing` and `sender.reconcile`. When the `video` answer changes, `LiveLinks` calls `session.setPublishing({ audio: true, video })`. `LiveCapture` audio: acquire the output track, start `VoiceCapture`, and call `session.pushAudio(pcm)` for each 960-sample block. A track swap calls `replaceTrack`. An ended or absent track pushes nothing. Video: `FilmstripSampler.start(track, 1000 / LIVE_VIDEO.fps, ...)`. Each bitmap is drawn to the canvas with a centered cover fit at 640x360 and read as RGBA. The RGBA is converted into one reused I420 buffer and pushed. Then the bitmap is closed. `reconcile` with a kind turned off stops that kind and releases its handle.

- [ ] **Step 1: Write the failing tests**

`live-capture.test.ts`: the `decideLivePublishing` table, one row per reason, plus "camera wanted and live but no live attempt gives video false". With fake deps (a fake sampler callback and a fake canvas returning a fixed RGBA buffer): one sample makes one `pushVideo` of `i420Bytes(640, 360)` bytes with width 640 and height 360. `reconcile({ audio: false, video: false })` releases both handles. An ended microphone track pushes nothing.

Wiring suite:

```ts
it('captures only while a link attempts iroh-live', ...);      // sender.calls: off, then { audio: true, video: false }
it('publishes video when the camera is on and a link attempts iroh-live', ...); // session.publishing.at(-1)
it('stops capture when the last live attempt ends', ...);
```

- [ ] **Step 2: Run and see them fail**

Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement**

Add `live-capture.ts` to `PINNED_FILES`.

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-capture.ts ui/src/live-links.ts ui/src/streams-store.ts ui/src/store-deps.ts ui/src/store-deps.testing.ts ui/src/__tests__
git commit -m "feat(live): the send path, from the microphone output and the camera"
```

### Task 14: the receive path

**Files:**
- Create: `ui/src/live-playout.ts`, `ui/src/__tests__/live-playout.test.ts`, `ui/src/room/elements/peer-live-video.ts`, `ui/src/__tests__/peer-live-video.test.ts`
- Modify: `ui/src/live-links.ts`, `ui/src/streams-store.ts`, `ui/src/store-deps.ts`, `ui/src/store-deps.testing.ts`, `ui/src/transport/carrier-stats-policy.ts`
- Test: `ui/src/__tests__/streams-store-wiring.test.ts`, `ui/src/transport/__tests__/carrier-stats-policy.test.ts`

**Interfaces:**
- Consumes: `decidePlayout` (signals-media), `i420ToRgba`.
- Produces:

```ts
export const LIVE_PLAYOUT_JITTER_S = 0.04; // playout smoothing on top of the native player's hold. Not liveness.
export const LIVE_PLAYOUT_DRIFT_S = 0.12;  // how far the schedule can run ahead before a block is dropped. Not liveness.
export type LiveAudioOut = {
  play(peer: string, samples: Float32Array): void;
  setMuted(peer: string, muted: boolean): void;
  level(peer: string): number | undefined; // peak of the last block, 0..1
  drop(peer: string): void;
};
export class LivePlayout implements LiveAudioOut { constructor(audioContext: () => AudioContext | null); }
```

- Produces, on `LiveLinks`: `onVideo(peer: string, cb: (frame: RawVideoFrame) => void): () => void` (one listener set per peer, the frame is valid only during the call). `LiveLinksBindings` gains `audioOut: LiveAudioOut`. `StreamsStoreDeps` gains `liveAudioOut?: LiveAudioOut`. `static connect` builds `new LivePlayout(() => micSource.ensureAudioContext())`.
- Produces: `MeterLevelInputs` gains `liveLevel: number | undefined` and `lastLiveAudioMs: number | undefined`. `MeterLevel.reason` gains `'live-fresh' | 'live-stale'`. With carrier `live`, the level is `liveLevel` within `SIGNALS_LEVEL_HOLD_MS` of the block, else 0. `toggleSoftMute` also calls `audioOut.setMuted`.
- Produces: `<peer-live-video>` with properties `agentPubKeyB64` and `streamsStore`. It subscribes in `connectedCallback` and releases in `disconnectedCallback`. It sizes its canvas to the frame and paints with `putImageData`. Its host style matches `peer-filmstrip`'s host block, and the canvas uses `object-fit: cover`.

Behavior. Each `audio` event of the current subscription calls `audioOut.play(peer, samples)`. `LivePlayout.play` copies the block into an `AudioBuffer` (48 kHz, mono). It asks `decidePlayout(head, ctx.currentTime, 0.02, LIVE_PLAYOUT_JITTER_S, LIVE_PLAYOUT_DRIFT_S)` and starts a source at the answer. The source of a muted peer is not connected to the destination. A `drop` answer plays nothing. Every reset arm that clears the handle also calls `audioOut.drop(peer)`.

- [ ] **Step 1: Write the failing tests**

`live-playout.test.ts`, with a fake context that records `start(at)` calls: three blocks in a row are scheduled 20 ms apart. A muted peer's source is not connected. `level` is the block's peak. With the head more than jitter plus drift ahead, a block is not started.

`peer-live-video.test.ts` (jsdom, a stubbed 2D context): one frame of 4x2 sets the canvas to 4x2 and calls `putImageData` once. Removing the element releases the listener (`onVideo`'s unsubscribe was called). Add the element to `view-teardown-symmetry.test.ts` in the same form as the overlay block.

Wiring suite: an `audio` event reaches the fake `audioOut` with the peer's key. `toggleSoftMute` reaches `audioOut.setMuted`. `audioLevelFor` returns the fake's level while the carrier is `live`. `decideMeterLevel` table: two new rows.

- [ ] **Step 2: Run and see them fail**

Expected: FAIL, the modules do not exist.

- [ ] **Step 3: Implement**

Add `live-playout.ts` to `PINNED_FILES`.

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/live-playout.ts ui/src/room/elements/peer-live-video.ts ui/src/live-links.ts ui/src/streams-store.ts ui/src/store-deps.ts ui/src/store-deps.testing.ts ui/src/transport ui/src/__tests__
git commit -m "feat(live): audio playout and the tile canvas for received media"
```

### Task 15: what the user sees

**Files:**
- Modify: `ui/src/types.ts`, `ui/src/peer-link-policy.ts`, `ui/src/peer-tile-policy.ts`, `ui/src/streams-store.ts`, `ui/src/room/room-view.ts`, `ui/src/room/elements/agent-connection-status-icon.ts`, `ui/src/intent-diff-policy.ts`
- Test: `ui/src/__tests__/peer-link-policy.test.ts`, `peer-tile-policy.test.ts`, `peer-tile-render-pins.test.ts`, `connection-menu.test.ts`, `intent-diff-policy.test.ts`

**Interfaces:**
- Produces: `AudioLinkState` gains `'live'`. `PeerLinkSnapshot.carrier` gains `'live'`. `AudioLinkInputs` gains `liveCarrier: boolean` and `lastLiveAudioMs: number | undefined`. `decideAudioLink` gains one arm after the WebRTC arm. If the carrier is live and audio arrived within `mediaLiveWindowMs`, it returns `'live'`.
- Produces: `PeerTileInputs` gains `liveCarrier: boolean` and `liveVideoFlowing: boolean` (the last frame is within `MEDIA_LIVE_WINDOW_MS`). `PeerTileState.background` gains `'live'`. `describeIntentDiffs` counts a connected live link as a connected media link (`webrtcConnectedCount` is renamed `mediaConnectedCount`).
- Produces: `StreamsStore.canUseLiveMedia` (true iff `deps.liveMedia`), `StreamsStore.livePathFor(peer): 'direct' | 'relay' | 'unknown' | undefined`.

Rules. Background: `'video'` as before. If `liveCarrier && liveVideoFlowing && peerCameraMayBeOn` holds, the next arm gives `'live'`. Then come the filmstrip and avatar arms. Audio is `'live'` (flowing) for the audio link `'live'`. With `peerCameraOn === true`, background `'avatar'` and `liveCarrier`, the status line after the grace is the existing `CONNECTING_VIDEO_COPY`, reason `video-waiting-live`. Every exhaustive `switch` over `AudioLinkState` gains the arm.

room-view: for the background `'live'`, `_renderPeerTile` renders `<peer-live-video>` in the slot of `<peer-filmstrip>` and hides the avatar. `filmstripVideoExpected` is false while the carrier is live. The details overlay shows `audio: live (iroh-live, direct)` or `(iroh-live, relayed)` from `livePathFor`, in the same line that shows `(webrtc)`. If `canUseLiveMedia` is true, the connection menu shows a second row. Its label is "Media connections try". Its buttons are "WebRTC first" and "iroh-live first", wired to `setMediaPreference`. If `canUseLiveMedia` is true, the first row's "WebRTC" button reads "Media connections". "Signals" keeps its label.

- [ ] **Step 1: Write the failing tests**

`peer-tile-policy.test.ts`: rows for the background `'live'`, for live audio with the peer muted, and for `video-waiting-live`. The existing negative grep runs over the whole file and still finds no carrier name in any status line. `peer-tile-render-pins.test.ts`: a pin that the `'live'` background maps to `<peer-live-video>`. `peer-link-policy.test.ts`: `decideAudioLink` live rows, and `buildPeerLinkSnapshot` gives carrier `'live'`. `connection-menu.test.ts`: the preference row is absent without the seam, present with it, and a click calls `setMediaPreference('live-first')`. `intent-diff-policy.test.ts`: the banner case `carrier-down-media-on-webrtc` also holds with one connected live link and no WebRTC link.

- [ ] **Step 2: Run and see them fail**

Expected: FAIL on the new rows.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/types.ts ui/src/peer-link-policy.ts ui/src/peer-tile-policy.ts ui/src/intent-diff-policy.ts ui/src/streams-store.ts ui/src/room ui/src/__tests__
git commit -m "feat(live): the tile, the details overlay and the preference in the connection menu"
```

### Task 16: stats

**Files:**
- Modify: `ui/src/carrier-stats-log.ts`, `ui/src/logging.ts`, `ui/src/streams-store.ts`, `ui/src/transport/carrier-stats-policy.ts`
- Test: `ui/src/__tests__/carrier-stats-log.test.ts`, `ui/src/transport/__tests__/carrier-stats-policy.test.ts`, the wiring block `the periodic stats record`

**Interfaces:**
- Produces: `PeerStatsRecord.carrier` gains `'live'`, and the record gains

```ts
live: {
  path: 'direct' | 'relay' | 'unknown'; rendition: string | null; decoder: string | null;
  fps: number | null;            // received video frames per second over the record window
  delayMs: number | null;        // the player's playout delay
  videoFrames: number; videoDropped: number; videoFailed: number;
  audioBlocks: number; audioDropped: number;
  peerRx: LiveRxState | null;
} | null;
```

- Produces: `formatPeerStats` adds the part `live path=<p> rend=<r> dec=<d> fps=<n> delay=<ms> vf=<frames>/<dropped>/<failed> ab=<blocks>/<dropped> prx=<state>`. `SeatStatsRecord` gains `live: { enc: string | null; srcFps: number | null; videoPushed: number; audioPushed: number; pushErrors: number; skipped: number } | null`, formatted as `live enc= src= vp= ap= err= skip=`. `LiveLinks` polls `session.stats()` in `checkHealth` and keeps the last answer.
- Produces: `statsForPeer` with carrier `live` returns `rttMs: null`, `jitterMs: null`, `lossPercent: null`. The seam reports none of the three.

The decoder name carries hardware or software as the wrapper reports it (for example `openh264`). The record has no bitrate (decision 12). Document both formats on the event types in `logging.ts`.

- [ ] **Step 1: Write the failing tests**

`carrier-stats-log.test.ts`: a format test for each new part, and the room-size test still holds under 75% of the diagnostic budget with every peer on live. Wiring: a record for a live-carried peer holds `carrier=live` and `path=direct`, and `fps` is the frame count difference over the window.

- [ ] **Step 2: Run and see them fail**

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the ui suite and `tsc`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/carrier-stats-log.ts ui/src/logging.ts ui/src/streams-store.ts ui/src/live-links.ts ui/src/transport ui/src/__tests__
git commit -m "feat(live): the live part of the stats record"
```

### Task 17: the gate, the documents and the run instructions

**Files:**
- Modify: `ui/src/transport/types.ts` (header comment), `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, `CLAUDE.md`, `crates/weave-live-bridge/README.md`, `ui/live-bridge/live-bridge.e2e.test.ts`

- [ ] **Step 1: Extend the end-to-end test**

In `ui/live-bridge/live-bridge.e2e.test.ts`, add `an audio-only origin connects a reader`: seat A opens, sets its audience and `setPublishing({ audio: true, video: false })`, and pushes nothing. Seat B's subscription reaches `connected` within 30 s. Decision 11 depends on this.

Run: `nix develop .#tauriLive -c npm run test:live-bridge`
Expected: PASS. If the reader stays `connecting`, stop and report: decision 11 is then wrong, and `LiveCapture` must push silence from the session's start.

- [ ] **Step 2: Correct the header comment of `ui/src/transport/types.ts`**

Replace the sentence about a future QUIC carrier with: iroh-live is a carrier and is not a `PeerTransport`, because this interface is shaped for SDP signals and `MediaStream`s. Name `ui/src/live-links.ts`.

- [ ] **Step 3: Sync the spec**

In Section 7.3 and Section 10, replace the capability with decision 1. Write decisions 2 to 13 where each belongs (7.3, 7.4, 7.5). In Section 8, mark Stage 3 landed with its parts. Mark Stage 1 item 10 and Stage 2 items 1 to 8 done, each with the test that shows it. Mark items 9 and 10 as waiting for Stage 6a. In Section 10, add: `webrtcDisabled` now covers both media carriers. A host without WebRTC declares no `sdp-fsm` capability. A link moves through signals on a preference change. In Section 12, list what Step 5 did not run.

- [ ] **Step 4: Sync `CLAUDE.md`**

Extend the iroh-live bullet with a dated Stage 3 record. Name each authority with its file and its test: `decideCarrier`, `decideLiveEligibility`, `decideMediaAttempt`, `LiveLinks`, the `live` cleanup rows, the two reset arms. Add the `StreamsStoreDeps` members to the deps sentence of the Post-Phase 6 bullet. No counts.

- [ ] **Step 5: Run the gates**

Run: `nix develop -c npm run verify`, then `nix develop .#tauriLive -c npm run test:weave-live`, then `nix develop .#tauriLive -c npm run test:live-bridge`.
Expected: each exits 0.

- [ ] **Step 6: Commit**

```bash
git add ui/src/transport/types.ts docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md CLAUDE.md crates/weave-live-bridge/README.md ui/live-bridge/live-bridge.e2e.test.ts
git commit -m "docs: iroh-live Stage 3, the Presence carrier"
```

- [ ] **Step 7: Give the owner the two-seat run**

The run is the owner's. Report these steps and what each shows:

1. `nix develop .#tauriLive -c npm run start:standalone:live`, two seats, one room, both with "iroh-live first". The tiles show video. The details overlay names iroh-live and the path.
2. Mute and unmute. Turn the camera off and on. Leave and rejoin with one seat.
3. Set one seat to "Signals". The link moves to signals on both seats.
4. Export the log. A `CarrierStats` record holds `carrier=live`.

## Not in this plan

- The Moss binding (Stage 4), the field run (Stage 5) and the measurements (Stages 6a and 6b).
- Screen share over iroh-live.
- A second session after a lost one (decision 9).
- Stage 2 review items 11 to 15, which wait for the release build that turns the feature on.
