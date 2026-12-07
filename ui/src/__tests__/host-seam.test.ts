import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';

/**
 * Source pin for the host seam (`ui/src/host/host.ts`): profile readers
 * consume `profilesViewContext`, never the library's `profilesStoreContext`,
 * and only `ui/src/host/` names the Moss client (`WeaveClient`,
 * `weaveClientContext`, `isWeaveContext`), the raw Moss host API global
 * (`__WEAVE_API__`) or a Tauri package (`@tauri-apps/`). Type-only imports
 * of other `@theweave/api` names stay legal. Reads source as text, following the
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

const HOST_ONLY_NAMES = [
  'WeaveClient',
  'weaveClientContext',
  'isWeaveContext',
  '__WEAVE_API__',
  '@tauri-apps/',
];

function hostOnlyNamesIn(text: string): string[] {
  return HOST_ONLY_NAMES.filter(name => text.includes(name));
}

function namesMossClient(path: string): string[] {
  return hostOnlyNamesIn(readFileSync(join(SRC, path), 'utf8'));
}

describe('host seam', () => {
  it('negative control: the file walk finds the source tree', () => {
    const files = filesOutsideHost();
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain(join('room', 'room-view.ts'));
    expect(files).toContain('presence-app.ts');
  });

  it('negative control: the matcher finds the Moss client names where they live', () => {
    expect(namesMossClient(join('host', 'moss-host.ts'))).toEqual([
      'WeaveClient',
      'isWeaveContext',
    ]);
  });

  it('negative control: the matcher finds the raw global and a Tauri import', () => {
    expect(
      hostOnlyNamesIn(
        "window.__WEAVE_API__.openAsset(w); import { invoke } from '@tauri-apps/api/core';"
      )
    ).toEqual(['__WEAVE_API__', '@tauri-apps/']);
  });

  it('no file outside ui/src/host names WeaveClient, weaveClientContext, isWeaveContext, __WEAVE_API__ or @tauri-apps/', () => {
    const offenders = filesOutsideHost()
      .map(p => ({ file: p, names: namesMossClient(p) }))
      .filter(o => o.names.length > 0);
    expect(offenders).toEqual([]);
  });

  it('no file outside ui/src/host mentions profilesStoreContext', () => {
    const offenders = filesOutsideHost().filter(p =>
      readFileSync(join(SRC, p), 'utf8').includes('profilesStoreContext')
    );
    expect(offenders).toEqual([]);
  });
});
