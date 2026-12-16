# Room Hearth Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each Presence room gets a Hearth side panel: text with acks and resend, history kept on the device, mentions, pasted images, file offers, and dictation.

**Architecture:** The pure parts of the Moss Hearth are copied into `ui/src/hearth/` and put on the injected clock. One owner class, `RoomHearth`, runs them over an injected `HearthHost` record. Messages ride `ModuleData` with module id `hearth`. The elements are written for Presence and mounted as a third tab of the room side panel.

**Tech Stack:** TypeScript 4, Lit, Shoelace, svelte stores (`@holochain-open-dev/stores`), `@lit/localize`, vitest (node, and jsdom per file), IndexedDB.

**Spec:** `docs/superpowers/specs/2026-12-15-room-hearth-design.md`. Read it before any task.

## Global Constraints

- Work in the worktree `../presence-room-hearth`, branch `feat/room-hearth`. Never rebase it. To take trunk, merge.
- Run every command that needs dependencies with `nix develop -c`, from the repository root unless a step says `ui/`.
- The Moss source is `/home/eric/code/metacurrency/holochain/moss` at commit `3ae5522c`. Read files there with `git -C <moss> show 3ae5522c:<path>`, not from the working tree, which can be on another branch.
- A copied file starts with a header that names its Moss source path and `3ae5522c`, and says what changed (clock, names). A copied test keeps every assertion.
- In copied code, rename `Foyer*` to `Hearth*` and `foyer` to `hearth`. Replace every `Date.now()`, `setTimeout`, `setInterval` with the injected `Clock` (`ui/src/clock.ts`).
- Every non-element file in `ui/src/hearth/` is added to `PINNED_FILES` in `ui/src/__tests__/no-ambient-clock.test.ts` with `FULL_PATTERNS`, in the task that creates it.
- No DNA, zome, `SIGNAL_MSG_TYPES` or `fixtures/wire-contract.json` change.
- Message text, file names and nicknames never reach `PresenceLogger` or `console`. Log counts and states only.
- No file under `ui/src/hearth/` imports `StreamsStore`, `RoomStore` or `@theweave/api`. Only `hearth-host.ts` and `ui/src/host/` touch those.
- Decisions are pure functions: snapshot in, tagged union with a `reason` out, table tests, no mocks. Copy the shape of `ui/src/transport/media-event-policy.ts`.
- A mock that guards a rule has a negative control: a test that fails when the rule is removed.
- UI strings go through `msg()`. Hover text is an `sl-tooltip`. An icon-only button has an `aria-label`.
- No attribution lines in commits. Stage files by name, never `git add -A`. One commit per task step that says "Commit".
- Each task ends with `nix develop -c npm run verify` green.
- After each task, a session that did not write it reviews the diff (working agreement 9).

Constants, with the values the spec fixes:

| Name | Value | File |
|---|---|---|
| `HEARTH_MODULE_ID` | `'hearth'` | `hearth-payload.ts` |
| `MAX_MESSAGE_CHARACTERS` | 2000 | `hearth-payload.ts` |
| `MAX_RECEIVED_CHARACTERS` | 10_000 | `hearth-payload.ts` |
| `MAX_CLOCK_DIFFERENCE_MS` | 24 h | `hearth-payload.ts` |
| `HEARTH_PING_INTERVAL_MS` | 8000 | `hearth-reach-policy.ts` |
| `HEARTH_REACHABLE_MS` | 26_000 | `hearth-reach-policy.ts` |
| `RESEND_AFTER_MS` / max | 5000 / 300_000 | `hearth-unconfirmed.ts` |
| `DEFAULT_RETENTION_DAYS` / `MAX_RETENTION_DAYS` | 1 / 30 | `hearth-history.ts` |
| `MAX_STORED_MESSAGES` / `_CHARACTERS` / `_IMAGES` | 500 / 200_000 / 100 | `hearth-history.ts` |
| `MAX_IMAGE_SIDE` / `MAX_IMAGE_DATA_URL_LENGTH` | 1280 / 500_000 | `hearth-attachment.ts` |
| `HEARTH_IMAGE_MAX_BYTES` | 300_000 | `hearth-attachment.ts` |
| `HEARTH_IMAGE_SIGNALS_MAX_BYTES` / side | 60_000 / 640 | `hearth-attachment.ts` |
| `MAX_FILE_BYTES` | 100_000_000 | `hearth-attachment.ts` |
| `HEARTH_FILE_CHUNK_BYTES` | 131_072 | `hearth-file-pacing.ts` |
| `HEARTH_FILE_SIGNALS_CHUNK_BYTES` | 16_384 | `hearth-file-pacing.ts` |
| `HEARTH_FILE_SIGNALS_GAP_MS` | 250 | `hearth-file-pacing.ts` |
| `HEARTH_FILE_WINDOW` / on signals | 4 / 1 | `hearth-file-pacing.ts` |

## Review Focus

1. A peer sends a `Msg` whose attachment is an SVG data URL, a 5000 px WebP, or a file named `../../x` or with a right-to-left override. Expected: dropped or cleaned, never rendered raw. Test in Task 1.
2. A peer sends `<script>` or `<img onerror>` as text. Expected: shown as text. Test in Task 5.
3. A peer that never sends a Hearth chunk (older build, Hearth off). Expected: no `Msg` and no resend goes to it, ever. Test in Task 4.
4. A peer sends `FileReq` with a negative offset, a length of 50 MB, or a `fileId` we never offered. Expected: `FileGone` or no answer, no throw, no unbounded read. Test in Task 8.
5. The sender of a file goes away in the middle. Expected: the download ends in an error state with Retry, not a spinner that never ends. Test in Task 8.
6. `localStorage` is full or IndexedDB cannot open. Expected: sending and receiving still work, history is skipped. Test in Task 3.
7. Enter while the mention popup is open, and Enter that confirms an IME composition. Expected: neither sends. Test in Task 6.

---

### Task 1: Wire parse and attachment checks

**Files:**
- Create: `ui/src/hearth/hearth-payload.ts`, `ui/src/hearth/hearth-attachment.ts`, `ui/src/hearth/webp-size.ts`
- Create: `ui/src/hearth/__tests__/hearth-payload.test.ts`, `hearth-attachment.test.ts`, `hearth-wire-fixture.test.ts`
- Create: `fixtures/hearth-wire.json`
- Modify: `ui/src/__tests__/no-ambient-clock.test.ts`

Sources: Moss `src/renderer/src/groups/foyer-payload.ts`, `foyer-attachment.ts`, `webp-size.ts` and their tests.

**Interfaces, produces:**

```ts
// hearth-attachment.ts
export type ImageAttachment = { kind: 'image'; dataUrl: string; width: number; height: number };
export type FileOffer = { kind: 'file'; fileId: string; name: string; size: number; sha256: string };
export type Attachment = ImageAttachment | FileOffer;
export function parseAttachment(value: unknown): Attachment | undefined;
export function cleanFileName(name: string): string;
export function fallbackText(a: Attachment): string;
export function decideImageLimits(i: { anyTargetOnSignalsMedia: boolean }):
  { maxSide: number; maxBytes: number; reason: 'signals-media-target' | 'default' };

// hearth-payload.ts
export type HearthChunk =
  | { t: 'Msg'; created: number; text: string; attachment?: Attachment }
  | { t: 'Ack'; created: number }
  | { t: 'Ping'; created: number }
  | { t: 'FileReq'; fileId: string; transferId: string; offset: number; length: number }
  | { t: 'FileChunk'; transferId: string; offset: number; bytes: string }
  | { t: 'FileGone'; transferId: string };
export function parseHearthChunk(value: unknown, now: number): HearthChunk | undefined;
```

`parseHearthChunk` takes the already-decoded `chunk` object (the `ModuleData` payload is JSON-parsed by the host), so it does not parse a string as the Moss function does. Rules beyond Moss: `transferId` and `fileId` match `/^[\w-]{1,64}$/`. `offset` is an integer in `0..MAX_FILE_BYTES`. `length` is an integer in `1..HEARTH_FILE_CHUNK_BYTES`. `bytes` is base64 of at most `HEARTH_FILE_CHUNK_BYTES` decoded bytes. `now` is a required argument.

- [ ] **Step 1:** Copy the three Moss tests, adapted to the object input and `t` tag. Add table rows for the three file shapes (each bound: one legal row, one row past the bound) and for Review Focus 1. Add `decideImageLimits` rows: `{true}` → `640 / 60_000 / 'signals-media-target'`, `{false}` → `1280 / 300_000 / 'default'`.
- [ ] **Step 2:** Write `fixtures/hearth-wire.json` with one example of each of the six shapes under keys `msg`, `msgWithImage`, `msgWithFile`, `ack`, `ping`, `fileReq`, `fileChunk`, `fileGone`. `hearth-wire-fixture.test.ts` asserts that each parses and that `Object.keys` of the parse result equals the fixture's keys in both directions.
- [ ] **Step 3:** Run `nix develop -c npx vitest run src/hearth` in `ui/`. Expected: FAIL, modules not found.
- [ ] **Step 4:** Implement the three files.
- [ ] **Step 5:** Add the three files to `PINNED_FILES`. Run the same command plus `src/__tests__/no-ambient-clock.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(hearth): wire parse and attachment checks`.

### Task 2: Stream, resend, reach

**Files:**
- Create: `ui/src/hearth/hearth-stream.ts`, `hearth-unconfirmed.ts`, `hearth-reach-policy.ts`
- Create tests: `ui/src/hearth/__tests__/hearth-stream.test.ts`, `hearth-unconfirmed.test.ts`, `hearth-reach-policy.test.ts`

Sources: Moss `groups/stream.ts`, `foyer-unconfirmed.ts` and `foyer-unconfirmed.test.ts`.

**Interfaces, consumes:** `HearthChunk`, `Attachment` (Task 1). `Clock` (`ui/src/clock.ts`).

**Interfaces, produces:**

```ts
// hearth-stream.ts — agents are AgentPubKeyB64 strings throughout, not byte keys
export type HearthMessage = {
  created: number; text: string; attachment?: Attachment;
  from: AgentPubKeyB64; received: number;
};
export class HearthStream {
  messages: Readable<HearthMessage[]>;            // sorted by created
  acks: Readable<Record<number, AgentPubKeyB64[]>>;
  addMessage(m: HearthMessage): boolean;          // false for a repeat
  addAck(created: number, from: AgentPubKeyB64): void;
  setAttachment(created: number, a: Attachment): void;
  removeReceivedBefore(time: number): boolean;
  findMessage(created: number): HearthMessage | undefined;
}

// hearth-unconfirmed.ts
export class UnconfirmedMessages {
  constructor(clock: Clock,
    resend: (peer: AgentPubKeyB64, created: number) => Promise<void> | undefined);
  sent(peer: AgentPubKeyB64, created: number): void;
  confirmed(peer: AgentPubKeyB64, created: number): void;
  heardFrom(peer: AgentPubKeyB64): void;
  stop(): void;
}

// hearth-reach-policy.ts
export type HearthScope = 'room';
export function reachableAgents(lastHeard: ReadonlyMap<AgentPubKeyB64, number>, now: number): AgentPubKeyB64[];
export function decideHearthTargets(s: {
  scope: HearthScope; reachable: AgentPubKeyB64[]; blocked: AgentPubKeyB64[]; me: AgentPubKeyB64;
}): { targets: AgentPubKeyB64[]; reason: 'room-reachable' | 'nobody-reachable' };
```

- [ ] **Step 1:** Write the tests. For the fake clock, use the one `ui/src/store-deps.testing.ts` exports if it advances timers. If it does not, make `ui/src/hearth/__tests__/fake-clock.ts`, a `Clock` with `advance(ms)`. Cases:
  - Stream: a repeat `created` returns false.
  - Stream: `removeReceivedBefore` drops the message and its acks.
  - Unconfirmed: the copied Moss cases, on the fake clock.
  - Reach: an agent heard 25_999 ms ago is reachable, and one heard 26_000 ms ago is not.
  - Reach: a blocked agent and `me` are never targets.
  - Reach: an empty set gives `'nobody-reachable'`.
  - Reach: the function has a `switch (s.scope)` with a `never` default.
- [ ] **Step 2:** Run in `ui/`: `nix develop -c npx vitest run src/hearth`. Expected: FAIL.
- [ ] **Step 3:** Implement. Add the three files to `PINNED_FILES`.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(hearth): stream, resend and reach policy`.

### Task 3: History and storage

**Files:**
- Create: `ui/src/hearth/hearth-history.ts`, `hearth-storage.ts`, `hearth-image-store.ts`
- Create tests: `ui/src/hearth/__tests__/hearth-history.test.ts`, `hearth-storage.test.ts`

Sources: Moss `foyer-history.ts`, `foyer-history-storage.ts`, `foyer-image-store.ts` and their three tests.

**Interfaces, consumes:** `HearthStream`, `HearthMessage` (Task 2). `KeyValueStore` (`ui/src/store-deps.ts`).

**Interfaces, produces:**

```ts
// hearth-history.ts
export type HearthCut = { from: number; to: number };
export interface HearthHistoryStorage {   // same members as Moss FoyerHistoryStorage
  load(): StoredHearth | undefined; save(v: StoredHearth): void;
  loadLastAlive(): number | undefined; saveLastAlive(v: number): void;
  retentionDays(): number;
  images: { put(created: number, i: ImageAttachment): Promise<void>;
            get(created: number): Promise<ImageAttachment | undefined>;
            keepOnly(created: number[]): Promise<void> };
}
export class HearthHistory {
  constructor(stream: HearthStream, storage: HearthHistoryStorage, now: number);
  cuts: Readable<HearthCut[]>;
  beat(now: number): void; save(): void; stop(): void;
}
export type HearthTimelineItem =
  | { type: 'message'; message: HearthMessage; beforeCut: boolean }
  | { type: 'cut'; cuts: HearthCut[] };
export function hearthTimeline(messages: HearthMessage[], cuts: HearthCut[]): HearthTimelineItem[];

// hearth-storage.ts
export const HEARTH_RETENTION_KEY = 'hearthRetentionDays';
export function hearthRetentionDays(store: KeyValueStore): number;      // clamp 1..30, default 1
export function setHearthRetentionDays(store: KeyValueStore, days: number): void;
export function hearthHistoryStorage(store: KeyValueStore, images: HearthImageStore, roomKey: string): HearthHistoryStorage;
export function removeExpiredHearthHistories(store: Storage, images: HearthImageStore, now: number): void;
```

The cut threshold is `HEARTH_REACHABLE_MS - HEARTH_PING_INTERVAL_MS`. `beat` and the constructor take `now` as a required argument. Keys: `hearthHistory#<roomKey>`, `hearthLastAlive#<roomKey>`. Retention is one key for all rooms. `hearth-image-store.ts` opens its own IndexedDB database `presence-hearth`, store `images`, key `[roomKey, created]`. It takes the `IDBFactory` as a constructor argument, as `ui/src/room/transcripts/store.ts` does, so that a missing factory gives a store whose calls reject.

- [ ] **Step 1:** Copy the Moss history and storage tests with the renames. Add. Cases:
  - Retention 0, 31 and `'x'` clamp to 1, 30 and 1.
  - A `save` that throws and an image store whose calls reject do not stop `addMessage` or `beat` (Review Focus 6).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Add the non-element files to `PINNED_FILES`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(hearth): history, cuts and retention`.

### Task 4: `RoomHearth` and the host record (text)

**Files:**
- Create: `ui/src/hearth/hearth-host.ts`, `room-hearth.ts`, `hearth-host.testing.ts`
- Create tests: `ui/src/hearth/__tests__/room-hearth.test.ts`, `room-hearth-pair.test.ts`, `hearth-host.test.ts`

**Interfaces, consumes:** everything from Tasks 1 to 3. `RoomClient.onSignal` and `RoomClient.sendMessage(toAgents, 'ModuleData', JSON.stringify({ moduleId, chunk }))` (`ui/src/room/room-client.ts`). `PresenceLogger.logCustomMessage` (`ui/src/logging.ts`).

**Interfaces, produces:**

```ts
// hearth-host.ts
export interface HearthHost {
  myPubKey: AgentPubKeyB64;
  roomKey: string;
  clock: Clock;
  send(to: AgentPubKeyB64[], chunk: HearthChunk): Promise<void>;
  onChunk(listener: (from: AgentPubKeyB64, chunk: unknown) => void): () => void;
  isBlocked(agent: AgentPubKeyB64): boolean;
  roomAgents(): AgentPubKeyB64[];
  signalsMediaTargets(): AgentPubKeyB64[];
  storage: HearthHistoryStorage;
  retention: { get(): number; set(days: number): void };
  dictation?: HearthDictation;                 // type added in Task 10
  saveFile?(name: string, bytes: Uint8Array): Promise<void>;   // used in Task 9
  log(line: string): void;
}
export type HearthHostSlots = { signalsMediaTargets: () => AgentPubKeyB64[] };
export function hearthHostFor(input: {
  roomClient: RoomClient; roomAgents: () => AgentPubKeyB64[]; roomKey: string;
  clock: Clock; local: Storage; session: KeyValueStore; idb: IDBFactory | undefined;
  log: (line: string) => void;
}): { host: HearthHost; slots: HearthHostSlots; dispose(): void };

// room-hearth.ts
export class RoomHearth {
  constructor(host: HearthHost);
  readonly stream: HearthStream;
  readonly history: HearthHistory;
  readonly reachable: Readable<AgentPubKeyB64[]>;
  readonly unread: Readable<{ count: number; mentioned: boolean }>;  // mentioned stays false until Task 6
  start(): void;                                 // subscribes, arms the ping, first ping at once
  stop(): void;                                  // idempotent, disarms everything
  sendText(text: string, attachment?: Attachment): Promise<void>;
  markRead(): void;
  setVisible(visible: boolean): void;            // while visible, unread stays 0
}
```

Rules that the signature does not determine:

- `hearthHostFor.onChunk` listens on `roomClient.onSignal`, keeps `type === 'Message' && msg_type === 'ModuleData'`, parses the payload with `parseSignalPayload`, and passes `chunk` on only when `moduleId === HEARTH_MODULE_ID`. `isBlocked` reads `session.getItem('blockedAgents')` on each call (the call writes that key).
- On a chunk: drop it if `isBlocked(from)`. Parse it. A parse failure counts for nothing. Any parsed chunk sets `lastHeard[from] = clock.now()`, calls `unconfirmed.heardFrom(from)` and `history.beat(clock.now())`.
- `Msg`: add to the stream with `received = clock.now()`, save history, answer with `Ack` to the sender only. A repeat is acked again and adds nothing to `unread`.
- `Ack`: `stream.addAck`, `unconfirmed.confirmed`.
- `sendText`: trims, refuses empty text with no attachment, cuts text at `MAX_MESSAGE_CHARACTERS`. `created = clock.now()`, raised by 1 while the stream already holds that `created` from us. The message enters our own stream first. Targets come from `decideHearthTargets`. With no target, nothing is sent and the message stays unconfirmed. The send is not awaited by the caller's UI state. A rejected send is logged as `HearthSend failed targets=<n>`.
- The ping goes to `host.roomAgents()` minus blocked, every `HEARTH_PING_INTERVAL_MS`, not awaited. `history.beat` runs on the same timer.
- A new agent in `reachable` gets one `Ping` at once (the Moss `announceTo`), so that it resends to us.

`hearth-host.testing.ts` exports `makeFakeHearthHost(overrides?)` with a fake clock, an in-memory storage, a `sent: Array<{ to, chunk }>` record and a `deliver(from, chunk)` method, and `wirePair(a, b)` that delivers each side's sends to the other with `from` set.

- [ ] **Step 1:** Write `room-hearth.test.ts`. Cases:
  - A `Msg` from a reachable peer is stored and acked to that peer only.
  - `sendText` goes only to agents that sent us a chunk within 26 s (Review Focus 3: an agent in `roomAgents()` that sent nothing gets pings and never a `Msg`, with a negative control that delivers one `Ping` from it and then expects the `Msg`).
  - An unconfirmed message is sent again after the peer's next chunk and 5 s.
  - Pings go out at 0, 8 and 16 s to all room agents.
  - A 30 s gap between beats records a cut.
  - A chunk from a blocked agent changes nothing.
  - `unread` counts while not visible and is 0 after `markRead`.
  - After `stop()` the fake clock holds no timer and a delivered chunk changes nothing.
  - Two `sendText` calls in the same millisecond get different `created`.
- [ ] **Step 2:** Write `room-hearth-pair.test.ts`: two `RoomHearth`s through `wirePair`. After one ping round, A's text is in B's stream and A's acks list B.
- [ ] **Step 3:** Write `hearth-host.test.ts` over a stub `RoomClient`. Cases:
  - A `ModuleData` with another module id is not passed on.
  - A malformed payload is not passed on.
  - `send` calls `sendMessage` with `'ModuleData'` and the JSON of `{ moduleId: 'hearth', chunk }`.
  - `dispose` unsubscribes.
- [ ] **Step 4:** Run. Expected: FAIL.
- [ ] **Step 5:** Implement. Add `room-hearth.ts` and `hearth-host.ts` to `PINNED_FILES`.
- [ ] **Step 6:** Run. Expected: PASS.
- [ ] **Step 7:** Commit: `feat(hearth): RoomHearth owner over the room's direct signals`.

### Task 5: The panel (text)

**Files:**
- Create: `ui/src/hearth/hearth-enabled.ts`, `ui/src/hearth/elements/hearth-panel.ts`, `hearth-stream-view.ts`, `hearth-input.ts`, `hearth-text.ts`, `hearth-time.ts`, `hearth-draft.ts`, `hearth-input-keys.ts`
- Create tests: `ui/src/hearth/__tests__/hearth-enabled.test.ts`, `hearth-panel-render.test.ts` (jsdom), and the copied `hearth-text`, `hearth-time`, `hearth-draft`, `hearth-input-keys` tests
- Modify: `ui/src/room/room-container.ts`, `ui/src/room/room-view.ts`, `ui/src/__tests__/view-teardown-symmetry.test.ts`

Sources: Moss `groups/elements/foyer-stream.ts`, `foyer-input.ts` (for behavior, not for copying whole), and `foyer-text.ts`, `foyer-time.ts`, `foyer-draft.ts`, `foyer-input-keys.ts` with their tests (copied).

**Interfaces, consumes:** `RoomHearth`, `hearthHostFor` (Task 4). `PresenceHost.kind`, `ProfilesView` via `profilesViewContext` (`ui/src/host/host.ts`). `avatar-with-nickname` (`ui/src/room/elements/`).

**Interfaces, produces:**

```ts
// hearth-enabled.ts
export const HEARTH_ENABLED_IN_MOSS_KEY = 'hearthEnabledInMoss';
export function hearthEnabled(kind: 'moss' | 'standalone', store: KeyValueStore):
  { enabled: boolean; reason: 'standalone' | 'moss-switch-on' | 'moss-default-off' };

// elements/hearth-panel.ts — <hearth-panel .hearth=${RoomHearth}>
// The one property is `hearth`. It reads profiles from profilesViewContext and nothing else.
// room-container.ts
//   roomHearth: RoomHearth | undefined  — public, set before room-view renders
```

Rules:

- `room-container.ts` builds the hearth after the `RoomStore` exists and before `StreamsStore.connect`, only if `hearthEnabled(...)`. It fills `slots.signalsMediaTargets` with a function that reads the store's `_signalsTargets` once the store exists. It calls `removeExpiredHearthHistories` once at that point. Its `disconnectedCallback` calls `roomHearth.stop()` and `dispose()`. A hearth built while the container was removed during connect is stopped (follow the existing guard for the logger).
- `room-view.ts`: `_panelMode` gains `'hearth'`. `_effectivePanelMode()` returns `'hearth'` only when the container has a hearth; otherwise it falls to the existing rule. A tab "Hearth" renders iff the hearth exists. A toolbar button (class `toggle-btn`, in `renderToggles`) opens the side panel on that tab and shows `unread.count` as a badge, with class `mentioned` when `unread.mentioned`. While the Hearth tab is the shown tab, room-view calls `hearth.setVisible(true)`, else `false`.
- The panel's `⋮` menu has "Keep messages for" with choices 1, 3, 7, 14, 30 days, written through `host.retention`. For this, `RoomHearth` exposes `retention` as a pass-through of `host.retention`.
- In Moss, the room settings panel (`renderAttachmentPanelContent`, case `'settings'`) gains a switch "Room Hearth" bound to `HEARTH_ENABLED_IN_MOSS_KEY`, with the line "Applies the next time you join a room." The panel's `⋮` menu gains "Turn off the room Hearth" in Moss, which writes the key and shows the same line.
- The stream view renders `hearthTimeline`. A message row shows the avatar and name, the time, the text through `hearth-text.ts` (text nodes and links only), and the ack state: no mark while unconfirmed, one mark when some reachable peer confirmed, two when all currently reachable peers did. A tooltip on the mark lists who confirmed. A cut row says "Could not receive from HH:MM to HH:MM". With nobody reachable, a line above the input says "Nobody else is here now. Messages reach only people who are here."
- The view scrolls to the newest message when one arrives and the view was already at the bottom.
- Elements subscribe in `connectedCallback` and release in `disconnectedCallback` themselves. Do not use `StoreSubscriber` (it does not resubscribe after a `repeat()` move; see the annotations overlay).

- [ ] **Step 1:** Write `hearth-enabled.test.ts`. Cases:
  - Standalone → enabled.
  - Moss with no key → off, `'moss-default-off'`.
  - Moss with `'true'` → on.
- [ ] **Step 2:** Write `hearth-panel-render.test.ts` (jsdom, a real `RoomHearth` over `makeFakeHearthHost`). Cases:
  - A delivered `Msg` with text `<img src=x onerror=alert(1)>` renders no `img` element and its text content equals the input (Review Focus 2, with a negative control that asserts `unsafeHTML` of the same string does make an `img`).
  - Typing and Enter calls `sendText` once and clears the input.
  - Shift+Enter does not send.
  - A cut renders its row.
  - Removal from the DOM releases every subscription (count the stream's subscribers).
- [ ] **Step 3:** Add to `ui/src/__tests__/view-teardown-symmetry.test.ts`: room-view with a hearth releases its `unread` subscription on disconnect. Add a source pin in `hearth-panel-render.test.ts` that `room-view.ts` renders the Hearth tab only inside a check of the container's hearth.
- [ ] **Step 4:** Run. Expected: FAIL.
- [ ] **Step 5:** Implement the policy, the elements and the two modifications.
- [ ] **Step 6:** Run `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 7:** Run `nix develop -c npm run start:standalone` is the owner's check, not yours. Write in the commit body that the panel was not seen in a browser.
- [ ] **Step 8:** Commit: `feat(hearth): room side panel with text, acks and history`.

### Task 6: Mentions

**Files:**
- Create: `ui/src/hearth/hearth-mentions.ts`, `ui/src/hearth/elements/hearth-mention-popup.ts`
- Create tests: copied `hearth-mentions.test.ts`; additions to `hearth-panel-render.test.ts` and `room-hearth.test.ts`
- Modify: `ui/src/hearth/elements/hearth-input.ts`, `hearth-stream-view.ts`, `ui/src/hearth/room-hearth.ts`, `ui/src/hearth/hearth-host.ts`

Sources: Moss `elements/foyer-mentions.ts` and its test; the popup behavior of `foyer-input.ts` and `foyer-input-keys.ts`.

**Interfaces, produces:**

```ts
export function mentions(text: string, nickname: string): boolean;        // Moss rule: '@Anna' does not match 'Ann'
// HearthHost gains:
//   myNickname(): string | undefined;
//   nicknameOf(agent: AgentPubKeyB64): string | undefined;
// RoomHearth.unread.mentioned is true when an unread message mentions myNickname().
```

`hearthHostFor` gets the two functions as inputs from `room-container.ts`, which reads them from `ProfilesView`. The popup lists `reachable` agents that have a nickname, filtered by the letters after `@`.

- [ ] **Step 1:** Tests. Cases:
  - The copied mention table.
  - `unread.mentioned` true for a mention of me and false for `@Anna` when I am `Ann`.
  - In jsdom, with the popup open Enter picks the member and `sendText` is not called.
  - An Enter keydown with `isComposing: true` neither picks nor sends (Review Focus 7).
  - Escape closes the popup.
  - A mention of me renders with class `mention-me`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(hearth): mention popup and mention marks`.

### Task 7: Pasted images

**Files:**
- Create: `ui/src/hearth/elements/hearth-image-scale.ts`
- Create test: `ui/src/hearth/__tests__/hearth-image.test.ts`
- Modify: `ui/src/hearth/elements/hearth-input.ts`, `hearth-stream-view.ts`

Source: the image part of Moss `foyer-input.ts` and the Moss plan `docs/superpowers/plans/2026-12-13-hearth-mentions-images-files.md`, Task 3.

**Interfaces, produces:**

```ts
// hearth-image-scale.ts (browser only, an element helper)
export function canEncodeWebp(): Promise<boolean>;      // a 1x1 canvas toBlob('image/webp') whose type is image/webp
export function scaleImage(file: Blob, limits: { maxSide: number; maxBytes: number }):
  Promise<ImageAttachment | undefined>;                 // steps quality down until it fits; undefined if it cannot
```

- [ ] **Step 1:** In a scratch page under `$TMPDIR`, check `canvas.toBlob(cb, 'image/webp')` in the stand-alone webview you have (WebKitGTK through `nix develop .#tauri`), or record in the commit body that it was not checked. Do not add a second wire format either way.
- [ ] **Step 2:** Tests (jsdom with `scaleImage` and `canEncodeWebp` injected as element properties). Cases:
  - A paste of an image holds a preview above the input and sends nothing.
  - Send calls `sendText(text, attachment)`.
  - The remove button drops it.
  - With `canEncodeWebp` false, a paste shows "This app cannot send images" and holds nothing.
  - The limits passed to `scaleImage` are `decideImageLimits({ anyTargetOnSignalsMedia })` for both values (the input reads `hearth.anyTargetOnSignalsMedia()`, a new `RoomHearth` method: the targets of `decideHearthTargets` intersect `host.signalsMediaTargets()`).
  - A received image renders as `<img>` with `width` and `height` set from the parsed attachment.
  - A message whose attachment failed the parse shows its text only.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(hearth): pasted images`.

### Task 8: File transfer protocol and pacing

**Files:**
- Create: `ui/src/hearth/hearth-file-pacing.ts`, `hearth-file-shares.ts`, `hearth-file-downloads.ts`
- Create tests: `ui/src/hearth/__tests__/hearth-file-pacing.test.ts`, `hearth-file-transfer.test.ts`
- Modify: `ui/src/hearth/room-hearth.ts`

Sources: Moss `groups/file-transfer/*.ts` and `groups/chunked-download.ts`. The Moss code fixes one chunk size and indexes by chunk number. Here requests carry `offset` and `length`, so port the logic, not the files.

**Interfaces, produces:**

```ts
// hearth-file-pacing.ts
export function decideFileRequestShape(s: { myMediaOnSignals: boolean }):
  { chunkBytes: number; window: number; reason: 'my-media-on-signals' | 'default' };
export function decideFileChunkSend(s: {
  requesterOnSignalsMedia: boolean; sendInFlightToRequester: boolean;
  lastSendSettledAt: number | undefined; now: number;
}): { action: 'send' } | { action: 'wait'; ms: number; reason: 'send-in-flight' | 'signals-gap' };

// hearth-file-shares.ts
export class FileShares {                         // the files we offered, held in memory
  offer(file: Blob & { name: string }): Promise<FileOffer>;   // sha256 over the bytes, fileId = crypto.randomUUID()
  read(fileId: string, offset: number, length: number): Promise<Uint8Array | undefined>;
  has(fileId: string): boolean;
}

// hearth-file-downloads.ts
export type DownloadState =
  | { state: 'offered' } | { state: 'downloading'; done: number; total: number; slow: boolean }
  | { state: 'done'; bytes: Uint8Array } | { state: 'error'; reason: 'timeout' | 'gone' | 'hash-mismatch' | 'cancelled' };

// RoomHearth gains:
//   offerFile(file: File, text?: string): Promise<void>;
//   download(created: number): void;  cancelDownload(created: number): void;
//   downloads: Readable<Record<number, DownloadState>>;      // keyed by the offer message's created
```

Rules: a request times out after 30 s and is tried twice (Moss values). `myMediaOnSignals` is `host.signalsMediaTargets().length > 0`. The shape is decided again before each request. `FileReq` for an unknown `fileId` is answered with `FileGone`. A `FileReq` from an agent that is not reachable or is blocked gets no answer. `FileChunk` for an unknown `transferId`, from an agent other than the offer's sender, or with an `offset` not asked for, is dropped. The result counts only when its SHA-256 equals the offer's. The sender keeps one queue per requester, drained through `decideFileChunkSend`.

- [ ] **Step 1:** Pacing tables. Cases:
  - `{myMediaOnSignals:true}` → `16_384 / 1`.
  - False → `131_072 / 4`.
  - Send decision: not on signals → `send`.
  - On signals with a send in flight → `wait / 'send-in-flight'`.
  - Settled 100 ms ago → `wait 150 / 'signals-gap'`.
  - Settled 250 ms ago → `send`.
- [ ] **Step 2:** `hearth-file-transfer.test.ts` with `wirePair`. Cases:
  - A 300 KiB file arrives whole and `state` is `done`.
  - With B's media on signals, every `FileReq` B sends has `length <= 16_384` and at most one is open.
  - With A seeing B on signals, A's `FileChunk` sends are at least 250 ms apart on the fake clock.
  - A sender whose pair is cut after the first chunk gives `error / 'timeout'` after 2 × 30 s, and `download` again restarts it (Review Focus 5).
  - A tampered chunk gives `'hash-mismatch'`.
  - `FileReq` with `fileId` unknown gets `FileGone` and the state is `error / 'gone'`.
  - Review Focus 4: for each hostile `FileReq` (negative offset, 50 MB length, bad `fileId`), `FileShares.read` is not called and nothing throws. The parse of Task 1 drops them.
  - A `FileChunk` from a third agent is ignored.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement. Add the three files to `PINNED_FILES`.
- [ ] **Step 5:** Run `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(hearth): file offers and paced chunk transfer`.

### Task 9: File UI and saving

**Files:**
- Create: `ui/src/hearth/elements/hearth-file-offer.ts`, `hearth-attach-menu.ts`, `ui/src/hearth/file-size.ts`
- Create tests: additions to `hearth-panel-render.test.ts`; copied `file-size.test.ts`
- Modify: `ui/src/hearth/elements/hearth-input.ts`, `hearth-stream-view.ts`, `ui/src/host/host.ts`, `ui/src/host/standalone-host.ts`, `ui/src/host/moss-host.ts`, `ui/src/room/room-container.ts`, `apps/standalone/src-tauri/` (one command)

Sources: Moss `elements/foyer-file-offer.ts`, `foyer-attach-menu.ts`, `groups/file-size.ts`, `file-name.ts`.

**Interfaces, produces:**

```ts
// host.ts — PresenceHost gains
saveFile?(filename: string, bytes: Uint8Array): Promise<string | undefined>;  // where it went, or undefined if the user cancelled
```

Moss host: a Blob URL and an `<a download>` click, as `saveJsonFile` in `ui/src/utils.ts` does. Stand-alone host: read how `saveTextFile` reaches Rust in `ui/src/host/standalone-host.ts` and the command it calls in `apps/standalone/src-tauri/src/`, and add a sibling command `save_file` that takes the bytes; allow it in `src-tauri/capabilities/default.json`. Add a `#[cfg(test)]` case beside the existing one for the name cleaning the command applies.

- [ ] **Step 1:** Tests. Cases:
  - An offer row shows the cleaned name and `formatFileSize(size)`.
  - Accept calls `hearth.download(created)`.
  - `downloading` shows a progress bar with `done/total` and, when `slow`, the line "Slower during this call".
  - `error` shows the reason line and Retry.
  - `done` shows Save, which calls `host.saveFile` once.
  - With no `saveFile` on the host, Accept is disabled and a tooltip says why.
  - The attach menu has "Send file", and a file over 100 MB is refused with a line and no `offerFile` call.
  - Our own offer shows "Available while this room stays open".
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement the elements, then the two host members and the Rust command.
- [ ] **Step 4:** Run `nix develop -c npm run verify`, and `nix develop .#tauri -c cargo test` in `apps/standalone/src-tauri`. Expected: PASS. If the tauri shell cannot run in your sandbox, say so in the commit body and do not claim the Rust test passed.
- [ ] **Step 5:** Commit: `feat(hearth): file offers in the panel, and saving a received file`.

### Task 10: Dictation

**Files:**
- Create: `ui/src/hearth/hearth-dictation.ts`
- Create test: `ui/src/hearth/__tests__/hearth-dictation.test.ts`
- Modify: `ui/src/hearth/hearth-host.ts`, `ui/src/hearth/elements/hearth-attach-menu.ts`, `hearth-input.ts`, `ui/src/room/room-container.ts`

Read first: `ui/src/room/modules/transcription.ts` (how a session is opened on `localModels`, how audio is pulled from `MicSource.deviceTrack`), and Moss `src/renderer/src/asr/dictation.ts` and `dictation-controller.ts` (the Hearth behavior: interim text shown in the input, finals appended at the caret).

**Interfaces, produces:**

```ts
export interface HearthDictation {
  /** Why it cannot start now, or undefined. */
  blocked(): 'transcription-running' | undefined;
  start(on: { interim(text: string): void; final(text: string): void; error(e: unknown): void }):
    Promise<{ stop(): Promise<void> }>;
}
export function hearthDictationFor(input: {
  localModels: LocalModelsApi | undefined;
  micDeviceTrack: () => MediaStreamTrack | undefined;      // the call's device track, if any
  openMic: () => Promise<{ track: MediaStreamTrack; release(): void }>;
  transcriptionRunning: () => boolean;
}): HearthDictation | undefined;                           // undefined iff localModels is undefined
```

Rules: with a live call device track, dictation reads that track and opens no device. With none, it calls `openMic` and releases it on stop. Dictation text is never sent to peers until the user sends the message. It is never logged.

- [ ] **Step 1:** Tests with a fake `LocalModelsApi` session. Cases:
  - No `localModels` → `undefined`, and the menu has no "Dictate" row.
  - `transcriptionRunning` → `blocked()` gives the reason and the row is disabled with the tooltip "Stop the live transcript to dictate".
  - With a call track, `openMic` is not called.
  - With none, it is called once and released once on stop.
  - A session error calls `error` and releases the mic (negative control: a fake session that never errors leaves `release` uncalled until stop).
  - Finals reach the input at the caret.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. If `hearth-dictation.ts` reads time, add it to `PINNED_FILES`. If it needs an ambient timer for audio pacing, name each use in its header, as `transcription.ts` does, and leave it out of the pin.
- [ ] **Step 4:** Run `nix develop -c npm run verify`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(hearth): dictation into the input where the host has local models`.

### Task 11: Doc sync

**Files:**
- Modify: `CLAUDE.md`, `docs/superpowers/specs/2026-12-15-room-hearth-design.md`

- [ ] **Step 1:** In the spec, mark each Goal and each "call" as landed, landed with a change (say what), or not landed.
- [ ] **Step 2:** Add one fact bullet "Room Hearth" to `CLAUDE.md` under "True today". Follow that section's contract. Cases:
  - Past tense, dated, names the files and tests that enforce each present-tense claim, no test counts. It must state: the declared parallel copy of Moss at `3ae5522c` and what retires it.
  - The hearth-reachable predicate and its two constants as NOT presence.
  - The pacing constants as NOT liveness.
  - The declared interop (older builds and Hearth-off Moss members never confirm).
  - That soft-muted and blocked are different things here (only blocked drops Hearth messages).
  - And the "not verified" list from each task's commit body.
- [ ] **Step 3:** Run `nix develop -c npm run verify` (it includes `claude-md-drift.test.ts`). Expected: PASS.
- [ ] **Step 4:** Commit: `docs: room Hearth round`.

After Task 11: a whole-branch adversarial review by a session that did not write the branch, then the owner's runs (two stand-alone seats; one Moss seat with the switch on and one stand-alone seat; a file transfer during a signals call).
