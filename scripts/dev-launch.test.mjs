import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distIsStale, missingBinaries } from './dev-prereqs.mjs';
import { chooseBinary, listenAddress } from './dev-bootstrap.mjs';
import { choosePorts, parseArgs, seatConfig, worktreePort, WORKTREE_PORT_BASE, WORKTREE_PORT_SPAN } from './dev-ports.mjs';
import { createServer } from 'node:net';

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

test('dev-ports parses <mode> <names> -- <command>', () => {
  assert.deepEqual(parseArgs(['standalone', 'ui,bootstrap', '--', 'npm', 'run', 'x']), {
    mode: 'standalone',
    names: ['ui', 'bootstrap'],
    command: ['npm', 'run', 'x'],
  });
  assert.equal(parseArgs(['standalone', 'ui', '--']), null);
  assert.equal(parseArgs(['other', 'ui', '--', 'x']), null);
  assert.equal(parseArgs(['moss', 'nope', '--', 'x']), null);
  assert.equal(parseArgs(['moss', 'ui', 'x']), null);
});

test('the seat configuration removes beforeDevCommand and points devUrl at the ui port', () => {
  assert.deepEqual(JSON.parse(seatConfig('4321')), {
    build: { beforeDevCommand: null, devUrl: 'http://localhost:4321' },
  });
});

/** A port nothing holds, by asking the OS for one and closing it. */
async function freePort() {
  const s = createServer();
  await new Promise(r => s.listen({ host: '127.0.0.1', port: 0 }, r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}

test('choosePorts keeps a set variable, takes a free default, and falls back when the default is held', async () => {
  const uiDefault = await freePort();
  const ports = {
    ui: { env: 'UI_PORT', defaultPort: { standalone: uiDefault } },
    bootstrap: { env: 'BOOTSTRAP_PORT', defaultPort: { standalone: uiDefault } },
  };
  // A set variable is kept, even when it names a port in use.
  assert.deepEqual(await choosePorts('standalone', ['ui'], { UI_PORT: '1' }, ports), { UI_PORT: '1' });

  // A free default is taken, and a second name with the same default
  // gets another port, because the first is still held.
  const both = await choosePorts('standalone', ['ui', 'bootstrap'], {}, ports);
  assert.equal(both.UI_PORT, String(uiDefault));
  assert.notEqual(both.BOOTSTRAP_PORT, both.UI_PORT);

  // A held default is not taken. Negative control: this case fails if
  // hold() reports a held port as free.
  const holder = createServer();
  await new Promise(r => holder.listen({ host: '127.0.0.1', port: uiDefault }, r));
  try {
    const moved = await choosePorts('standalone', ['ui'], {}, ports);
    assert.notEqual(moved.UI_PORT, String(uiDefault));
    assert.ok(Number(moved.UI_PORT) > 0);
  } finally {
    await new Promise(r => holder.close(r));
  }
});

test('a port held on ::1 only is not taken', async t => {
  const uiDefault = await freePort();
  const holder = createServer();
  try {
    await new Promise((resolve, reject) => {
      holder.once('error', reject);
      holder.listen({ host: '::1', port: uiDefault, ipv6Only: true }, resolve);
    });
  } catch {
    t.skip('no IPv6 loopback here');
    return;
  }
  try {
    const ports = { ui: { env: 'UI_PORT', defaultPort: { moss: uiDefault } } };
    const got = await choosePorts('moss', ['ui'], {}, ports);
    assert.notEqual(got.UI_PORT, String(uiDefault));
  } finally {
    await new Promise(r => holder.close(r));
  }
});

test('the ui default is a stable port of the worktree and the mode, in 20000-29999', async () => {
  const a = worktreePort('/home/x/presence', 'standalone');
  assert.equal(worktreePort('/home/x/presence', 'standalone'), a);
  assert.notEqual(worktreePort('/home/x/presence-other', 'standalone'), a);
  assert.notEqual(worktreePort('/home/x/presence', 'moss'), a);
  for (const root of ['/', '/a', '/home/x/presence', '/home/x/presence-other']) {
    for (const mode of ['moss', 'standalone']) {
      const p = worktreePort(root, mode);
      assert.ok(p >= WORKTREE_PORT_BASE && p < WORKTREE_PORT_BASE + WORKTREE_PORT_SPAN, String(p));
    }
  }
  // choosePorts calls a function default with the root it is given.
  const ports = { ui: { env: 'UI_PORT', defaultPort: { moss: root => worktreePort(root, 'moss') } } };
  const got = await choosePorts('moss', ['ui'], {}, ports, '/tmp/some-tree');
  const want = worktreePort('/tmp/some-tree', 'moss');
  assert.equal(got.UI_PORT, String(want));
});
