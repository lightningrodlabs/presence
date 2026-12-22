import { describe, expect, it } from 'vitest';
import {
  BUILD_NUMBER_MAX_CHARS,
  BUILD_VERSION_MAX_CHARS,
  buildIdentity,
  buildIdentityKey,
  describeBuildIdentity,
  describeBuildIdentityShort,
  parseBuildIdentity,
  platformOf,
} from '../build-identity';

describe('platformOf', () => {
  const rows: [string, string, number, string][] = [
    ['Android Chrome', 'Mozilla/5.0 (Linux; Android 14; Pixel 7 Pro) AppleWebKit/537.36', 5, 'android'],
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15', 5, 'ios'],
    ['iPad, old UA', 'Mozilla/5.0 (iPad; CPU OS 12_0 like Mac OS X)', 5, 'ios'],
    ['iPad, desktop UA', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 5, 'ios'],
    ['Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 0, 'macos'],
    ['Windows WebView2', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131', 0, 'windows'],
    ['Linux WebKitGTK', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15', 0, 'linux'],
    ['Electron on Linux', 'Mozilla/5.0 (X11; Linux x86_64) Chrome/128 Electron/32', 0, 'linux'],
    ['empty', '', 0, 'unknown'],
  ];
  it.each(rows)('%s', (_name, ua, touch, expected) => {
    expect(platformOf(ua, touch)).toBe(expected);
  });
});

describe('buildIdentity', () => {
  it('drops an empty build number (a local build)', () => {
    expect(
      buildIdentity({ host: 'moss', userAgent: 'X11; Linux', version: '0.17.7', build: '' })
    ).toEqual({ host: 'moss', platform: 'linux', version: '0.17.7' });
  });
  it('keeps a build number', () => {
    expect(
      buildIdentity({ host: 'standalone', userAgent: 'Android', version: '0.17.7', build: '120' })
    ).toEqual({ host: 'standalone', platform: 'android', version: '0.17.7', build: '120' });
  });
});

describe('parseBuildIdentity', () => {
  const ok = { host: 'standalone', platform: 'macos', version: '0.17.7', build: '120' };
  it('accepts a full identity', () => {
    expect(parseBuildIdentity(ok)).toEqual(ok);
  });
  it('builds a fresh object and ignores other keys', () => {
    const raw = JSON.parse('{"host":"moss","platform":"linux","version":"1.0","__proto__":{"x":1},"extra":2}');
    const out = parseBuildIdentity(raw)!;
    expect(out).toEqual({ host: 'moss', platform: 'linux', version: '1.0' });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
  const refused: [string, unknown][] = [
    ['not an object', 'moss'],
    ['an array', []],
    ['null', null],
    ['unknown host', { ...ok, host: 'electron' }],
    ['missing version', { host: 'moss', platform: 'linux' }],
    ['empty version', { ...ok, version: '' }],
    ['long version', { ...ok, version: '1'.repeat(BUILD_VERSION_MAX_CHARS + 1) }],
    ['markup in version', { ...ok, version: '<b>1</b>' }],
  ];
  it.each(refused)('refuses %s', (_name, raw) => {
    expect(parseBuildIdentity(raw)).toBeUndefined();
  });
  it('reads an unknown platform as unknown', () => {
    expect(parseBuildIdentity({ ...ok, platform: 'beos' })?.platform).toBe('unknown');
  });
  it('drops a bad build number and keeps the rest', () => {
    expect(parseBuildIdentity({ ...ok, build: '9'.repeat(BUILD_NUMBER_MAX_CHARS + 1) })).toEqual({
      host: 'standalone',
      platform: 'macos',
      version: '0.17.7',
    });
    expect(parseBuildIdentity({ ...ok, build: 'a b' })?.build).toBeUndefined();
  });
});

describe('describeBuildIdentity', () => {
  it('names a released stand-alone build', () => {
    expect(
      describeBuildIdentity({ host: 'standalone', platform: 'macos', version: '0.17.7', build: '120' })
    ).toBe('Presence 0.17.7 (build 120), stand-alone app on macOS');
  });
  it('names a local Moss build', () => {
    expect(describeBuildIdentity({ host: 'moss', platform: 'windows', version: '0.17.7' })).toBe(
      'Presence 0.17.7 (local build), in Moss on Windows'
    );
  });
});

describe('describeBuildIdentityShort', () => {
  it('is the version, the build number or local, and the operating system', () => {
    expect(
      describeBuildIdentityShort({ host: 'standalone', platform: 'macos', version: '0.17.7', build: '120' })
    ).toBe('v0.17.7-120 macos');
    expect(describeBuildIdentityShort({ host: 'moss', platform: 'windows', version: '0.17.7' })).toBe(
      'v0.17.7-local windows'
    );
  });
});

describe('buildIdentityKey', () => {
  it('differs when any field differs', () => {
    const a = { host: 'moss', platform: 'linux', version: '1', build: '2' } as const;
    const keys = new Set([
      buildIdentityKey(a),
      buildIdentityKey({ ...a, host: 'standalone' }),
      buildIdentityKey({ ...a, platform: 'macos' }),
      buildIdentityKey({ ...a, version: '3' }),
      buildIdentityKey({ ...a, build: '4' }),
      buildIdentityKey({ host: 'moss', platform: 'linux', version: '1' }),
    ]);
    expect(keys.size).toBe(6);
  });
});
