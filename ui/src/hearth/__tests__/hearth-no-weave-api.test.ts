/**
 * Global constraint: no file under `ui/src/hearth/` imports `@theweave/api`.
 * Only `hearth-host.ts` and `ui/src/host/` touch the host API; the Hearth takes
 * its types from `ui/src/host/host.ts`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('ui/src/hearth and the host API', () => {
  it('no .ts file under ui/src/hearth names @theweave/api', () => {
    const files = tsFiles(ROOT).filter(f => !f.endsWith('hearth-no-weave-api.test.ts'));
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.filter(f => readFileSync(f, 'utf8').includes('@theweave/api'));
    expect(offenders).toEqual([]);
  });
});
