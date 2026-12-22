import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_SHARING_KEY,
  readDiagnosticSharing,
  writeDiagnosticSharing,
} from '../diagnostic-sharing';

function memory(initial?: string) {
  const m = new Map<string, string>();
  if (initial !== undefined) m.set(DIAGNOSTIC_SHARING_KEY, initial);
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}

describe('readDiagnosticSharing', () => {
  const rows: [string, string | undefined, 'moss' | 'standalone', boolean][] = [
    ['Moss, nothing stored', undefined, 'moss', false],
    ['stand-alone, nothing stored', undefined, 'standalone', true],
    ['Moss, turned on', 'on', 'moss', true],
    ['stand-alone, turned off', 'off', 'standalone', false],
    ['Moss, a value it does not know', 'yes', 'moss', false],
    ['stand-alone, a value it does not know', 'true', 'standalone', true],
  ];
  it.each(rows)('%s', (_name, stored, host, expected) => {
    expect(readDiagnosticSharing(memory(stored), host)).toBe(expected);
  });

  it('gives the default when the storage throws', () => {
    const throwing = {
      getItem: () => {
        throw new Error('denied');
      },
    };
    expect(readDiagnosticSharing(throwing, 'standalone')).toBe(true);
    expect(readDiagnosticSharing(throwing, 'moss')).toBe(false);
  });
});

describe('writeDiagnosticSharing', () => {
  it('stores a choice that the read returns, against the default', () => {
    const s = memory();
    writeDiagnosticSharing(s, true);
    expect(readDiagnosticSharing(s, 'moss')).toBe(true);
    writeDiagnosticSharing(s, false);
    expect(readDiagnosticSharing(s, 'standalone')).toBe(false);
  });
});
