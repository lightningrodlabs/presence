import type { StoredTranscript } from './store';
import { transcriptLines, type LabelFor } from './export';
import { describeDuration } from './dialog-policy';

/**
 * Transcript search: the ONE search over stored transcripts, read by the
 * transcripts dialog and by the Moss search (`moss-search.ts`). It reads
 * the lines the user sees (`transcriptLines`), so a match spanning two
 * frames of one line is found and `line` is the index the view renders.
 * Case-insensitive substring match over what was said; speaker names do
 * not match.
 */

/**
 * `text` in lower case with every index kept: a character whose lower
 * case has another length (U+0130) stays as it is, so an index found in
 * the result is an index into `text`. The one case fold of the search
 * and of the view's marks.
 */
export function foldCase(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const l = text[i].toLowerCase();
    out += l.length === 1 ? l : text[i];
  }
  return out;
}

/** One occurrence of the query in a transcript line. */
export interface LineMatch {
  /** Index into `transcriptLines(transcript)`. */
  line: number;
  /** The line's time: its first frame's `committedAtMs`. */
  ts: number;
  label: string;
  before: string;
  match: string;
  after: string;
}

export interface TranscriptMatches {
  transcript: StoredTranscript;
  /** At most `maxMatches`, in line order. */
  matches: LineMatch[];
  /** Every occurrence in the transcript. */
  total: number;
}

/** Characters of context kept on each side of a match. */
const BEFORE_MAX = 40;
const AFTER_MAX = 80;

function cut(text: string, start: number, end: number) {
  const from = Math.max(0, start - BEFORE_MAX);
  const to = Math.min(text.length, end + AFTER_MAX);
  return {
    before: (from > 0 ? '…' : '') + text.slice(from, start).trimStart(),
    match: text.slice(start, end),
    after: text.slice(end, to).trimEnd() + (to < text.length ? '…' : ''),
  };
}

/** The transcripts of `list` holding `query`, in list order. */
export function searchTranscripts(
  list: StoredTranscript[],
  query: string,
  opts: { maxMatches: number; live?: LabelFor },
): TranscriptMatches[] {
  const q = foldCase(query.trim());
  if (!q) return [];
  const out: TranscriptMatches[] = [];
  for (const transcript of list) {
    const matches: LineMatch[] = [];
    let total = 0;
    transcriptLines(transcript, opts.live).forEach((l, line) => {
      const lower = foldCase(l.text);
      for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
        total += 1;
        if (matches.length < opts.maxMatches) {
          matches.push({ line, ts: l.ts, label: l.label, ...cut(l.text, i, i + q.length) });
        }
      }
    });
    if (total > 0) out.push({ transcript, matches, total });
  }
  return out;
}

/** When the transcript last changed: the visit's end, else its newest frame, else its start. */
export function lastModifiedOf(t: StoredTranscript): number {
  const d = describeDuration(t);
  return d.kind === 'empty' ? t.startedAt : t.startedAt + d.ms;
}
