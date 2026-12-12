#!/usr/bin/env node
/**
 * Puts the RELEASED happ of a Presence version at `workdir/presence.happ`,
 * for a build of the stand-alone app (`apps/standalone` bundles that file).
 *
 * Why not build it: a stand-alone space joins a Moss group by DNA hash, and
 * Moss runs the released happ. A recompile of the zomes can change the happ
 * bytes (docs/RELEASING.md, the v0.15.2 asset incident), so the app takes the
 * happ out of the release's `presence.webhapp` asset and checks both hashes
 * that `fixtures/releases.json` records for that version.
 *
 * Run: node scripts/fetch-released-happ.mjs [version]
 * The version defaults to `ui/package.json`'s. A version with no entry in
 * `fixtures/releases.json` is refused.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decode } from '@msgpack/msgpack';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The `fixtures/releases.json` entry of `version`; throws if none. */
export function releaseFor(releases, version) {
  const entry = releases.find((r) => r.version === version);
  if (!entry) throw new Error(`no recorded release ${version} in fixtures/releases.json`);
  return entry;
}

/**
 * The happ bytes inside a webhapp (gzip of a msgpack `{ manifest, resources }`,
 * as `hc web-app pack` writes it). Throws unless the webhapp and the happ
 * match the recorded `webhappSha256` and `happSha256`.
 */
export function extractHapp(webhappBytes, hashes) {
  const got = sha256(webhappBytes);
  if (got !== hashes.webhappSha256) {
    throw new Error(`webhapp ${got.slice(0, 12)}… is not the recorded webhappSha256 ${hashes.webhappSha256.slice(0, 12)}…`);
  }
  const bundle = decode(gunzipSync(webhappBytes));
  const path = bundle?.manifest?.happ?.path;
  const happ = path ? bundle.resources?.[path] : undefined;
  if (!(happ instanceof Uint8Array)) throw new Error('the webhapp holds no happ resource');
  const happHash = sha256(happ);
  if (happHash !== hashes.happSha256) {
    throw new Error(`happ ${happHash.slice(0, 12)}… is not the recorded happSha256 ${hashes.happSha256.slice(0, 12)}…`);
  }
  return happ;
}

async function main() {
  const version = process.argv[2] ?? JSON.parse(readFileSync('ui/package.json', 'utf8')).version;
  const entry = releaseFor(JSON.parse(readFileSync('fixtures/releases.json', 'utf8')), version);
  const res = await fetch(entry.url);
  if (!res.ok) throw new Error(`download ${entry.url}: HTTP ${res.status}`);
  const happ = extractHapp(new Uint8Array(await res.arrayBuffer()), entry.hashes);
  writeFileSync('workdir/presence.happ', happ);
  console.log(`workdir/presence.happ is the released ${version} happ (${entry.hashes.happSha256.slice(0, 12)}…)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`fetch-released-happ FAIL: ${e.message}`);
    process.exit(1);
  });
}
