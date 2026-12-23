# Resonance Skin Spike Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the stand-alone Presence app look like the Resonance design (`../resonance/design`) on desktop. Channels use the Hearth.

**Architecture:** A per-device switch selects the new skin. With the switch on, `<presence-app>` renders its Home view as a new three-column shell (spaces, the open space's channels and rooms, the open channel). The shell reuses the existing room logic. Channels are one extra `RoomHearth` for the whole space, on the space's main cell, on its own module id `channels`. Each `Msg` carries an optional channel id. The call screen keeps `room-view` and gets a CSS skin. Nothing is added to the DNA.

**Tech Stack:** Lit, `@holochain-open-dev/stores`, vitest with jsdom, `lucide` (icons, ISC), `@fontsource/plus-jakarta-sans` (font, OFL).

**Spec:** the design export at `../resonance/design` (read `Style-sheet.dc.html`, `Style-sheet-2.dc.html` and the notes in `canvas.json`). The core screens for this spike are `Home-desktop`, `Space-desktop`, `Chat-desktop`, `Call-desktop` and `Room-call-desktop`. The owner's scope ruling of 2026-12-18 replaces the design's async chat: channel messages use the Hearth, so they reach only people online at the time, grouped by a channel id.

## Global Constraints

- Branch `spike/resonance-skin` off `main-0.7`. Run every command with `nix develop -c`.
- Skin switch: `localStorage` key `presence:skin`. The value `'resonance'` turns the skin on. Any other value, or no value, keeps the current UI. The switch is read once per page load.
- The skin renders only in the stand-alone app (`host.spaces` present, Task 5). In Moss the current UI renders whatever the key holds.
- Tokens: copy the design's CSS appendix (`Style-sheet-2.dc.html`, "Appendix: tokens as CSS") verbatim, both the dark `:root` block and the light block, with amber `#94621a`. Call screens stay dark in both modes.
- Appearance: `presence:appearance` key, `'system' | 'light' | 'dark'`, default `'system'`. For `'system'`, `prefers-color-scheme` decides.
- Font: Plus Jakarta Sans 400 to 800, bundled (no Google Fonts request). Base size 14 on desktop.
- Icons: Lucide, stroke width 1.8, `currentColor`, names as in the design's section 8 table.
- App name in the sidebar header: the constant `APP_NAME = 'Resonance'` (`ui/src/resonance/skin.ts`), a working name.
- Default channel id: `'general'`. Channel id format: `/^[a-z0-9][a-z0-9-]{0,39}$/`.
- `MAX_CHANNELS = 50` channels known per space, a memory and screen bound, declared NOT liveness.
- Channel wire module id: `CHANNELS_MODULE_ID = 'channels'`. The room Hearth keeps `'hearth'`.
- Desktop widths from the design: sidebar 340, space panel 340, thread and Hearth panels 360.
- Not in this spike:
    - Phone layouts, the green room, first run, invite, members and the settings screens.
    - Transcripts in threads, and a call thread per channel.
    - Async delivery.
    - Unread and Live badges for spaces other than the open one.

## Review Focus

- A peer on a build without this spike: it never receives channel traffic (module id `channels` is unknown to it, `StreamsStore.handleModuleData` and `hearthHostFor` drop it). Pinned in Task 3.
- A peer that sends a `ch` that is not a valid channel id: the message is refused, not filed under `general`. Pinned in Task 2.
- A peer that sends messages in many new channel ids: the channel list stops growing at `MAX_CHANNELS`, keeping the channels with the newest messages. Pinned in Task 4.
- History stored before this spike, and messages without `ch`: they show in `general`. Pinned in Task 2.
- The switch off: `<presence-app>` renders the current Home view unchanged. Pinned in Task 5.

---

### Task 1: Skin switch, tokens, font and icons

**Files:**
- Create: `ui/src/resonance/skin.ts`, `ui/src/resonance/tokens.ts`, `ui/src/resonance/icon.ts`
- Modify: `ui/package.json` (add `lucide`, `@fontsource/plus-jakarta-sans`), `ui/src/presence-root.ts` (with the skin on, import the font CSS once)
- Test: `ui/src/resonance/__tests__/skin.test.ts`, `ui/src/resonance/__tests__/icon.test.ts`

**Interfaces:**
- Produces:
    - `type Skin = 'classic' | 'resonance'`.
    - `readSkin(store: KeyValueStore): Skin`.
    - `type Appearance = 'system' | 'light' | 'dark'`.
    - `readAppearance(store: KeyValueStore): Appearance`.
    - `decideTheme(appearance: Appearance, prefersDark: boolean): 'light' | 'dark'`.
    - `APP_NAME`.
    - `resonanceTokens: CSSResult` (a `css` block for `:host` with the dark values and `:host([data-theme='light'])` with the light values).
    - `rzIcon(name: RzIconName, size: number): SVGTemplateResult` where `RzIconName` is the union of the design's canvas names (`'phone' | 'leave' | 'video' | ... | 'activity'`).

- [ ] **Step 1: Write the failing tests**

`skin.test.ts`:

- `readSkin` returns `'classic'` for an empty store, for `'Resonance'`, and for `'1'`.
- Returns `'resonance'` for `'resonance'`. `decideTheme('system', true) === 'dark'`, `decideTheme('system', false) === 'light'`, `decideTheme('dark', false) === 'dark'`, `decideTheme('light', true) === 'light'`.
- `readAppearance` of an unknown value is `'system'`. A source pin reads `tokens.ts` and checks it contains `--av-amber: #94621a` and `--accent: #a8c69a` and `--accent: #4e6b3a`.

`icon.test.ts`: rendering `rzIcon('hash', 20)` into a jsdom container gives one `svg` with `width="20"`, `stroke-width="1.8"`, `stroke="currentColor"`, `aria-hidden="true"`, and at least one child path.

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `nix develop -c npx vitest run src/resonance` in `ui/`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement the three files and add the two dependencies**

`icon.ts` maps each `RzIconName` to its Lucide export, from the table in the design's section 8 (for example `chat` to `MessageSquare`). It renders the `IconNode` as a Lit `svg` template.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `nix develop -c npx vitest run src/resonance` in `ui/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/package.json package-lock.json ui/src/resonance ui/src/presence-root.ts
git commit -m "feat(resonance): skin switch, design tokens, font and icons"
```

### Task 2: A channel id on Hearth messages

**Files:**
- Modify: `ui/src/hearth/hearth-payload.ts`, `ui/src/hearth/hearth-stream.ts`, `ui/src/hearth/hearth-history.ts`, `ui/src/hearth/room-hearth.ts`, `fixtures/hearth-wire.json`
- Test: `ui/src/hearth/__tests__/hearth-payload.test.ts`, `ui/src/hearth/__tests__/hearth-history.test.ts`, `ui/src/hearth/__tests__/room-hearth.test.ts`, `ui/src/hearth/__tests__/hearth-wire-fixture.test.ts`

**Interfaces:**
- Produces:
    - In `hearth-payload.ts`, `DEFAULT_CHANNEL_ID = 'general'`, `isChannelId(value: unknown): value is string`, and the `Msg` chunk `{ t: 'Msg'; created: number; text: string; attachment?: Attachment; ch?: string }`.
    - `HearthMessage.channel?: string`.
    - `channelOf(m: HearthMessage): string` (returns `m.channel ?? DEFAULT_CHANNEL_ID`).
    - `RoomHearth.sendText(text: string, attachment?: Attachment, channel?: string): Promise<void>`. A message sent with `channel` undefined puts no `ch` on the wire.

- [ ] **Step 1: Write the failing tests**

`hearth-payload.test.ts`:

- A `Msg` with `ch: 'marketing'` parses with `ch: 'marketing'`.
- A `Msg` with no `ch` parses with no `ch` key.
- `ch: 'Marketing'`, `ch: ''`, `ch: 'a'.repeat(41)`, `ch: 7` and `ch: '-x'` each make `parseHearthChunk` return `undefined`.

`hearth-history.test.ts`:

- A message with `channel: 'events'` saved and restored keeps `channel: 'events'`.
- A stored entry from before this task (no `channel` field) restores with `channel` undefined and `channelOf` gives `'general'`.
- A stored entry with an invalid `channel` is dropped.

`room-hearth.test.ts`:

- Over `wirePair`, `sendText('hi', undefined, 'events')` arrives at the peer as a message whose `channel` is `'events'`.
- A resend of it carries `ch: 'events'`.

`hearth-wire-fixture.test.ts`: the fixture gains the optional key path `Msg.ch`, and the existing both-direction comparison passes with a channel message sent.

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `nix develop -c npx vitest run src/hearth` in `ui/`
Expected: FAIL on the new cases.

- [ ] **Step 3: Implement**

`ch` is read in `parseHearthChunk`'s `Msg` arm, `channel` is carried by `toChunk`, `receive`, `parseStoredMessage` and the save path.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `nix develop -c npx vitest run src/hearth` in `ui/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/hearth fixtures/hearth-wire.json
git commit -m "feat(hearth): an optional channel id on messages"
```

### Task 3: The space's channels, one Hearth on the main cell

**Files:**
- Create: `ui/src/resonance/space-channels.ts`
- Modify: `ui/src/hearth/hearth-host.ts` (module id parameter), `ui/src/presence-app.ts` (start and stop the owner)
- Test: `ui/src/hearth/__tests__/hearth-host.test.ts`, `ui/src/resonance/__tests__/space-channels.test.ts`

**Interfaces:**
- Consumes:
    - `RoomHearth` and `sendText(..., channel)` from Task 2.
    - `readSkin` from Task 1.
- Produces:
    - `hearthHostFor(input: { ...existing; moduleId?: string })`, default `HEARTH_MODULE_ID`.
    - `CHANNELS_MODULE_ID = 'channels'`.
    - `startSpaceChannels(input: { roomClient: RoomClient; spaceKey: string; profiles: ProfilesView; local: Storage; session: Storage; idb: IDBFactory; clock: Clock; log: (line: string) => void }): { hearth: RoomHearth; stop(): void }`. Its history key is `` `${spaceKey}#channels` ``. `PresenceApp._spaceChannels: RoomHearth | undefined`.

- [ ] **Step 1: Write the failing tests**

`hearth-host.test.ts`:

- A host built with `moduleId: 'channels'` passes a `channels` payload to `onChunk` and drops a `hearth` payload.
- A default host drops a `channels` payload (negative control, so a peer without the skin never sees channel traffic in its room Hearth). Its sends carry `"moduleId":"channels"`.

`space-channels.test.ts`:

- Two owners over `wirePair` exchange a message in channel `'events'`.
- `stop()` unsubscribes and clears the ping timer (`clock.pendingTimerCount() === 0`).

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `nix develop -c npx vitest run src/hearth/__tests__/hearth-host.test.ts src/resonance` in `ui/`
Expected: FAIL.

- [ ] **Step 3: Implement**

If `readSkin(localStorage) === 'resonance'` and `this.host.spaces` exists, `presence-app.ts` starts the owner once the provisioned cell is known. The start goes next to `new RoomClient(this.client, 'presence', 'room')` (`presence-app.ts:490`). The space key is `roomTranscriptKey(<provisioned dna hash b64>, 'presence')`. It stops the owner in `disconnectedCallback`. The room Hearth in `room-container.ts` is unchanged.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: the Step 2 command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/hearth/hearth-host.ts ui/src/hearth/__tests__/hearth-host.test.ts ui/src/resonance ui/src/presence-app.ts
git commit -m "feat(resonance): one Hearth for the space's channels on its own module id"
```

### Task 4: The channel list and read marks

**Files:**
- Create: `ui/src/resonance/channel-policy.ts`, `ui/src/resonance/channel-storage.ts`
- Test: `ui/src/resonance/__tests__/channel-policy.test.ts`, `ui/src/resonance/__tests__/channel-storage.test.ts`

**Interfaces:**
- Consumes: `HearthMessage`, `channelOf`, `isChannelId`, `DEFAULT_CHANNEL_ID` (Task 2).
- Produces:
  - `type ChannelSummary = { id: string; last?: HearthMessage; unread: number }`
  - `summarizeChannels(input: { messages: HearthMessage[]; created: string[]; lastRead: Record<string, number>; myPubKey: AgentPubKeyB64 }): ChannelSummary[]` (pure): `general` first, then the others by their newest message, channels with no message last in name order.
    - Unread counts others' messages with `created` above `lastRead[id]`.
    - At most `MAX_CHANNELS`.
  - `channelIdFromName(name: string): string | undefined`: it makes the name lower case, turns spaces and `_` into `-`, removes other characters and cuts to 40. If the result fails `isChannelId`, it returns `undefined`.
  - `channelStorage(store: KeyValueStore, spaceKey: string): { created(): string[]; addCreated(id: string): void; lastRead(): Record<string, number>; markRead(id: string, created: number): void }`.

- [ ] **Step 1: Write the failing tests**

Table cases for `summarizeChannels`: empty input gives `[{ id: 'general', unread: 0 }]`.

- A message without `channel` counts in `general`.
- Our own messages do not count as unread.
- 60 channels from a peer give 50 summaries, `general` and the 49 with the newest messages. `channelIdFromName('Off topic!') === 'off-topic'`, `channelIdFromName('!!!') === undefined`. `channelStorage` round-trips both records, ignores invalid stored ids, and keeps a smaller `created` from lowering a read mark.

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `nix develop -c npx vitest run src/resonance` in `ui/`
Expected: FAIL.

- [ ] **Step 3: Implement the two files**
- [ ] **Step 4: Run the tests to make sure they pass**
- [ ] **Step 5: Commit**

```bash
git add ui/src/resonance
git commit -m "feat(resonance): channel list and read marks"
```

### Task 5: The shell: spaces, the space panel and rooms

**Files:**
- Create: `ui/src/resonance/rz-shell.ts`, `ui/src/resonance/rz-space-list.ts`, `ui/src/resonance/rz-space-panel.ts`, `ui/src/resonance/rz-live-badge.ts`, `ui/src/resonance/avatar-color.ts`
- Modify: `ui/src/host/host.ts`, `ui/src/host/standalone-host.ts`, `ui/src/presence-app.ts` (`render()`, `PageView.Home` arm)
- Test: `ui/src/resonance/__tests__/avatar-color.test.ts`, `ui/src/resonance/__tests__/rz-shell.test.ts`, `ui/src/host/__tests__/standalone-host.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3 and 4.
- Produces:
  - `PresenceHost.spaces?: { list(): Promise<SpaceSummary[]>; current: string; open(appId: string | null): Promise<void> }` with `SpaceSummary = { appId: string; name: string }`.
    - The stand-alone host fills it from `spacesApi.listSpaces()` and `switchSpace`.
    - `open(null)` goes to the existing home screen (new space, join by code).
  - `avatarColor(key: string): AvatarToken` (one of the seven `--av-*` names, stable per key) and `initials(name: string): string`.
  - `<rz-shell>` properties: `host`, `channels: RoomHearth`, `rooms: RzRoom[]` with `RzRoom = { roleName: RoleName; name: string; private: boolean }`, `memberCount: number`.
    - Events `rz-enter-room` (`detail: { roleName }`) and `rz-open-channel` (`detail: { id }`).
  - `<rz-live-badge roleName=...>` renders "Live · N" from a `PassivePresenceTracker`, wired as in `ui/src/lobby/room-online-agents.ts`. With N at 0 it renders nothing. This is a second view over the same tracker, declared in its header (working agreement 1).

- [ ] **Step 1: Write the failing tests**

`avatar-color.test.ts`:

- The same key gives the same token twice.
- 100 keys use all seven tokens.
- `initials('Ana Ruiz') === 'AR'`, `initials('cameron') === 'C'`.

`rz-shell.test.ts` (jsdom, fake host with two spaces and a `RoomHearth` over `wirePair`): the sidebar lists both spaces with the current one selected.

- A click on the other calls `spaces.open` with its `appId`.
- The space panel shows `general` and a channel created through "New channel".
- The Rooms segment lists the main room first, then shared, then private rooms with a lock icon.
- A click on a room fires `rz-enter-room`.

`presence-app` render pin, added to `rz-shell.test.ts`: with `presence:skin` unset, the `PageView.Home` arm renders no `rz-shell` and renders the current `.top-bar`.

- With `'resonance'` and `host.spaces` absent, it renders no `rz-shell` (negative control for Moss).

`standalone-host.test.ts`:

- `spaces.list()` maps `list_spaces`.
- `spaces.open('presence-x')` calls `switchSpace('presence-x')`.

- [ ] **Step 2: Run the tests to make sure they fail**
- [ ] **Step 3: Implement**

The shell lays out a 340 px sidebar, a 340 px space panel and the main pane per `Space-desktop.png`. The `rz-enter-room` handler in `presence-app.ts` runs the same code the current room cards run to join a room. The main room's display name is the space's name, replacing "Main Room".

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `nix develop -c npx vitest run src/resonance src/host` in `ui/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/resonance ui/src/host ui/src/presence-app.ts
git commit -m "feat(resonance): the shell, spaces list, channels and rooms"
```

### Task 6: The channel view

**Files:**
- Create: `ui/src/resonance/rz-channel-view.ts`
- Modify: `ui/src/hearth/elements/hearth-stream-view.ts` (a `channel` filter and token-driven colors), `ui/src/hearth/elements/hearth-input.ts` (token-driven colors)
- Test: `ui/src/resonance/__tests__/rz-channel-view.test.ts`, `ui/src/hearth/__tests__/hearth-panel-render.test.ts`

**Interfaces:**
- Consumes: `RoomHearth`, `channelOf` (Task 2), `channelStorage` (Task 4), `rz-live-badge` (Task 5).
- Produces:
    - `HearthStreamView.channel?: string` (when set, shows only messages whose `channelOf` equals it).
    - `<rz-channel-view>` properties `hearth`, `channelId`, `spaceName`, `memberCount`, `mainRoomRole`.
    - Event `rz-start-call`.

- [ ] **Step 1: Write the failing tests**

`rz-channel-view.test.ts`:

- The header reads `# events` and `<space> · N members`.
- With messages in `general` and `events`, only the `events` ones render.
- Sending "hi" from the input arrives at the peer with `channel: 'events'`.
- Opening the view marks the newest message read (`channelStorage.lastRead().events`).
- "Start call" fires `rz-start-call`.
- With the main room live, a banner "Call in progress" with Join renders.

`hearth-panel-render.test.ts`: the room Hearth panel, which passes no `channel`, still renders every message (control for the filter).

- [ ] **Step 2: Run the tests to make sure they fail**
- [ ] **Step 3: Implement**

Each hard-coded color in the two Hearth elements becomes `var(--<token>, <current color>)`, so the room Hearth looks as it did where no token is set. Message layout per the design's Message component: 32 px round avatar, author 14/700, time 12 `--mute`, body 14.5/1.45 `--ink-body`. "Start call" enters the space's main room (owner's ruling for this spike: every channel's call is the main room's call).

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `nix develop -c npx vitest run src/resonance src/hearth` in `ui/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/resonance ui/src/hearth/elements ui/src/hearth/__tests__
git commit -m "feat(resonance): the channel view over the space Hearth"
```

### Task 7: The call skin

**Files:**
- Modify: `ui/src/room/room-view.ts` (a `skin` attribute and a `:host([skin='resonance'])` style block), `ui/src/room/room-container.ts` (passes `skin`), `ui/src/presence-app.ts` (passes `skin` to `room-container`)
- Test: `ui/src/resonance/__tests__/call-skin.test.ts`

**Interfaces:**
- Consumes: `readSkin`, `resonanceTokens` (Task 1).
- Produces: `RoomView.skin: Skin`, reflected as an attribute.

- [ ] **Step 1: Write the failing test**

`call-skin.test.ts`:

- With `skin="resonance"`, every toolbar button has a `data-label` equal to its `aria-label`.
- With `skin="resonance"`, the tile view is square (`_squareView` true) whatever is stored.
- With the classic skin, neither the `data-label` attributes nor the forced square view appear (control).
- A source pin reads the `:host([skin='resonance'])` rules in `room-view.ts`:
    - `.toggle-btn`: 48 px, radius 16, `--raised`.
    - `.btn-stop`: `--danger`.
    - `.video-container`: radius 16, `--tile-gradient`.
    - The name label: `#000000b3`, radius 8.

- [ ] **Step 2: Run the test to make sure it fails**
- [ ] **Step 3: Implement**

CSS only, apart from the `data-label` attributes and the forced square view. The labels render under each button as `::after { content: attr(data-label) }` at 11/600 `--ink-2`. The docked side panel is 360 px in this skin. The call stays dark in both appearances.

- [ ] **Step 4: Run the tests to make sure they pass**

Run: `nix develop -c npx vitest run src/resonance src/__tests__` in `ui/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/room/room-view.ts ui/src/room/room-container.ts ui/src/presence-app.ts ui/src/resonance
git commit -m "feat(resonance): the call skin"
```

### Task 8: Gate, owner run and record

**Files:**
- Modify: `CLAUDE.md` (one bullet in "True today")

- [ ] **Step 1: Run the gate**

Run: `nix develop -c npm run verify` at the repository root
Expected: all suites and typechecks pass.

- [ ] **Step 2: Compare with the design**

Run two stand-alone seats (`npm run build:happ` in the default shell, then `npm run start:standalone` twice in the `tauri` shell), set `localStorage['presence:skin'] = 'resonance'` in each and reload. Take screenshots at 1280 by 800 of the spaces list, a space, a channel and a call. Put them next to the design's `Space-desktop`, `Chat-desktop` and `Call-desktop`. Send a message in two channels and check that each shows only in its own channel on the other seat.

- [ ] **Step 3: Record the spike in CLAUDE.md**

Write one bullet with these facts:

- The switch and its key.
- The `channels` module id and the `ch` field.
- The declared parallel views: `rz-live-badge`, and the shell beside the current Home view.
- What was not built (the scope list in Global Constraints).
- What Step 2 showed.

- [ ] **Step 4: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: Resonance skin spike in CLAUDE.md"
```
