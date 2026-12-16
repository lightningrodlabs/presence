// Adapted from Moss `src/renderer/src/groups/elements/foyer-text.ts` at
// 3ae5522c. Changes: Moss built an HTML string for `unsafeHTML`; this returns
// parts (text, link, line break) that the stream view renders as text nodes
// and `<a>` elements, so no text from a message is ever parsed as HTML. The
// link and weave rules are Moss's, applied to the raw text instead of the
// escaped text (the same runs match: every escape ends in `;`, which the
// link rule treats as it treats the raw character). Added: with `names`, a
// whole `@nickname` in a text run is its own `mention` part.

import { mentionRanges } from '../hearth-mentions.js';

export type HearthTextPart =
  | { kind: 'text'; text: string }
  | { kind: 'link'; href: string; text: string }
  | { kind: 'mention'; text: string; me: boolean }
  | { kind: 'break' };

const WEAVE_WAL = /https:\/\/theweave\.social\/wal\?weave/g;
const LINK = /(?<![a-z0-9-.])((?!javascript:)[a-z0-9-.]+:\/\/[^\s]+)/g;

/**
 * Whether a link may be opened outside the app: http and https only. The one
 * scheme rule, used by the stream view and by the Moss host's `openExternal`.
 */
export function isOpenableLink(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

/** A nickname whose `@mention` is marked; `me` marks our own. */
export type HearthMentionName = { nickname: string; me: boolean };

/** Splits a run of text at the mentions of `names`: earliest first, the longer name on a tie. */
function withMentions(text: string, names: HearthMentionName[]): HearthTextPart[] {
  const found: Array<{ start: number; end: number; me: boolean }> = [];
  for (const { nickname, me } of names) {
    for (const [start, end] of mentionRanges(text, nickname)) found.push({ start, end, me });
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const parts: HearthTextPart[] = [];
  let last = 0;
  for (const m of found) {
    if (m.start < last) continue;
    if (m.start > last) parts.push({ kind: 'text', text: text.slice(last, m.start) });
    parts.push({ kind: 'mention', text: text.slice(m.start, m.end), me: m.me });
    last = m.end;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts;
}

export function hearthMessageParts(text: string, names: HearthMentionName[] = []): HearthTextPart[] {
  const parts: HearthTextPart[] = [];
  const lines = text.replace(WEAVE_WAL, 'weave').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (i > 0) parts.push({ kind: 'break' });
    const link = new RegExp(LINK.source, 'g');
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = link.exec(line)) !== null) {
      if (match.index > last) parts.push(...withMentions(line.slice(last, match.index), names));
      parts.push({ kind: 'link', href: match[1], text: match[1] });
      last = match.index + match[0].length;
    }
    if (last < line.length) parts.push(...withMentions(line.slice(last), names));
  });
  return parts;
}
