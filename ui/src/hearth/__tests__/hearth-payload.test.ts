import { describe, expect, it } from 'vitest';
import { HEARTH_FILE_CHUNK_BYTES, MAX_FILE_BYTES } from '../hearth-attachment.js';
import {
  MAX_CLOCK_DIFFERENCE_MS,
  MAX_RECEIVED_CHARACTERS,
  parseHearthChunk,
} from '../hearth-payload.js';
import { webp } from './webp-helper.js';

const NOW = 1_700_000_000_000;
const parse = (value: unknown) => parseHearthChunk(value, NOW);

describe('parseHearthChunk', () => {
  it('accepts what a Hearth sends', () => {
    expect(parse({ t: 'Msg', created: 5, text: 'hi' })).toEqual({ t: 'Msg', created: 5, text: 'hi' });
    expect(parse({ t: 'Ack', created: 5 })).toEqual({ t: 'Ack', created: 5 });
    expect(parse({ t: 'Ping', created: 5 })).toEqual({ t: 'Ping', created: 5 });
  });

  it('rejects a message whose text or time has the wrong type', () => {
    expect(parse({ t: 'Msg', created: 1, text: 5 })).toBeUndefined();
    expect(parse({ t: 'Msg', created: 1 })).toBeUndefined();
    for (const created of ['x1', 1.5, null, undefined]) {
      expect(parse({ t: 'Msg', created, text: 'hi' })).toBeUndefined();
      expect(parse({ t: 'Ack', created })).toBeUndefined();
    }
  });

  it('rejects a message from the far future, which would always sort last', () => {
    const at = (created: number) => parse({ t: 'Msg', created, text: 'hi' });
    expect(at(NOW + MAX_CLOCK_DIFFERENCE_MS)).toBeDefined();
    expect(at(NOW + MAX_CLOCK_DIFFERENCE_MS + 1)).toBeUndefined();
  });

  it('shortens a text that no current build would send', () => {
    const received = (length: number) =>
      (parse({ t: 'Msg', created: 1, text: 'x'.repeat(length) }) as { text: string }).text;
    expect(received(MAX_RECEIVED_CHARACTERS)).toBe('x'.repeat(MAX_RECEIVED_CHARACTERS));
    expect(received(MAX_RECEIVED_CHARACTERS + 1)).toBe(`${'x'.repeat(MAX_RECEIVED_CHARACTERS)}…`);
  });

  it('rejects an unknown type and a value that is not an object', () => {
    expect(parse({ t: 'Other', created: 1 })).toBeUndefined();
    expect(parse({ type: 'Msg', created: 1, text: 'a' })).toBeUndefined();
    for (const v of [null, undefined, '{', 5, []]) expect(parse(v)).toBeUndefined();
  });

  it('keeps the text of a message with a malformed attachment', () => {
    expect(parse({ t: 'Msg', created: 1, text: 'a', attachment: { kind: 'x' } })).toEqual({
      t: 'Msg',
      created: 1,
      text: 'a',
    });
  });

  it('drops an SVG or oversized image and cleans a hostile file name (Review Focus 1)', () => {
    const msg = (attachment: unknown) => parse({ t: 'Msg', created: 1, text: 'a', attachment });
    const bare = { t: 'Msg', created: 1, text: 'a' };
    expect(
      msg({ kind: 'image', dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', width: 1, height: 1 }),
    ).toEqual(bare);
    expect(msg({ kind: 'image', dataUrl: webp('VP8X', 5000, 5000), width: 1, height: 1 })).toEqual(bare);
    const file = (name: string) =>
      msg({ kind: 'file', fileId: 'f', name, size: 1, sha256: 'a'.repeat(64) }) as {
        attachment: { name: string };
      };
    expect(file('../../x').attachment.name).toBe('x');
    expect(file('a\u202egnp.exe').attachment.name).toBe('agnp.exe');
  });
});

describe('parseHearthChunk file shapes', () => {
  const req = { t: 'FileReq', fileId: 'f-1', transferId: 't_1', offset: 0, length: 1 };
  const chunk = { t: 'FileChunk', transferId: 't1', offset: 0, bytes: 'AAAA' };
  const gone = { t: 'FileGone', transferId: 't1' };
  const sized = (decoded: number) => btoa('a'.repeat(decoded));

  it('accepts one legal row of each', () => {
    expect(parse(req)).toEqual(req);
    expect(parse(chunk)).toEqual(chunk);
    expect(parse(gone)).toEqual(gone);
  });

  it('accepts the bounds and rejects what is past them', () => {
    const rows: Array<[unknown, boolean]> = [
      [{ ...req, offset: MAX_FILE_BYTES }, true],
      [{ ...req, offset: MAX_FILE_BYTES + 1 }, false],
      [{ ...req, offset: -1 }, false],
      [{ ...req, offset: 1.5 }, false],
      [{ ...req, length: HEARTH_FILE_CHUNK_BYTES }, true],
      [{ ...req, length: HEARTH_FILE_CHUNK_BYTES + 1 }, false],
      [{ ...req, length: 50_000_000 }, false],
      [{ ...req, length: 0 }, false],
      [{ ...req, fileId: 'a'.repeat(64) }, true],
      [{ ...req, fileId: 'a'.repeat(65) }, false],
      [{ ...req, transferId: '' }, false],
      [{ ...req, transferId: 'a b' }, false],
      [{ ...chunk, offset: MAX_FILE_BYTES }, true],
      [{ ...chunk, offset: MAX_FILE_BYTES + 1 }, false],
      [{ ...chunk, offset: -1 }, false],
      [{ ...chunk, bytes: sized(HEARTH_FILE_CHUNK_BYTES) }, true],
      [{ ...chunk, bytes: sized(HEARTH_FILE_CHUNK_BYTES + 1) }, false],
      [{ ...chunk, bytes: 'not base64!' }, false],
      [{ ...chunk, bytes: 5 }, false],
      [{ ...chunk, transferId: '../x' }, false],
      [{ ...gone, transferId: 'a'.repeat(64) }, true],
      [{ ...gone, transferId: 'a'.repeat(65) }, false],
      [{ t: 'FileGone' }, false],
    ];
    for (const [value, accepted] of rows) {
      expect(parse(value) !== undefined, JSON.stringify(value).slice(0, 80)).toBe(accepted);
    }
  });
});

describe('parseHearthChunk channel id', () => {
  it('keeps a valid ch and adds no key without one', () => {
    expect(parse({ t: 'Msg', created: 5, text: 'hi', ch: 'marketing' })).toEqual({
      t: 'Msg', created: 5, text: 'hi', ch: 'marketing',
    });
    expect('ch' in parse({ t: 'Msg', created: 5, text: 'hi' })!).toBe(false);
  });

  it.each([['Marketing'], [''], ['a'.repeat(41)], [7], ['-x']])('refuses ch %j', (ch) => {
    expect(parse({ t: 'Msg', created: 5, text: 'hi', ch })).toBeUndefined();
  });

  it('accepts the longest id, 40 characters', () => {
    expect(parse({ t: 'Msg', created: 5, text: 'hi', ch: 'a'.repeat(40) })).toBeDefined();
  });
});

