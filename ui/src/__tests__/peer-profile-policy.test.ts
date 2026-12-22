import { describe, expect, it } from 'vitest';
import {
  PROFILE_AVATAR_MAX_CHARS,
  PROFILE_NICKNAME_MAX_CHARS,
  decideProfileAnswer,
  decideProfileAsk,
  decideProfileStore,
  parsePeerProfile,
  parseProfileMessage,
  profileHash,
} from '../peer-profile-policy';

const AVATAR = 'data:image/jpeg;base64,AAAA';

describe('parsePeerProfile', () => {
  const rows: Array<[string, unknown, ReturnType<typeof parsePeerProfile>]> = [
    ['a valid profile passes', { nickname: 'Ana', avatar: AVATAR }, { nickname: 'Ana', avatar: AVATAR }],
    ['a nickname alone passes', { nickname: 'Ana' }, { nickname: 'Ana' }],
    [
      'a build passes with the profile',
      { nickname: 'Ana', build: { host: 'moss', platform: 'linux', version: '0.17.7', build: '120' } },
      { nickname: 'Ana', build: { host: 'moss', platform: 'linux', version: '0.17.7', build: '120' } },
    ],
    ['a bad build is dropped and the profile kept', { nickname: 'Ana', build: { host: 'x', version: '1' } }, { nickname: 'Ana' }],
    ['a nickname of 51 characters is cut to 50', { nickname: 'x'.repeat(51) }, { nickname: 'x'.repeat(50) }],
    ['a nickname empty after trim gives undefined', { nickname: '   ' }, undefined],
    ['a nickname that is not a string gives undefined', { nickname: 5 }, undefined],
    ['markup in a nickname stays plain text', { nickname: '<script>alert(1)</script>' }, { nickname: '<script>alert(1)</script>' }],
    [
      'an avatar of 4097 characters is dropped and the nickname kept',
      { nickname: 'Ana', avatar: 'data:image/' + 'A'.repeat(PROFILE_AVATAR_MAX_CHARS + 1 - 'data:image/'.length) },
      { nickname: 'Ana' },
    ],
    ['an avatar that is not data:image/ is dropped', { nickname: 'Ana', avatar: 'https://example.com/a.png' }, { nickname: 'Ana' }],
    ['an avatar data:text/html is dropped', { nickname: 'Ana', avatar: 'data:text/html,<b>x</b>' }, { nickname: 'Ana' }],
    ['null gives undefined', null, undefined],
    ['a number gives undefined', 7, undefined],
    ['an array gives undefined', ['Ana'], undefined],
  ];
  for (const [name, raw, expected] of rows) {
    it(name, () => expect(parsePeerProfile(raw)).toEqual(expected));
  }

  it('an avatar of exactly the limit is kept', () => {
    const avatar = 'data:image/' + 'A'.repeat(PROFILE_AVATAR_MAX_CHARS - 'data:image/'.length);
    expect(avatar).toHaveLength(PROFILE_AVATAR_MAX_CHARS);
    expect(parsePeerProfile({ nickname: 'Ana', avatar })).toEqual({ nickname: 'Ana', avatar });
  });

  it('cuts by code point, never splitting a surrogate pair', () => {
    const nick = '\u{1F600}'.repeat(PROFILE_NICKNAME_MAX_CHARS + 1);
    const p = parsePeerProfile({ nickname: nick })!;
    expect(Array.from(p.nickname)).toHaveLength(PROFILE_NICKNAME_MAX_CHARS);
    expect(p.nickname).toBe('\u{1F600}'.repeat(PROFILE_NICKNAME_MAX_CHARS));
  });

  it('ignores the keys __proto__ and constructor, and every other extra key', () => {
    const raw = JSON.parse(
      '{"nickname":"Ana","__proto__":{"avatar":"data:image/x","polluted":true},"constructor":{"prototype":{"bad":1}},"extra":1}',
    );
    const p = parsePeerProfile(raw)!;
    expect(p).toEqual({ nickname: 'Ana' });
    expect(Object.keys(p)).toEqual(['nickname']);
    expect(Object.getPrototypeOf(p)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('does not read an inherited nickname', () => {
    const raw = Object.create({ nickname: 'Inherited' });
    expect(parsePeerProfile(raw)).toBeUndefined();
  });
});

describe('profileHash', () => {
  it('equal profiles give equal numbers', () => {
    expect(profileHash({ nickname: 'Ana', avatar: AVATAR })).toBe(
      profileHash({ nickname: 'Ana', avatar: AVATAR }),
    );
  });
  it('a changed nickname or avatar gives another number', () => {
    const base = profileHash({ nickname: 'Ana', avatar: AVATAR });
    expect(profileHash({ nickname: 'Anb', avatar: AVATAR })).not.toBe(base);
    expect(profileHash({ nickname: 'Ana', avatar: AVATAR + 'B' })).not.toBe(base);
    expect(profileHash({ nickname: 'Ana' })).not.toBe(base);
  });
  it('is an integer from 0 to 2^32 - 1', () => {
    for (const nickname of ['a', 'Ana', 'x'.repeat(50), '\u{1F600}', 'zzzzzz']) {
      const h = profileHash({ nickname });
      expect(Number.isInteger(h)).toBe(true);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(2 ** 32 - 1);
    }
  });
  it('{nickname:"ab"} differs from {nickname:"a", avatar:"b"}', () => {
    expect(profileHash({ nickname: 'ab' })).not.toBe(profileHash({ nickname: 'a', avatar: 'b' }));
  });
  it('a profile with no build hashes as before builds were added, so a seat that does not share keeps its old hash', () => {
    // The known vector below is the pre-build formula; this row pins that
    // absent `build` adds no bytes.
    let h = 0x811c9dc5;
    for (const b of [0x61, 0x00]) {
      h ^= b;
      h = Math.imul(h, 0x01000193);
    }
    expect(profileHash({ nickname: 'a', build: undefined })).toBe(h >>> 0);
  });
  it('a build, or a change of any of its fields, gives another number', () => {
    const build = { host: 'moss', platform: 'linux', version: '0.17.7', build: '120' } as const;
    const plain = profileHash({ nickname: 'Ana' });
    const withBuild = profileHash({ nickname: 'Ana', build });
    expect(withBuild).not.toBe(plain);
    expect(profileHash({ nickname: 'Ana', build: { ...build, version: '0.17.8' } })).not.toBe(withBuild);
    expect(profileHash({ nickname: 'Ana', build: { ...build, build: '121' } })).not.toBe(withBuild);
    expect(profileHash({ nickname: 'Ana', build: { ...build, platform: 'macos' } })).not.toBe(withBuild);
  });
  it('is FNV-1a 32 (known vector: the empty string is the offset basis)', () => {
    // nickname "a", no avatar → bytes 0x61 0x00.
    let h = 0x811c9dc5;
    for (const b of [0x61, 0x00]) {
      h ^= b;
      h = Math.imul(h, 0x01000193);
    }
    expect(profileHash({ nickname: 'a' })).toBe(h >>> 0);
  });
});

describe('parseProfileMessage', () => {
  const rows: Array<[string, string, ReturnType<typeof parseProfileMessage>]> = [
    ['an ask passes', '{"t":"ask"}', { t: 'ask' }],
    [
      'a profile passes',
      JSON.stringify({ t: 'profile', h: 12, profile: { nickname: 'Ana' } }),
      { t: 'profile', h: 12, profile: { nickname: 'Ana' } },
    ],
    ['a profile with a bad profile gives undefined', JSON.stringify({ t: 'profile', h: 12, profile: { nickname: '' } }), undefined],
    ['a profile with no profile gives undefined', JSON.stringify({ t: 'profile', h: 12 }), undefined],
    ['a non-integer h gives undefined', JSON.stringify({ t: 'profile', h: 1.5, profile: { nickname: 'Ana' } }), undefined],
    ['a string h gives undefined', JSON.stringify({ t: 'profile', h: '12', profile: { nickname: 'Ana' } }), undefined],
    ['a negative h gives undefined', JSON.stringify({ t: 'profile', h: -1, profile: { nickname: 'Ana' } }), undefined],
    ['an h above 2^32-1 gives undefined', JSON.stringify({ t: 'profile', h: 2 ** 32, profile: { nickname: 'Ana' } }), undefined],
    ['text that is not JSON gives undefined', 'not json', undefined],
    ['an unknown t gives undefined', '{"t":"other"}', undefined],
    ['JSON null gives undefined', 'null', undefined],
    ['a JSON array gives undefined', '[1]', undefined],
  ];
  for (const [name, chunk, expected] of rows) {
    it(name, () => expect(parseProfileMessage(chunk)).toEqual(expected));
  }
  it('a profile message cuts its profile to the limits', () => {
    const big = 'data:image/' + 'A'.repeat(1_000_000);
    expect(parseProfileMessage(JSON.stringify({ t: 'profile', h: 3, profile: { nickname: 'Ana', avatar: big } }))).toEqual({
      t: 'profile',
      h: 3,
      profile: { nickname: 'Ana' },
    });
  });
  it('a non-string chunk gives undefined', () => {
    expect(parseProfileMessage({ t: 'ask' } as unknown as string)).toBeUndefined();
  });
});

describe('decideProfileAsk', () => {
  const rows: Array<[Parameters<typeof decideProfileAsk>[0], ReturnType<typeof decideProfileAsk>]> = [
    [{ pongHash: undefined, heldHash: undefined, lastAskedAgoMs: undefined, minIntervalMs: 2000 }, { action: 'hold', reason: 'no-hash-in-pong' }],
    [{ pongHash: undefined, heldHash: 4, lastAskedAgoMs: 10, minIntervalMs: 2000 }, { action: 'hold', reason: 'no-hash-in-pong' }],
    [{ pongHash: 4, heldHash: undefined, lastAskedAgoMs: undefined, minIntervalMs: 2000 }, { action: 'ask', reason: 'none-held' }],
    [{ pongHash: 4, heldHash: 4, lastAskedAgoMs: undefined, minIntervalMs: 2000 }, { action: 'hold', reason: 'held-is-current' }],
    // held-is-current beats asked-this-interval
    [{ pongHash: 4, heldHash: 4, lastAskedAgoMs: 10, minIntervalMs: 2000 }, { action: 'hold', reason: 'held-is-current' }],
    [{ pongHash: 4, heldHash: 5, lastAskedAgoMs: undefined, minIntervalMs: 2000 }, { action: 'ask', reason: 'hash-differs' }],
    [{ pongHash: 0, heldHash: undefined, lastAskedAgoMs: undefined, minIntervalMs: 2000 }, { action: 'ask', reason: 'none-held' }],
    [{ pongHash: 4, heldHash: undefined, lastAskedAgoMs: 1999, minIntervalMs: 2000 }, { action: 'hold', reason: 'asked-this-interval' }],
    [{ pongHash: 4, heldHash: 5, lastAskedAgoMs: 0, minIntervalMs: 2000 }, { action: 'hold', reason: 'asked-this-interval' }],
    [{ pongHash: 4, heldHash: 5, lastAskedAgoMs: 2000, minIntervalMs: 2000 }, { action: 'ask', reason: 'hash-differs' }],
    [{ pongHash: 4, heldHash: undefined, lastAskedAgoMs: -5000, minIntervalMs: 2000 }, { action: 'ask', reason: 'none-held' }],
  ];
  for (const [input, expected] of rows) {
    it(`${JSON.stringify(input)} → ${expected.action}/${expected.reason}`, () => expect(decideProfileAsk(input)).toEqual(expected));
  }
});

describe('decideProfileStore', () => {
  const rows: Array<[string, Parameters<typeof decideProfileStore>[0], ReturnType<typeof decideProfileStore>]> = [
    ['nothing held, never stored', { heldHash: undefined, messageHash: 4, lastStoredAgoMs: undefined, minIntervalMs: 2000 }, { action: 'store' }],
    ['a new hash, never stored', { heldHash: 3, messageHash: 4, lastStoredAgoMs: undefined, minIntervalMs: 2000 }, { action: 'store' }],
    ['the held hash', { heldHash: 4, messageHash: 4, lastStoredAgoMs: undefined, minIntervalMs: 2000 }, { action: 'hold', reason: 'held-is-current' }],
    ['the held hash beats stored-this-interval', { heldHash: 4, messageHash: 4, lastStoredAgoMs: 10, minIntervalMs: 2000 }, { action: 'hold', reason: 'held-is-current' }],
    ['stored this interval', { heldHash: 3, messageHash: 4, lastStoredAgoMs: 1999, minIntervalMs: 2000 }, { action: 'hold', reason: 'stored-this-interval' }],
    ['stored just now', { heldHash: 3, messageHash: 4, lastStoredAgoMs: 0, minIntervalMs: 2000 }, { action: 'hold', reason: 'stored-this-interval' }],
    ['stored exactly one interval ago', { heldHash: 3, messageHash: 4, lastStoredAgoMs: 2000, minIntervalMs: 2000 }, { action: 'store' }],
    ['clock stepped back', { heldHash: 3, messageHash: 4, lastStoredAgoMs: -5000, minIntervalMs: 2000 }, { action: 'store' }],
  ];
  for (const [name, input, expected] of rows) {
    it(name, () => expect(decideProfileStore(input)).toEqual(expected));
  }
});

describe('decideProfileAnswer', () => {
  const own = { nickname: 'Ana' };
  const rows: Array<[string, Parameters<typeof decideProfileAnswer>[0], ReturnType<typeof decideProfileAnswer>]> = [
    ['no own profile', { own: undefined, lastSentAgoMs: undefined, minIntervalMs: 2000 }, { action: 'hold', reason: 'no-own-profile' }],
    ['never sent', { own, lastSentAgoMs: undefined, minIntervalMs: 2000 }, { action: 'send' }],
    ['sent this interval', { own, lastSentAgoMs: 1999, minIntervalMs: 2000 }, { action: 'hold', reason: 'sent-this-interval' }],
    ['sent just now', { own, lastSentAgoMs: 0, minIntervalMs: 2000 }, { action: 'hold', reason: 'sent-this-interval' }],
    ['sent one interval ago', { own, lastSentAgoMs: 2000, minIntervalMs: 2000 }, { action: 'send' }],
    ['clock stepped back', { own, lastSentAgoMs: -5000, minIntervalMs: 2000 }, { action: 'send' }],
  ];
  for (const [name, input, expected] of rows) {
    it(name, () => expect(decideProfileAnswer(input)).toEqual(expected));
  }
});
