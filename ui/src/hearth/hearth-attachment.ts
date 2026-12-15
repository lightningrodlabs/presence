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

/** The receiver assembles the file in memory. */
export const MAX_FILE_BYTES = 100_000_000;
/** The most bytes one `FileChunk` carries (a file transfer size, not liveness). */
export const HEARTH_FILE_CHUNK_BYTES = 131_072;
const MAX_FILE_NAME_LENGTH = 200;

export const MAX_IMAGE_DATA_URL_LENGTH = 500_000;
/** The longest side of an image, in pixels. */
export const MAX_IMAGE_SIDE = 1280;
/** The largest image we send, in bytes of the data URL. */
export const HEARTH_IMAGE_MAX_BYTES = 300_000;
/** The same when a target is on the signals-media carrier. */
export const HEARTH_IMAGE_SIGNALS_MAX_BYTES = 60_000;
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

/**
 * A name without folders and without invisible characters. Some of those
 * reverse the reading direction and can make `exe.jpg` out of `gpj.exe`.
 */
export function cleanFileName(name: string): string {
  const base = name.split(/[/\\]/).pop()!;
  const cleaned = base.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (/^\.*$/.test(cleaned)) return 'file';
  if (cleaned.length <= MAX_FILE_NAME_LENGTH) return cleaned;
  const extension = /\.[^.]{1,20}$/.exec(cleaned)?.[0] ?? '';
  return cleaned.slice(0, MAX_FILE_NAME_LENGTH - extension.length) + extension;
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
