import { describe, expect, it } from 'vitest';
import {
  cleanFileName,
  decideImageLimits,
  fallbackText,
  MAX_FILE_BYTES,
  parseAttachment,
} from '../hearth-attachment.js';
import { webp } from './webp-helper.js';

describe('parseAttachment for images', () => {
  const ok = { kind: 'image', dataUrl: webp('VP8 ', 10, 5), width: 10, height: 5 };

  it('accepts a small WebP image and drops unknown fields', () => {
    expect(parseAttachment(ok)).toEqual(ok);
    expect(parseAttachment({ ...ok, onload: 'x' })).toEqual(ok);
  });

  it('takes the dimensions from the image, not from the sender', () => {
    for (const form of ['VP8 ', 'VP8L', 'VP8X'] as const) {
      const dataUrl = webp(form, 1280, 853);
      expect(parseAttachment({ kind: 'image', dataUrl, width: 1, height: 9999 })).toEqual({
        kind: 'image',
        dataUrl,
        width: 1280,
        height: 853,
      });
    }
  });

  it('rejects an image that is larger than a sender makes (5000 px and more)', () => {
    for (const form of ['VP8 ', 'VP8L', 'VP8X'] as const) {
      expect(parseAttachment({ ...ok, dataUrl: webp(form, 16000, 100) })).toBeUndefined();
      expect(parseAttachment({ ...ok, dataUrl: webp(form, 100, 16000) })).toBeUndefined();
      expect(parseAttachment({ ...ok, dataUrl: webp(form, 5000, 5000) })).toBeUndefined();
      expect(parseAttachment({ ...ok, dataUrl: webp(form, 1281, 10) })).toBeUndefined();
    }
  });

  it('rejects anything that is not an inline WebP image', () => {
    for (const dataUrl of [
      'data:image/svg+xml;base64,AAAA',
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+',
      'data:text/html;base64,AAAA',
      'data:image/png;base64,iVBORw0KGgo=',
      'data:image/webp;base64,AAAA',
      'https://example.org/x.webp',
      ok.dataUrl + '" onerror="x',
      undefined,
    ]) {
      expect(parseAttachment({ ...ok, dataUrl })).toBeUndefined();
    }
  });

  it('rejects an image over the limit', () => {
    const start = ok.dataUrl.replace(/=+$/, '');
    expect(parseAttachment({ ...ok, dataUrl: start + 'A'.repeat(500_000) })).toBeUndefined();
  });

  it('rejects unknown kinds', () => {
    expect(parseAttachment({ kind: 'other' })).toBeUndefined();
    expect(parseAttachment(null)).toBeUndefined();
    expect(parseAttachment('image')).toBeUndefined();
  });

  it('has a text for a build that cannot show images', () => {
    expect(fallbackText(parseAttachment(ok)!)).toBe('[image]');
  });
});

describe('parseAttachment for files', () => {
  const ok = { kind: 'file', fileId: 'f-1', name: 'a.pdf', size: 5, sha256: 'a'.repeat(64) };
  const nameOf = (name: unknown) => {
    const parsed = parseAttachment({ ...ok, name });
    return parsed?.kind === 'file' ? parsed.name : undefined;
  };

  it('accepts an offer, also for an empty file and the largest size', () => {
    expect(parseAttachment(ok)).toEqual(ok);
    expect(parseAttachment({ ...ok, size: 0 })).toEqual({ ...ok, size: 0 });
    expect(parseAttachment({ ...ok, size: MAX_FILE_BYTES })).toBeDefined();
    expect(fallbackText(parseAttachment(ok)!)).toBe('[file: a.pdf]');
  });

  it('rejects an impossible size, hash or id', () => {
    for (const size of [-1, 1.5, MAX_FILE_BYTES + 1, '5', undefined]) {
      expect(parseAttachment({ ...ok, size })).toBeUndefined();
    }
    for (const sha256 of ['a'.repeat(63), 'z'.repeat(64), 5]) {
      expect(parseAttachment({ ...ok, sha256 })).toBeUndefined();
    }
    for (const fileId of ['', 'a'.repeat(65), 'a b', '../x', 5]) {
      expect(parseAttachment({ ...ok, fileId })).toBeUndefined();
    }
    expect(parseAttachment({ ...ok, fileId: 'a'.repeat(64) })).toBeDefined();
  });

  it('cleans the name', () => {
    expect(nameOf('../../a\u202egnp.exe')).toBe('agnp.exe');
    expect(nameOf('../../x')).toBe('x');
    expect(nameOf('C:\\dir\\b.txt')).toBe('b.txt');
    expect(nameOf('a\nb.txt')).toBe('ab.txt');
    for (const empty of ['', '..', '  ', '/', 7]) expect(nameOf(empty)).toBe('file');
    const long = nameOf('x'.repeat(500) + '.pdf')!;
    expect(long).toHaveLength(200);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(cleanFileName('a\u202egnp.exe')).toBe('agnp.exe');
  });
});

describe('cleanFileName agrees with the Rust cleaner (files.rs clean_file_name)', () => {
  // The same table is in the Rust test: the name shown is the name saved.
  it.each([
    ['plan.pdf', 'plan.pdf'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\x\\evil.exe', 'evil.exe'],
    ['C:evil.exe', 'C_evil.exe'],
    ['a.txt:s', 'a.txt_s'],
    ['a<b>c"d|e?f*g.txt', 'a_b_c_d_e_f_g.txt'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['COM1.log', '_COM1.log'],
    ['Lpt9', '_Lpt9'],
    ['CON .txt', '_CON .txt'],
    ['console.txt', 'console.txt'],
    ['name. . .', 'name'],
    ['name  ', 'name'],
    ['.bashrc', 'bashrc'],
    ['..', 'file'],
    ['', 'file'],
    ['a/b/', 'file'],
    // The cap is 200 bytes of UTF-8, cut between characters (final review B2).
    ['a'.repeat(199) + '\u{1F600}\u{1F600}', 'a'.repeat(199)],
    ['\u00e9'.repeat(150), '\u00e9'.repeat(100)],
    ['x'.repeat(190) + '\u00e9'.repeat(10) + '.pdf', 'x'.repeat(190) + '\u00e9'.repeat(3) + '.pdf'],
  ])('%j -> %j', (input, expected) => {
    expect(cleanFileName(input)).toBe(expected);
  });

  // Not in the Rust table: a Rust string cannot hold a lone surrogate.
  it('drops a lone surrogate, so the stand-alone app can percent-encode the name (final review B2)', () => {
    expect(cleanFileName('a\uD83Db.txt')).toBe('ab.txt');
    expect(cleanFileName('a\uDE00b.txt')).toBe('ab.txt');
    expect(cleanFileName('\u{1F600}.txt')).toBe('\u{1F600}.txt');
    for (const name of ['a\uD83D', 'x'.repeat(199) + '\u{1F600}', 'y'.repeat(150) + '\u{1F600}'.repeat(30) + '.txt']) {
      expect(() => encodeURIComponent(cleanFileName(name))).not.toThrow();
    }
  });
});

describe('decideImageLimits', () => {
  it.each([
    [true, { maxSide: 640, maxBytes: 60_000, reason: 'signals-media-target' }],
    [false, { maxSide: 1280, maxBytes: 300_000, reason: 'default' }],
  ])('anyTargetOnSignalsMedia %s', (anyTargetOnSignalsMedia, expected) => {
    expect(decideImageLimits({ anyTargetOnSignalsMedia })).toEqual(expected);
  });
});
