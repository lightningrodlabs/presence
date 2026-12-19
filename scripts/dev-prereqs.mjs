#!/usr/bin/env node
/**
 * Does what a dev launch needs before it starts, only when it is not done
 * yet. Run by the `start:moss*` and `start:standalone*` scripts.
 *
 *   node scripts/dev-prereqs.mjs moss        packages built, Moss CLI binaries present
 *   node scripts/dev-prereqs.mjs standalone  packages built, workdir/presence.happ present
 *
 * Packages: the ui imports `@lightningrodlabs/webrtc-peer` and
 * `@lightningrodlabs/signals-media` from their `dist` folders, so a
 * missing or stale `dist` makes the ui fail to load. A `dist` is stale
 * when a file under the package's `src` is newer than every file in it.
 *
 * Moss CLI binaries: `@theweave/cli` fetches holochain, lair-keystore and
 * kitsune2-bootstrap-srv in its postinstall. npm 11 runs a dependency's
 * install script only when the root package.json's `allowScripts` lists
 * it, and skips the others without failing the install; this script runs
 * the CLI's own fetch when a binary is missing, whatever the cause.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = ['packages/webrtc-peer', 'packages/signals-media'];
const CLI_DIR = join(ROOT, 'node_modules', '@theweave', 'cli');
const CLI_BINARIES = ['holochain', 'lair-keystore', 'kitsune2-bootstrap-srv'];
const HAPP = join(ROOT, 'workdir', 'presence.happ');

/** Newest mtime (ms) of the files under `dir`, or undefined if none. */
export function newestMtime(dir) {
  if (!existsSync(dir)) return undefined;
  let newest;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    const t = st.isDirectory() ? newestMtime(path) : st.mtimeMs;
    if (t !== undefined && (newest === undefined || t > newest)) newest = t;
  }
  return newest;
}

/** Whether a package's `dist` must be built: missing, empty, or older
 *  than its newest source file. */
export function distIsStale({ srcNewest, distNewest }) {
  if (distNewest === undefined) return true;
  if (srcNewest === undefined) return false;
  return srcNewest > distNewest;
}

/** The binaries of `expected` that are not in `present`. */
export function missingBinaries(expected, present) {
  const have = new Set(present);
  return expected.filter(name => !have.has(name));
}

function run(cmd, args, cwd = ROOT) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`dev-prereqs: \`${cmd} ${args.join(' ')}\` failed.`);
    process.exit(r.status ?? 1);
  }
}

function ensurePackages() {
  const stale = PACKAGES.filter(pkg =>
    distIsStale({
      srcNewest: newestMtime(join(ROOT, pkg, 'src')),
      distNewest: newestMtime(join(ROOT, pkg, 'dist')),
    })
  );
  if (stale.length === 0) return;
  console.log(`dev-prereqs: building ${stale.join(', ')} (dist missing or older than src).`);
  run('npm', ['run', 'build:packages']);
}

async function ensureCliBinaries() {
  if (!existsSync(join(CLI_DIR, 'package.json'))) {
    console.error('dev-prereqs: @theweave/cli is not installed. Run `npm install`.');
    process.exit(1);
  }
  const { binaryFilenameFor } = await import(
    pathToFileURL(join(CLI_DIR, 'binary-source.mjs')).href
  );
  const main = join(CLI_DIR, 'dist', 'main');
  const read = file => JSON.parse(readFileSync(join(main, file), 'utf8'));
  const checksums = read('holochain-checksums.json');
  const mossConfig = read('moss.config.json');
  const expected = CLI_BINARIES.map(name => binaryFilenameFor(checksums, mossConfig, name));
  const binsDir = join(main, 'resources', 'bins');
  const missing = missingBinaries(expected, existsSync(binsDir) ? readdirSync(binsDir) : []);
  if (missing.length === 0) return;
  console.log(`dev-prereqs: fetching the Moss CLI binaries (${missing.join(', ')} missing).`);
  run('node', ['./fetch-binaries.mjs'], CLI_DIR);
}

function ensureHapp() {
  if (existsSync(HAPP)) return;
  console.error(
    'dev-prereqs: workdir/presence.happ is missing, and the stand-alone app bundles it.\n' +
      'Build it with `npm run build:happ` in the default nix shell (`nix develop`),\n' +
      'or take the released one with `npm run fetch:happ`.'
  );
  process.exit(1);
}

async function main(mode) {
  switch (mode) {
    case 'moss':
      ensurePackages();
      await ensureCliBinaries();
      return;
    case 'standalone':
      ensurePackages();
      ensureHapp();
      return;
    default:
      console.error('usage: node scripts/dev-prereqs.mjs moss|standalone');
      process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2]);
}
