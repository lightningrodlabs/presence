// Adapted from Moss `src/renderer/src/groups/foyer-payload.ts` at 3ae5522c.
// Changes: Foyer -> Hearth names; the input is the already-decoded chunk
// object (the host JSON-parses the ModuleData payload), the tag is `t`, `now`
// is required (no ambient clock), and the three file chunk shapes are added.

import {
  HEARTH_FILE_CHUNK_BYTES,
  MAX_FILE_BYTES,
  parseAttachment,
  type Attachment,
} from './hearth-attachment.js';

/** The ModuleData module id of Hearth traffic. */
export const HEARTH_MODULE_ID = 'hearth';
/** The longest text that this Presence sends. Signal size, NOT liveness. */
export const MAX_MESSAGE_CHARACTERS = 2000;
/** The longest text accepted; higher, because older versions have no limit. Signal size, NOT liveness. */
export const MAX_RECEIVED_CHARACTERS = 10_000;
/** How far a message's `created` may be from our clock (clocks can differ, also by a wrong time zone). Message validity, NOT liveness. */
export const MAX_CLOCK_DIFFERENCE_MS = 24 * 60 * 60 * 1000;

/** The channel of a message sent without one. */
export const DEFAULT_CHANNEL_ID = 'general';
const CHANNEL_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Whether the value is a channel id: lower case letters, digits and dashes, 1 to 40 characters, not starting with a dash. */
export function isChannelId(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL_ID.test(value);
}

export type HearthChunk =
  | { t: 'Msg'; created: number; text: string; attachment?: Attachment; ch?: string }
  | { t: 'Ack'; created: number }
  | { t: 'Ping'; created: number }
  | { t: 'FileReq'; fileId: string; transferId: string; offset: number; length: number }
  | { t: 'FileChunk'; transferId: string; offset: number; bytes: string }
  | { t: 'FileGone'; transferId: string };

const ID = /^[\w-]{1,64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function decodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/**
 * Reads what a peer sent. Peers are not trusted, and a message is stored and
 * shown again after a restart, so anything malformed stops here.
 */
export function parseHearthChunk(value: unknown, now: number): HearthChunk | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const f = value as Record<string, unknown>;
  const { t } = f;
  switch (t) {
    case 'FileReq': {
      const { fileId, transferId, offset, length } = f;
      if (!isId(fileId) || !isId(transferId)) return undefined;
      if (!Number.isInteger(offset) || (offset as number) < 0 || (offset as number) > MAX_FILE_BYTES) {
        return undefined;
      }
      if (
        !Number.isInteger(length) ||
        (length as number) < 1 ||
        (length as number) > HEARTH_FILE_CHUNK_BYTES
      ) {
        return undefined;
      }
      return { t, fileId, transferId, offset: offset as number, length: length as number };
    }
    case 'FileChunk': {
      const { transferId, offset, bytes } = f;
      if (!isId(transferId)) return undefined;
      if (!Number.isInteger(offset) || (offset as number) < 0 || (offset as number) > MAX_FILE_BYTES) {
        return undefined;
      }
      if (typeof bytes !== 'string' || !BASE64.test(bytes)) return undefined;
      if (decodedLength(bytes) > HEARTH_FILE_CHUNK_BYTES) return undefined;
      return { t, transferId, offset: offset as number, bytes };
    }
    case 'FileGone': {
      const { transferId } = f;
      return isId(transferId) ? { t, transferId } : undefined;
    }
  }
  const { created, text: fullText, attachment } = f;
  if (typeof created !== 'number' || !Number.isSafeInteger(created)) return undefined;
  if (t === 'Ack' || t === 'Ping') return { t, created };
  if (t !== 'Msg' || typeof fullText !== 'string') return undefined;
  // Messages are ordered by this time, so one from the future would stay the last one.
  if (created > now + MAX_CLOCK_DIFFERENCE_MS) return undefined;
  const text =
    fullText.length > MAX_RECEIVED_CHARACTERS
      ? `${fullText.slice(0, MAX_RECEIVED_CHARACTERS)}…`
      : fullText;
  // A channel id that is not valid refuses the message; it is not filed under the default.
  if (f.ch !== undefined && !isChannelId(f.ch)) return undefined;
  const parsed = parseAttachment(attachment);
  return {
    t,
    created,
    text,
    ...(parsed ? { attachment: parsed } : {}),
    ...(f.ch !== undefined ? { ch: f.ch } : {}),
  };
}
