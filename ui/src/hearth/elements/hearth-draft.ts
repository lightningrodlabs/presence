// Copied from Moss `src/renderer/src/groups/elements/foyer-draft.ts` at
// 3ae5522c. Changes: FoyerDraft -> HearthDraft; the attachment import path;
// no `file` member (a file is offered at once, never held in a draft).

import type { ImageAttachment } from '../hearth-attachment.js';

/** What the user wants to send, before it becomes a message. */
export type HearthDraft = { text: string; image?: ImageAttachment };

/**
 * Where an unsent draft waits while the input is not mounted (a click outside
 * the panel, Escape, a tab switch). In memory only: never sent, logged or stored.
 */
export type HearthDraftHolder = { get(): HearthDraft; set(draft: HearthDraft): void };

/** Puts a draft that was not sent back in front of what the user wrote since. */
export function giveBack(unsent: HearthDraft, current: HearthDraft): HearthDraft {
  const text = [unsent.text, current.text].filter((part) => part !== '').join('\n');
  const attached = current.image ? current : unsent;
  return {
    text,
    ...(attached.image ? { image: attached.image } : {}),
  };
}
