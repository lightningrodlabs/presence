/**
 * What a WAL context asks the transcripts dialog to show: one stored
 * transcript, and optionally a line in it and the query to mark. Moss
 * search hits carry it (`moss-search.ts`), and `mossHostView` reads it,
 * so a hit opens the room's page at the line without joining the call.
 */
export interface TranscriptReveal {
  /** `StoredTranscript.id`. */
  transcript: string;
  /** Index into `transcriptLines` of that transcript. */
  line?: number;
  query?: string;
}

/**
 * The reveal a WAL context holds. The context comes from outside (Moss,
 * a pocket item), so its shape is checked: any other shape is no reveal,
 * and a bad `line` or `query` is dropped.
 */
export function revealOf(context: unknown): TranscriptReveal | undefined {
  if (!context || typeof context !== 'object') return undefined;
  const raw = context as { transcript?: unknown; line?: unknown; query?: unknown };
  if (typeof raw.transcript !== 'string' || !raw.transcript) return undefined;
  const out: TranscriptReveal = { transcript: raw.transcript };
  if (typeof raw.line === 'number' && Number.isInteger(raw.line) && raw.line >= 0) out.line = raw.line;
  if (typeof raw.query === 'string' && raw.query.trim()) out.query = raw.query;
  return out;
}
