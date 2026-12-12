import { decodeHashFromBase64 } from '@holochain/client';
import {
  NULL_HASH,
  type AssetInfo,
  type SearchHit,
  type SearchMatch,
  type SearchOptions,
  type WAL,
} from '@theweave/api';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiTextBoxMultipleOutline } from '@mdi/js';

import type { StoredTranscript, TranscriptStore } from './store';
import { revealOf, type TranscriptReveal } from './reveal';
import { lastModifiedOf, searchTranscripts } from './search';

/**
 * Moss search over the transcripts stored on this device, for
 * `AppletServices.searchAssets` (`presence-root.ts`). One hit per
 * transcript: its WAL is the room's WAL with the transcript as context,
 * so each transcript is its own item in Moss and in the pocket, and a
 * match's `openContext` adds the line and the query.
 */

/**
 * DECLARED PARALLEL COPY (working agreement 1): the dated fields of the
 * Weave API's search types, which Moss `main` has (PR #346) and the
 * published `@theweave/api` 0.7.0-rc.6 does not. Retired by the bump to a
 * version that has them: the `@ts-expect-error` pin in
 * `__tests__/moss-search.test.ts` then fails `tsc`.
 */
export type DatedSearchMatch = SearchMatch & {
  /** When the matched line was said, ms since the epoch. */
  timestamp?: number;
};
export type DatedSearchHit = Omit<SearchHit, 'matches'> & {
  matches?: DatedSearchMatch[];
  /** When the transcript last changed, ms since the epoch. */
  lastModified?: number;
};

/** The DNA hash part of `roomTranscriptKey`. */
export function roomDnaOfKey(roomKey: string): string {
  const hash = roomKey.lastIndexOf('#');
  return hash === -1 ? roomKey : roomKey.slice(0, hash);
}

/** The name Moss shows for a transcript. */
export function transcriptAssetName(t: StoredTranscript): string {
  return `Transcript: ${t.roomName}, ${new Date(t.startedAt).toLocaleString()}`;
}

export const TRANSCRIPT_ICON = wrapPathInSvg(mdiTextBoxMultipleOutline);

export function searchTranscriptAssets(
  list: StoredTranscript[],
  query: string,
  options: SearchOptions,
): DatedSearchHit[] {
  const found = searchTranscripts(list, query, { maxMatches: options.maxMatchesPerHit })
    .map((r) => ({ r, lastModified: lastModifiedOf(r.transcript) }))
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, options.limit);
  return found.map(({ r, lastModified }) => {
    const t = r.transcript;
    const hit: DatedSearchHit = {
      wal: {
        hrl: [decodeHashFromBase64(roomDnaOfKey(t.roomKey)), NULL_HASH],
        context: { transcript: t.id } satisfies TranscriptReveal,
      },
      assetInfo: { name: transcriptAssetName(t), icon_src: TRANSCRIPT_ICON },
      lastModified,
    };
    if (r.matches.length) {
      hit.matches = r.matches.map((m) => ({
        snippet: { before: m.before, match: m.match, after: m.after },
        label: m.label,
        timestamp: m.ts,
        openContext: { transcript: t.id, line: m.line, query } satisfies TranscriptReveal,
      }));
    }
    if (r.total > r.matches.length) hit.matchCount = r.total;
    return hit;
  });
}

/** The number of hits the legacy `search` (a Moss without `searchAssets`) returns. */
const LEGACY_SEARCH_LIMIT = 50;

/**
 * The transcript half of Presence's `AppletServices`: the two search
 * functions, and the asset info of a WAL that names a transcript
 * (undefined for any other WAL, which the caller answers as a room).
 */
export function transcriptAppletServices(store: () => TranscriptStore) {
  return {
    search: async (query: string): Promise<WAL[]> =>
      searchTranscriptAssets(await store().listAll(), query, {
        limit: LEGACY_SEARCH_LIMIT,
        maxMatchesPerHit: 0,
      }).map((h) => h.wal),
    searchAssets: async (query: string, options: SearchOptions): Promise<DatedSearchHit[]> =>
      searchTranscriptAssets(await store().listAll(), query, options),
    assetInfo: async (wal: WAL): Promise<AssetInfo | undefined> => {
      const reveal = revealOf(wal.context);
      if (!reveal) return undefined;
      const t = await store().get(reveal.transcript);
      return t ? { name: transcriptAssetName(t), icon_src: TRANSCRIPT_ICON } : undefined;
    },
  };
}
