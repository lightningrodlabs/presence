// Run: node --test scripts/   (part of `npm run test:unit`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { encode } from '@msgpack/msgpack';
import { extractHapp, releaseFor } from './fetch-released-happ.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** A webhapp the way `hc web-app pack` writes it: gzip of a msgpack
 *  `{ manifest, resources }`, the happ under the manifest's `happ.path`. */
function webhapp(happ, happPath = 'presence.happ') {
  const bundle = {
    manifest: { manifest_version: '0', name: 'presence', ui: { path: 'dist.zip' }, happ: { path: happPath } },
    resources: { 'dist.zip': new Uint8Array([9, 9, 9]), [happPath]: happ },
  };
  return gzipSync(encode(bundle));
}

const happ = new Uint8Array([1, 2, 3, 4]);
const wh = webhapp(happ);
const hashes = { happSha256: sha256(happ), webhappSha256: sha256(wh) };

test('extractHapp returns the happ bytes when both recorded hashes match', () => {
  assert.deepEqual(new Uint8Array(extractHapp(wh, hashes)), happ);
});

test('extractHapp follows the manifest happ path', () => {
  const other = webhapp(happ, 'renamed.happ');
  assert.deepEqual(
    new Uint8Array(extractHapp(other, { happSha256: sha256(happ), webhappSha256: sha256(other) })),
    happ,
  );
});

test('extractHapp refuses a webhapp whose hash is not the recorded one', () => {
  assert.throws(() => extractHapp(wh, { ...hashes, webhappSha256: '0'.repeat(64) }), /webhappSha256/);
});

test('extractHapp refuses a happ whose hash is not the recorded one', () => {
  // Negative control for the check above: the webhapp hash matches, so only
  // the happ check can refuse.
  const changed = webhapp(new Uint8Array([1, 2, 3, 5]));
  assert.throws(() => extractHapp(changed, { ...hashes, webhappSha256: sha256(changed) }), /happSha256/);
});

test('releaseFor returns the entry of the version', () => {
  const releases = [{ version: '0.17.3', url: 'a', hashes }, { version: '0.17.4', url: 'b', hashes }];
  assert.equal(releaseFor(releases, '0.17.4').url, 'b');
});

test('releaseFor refuses a version with no recorded release', () => {
  assert.throws(() => releaseFor([{ version: '0.17.4', url: 'b', hashes }], '0.17.5'), /0\.17\.5/);
});
