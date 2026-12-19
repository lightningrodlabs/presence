#!/usr/bin/env node
/**
 * Picks the dev ports of a launch, then runs the launch with them in its
 * environment, so two launches (two worktrees, or Moss beside the
 * stand-alone app) do not collide.
 *
 *   node scripts/dev-ports.mjs standalone ui,bootstrap -- npm run launch:standalone
 *
 * The mode (`moss` or `standalone`) picks the default ports.
 *
 * Each named port goes into one variable: `ui` into `UI_PORT` (the vite
 * dev server, read by `ui`'s `start` script and by `weave.dev.config.ts`),
 * `bootstrap` into `BOOTSTRAP_PORT` (read by `scripts/dev-bootstrap.mjs`,
 * and at run time by desktop `tauri dev` builds through tauri-plugin-holochain's
 * `dev_network_url!`). A variable already set is kept as it is. Otherwise
 * the port is the default when it is free, else one the OS picks.
 *
 * The ui default is a port of this worktree: `worktreePort` hashes the
 * worktree's path and the mode into 20000-29999. It stays the same from
 * run to run, because the webview keys `localStorage` and IndexedDB by
 * origin, port included, and a stand-alone seat keeps its webview data
 * between runs (its nickname, cached profiles, Hearth history, settings).
 * It also keeps clear of the ports other tools use by habit (1420, 8888).
 * The bootstrap default stays 8888, because mobile builds read
 * `BOOTSTRAP_PORT` at compile time and expect 8888 unless it was set for
 * the build.
 *
 * With `ui` it also sets `TAURI_DEV_SEAT_CONFIG`, the JSON the stand-alone
 * seats pass to `tauri dev --config`: no `beforeDevCommand` (the launch
 * starts the ui once) and `devUrl` on the chosen port.
 *
 * Between this check and the server binding the port, another process can
 * take it. The ui server runs with `--strictPort`, so that case fails with
 * a clear error instead of moving to another port that the seats do not
 * know about.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const WORKTREE_PORT_BASE = 20000;
export const WORKTREE_PORT_SPAN = 10000;

/** A port in 20000-29999 from the worktree path and the mode (FNV-1a). */
export function worktreePort(root, mode) {
  let h = 0x811c9dc5;
  for (const ch of `${root}\0${mode}`) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return WORKTREE_PORT_BASE + (h % WORKTREE_PORT_SPAN);
}

/** A default is a port, or a function of the worktree root. */
export const PORTS = {
  ui: {
    env: 'UI_PORT',
    defaultPort: { moss: root => worktreePort(root, 'moss'), standalone: root => worktreePort(root, 'standalone') },
  },
  bootstrap: { env: 'BOOTSTRAP_PORT', defaultPort: { standalone: 8888 } },
};

/** The seat configuration for `tauri dev --config`. */
export function seatConfig(uiPort) {
  return JSON.stringify({
    build: { beforeDevCommand: null, devUrl: `http://localhost:${uiPort}` },
  });
}

/**
 * Splits `<mode> <names> -- <command...>`. Mode is `moss` or `standalone`
 * and picks the defaults.
 */
export function parseArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep < 2 || sep === argv.length - 1) return null;
  const [mode, names] = argv.slice(0, sep);
  const list = names.split(',').filter(Boolean);
  if (!['moss', 'standalone'].includes(mode)) return null;
  if (list.length === 0 || list.some(n => !(n in PORTS))) return null;
  return { mode, names: list, command: argv.slice(sep + 1) };
}

/**
 * Listens on `port` (0 = any) on both loopback addresses and returns the
 * held servers with the port, or null when the port is taken. Vite binds
 * `localhost`, which can be ::1, so a check on 127.0.0.1 alone can miss a
 * holder.
 */
async function hold(port) {
  const held = [];
  const listen = (host, p) =>
    new Promise((resolve, reject) => {
      const s = createServer();
      s.once('error', reject);
      s.listen({ host, port: p, exclusive: true }, () => resolve(s));
    });
  try {
    const first = await listen('127.0.0.1', port);
    held.push(first);
    const chosen = first.address().port;
    try {
      held.push(await listen('::1', chosen));
    } catch (e) {
      // No IPv6 loopback on this machine: nothing can hold the port there.
      if (e.code !== 'EADDRNOTAVAIL' && e.code !== 'EAFNOSUPPORT') throw e;
    }
    return { port: chosen, held };
  } catch (e) {
    for (const s of held) s.close();
    if (e.code === 'EADDRINUSE') return null;
    throw e;
  }
}

/**
 * Chooses a port for each name. Every chosen port is held until all are
 * chosen, so two names never get the same port.
 */
export async function choosePorts(mode, names, env, ports = PORTS, root = ROOT) {
  const out = {};
  const allHeld = [];
  try {
    for (const name of names) {
      const { env: key, defaultPort } = ports[name];
      if (env[key]) {
        out[key] = env[key];
        continue;
      }
      const d = defaultPort[mode];
      const preferred = typeof d === 'function' ? d(root) : d;
      const got = (preferred && (await hold(preferred))) || (await hold(0));
      allHeld.push(...got.held);
      out[key] = String(got.port);
    }
  } finally {
    await Promise.all(allHeld.map(s => new Promise(r => s.close(r))));
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error('usage: dev-ports.mjs <moss|standalone> <ui,bootstrap> -- <command...>');
    process.exit(2);
  }
  const ports = await choosePorts(args.mode, args.names, process.env);
  if (ports.UI_PORT) ports.TAURI_DEV_SEAT_CONFIG = seatConfig(ports.UI_PORT);
  console.log(
    'dev-ports: ' +
      Object.entries(ports)
        .filter(([k]) => k.endsWith('_PORT'))
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
  );
  const [cmd, ...rest] = args.command;
  const child = spawn(cmd, rest, { stdio: 'inherit', env: { ...process.env, ...ports } });
  // Ctrl-C reaches the child from the terminal itself, so SIGINT is only
  // kept from ending this process before the child has stopped.
  process.on('SIGINT', () => {});
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
