import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distIsStale, missingBinaries } from './dev-prereqs.mjs';
import { chooseBinary, listenAddress } from './dev-bootstrap.mjs';

test('a dist is stale when missing, or older than its newest source file', () => {
  assert.equal(distIsStale({ srcNewest: 5, distNewest: undefined }), true);
  assert.equal(distIsStale({ srcNewest: 5, distNewest: 4 }), true);
  assert.equal(distIsStale({ srcNewest: 5, distNewest: 5 }), false);
  assert.equal(distIsStale({ srcNewest: 5, distNewest: 6 }), false);
  assert.equal(distIsStale({ srcNewest: undefined, distNewest: 6 }), false);
});

test('missingBinaries names the expected binaries that are not present', () => {
  assert.deepEqual(missingBinaries(['a', 'b', 'c'], ['b', 'x']), ['a', 'c']);
  assert.deepEqual(missingBinaries(['a'], ['a']), []);
});

test('the bootstrap binary is the one on PATH, else the Moss CLI copy', () => {
  const cliBins = ['holochain-v0.7.2', 'kitsune2-bootstrap-srv-v0.7.2'];
  assert.equal(chooseBinary({ onPath: true, cliBins }), 'kitsune2-bootstrap-srv');
  assert.equal(chooseBinary({ onPath: false, cliBins }), 'kitsune2-bootstrap-srv-v0.7.2');
  assert.equal(chooseBinary({ onPath: false, cliBins: ['holochain-v0.7.2'] }), null);
});

test('the bootstrap server listens on loopback unless INTERNAL_IP is set', () => {
  assert.equal(listenAddress({}), '127.0.0.1:8888');
  assert.equal(listenAddress({ BOOTSTRAP_PORT: '9000' }), '127.0.0.1:9000');
  assert.equal(listenAddress({ INTERNAL_IP: '192.168.1.5' }), '0.0.0.0:8888');
});
