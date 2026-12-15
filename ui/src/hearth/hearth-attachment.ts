// Copied from Moss `src/renderer/src/groups/foyer-attachment.ts` at 3ae5522c.
// Changes: Foyer -> Hearth names; added `HEARTH_IMAGE_*` constants,
// `HEARTH_FILE_CHUNK_BYTES` and `decideImageLimits`.
//
// What a Hearth message can carry besides its text. Peers are not trusted, so
// everything received goes through `parseAttachment` before it is shown.

import { webpSize } from './webp-size.js';

export type ImageAttachment = { kind: 'image'; dataUrl: string; width: number; height: number };

/** Announces a file. The bytes go only to members who accept it. */
export type FileOffer = {
  kind: 'file';
  fileId: string;
  name: string;
  size: number;
  sha256: string;
};

export type Attachment = ImageAttachment | FileOffer;

/** The largest file offered or accepted: the receiver assembles the file in memory (a size bound, NOT liveness). */
export const MAX_FILE_BYTES = 100_000_000;
/** The most bytes one `FileChunk` carries (a file transfer size, not liveness). */
export const HEARTH_FILE_CHUNK_BYTES = 131_072;
/** The longest file name, in bytes of UTF-8 (the Rust cleaner's cap). A file name bound, NOT liveness. */
const MAX_FILE_NAME_BYTES = 200;
/** The longest extension kept at a cut, in bytes after the dot. Same predicate. */
const MAX_FILE_EXTENSION_BYTES = 20;

/** The longest image data URL accepted from a peer. Signal size, NOT liveness. */
export const MAX_IMAGE_DATA_URL_LENGTH = 500_000;
/** The longest side of an image, in pixels. Signal size, NOT liveness. */
export const MAX_IMAGE_SIDE = 1280;
/**
 * The largest image we send, in bytes of the encoded WebP (`hearth-image-scale.ts`
 * compares the encoded blob's size). Signal size, NOT liveness.
 */
export const HEARTH_IMAGE_MAX_BYTES = 300_000;
/** The same when a target is on the signals-media carrier. Signal size, NOT liveness. */
export const HEARTH_IMAGE_SIGNALS_MAX_BYTES = 60_000;
/** The longest image side when a target is on the signals-media carrier. Signal size, NOT liveness. */
export const HEARTH_IMAGE_SIGNALS_MAX_SIDE = 640;
/** Moss sends every image as WebP. */
const IMAGE_DATA_URL = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/;

export type ImageLimits = {
  maxSide: number;
  maxBytes: number;
  reason: 'signals-media-target' | 'default';
};

/** How large an image we send may be: smaller when any target is on signals media. */
export function decideImageLimits(input: { anyTargetOnSignalsMedia: boolean }): ImageLimits {
  return input.anyTargetOnSignalsMedia
    ? {
        maxSide: HEARTH_IMAGE_SIGNALS_MAX_SIDE,
        maxBytes: HEARTH_IMAGE_SIGNALS_MAX_BYTES,
        reason: 'signals-media-target',
      }
    : { maxSide: MAX_IMAGE_SIDE, maxBytes: HEARTH_IMAGE_MAX_BYTES, reason: 'default' };
}

/** Returns undefined for anything malformed. */
export function parseAttachment(value: unknown): Attachment | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  if (fields.kind === 'image') return parseImage(fields);
  if (fields.kind === 'file') return parseFileOffer(fields);
  return undefined;
}

function parseFileOffer(fields: Record<string, unknown>): FileOffer | undefined {
  const { fileId, name, size, sha256 } = fields;
  if (typeof fileId !== 'string' || !/^[\w-]{1,64}$/.test(fileId)) return undefined;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
  if (!Number.isInteger(size)) return undefined;
  if ((size as number) < 0 || (size as number) > MAX_FILE_BYTES) return undefined;
  return {
    kind: 'file',
    fileId,
    name: cleanFileName(typeof name === 'string' ? name : ''),
    size: size as number,
    sha256,
  };
}

/** Device names Windows will not let a file have, with or without an extension. */
const RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * One plain file name, the same on every platform: only what follows the last
 * folder separator; no control, format (invisible) or lone surrogate
 * characters (some reverse the reading direction and make `exe.jpg` out of
 * `gpj.exe`; a lone surrogate cannot be encoded, so the stand-alone app could
 * not take the name); the characters Windows forbids (`<>:"|?*`, which also
 * stop a drive prefix or an alternate data stream) replaced by `_`; no leading
 * dots or spaces (no hidden file, no `..`) and no trailing ones (Windows drops
 * them); a reserved device name (`CON`, `nul.txt`, `COM1.log`) prefixed with
 * `_`; at most 200 bytes of UTF-8, cut between characters, with an extension
 * of up to 20 bytes kept; `file` where nothing is left.
 *
 * The stand-alone app cleans the name it is given again (`clean_file_name` in
 * `apps/standalone/src-tauri/src/files.rs`; both are held to one table of
 * cases in `__tests__/hearth-attachment.test.ts` and the Rust test). The two
 * differ in what they remove as invisible: this one removes every format
 * character (`\p{Cf}`), the Rust one only the direction and zero-width ones
 * it lists. For the names in the shared table the Rust one removes nothing
 * more, so the name shown is the name saved. One known exception (final
 * re-review, 2026-12-15): both check reserved device names before the length
 * cut, so a name the cut turns into one (`nul` + 200 spaces + `x.txt`) is
 * shown as `nul.txt` and saved as `_nul.txt`.
 */
export function cleanFileName(name: string): string {
  const base = name.split(/[/\\]/).pop()!;
  const edges = /^[.\s]+|[.\s]+$/g;
  let cleaned = base
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(edges, '');
  if (cleaned === '') return 'file';
  if (RESERVED_DEVICE_NAME.test(cleaned.split('.')[0].trimEnd())) cleaned = `_${cleaned}`;
  if (utf8Length(cleaned) <= MAX_FILE_NAME_BYTES) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const extension =
    dot >= 0 && utf8Length(cleaned.slice(dot)) <= MAX_FILE_EXTENSION_BYTES + 1 ? cleaned.slice(dot) : '';
  const head = firstBytes(cleaned, MAX_FILE_NAME_BYTES - utf8Length(extension));
  return (head.replace(edges, '') + extension) || 'file';
}

const encoder = new TextEncoder();

function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/** The longest start of `text` (whole characters) that fits in `bytes` of UTF-8. */
function firstBytes(text: string, bytes: number): string {
  let out = '';
  let used = 0;
  for (const char of text) {
    used += utf8Length(char);
    if (used > bytes) break;
    out += char;
  }
  return out;
}

function parseImage(fields: Record<string, unknown>): ImageAttachment | undefined {
  const { dataUrl } = fields;
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) return undefined;
  const base64 = IMAGE_DATA_URL.exec(dataUrl)?.[1];
  // The sender can claim any size, so the size comes from the image itself.
  const size = base64 && webpSize(base64);
  if (!size || Math.min(size.width, size.height) < 1) return undefined;
  if (Math.max(size.width, size.height) > MAX_IMAGE_SIDE) return undefined;
  return { kind: 'image', dataUrl, ...size };
}

/** Message text that a Moss without attachments shows when the sender wrote none. */
export function fallbackText(attachment: Attachment): string {
  return attachment.kind === 'image' ? '[image]' : `[file: ${attachment.name}]`;
}
