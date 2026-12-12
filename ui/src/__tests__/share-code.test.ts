import { describe, it, expect } from 'vitest';
import { encode } from '@msgpack/msgpack';
import {
  SHARE_CODE_MAX_CHARS,
  SHARE_CODE_PREFIX,
  decideJoin,
  decodeShareCode,
  describeJoinFailure,
  describeJoinRefusal,
  encodeShareCode,
  spaceAppId,
  type ShareCodeV1,
} from '../share-code';

const FULL: ShareCodeV1 = {
  v: 1,
  seed: 'a1b2c3d4-seed',
  dnaHash: 'uhC0kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  name: 'Friday standup',
  bootstrapUrl: 'https://bootstrap.example.org',
  relayUrl: 'wss://relay.example.org',
};

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const codeOf = (value: unknown): string =>
  SHARE_CODE_PREFIX + b64url(encode(value));

describe('encode and decode', () => {
  it('round-trips a full code', () => {
    const text = encodeShareCode(FULL);
    expect(text.startsWith(SHARE_CODE_PREFIX)).toBe(true);
    expect(decodeShareCode(text)).toEqual({ ok: true, code: FULL });
  });

  it('round-trips a code without a relay and leaves relayUrl absent', () => {
    const { relayUrl: _r, ...bare } = FULL;
    const r = decodeShareCode(encodeShareCode(bare));
    expect(r).toEqual({ ok: true, code: bare });
    expect(r.ok && 'relayUrl' in r.code).toBe(false);
  });

  it.each([
    ['broken over two lines', (t: string) => `${t.slice(0, 30)}\n${t.slice(30)}`],
    ['broken over three lines with CRLF and indent', (t: string) =>
      `${t.slice(0, 20)}\r\n  ${t.slice(20, 50)}\r\n  ${t.slice(50)}`],
    ['with spaces inside', (t: string) => `${t.slice(0, 12)} ${t.slice(12, 40)}\t${t.slice(40)}`],
  ])('decodes a code %s (whitespace inside is dropped)', (_n, wrap) => {
    const text = encodeShareCode(FULL);
    expect(decodeShareCode(wrap(text))).toEqual({ ok: true, code: FULL });
  });

  it('trims whitespace and line breaks', () => {
    const text = encodeShareCode(FULL);
    expect(decodeShareCode(`  \n${text}\r\n `)).toEqual({
      ok: true,
      code: FULL,
    });
  });
});

describe('decodeShareCode refusals', () => {
  const rows: Array<[string, string, string]> = [
    ['empty', '', 'empty'],
    ['only whitespace', ' \n ', 'empty'],
    ['too long', 'p'.repeat(SHARE_CODE_MAX_CHARS + 1), 'too-long'],
    ['another prefix', 'vines:AAAA', 'not-a-presence-code'],
    ['bad base64url', 'presence:!!!', 'unreadable'],
    ['no payload', 'presence:', 'unreadable'],
    ['a msgpack array', codeOf([1, 2, 3]), 'wrong-shape'],
    ['a msgpack string', codeOf('hello'), 'wrong-shape'],
    ['v 2', codeOf({ ...FULL, v: 2 }), 'unsupported-version'],
    ['seed not a string', codeOf({ ...FULL, seed: 5 }), 'wrong-shape'],
    ['missing dnaHash', codeOf({ ...FULL, dnaHash: undefined }), 'wrong-shape'],
    ['relayUrl not a string', codeOf({ ...FULL, relayUrl: 7 }), 'wrong-shape'],
    ['name of 81 characters', codeOf({ ...FULL, name: 'x'.repeat(81) }), 'wrong-shape'],
    ['empty seed', codeOf({ ...FULL, seed: '' }), 'wrong-shape'],
    ['empty dnaHash', codeOf({ ...FULL, dnaHash: '' }), 'wrong-shape'],
    ['empty bootstrapUrl', codeOf({ ...FULL, bootstrapUrl: '' }), 'wrong-shape'],
  ];
  it.each(rows)('%s', (_n, text, reason) => {
    expect(decodeShareCode(text)).toEqual({ ok: false, reason });
  });

  it('accepts a name of exactly 80 characters', () => {
    expect(
      decodeShareCode(codeOf({ ...FULL, name: 'x'.repeat(80) })).ok
    ).toBe(true);
  });

  it('a valid code cut at any length is refused and never throws', () => {
    const text = encodeShareCode(FULL);
    for (let n = 0; n < text.length; n++) {
      const r = decodeShareCode(text.slice(0, n));
      expect(r.ok).toBe(false);
    }
    expect(decodeShareCode(text.slice(0, 5))).toEqual({
      ok: false,
      reason: 'not-a-presence-code',
    });
    expect(decodeShareCode(text.slice(0, 20))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('extra bytes after the payload are unreadable', () => {
    const bytes = encode(FULL);
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    expect(decodeShareCode(SHARE_CODE_PREFIX + b64url(longer))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });
});

describe('spaceAppId', () => {
  it('is stable, shaped, and differs per seed', async () => {
    const a = await spaceAppId('a');
    expect(a).toMatch(/^presence-[0-9a-f]{16}$/);
    expect(await spaceAppId('a')).toBe(a);
    expect(await spaceAppId('b')).not.toBe(a);
  });
});

describe('decideJoin', () => {
  const app = {
    bootstrapUrl: 'https://bootstrap.example.org',
    relayUrl: 'wss://relay.example.org',
    spaces: ['presence-known'],
  };
  const id = 'presence-0123456789abcdef';

  it('installs a new space', () => {
    expect(decideJoin(FULL, app, id)).toEqual({ action: 'install', appId: id });
  });
  it('opens a known appId', () => {
    expect(decideJoin(FULL, app, 'presence-known')).toEqual({
      action: 'open',
      appId: 'presence-known',
      reason: 'already-joined',
    });
  });
  it('refuses a different bootstrap URL', () => {
    expect(
      decideJoin({ ...FULL, bootstrapUrl: 'https://other.example.org' }, app, id)
    ).toEqual({ action: 'refuse', reason: 'other-bootstrap' });
  });
  it('ignores a trailing slash', () => {
    expect(
      decideJoin(
        { ...FULL, bootstrapUrl: 'https://bootstrap.example.org/', relayUrl: 'wss://relay.example.org/' },
        app,
        id
      ).action
    ).toBe('install');
  });
  it('refuses a different relay URL', () => {
    expect(
      decideJoin({ ...FULL, relayUrl: 'wss://elsewhere.example.org' }, app, id)
    ).toEqual({ action: 'refuse', reason: 'other-relay' });
  });
  it('never refuses on relay when the code has none', () => {
    const { relayUrl: _r, ...bare } = FULL;
    expect(decideJoin(bare, app, id).action).toBe('install');
  });
  it('refuses on bootstrap before it opens a known space', () => {
    expect(
      decideJoin(
        { ...FULL, bootstrapUrl: 'https://other.example.org' },
        app,
        'presence-known'
      ).action
    ).toBe('refuse');
  });
});

describe('describeJoinRefusal', () => {
  const reasons = [
    'empty',
    'too-long',
    'not-a-presence-code',
    'unreadable',
    'wrong-shape',
    'unsupported-version',
    'other-bootstrap',
    'other-relay',
  ] as const;
  it('gives each reason a distinct non-empty text', () => {
    const texts = reasons.map((r) => describeJoinRefusal(r));
    for (const t of texts) expect(t.length).toBeGreaterThan(0);
    expect(new Set(texts).size).toBe(reasons.length);
  });
  it('says other-bootstrap is another network', () => {
    expect(describeJoinRefusal('other-bootstrap')).toMatch(/network/);
  });
});

describe('describeJoinFailure', () => {
  it('says a HappMismatch is another Presence version', () => {
    expect(
      describeJoinFailure({ reason: 'HappMismatch', installed: 'uhC0kA', expected: 'uhC0kB' })
    ).toBe(
      'This group runs a different version of Presence than this app. Both need the same version to meet.'
    );
  });
  it('passes an install failure on with its detail', () => {
    expect(describeJoinFailure({ reason: 'Install', detail: 'disk full' })).toBe(
      'Could not join the space: disk full'
    );
  });
});
