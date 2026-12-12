# Transcript search

Approved by the room owner on 2026-12-12 in conversation. A small change: this is the short design.

## Intent

A user finds what was said in past calls. They search in the transcripts dialog, as in Notebooks and Ark, and from the Moss search bar.

## Goals

1. A search field at the top of the transcripts dialog's list. It searches the transcripts of the dialog's room.
2. Results show each matching transcript (date, newest first) and under it each matching line, with the match marked. A click on a line opens that transcript, scrolled to the line, with every match marked.
3. Presence answers the Moss search bar through `AppletServices.searchAssets`, over the transcripts of every room stored on this device. Each hit carries the dated fields of the newer API: `SearchMatch.timestamp` (the line's `committedAtMs`) and `SearchHit.lastModified` (the visit's `endedAt`, else its last frame).
4. A click on a Moss hit opens the room's page with the transcripts dialog open at the matching line. It does not join the call: the page shows the enter pane.

## Non-goals

Searching transcripts of other devices (transcripts are stored only on the device that recorded them). Query syntax (quotes, exclusion, near matches). Matching speaker names: the search reads what was said.

## Approaches

1. Chosen: one pure search over `transcriptLines` (the lines the user sees), used by the dialog and by `searchAssets`. The hit's WAL is the room's WAL (`[dna, NULL_HASH]`) with context `{ transcript: id }`. So each transcript is its own item in Moss and in the pocket. A match's `openContext` adds the line and the query.
2. Not chosen: search frames instead of lines. A frame is a part of a line. A match that spans two frames is missed. The view scrolls to a line, and a frame has no line index.
3. Not chosen: a separate transcript-only view for Moss hits. The owner chose the room page with the dialog open.

## Decisions

- Matching is case-insensitive substring over each line's text, as `findHits` in Notebooks.
- `mossHostView` reads a transcript reveal from the WAL context (shape-checked, since it comes from outside). A room view with a reveal never auto-enters, even in its own window.
- `getAssetInfo` names a WAL with a transcript context "Transcript: <room>, <date>".
- The dated fields are not in the published `@theweave/api` 0.7.0-rc.6 (only on Moss `main`, PR #346). Declared parallel copy: a local `DatedSearchHit` type adds them. A `@ts-expect-error` pin fails `tsc` once the api's own `SearchHit` accepts `lastModified`, which retires the copy.
- `TranscriptStore` gains `listAll()` for the Moss search.

## Status

Goals 1 to 4 landed on branch `feat/transcript-search`, 2026-12-12. Not run in Moss. Builder calls: no debounce on the field (one room's transcripts), 20 matches listed per transcript in the dialog with a link to the rest, and Escape in the field clears a query before it closes the dialog.

## Left to the builder

Snippet widths, debounce, styles.
