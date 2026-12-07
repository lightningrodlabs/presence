import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';

/**
 * Source pin for the host seam (`ui/src/host/host.ts`): profile readers
 * consume `profilesViewContext`, never the library's `profilesStoreContext`.
 * Reads source as text, following the other source-pin tests.
 */
const SRC = fileURLToPath(new URL('..', import.meta.url));
const HOST_DIR = join(SRC, 'host');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('host seam', () => {
  it('no file outside ui/src/host mentions profilesStoreContext', () => {
    const offenders = sourceFiles(SRC)
      .filter(p => !p.startsWith(HOST_DIR + sep))
      .filter(p => relative(SRC, p) !== join('__tests__', 'host-seam.test.ts'))
      .filter(p => readFileSync(p, 'utf8').includes('profilesStoreContext'))
      .map(p => relative(SRC, p));
    expect(offenders).toEqual([]);
  });
});
