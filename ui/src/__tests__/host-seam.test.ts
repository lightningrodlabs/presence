import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';

/**
 * Source pin for the host seam (`ui/src/host/host.ts`): profile readers
 * consume `profilesViewContext`, never the library's `profilesStoreContext`,
 * and only `ui/src/host/` names the Moss client (`WeaveClient`,
 * `weaveClientContext`, `isWeaveContext`). Type-only imports of other
 * `@theweave/api` names stay legal. Reads source as text, following the
 * other source-pin tests.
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

const THIS_FILE = join('__tests__', 'host-seam.test.ts');

/** Every `.ts` file under ui/src outside ui/src/host, this file excluded,
 *  as paths relative to ui/src. */
function filesOutsideHost(): string[] {
  return sourceFiles(SRC)
    .filter(p => !p.startsWith(HOST_DIR + sep))
    .map(p => relative(SRC, p))
    .filter(p => p !== THIS_FILE);
}

const MOSS_CLIENT_NAMES = ['WeaveClient', 'weaveClientContext', 'isWeaveContext'];

/**
 * Task 4 deletes this allowlist. Files that still name `WeaveClient`
 * because `StreamsStore.connect` takes the raw client for its
 * `localModels` argument; Task 4 changes that signature.
 */
const TASK_4_ALLOWLIST = [
  'streams-store.ts',
  join('__tests__', 'streams-store-wiring.test.ts'),
];

function namesMossClient(path: string): string[] {
  const text = readFileSync(join(SRC, path), 'utf8');
  return MOSS_CLIENT_NAMES.filter(name => text.includes(name));
}

describe('host seam', () => {
  it('negative control: the file walk finds the source tree', () => {
    const files = filesOutsideHost();
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain(join('room', 'room-view.ts'));
    expect(files).toContain('presence-app.ts');
  });

  it('no file outside ui/src/host names WeaveClient, weaveClientContext or isWeaveContext', () => {
    const offenders = filesOutsideHost()
      .filter(p => !TASK_4_ALLOWLIST.includes(p))
      .map(p => ({ file: p, names: namesMossClient(p) }))
      .filter(o => o.names.length > 0);
    expect(offenders).toEqual([]);
  });

  it('every Task 4 allowlist entry still names WeaveClient (a stale entry fails)', () => {
    for (const p of TASK_4_ALLOWLIST) {
      expect(namesMossClient(p), p).toContain('WeaveClient');
    }
  });

  it('no file outside ui/src/host mentions profilesStoreContext', () => {
    const offenders = filesOutsideHost().filter(p =>
      readFileSync(join(SRC, p), 'utf8').includes('profilesStoreContext')
    );
    expect(offenders).toEqual([]);
  });
});
