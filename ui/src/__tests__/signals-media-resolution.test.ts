/**
 * Guard for the `@lightningrodlabs/signals-media` dependency, after the
 * model in `webrtc-peer-resolution.test.ts`: three releases bundled a
 * registry copy of webrtc-peer older than the workspace one, because the
 * range in `ui/package.json` excluded the workspace version and npm nested
 * a registry tarball under `ui/node_modules/`.
 *
 * Presence's signals voice and video ARE this package since the adoption
 * round (2026-12-02), so a stale copy would ship old media code with no
 * failing test. This resolves the package with real Node resolution from
 * ui/src, the algorithm Vite uses for the build, and pins it to the
 * workspace source.
 */
import { describe, expect, test } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRequire = createRequire(import.meta.url);

/**
 * The package.json Node resolution finds for a bare specifier from this
 * file. `resolve.paths` returns the node_modules candidate directories in
 * Node's lookup order (nearest first — `ui/node_modules` before the repo
 * root's), so the first existing candidate is the copy every import from
 * ui/src gets. This deliberately sidesteps the package's `exports` map:
 * we want the winning package directory, not an entry point.
 */
function resolvedPackageJson(specifier: string): string {
  const candidates = nodeRequire.resolve.paths(specifier) ?? [];
  for (const dir of candidates) {
    const candidate = path.join(dir, specifier, 'package.json');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`${specifier} not found from ${here}`);
}

describe('signals-media resolution', () => {
  test('ui resolves the workspace @lightningrodlabs/signals-media, same version as packages/signals-media', () => {
    const workspacePkgPath = path.resolve(
      here,
      '../../../packages/signals-media/package.json',
    );
    const workspaceVersion = JSON.parse(
      readFileSync(workspacePkgPath, 'utf8'),
    ).version as string;

    const resolvedPkgPath = resolvedPackageJson(
      '@lightningrodlabs/signals-media',
    );
    const resolvedVersion = JSON.parse(
      readFileSync(resolvedPkgPath, 'utf8'),
    ).version as string;

    // The invariant: what ui resolves IS the workspace version. A semver
    // range in ui/package.json that excludes the workspace version makes
    // npm nest a registry copy under ui/node_modules, which wins
    // resolution — that is the skew this test exists to catch.
    expect(resolvedVersion).toBe(workspaceVersion);

    // Pin the mechanism too: the resolved copy is the workspace link,
    // not a registry tarball that happens to match.
    expect(realpathSync(path.dirname(resolvedPkgPath))).toBe(
      realpathSync(path.dirname(workspacePkgPath)),
    );
  });
});
