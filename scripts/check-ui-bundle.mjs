#!/usr/bin/env node
// Checks a built ui/dist against the stand-alone app's CSP
// (apps/standalone/src-tauri/tauri.conf.json, script-src 'self').
//
// Fails if any script is inlined as a data: URL (the CSP refuses to load
// one; the signals-media voice worklet was inlined that way until
// ui/vite.config.ts set build.assetsInlineLimit to 0), or if the voice
// worklet is not emitted as its own file.
//
// Needs a built ui/dist, so it is not part of `npm run verify`. The
// stand-alone app's ui build runs it (apps/standalone/package.json, ui:build).

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// fileURLToPath, not `.pathname`: on Windows the pathname is `/D:/...`,
// which `join` turned into `D:\D:\...` (first CI build, 2026-12-11).
const dist = fileURLToPath(new URL('../ui/dist/', import.meta.url));
const assets = join(dist, 'assets');
const DATA_SCRIPT = /data:(application|text)\/(java|ecma)script/;

const files = [join(dist, 'index.html')].concat(
  readdirSync(assets)
    .filter((f) => f.endsWith('.js') || f.endsWith('.css'))
    .map((f) => join(assets, f)),
);

const failures = files
  .filter((f) => DATA_SCRIPT.test(readFileSync(f, 'utf8')))
  .map((f) => `a script is inlined as a data: URL in ${f}`);

if (!readdirSync(assets).some((f) => /^voice-capture-worklet-.*\.js$/.test(f))) {
  failures.push(`no voice-capture-worklet-*.js emitted in ${assets}`);
}

if (failures.length > 0) {
  for (const f of failures) console.error(`check-ui-bundle: ${f}`);
  process.exit(1);
}
console.log(`check-ui-bundle: ok (${files.length} files, no data: scripts, voice worklet emitted)`);
