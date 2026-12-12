/**
 * The code a user pastes to join a space: `presence:` + base64url(msgpack).
 * Pure module: no clock, no host seam, no Tauri. The decision about what a
 * decoded code means for this app is `decideJoin`; all user-facing copy for
 * a refusal is `describeJoinRefusal`.
 */
import { decode, encode } from '@msgpack/msgpack';

export type ShareCodeV1 = {
  v: 1;
  /** Network seed of the provisioned cell. */
  seed: string;
  /** DnaHashB64 of the provisioned cell. */
  dnaHash: string;
  /** Space name, at most `SHARE_CODE_NAME_MAX_CHARS` characters. */
  name: string;
  bootstrapUrl: string;
  relayUrl?: string;
};

export const SHARE_CODE_PREFIX = 'presence:';
/** Bounds user input. NOT liveness. */
export const SHARE_CODE_MAX_CHARS = 2048;
/** Bounds the name shown for a space. NOT liveness. */
export const SHARE_CODE_NAME_MAX_CHARS = 80;

export type DecodeRefusal =
  | 'empty'
  | 'too-long'
  | 'not-a-presence-code'
  | 'unreadable'
  | 'wrong-shape'
  | 'unsupported-version';

export type JoinRefusal = 'other-bootstrap' | 'other-relay';

export type JoinRefusalReason = DecodeRefusal | JoinRefusal;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Null when the text is not valid unpadded base64url. */
function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const std = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function encodeShareCode(code: ShareCodeV1): string {
  const body: Record<string, unknown> = {
    v: code.v,
    seed: code.seed,
    dnaHash: code.dnaHash,
    name: code.name,
    bootstrapUrl: code.bootstrapUrl,
  };
  if (code.relayUrl !== undefined) body.relayUrl = code.relayUrl;
  return SHARE_CODE_PREFIX + toBase64Url(encode(body));
}

export function decodeShareCode(
  text: string
): { ok: true; code: ShareCodeV1 } | { ok: false; reason: DecodeRefusal } {
  // All whitespace, not only the ends: a mail or chat client may wrap a
  // long code over several lines.
  const compact = text.replace(/\s+/g, '');
  if (compact === '') return { ok: false, reason: 'empty' };
  if (compact.length > SHARE_CODE_MAX_CHARS)
    return { ok: false, reason: 'too-long' };
  if (!compact.startsWith(SHARE_CODE_PREFIX))
    return { ok: false, reason: 'not-a-presence-code' };
  const bytes = fromBase64Url(compact.slice(SHARE_CODE_PREFIX.length));
  if (bytes === null || bytes.length === 0)
    return { ok: false, reason: 'unreadable' };
  let value: unknown;
  try {
    value = decode(bytes);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { ok: false, reason: 'wrong-shape' };
  const m = value as Record<string, unknown>;
  if (typeof m.v !== 'number') return { ok: false, reason: 'wrong-shape' };
  if (m.v !== 1) return { ok: false, reason: 'unsupported-version' };
  if (
    typeof m.seed !== 'string' ||
    typeof m.dnaHash !== 'string' ||
    typeof m.name !== 'string' ||
    typeof m.bootstrapUrl !== 'string' ||
    m.seed === '' ||
    m.dnaHash === '' ||
    m.bootstrapUrl === '' ||
    m.name.length > SHARE_CODE_NAME_MAX_CHARS ||
    (m.relayUrl !== undefined && typeof m.relayUrl !== 'string')
  )
    return { ok: false, reason: 'wrong-shape' };
  const code: ShareCodeV1 = {
    v: 1,
    seed: m.seed,
    dnaHash: m.dnaHash,
    name: m.name,
    bootstrapUrl: m.bootstrapUrl,
  };
  if (m.relayUrl !== undefined) code.relayUrl = m.relayUrl;
  return { ok: true, code };
}

/** 'presence-' + the first 16 hex digits of SHA-256(seed). */
export async function spaceAppId(seed: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(seed)
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 8), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
  return `presence-${hex}`;
}

const sameUrl = (a: string, b: string): boolean =>
  a.replace(/\/$/, '') === b.replace(/\/$/, '');

/** `appId` is `await spaceAppId(code.seed)`, computed by the caller. */
export function decideJoin(
  code: ShareCodeV1,
  app: { bootstrapUrl: string; relayUrl: string; spaces: string[] },
  appId: string
):
  | { action: 'install'; appId: string }
  | { action: 'open'; appId: string; reason: 'already-joined' }
  | { action: 'refuse'; reason: JoinRefusal } {
  if (!sameUrl(code.bootstrapUrl, app.bootstrapUrl))
    return { action: 'refuse', reason: 'other-bootstrap' };
  if (code.relayUrl !== undefined && !sameUrl(code.relayUrl, app.relayUrl))
    return { action: 'refuse', reason: 'other-relay' };
  if (app.spaces.includes(appId))
    return { action: 'open', appId, reason: 'already-joined' };
  return { action: 'install', appId };
}

/** Why the stand-alone app's `join_space` failed, as its Rust `JoinError`
 *  serializes (`apps/standalone/src-tauri/src/spaces.rs`). */
export type JoinFailure =
  | { reason: 'HappMismatch'; installed: string; expected: string }
  | { reason: 'Install'; detail: string };

/** The ONE home of the copy for a join the app tried and could not do.
 *  A `HappMismatch` is a group on another Presence version: the same seed
 *  gave this app's happ another DNA hash than the code names. */
export function describeJoinFailure(failure: JoinFailure): string {
  switch (failure.reason) {
    case 'HappMismatch':
      return 'This group runs a different version of Presence than this app. Both need the same version to meet.';
    case 'Install':
      return `Could not join the space: ${failure.detail}`;
    default: {
      const unreachable: never = failure;
      return unreachable;
    }
  }
}

/** The ONE home of the copy for a refused code. */
export function describeJoinRefusal(reason: JoinRefusalReason): string {
  switch (reason) {
    case 'empty':
      return 'Paste a share code to join a space.';
    case 'too-long':
      return 'That text is too long to be a share code.';
    case 'not-a-presence-code':
      return 'That is not a Presence share code.';
    case 'unreadable':
      return 'The share code is damaged or cut short. Copy it again in full.';
    case 'wrong-shape':
      return 'The share code is missing information this app needs.';
    case 'unsupported-version':
      return 'This share code comes from a newer version of Presence. Update the app to use it.';
    case 'other-bootstrap':
      return "This code is for another network than this app's.";
    case 'other-relay':
      return "This code uses a different relay than this app's.";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}
