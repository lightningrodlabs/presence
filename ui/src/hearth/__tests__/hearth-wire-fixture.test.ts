import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseHearthChunk } from '../hearth-payload.js';

/**
 * `fixtures/hearth-wire.json` declares one example of each Hearth chunk shape.
 * A field the sender adds or renames, or one the parser forgets, makes the key
 * sets differ here.
 */
const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../fixtures/hearth-wire.json', import.meta.url)), 'utf8'),
) as Record<string, Record<string, unknown>>;

describe('hearth wire fixture', () => {
  it('has the eight shapes', () => {
    expect(Object.keys(fixture).sort()).toEqual(
      ['ack', 'fileChunk', 'fileGone', 'fileReq', 'msg', 'msgWithFile', 'msgWithImage', 'ping'].sort(),
    );
  });

  it.each(Object.keys(fixture))('%s parses with exactly the fixture fields', (name) => {
    const parsed = parseHearthChunk(fixture[name], 1_700_000_000_000);
    expect(parsed).toBeDefined();
    expect(Object.keys(parsed!).sort()).toEqual(Object.keys(fixture[name]).sort());
    expect(parsed).toEqual(fixture[name]);
  });

  it('the attachment fields match too', () => {
    for (const name of ['msgWithImage', 'msgWithFile']) {
      const parsed = parseHearthChunk(fixture[name], 1_700_000_000_000) as { attachment: object };
      const sent = fixture[name].attachment as object;
      expect(Object.keys(parsed.attachment).sort()).toEqual(Object.keys(sent).sort());
    }
  });
});
