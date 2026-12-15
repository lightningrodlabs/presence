// Adapted from Moss `src/renderer/src/groups/elements/foyer-text.ts` at
// 3ae5522c. Changes: Moss built an HTML string for `unsafeHTML`; this returns
// parts (text, link, line break) that the stream view renders as text nodes
// and `<a>` elements, so no text from a message is ever parsed as HTML. The
// link and weave rules are Moss's, applied to the raw text instead of the
// escaped text (the same runs match: every escape ends in `;`, which the
// link rule treats as it treats the raw character).

export type HearthTextPart =
  | { kind: 'text'; text: string }
  | { kind: 'link'; href: string; text: string }
  | { kind: 'break' };

const WEAVE_WAL = /https:\/\/theweave\.social\/wal\?weave/g;
const LINK = /(?<![a-z0-9-.])((?!javascript:)[a-z0-9-.]+:\/\/[^\s]+)/g;

export function hearthMessageParts(text: string): HearthTextPart[] {
  const parts: HearthTextPart[] = [];
  const lines = text.replace(WEAVE_WAL, 'weave').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (i > 0) parts.push({ kind: 'break' });
    const link = new RegExp(LINK.source, 'g');
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = link.exec(line)) !== null) {
      if (match.index > last) parts.push({ kind: 'text', text: line.slice(last, match.index) });
      parts.push({ kind: 'link', href: match[1], text: match[1] });
      last = match.index + match[0].length;
    }
    if (last < line.length) parts.push({ kind: 'text', text: line.slice(last) });
  });
  return parts;
}
