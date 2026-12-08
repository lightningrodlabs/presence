import { describe, expect, it } from 'vitest';
import { CellType } from '@holochain/client';
import { buildShareCode } from '../build-share-code';
import { decodeShareCode, SHARE_CODE_MAX_CHARS, SHARE_CODE_NAME_MAX_CHARS } from '../share-code';
import { encodeHashToBase64 } from '@holochain/client';

const dna = new Uint8Array(39).fill(3);
const agent = new Uint8Array(39).fill(4);
const DNA_B64 = encodeHashToBase64(dna);

function appInfo(opts: { seed?: string; role?: string; cloneFirst?: boolean } = {}): any {
  const seed = opts.seed ?? 'seed-1';
  const provisioned = {
    type: CellType.Provisioned,
    value: { cell_id: [dna, agent], dna_modifiers: { network_seed: seed } },
  };
  const cloned = {
    type: CellType.Cloned,
    value: { cell_id: [new Uint8Array(39).fill(9), agent], dna_modifiers: { network_seed: 'clone-seed' } },
  };
  return {
    cell_info: {
      [opts.role ?? 'presence']: opts.cloneFirst ? [cloned, provisioned] : [provisioned, cloned],
    },
  };
}

const base = { appInfo: appInfo(), spaceName: 'Home', bootstrapUrl: 'https://boot', relayUrl: undefined };

describe('buildShareCode', () => {
  it('carries the provisioned cell, the name and the bootstrap url, and round-trips', () => {
    const r = buildShareCode(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.code).toEqual({ v: 1, seed: 'seed-1', dnaHash: DNA_B64, name: 'Home', bootstrapUrl: 'https://boot' });
    expect(decodeShareCode(r.text)).toEqual({ ok: true, code: r.code });
  });

  it('skips a clone cell listed first', () => {
    const r = buildShareCode({ ...base, appInfo: appInfo({ cloneFirst: true }) });
    expect(r.ok && r.code.seed).toBe('seed-1');
  });

  it.each([
    ['a relay url', 'https://relay', 'https://relay'],
    ['an empty relay url', '', undefined],
    ['no relay url', undefined, undefined],
  ])('%s', (_n, relayUrl, expected) => {
    const r = buildShareCode({ ...base, relayUrl });
    expect(r.ok && r.code.relayUrl).toBe(expected);
    expect(r.ok && 'relayUrl' in r.code).toBe(expected !== undefined);
    if (r.ok) expect(decodeShareCode(r.text).ok).toBe(true);
  });

  it('names an undefined space "Presence"', () => {
    const r = buildShareCode({ ...base, spaceName: undefined });
    expect(r.ok && r.code.name).toBe('Presence');
  });

  it('cuts a long name to the limit and still decodes', () => {
    const r = buildShareCode({ ...base, spaceName: 'x'.repeat(200) });
    expect(r.ok && r.code.name.length).toBe(SHARE_CODE_NAME_MAX_CHARS);
    if (r.ok) expect(decodeShareCode(r.text).ok).toBe(true);
  });

  it('cuts a name of astral characters so the decoder still accepts it', () => {
    const r = buildShareCode({ ...base, spaceName: '\u{1F600}'.repeat(60) });
    expect(r.ok && r.code.name.length).toBeLessThanOrEqual(SHARE_CODE_NAME_MAX_CHARS);
    if (r.ok) expect(decodeShareCode(r.text).ok).toBe(true);
  });

  it.each([undefined, ''])('refuses bootstrap url %j', bootstrapUrl => {
    expect(buildShareCode({ ...base, bootstrapUrl })).toEqual({ ok: false, reason: 'no-bootstrap-url' });
  });

  it('refuses app info with no provisioned presence cell', () => {
    expect(buildShareCode({ ...base, appInfo: appInfo({ role: 'other' }) })).toEqual({
      ok: false,
      reason: 'no-provisioned-cell',
    });
    expect(buildShareCode({ ...base, appInfo: null })).toEqual({ ok: false, reason: 'no-provisioned-cell' });
  });
});

describe('buildShareCode length', () => {
  const lenWith = (n: number) => {
    const r = buildShareCode({ ...base, bootstrapUrl: 'h'.repeat(n) });
    return r;
  };
  it('exactly SHARE_CODE_MAX_CHARS passes, one more refuses', () => {
    const at = (n: number) => (lenWith(n) as any).text?.length;
    // The text grows monotonically (about 4/3 per URL char): find the edge.
    let n = 1000;
    while (lenWith(n + 1).ok) n++;
    const last = lenWith(n);
    expect(last.ok && last.text.length).toBeLessThanOrEqual(SHARE_CODE_MAX_CHARS);
    expect(lenWith(n + 1)).toEqual({ ok: false, reason: 'code-too-long' });
    // Base64 grows in steps of 4 per 3 bytes: some n lands exactly on the limit.
    expect([2045, 2046, 2047, 2048].includes(at(n))).toBe(true);
    const exact = Array.from({ length: 4 }, (_, i) => at(n - i)).includes(SHARE_CODE_MAX_CHARS);
    expect(exact).toBe(true);
  });

  it('every ok result decodes', () => {
    for (const n of [1, 50, 500, 1000, 1400, 1500, 1600, 3000]) {
      for (const name of ['', 'N', 'x'.repeat(200)]) {
        const r = buildShareCode({ ...base, spaceName: name, bootstrapUrl: 'h'.repeat(n), relayUrl: n % 2 ? 'r'.repeat(n) : undefined });
        if (r.ok) expect(decodeShareCode(r.text)).toEqual({ ok: true, code: r.code });
        else expect(r.reason).toBe('code-too-long');
      }
    }
  });
});
