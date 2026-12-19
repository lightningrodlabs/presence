#!/usr/bin/env node
/**
 * The local bootstrap server and relay of a stand-alone dev network:
 * `kitsune2-bootstrap-srv` on `BOOTSTRAP_PORT`, else 8888, where desktop
 * `tauri dev` builds point at run time (`dev_network_url!` in
 * tauri-plugin-holochain: `INTERNAL_IP`, else 127.0.0.1, and
 * `BOOTSTRAP_PORT`, else 8888). Run by `start:standalone`, which sets
 * `BOOTSTRAP_PORT` through `scripts/dev-ports.mjs`.
 *
 * The binary is the one on PATH (the nix shells carry holonix's
 * `bootstrap-srv`), else the copy the Moss CLI fetched into
 * node_modules. It listens on 127.0.0.1, or on every address when
 * `INTERNAL_IP` is set, so a phone on the LAN can reach it.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'kitsune2-bootstrap-srv';

/** The binary to run: PATH first, then the Moss CLI's copy. */
export function chooseBinary({ onPath, cliBins }) {
  if (onPath) return NAME;
  const fromCli = cliBins.find(f => f.startsWith(`${NAME}-`));
  return fromCli ?? null;
}

/** The address to listen on. */
export function listenAddress(env) {
  const port = env.BOOTSTRAP_PORT || '8888';
  return env.INTERNAL_IP ? `0.0.0.0:${port}` : `127.0.0.1:${port}`;
}

function main() {
  const onPath = spawnSync('sh', ['-c', `command -v ${NAME}`]).status === 0;
  const binsDir = join(ROOT, 'node_modules', '@theweave', 'cli', 'dist', 'main', 'resources', 'bins');
  const chosen = chooseBinary({
    onPath,
    cliBins: existsSync(binsDir) ? readdirSync(binsDir) : [],
  });
  if (!chosen) {
    console.error(
      `dev-bootstrap: no ${NAME} on PATH and none fetched by the Moss CLI. ` +
        'Run this inside `nix develop .#tauri`, or run `npm install`.'
    );
    process.exit(1);
  }
  const bin = chosen === NAME ? NAME : join(binsDir, chosen);
  const child = spawn(bin, ['--listen', listenAddress(process.env)], { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
  child.on('exit', code => process.exit(code ?? 0));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
