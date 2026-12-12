# Transcript Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Search stored transcripts from the transcripts dialog and from the Moss search bar.

**Architecture:** One pure search over `transcriptLines` (`ui/src/room/transcripts/search.ts`). The dialog renders its results. `moss-search.ts` maps them to dated Moss hits. A transcript reveal travels in the WAL context, and `mossHostView` turns it into a room view that opens the dialog at the line.

**Tech Stack:** Lit, vitest, `@theweave/api` 0.7.0-rc.6.

**Spec:** `docs/superpowers/specs/2026-12-12-transcript-search-design.md`

## Global Constraints

- Case-insensitive substring match over line text. Speaker names do not match.
- `SearchMatch.timestamp` = line `ts` (ms). `SearchHit.lastModified` = `endedAt`, else the newest frame's `committedAtMs`.
- Moss hits come most recent first. There are at most `options.limit` hits and `options.maxMatchesPerHit` matches each. `matchCount` gives the total when it is larger.
- A room view with a transcript reveal never auto-enters.

## Review Focus

- Regex characters in the query (`(`, `.`, `?`) match literally. Pinned in Task 1.
- An empty or whitespace query returns no results. Pinned in Task 1.
- A WAL context of another shape (old pocket items, garbage) is no reveal. Pinned in Task 2.
- A reveal whose transcript was deleted opens the dialog list, not an error. Pinned in Task 3.
- A transcript with no frames is never a hit. Pinned in Task 1.

---

### Task 1: The search

**Files:** Create `ui/src/room/transcripts/search.ts`, `ui/src/room/transcripts/__tests__/search.test.ts`.

**Produces:**
- `interface LineMatch { line: number; ts: number; label: string; before: string; match: string; after: string }`
- `interface TranscriptMatches { transcript: StoredTranscript; matches: LineMatch[]; total: number }`
- `searchTranscripts(list: StoredTranscript[], query: string, opts: { maxMatches: number; live?: LabelFor }): TranscriptMatches[]`, list order kept, transcripts without a match left out. One `LineMatch` per occurrence.
- `lastModifiedOf(t: StoredTranscript): number`

- [ ] Tests:
  - Two occurrences in one line give two matches.
  - `"a.b"` does not match `"axb"`.
  - `"  "` returns `[]`.
  - Case is ignored.
  - A speaker label that contains the query does not match.
  - `maxMatches` caps `matches`, and `total` counts all.
  - A transcript with no frames is not a hit.
  - `lastModifiedOf` prefers `endedAt`.
- [ ] Run, fail, implement, pass, commit.

### Task 2: The reveal and Moss search

**Files:**
- Create `ui/src/room/transcripts/reveal.ts`, `ui/src/room/transcripts/moss-search.ts` and their tests.
- Modify `ui/src/room/transcripts/store.ts`: `listAll(): Promise<StoredTranscript[]>`, newest first, on all three stores.
- Modify `ui/src/host/host.ts`: the `HostView` room arm gains `transcript?: TranscriptReveal`.
- Modify `ui/src/host/moss-host.ts` (`mossHostView`) and `ui/src/presence-root.ts` (`searchAssets`, `getAssetInfo`).

**Produces:**
- `interface TranscriptReveal { transcript: string; line?: number; query?: string }`, `revealOf(context: unknown): TranscriptReveal | undefined`.
- `roomDnaOfKey(roomKey: string): string` (the DNA hash part of `roomTranscriptKey`).
- `DatedSearchHit` (declared copy of the API's dated fields) and `searchTranscriptAssets(list, query, options): DatedSearchHit[]`, WAL `{ hrl: [dna, NULL_HASH], context: { transcript: id } }`, `assetInfo.name` = `transcriptAssetName(t)`.

- [ ] Tests:
  - `revealOf` accepts the three shapes. It rejects `{ view: 'rendered' }`, `null`, a non-string id and a negative line.
  - `mossHostView` gives `autoEnter: false` for a reveal in a window.
  - Moss hits come in `lastModified` order, newest first, and carry `timestamp`.
  - The `@ts-expect-error` retirement pin.
- [ ] Run, fail, implement, pass, commit.

### Task 3: The dialog and the view

**Files:** Modify `transcripts-dialog.ts` (search field at the top of the list, results, `reveal` property), `transcript-view.ts` (`highlight?: string`, `revealLine?: number`, `<mark>` and scroll), `transcripts-button.ts` (`reveal` property, opens on set), `presence-app.ts` (enter pane passes `view.transcript`).

- [ ] Tests (jsdom, beside `transcripts-dialog.test.ts`):
  - A query lists the matching transcript and line with a `<mark>`.
  - A click on a result shows the view with `revealLine` set.
  - A reveal of a deleted id shows the list.
  - The view marks every occurrence.
- [ ] Run, fail, implement, pass. Then `nix develop -c npm run verify`. Commit.
