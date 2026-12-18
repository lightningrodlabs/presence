#!/usr/bin/env node
/**
 * Builds the stand-alone app for the iOS Simulator and runs it there:
 * `npm run start:ios-sim`. For a Mac with Xcode, when no iPhone is at hand.
 *
 * It is a release build (`tauri ios build`, not `tauri ios dev`), so the app
 * joins Moss's production network and a share code from a Moss group joins.
 * The simulator's data folder path is longer than an iPhone's, so a launch
 * here also covers the path-length crash of TestFlight build 12.
 *
 * Steps, each skipped when it is already done:
 * 1. Check for macOS, Xcode's simctl, Node 22 and rustup, and add the Rust
 *    target aarch64-apple-ios-sim.
 * 2. `npm ci` when node_modules is missing.
 * 3. `npm run fetch:happ` when workdir/presence.happ is missing or is not
 *    the released happ of ui/package.json's version.
 * 4. Build, when no app was built yet or the source changed since the last
 *    build (git HEAD, uncommitted changes, the happ). `--rebuild` forces it.
 * 5. Boot a simulator, install the app, and launch it with its output in
 *    this terminal. Ctrl-C ends the command; the simulator stays open.
 *
 * The simulator: one that is already booted, else IOS_SIM_DEVICE (a name
 * from `xcrun simctl list devices available`), else the newest iPhone.
 * The simulator has no camera; the microphone is the Mac's.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const BUNDLE_ID = 'org.lightningrodlabs.presence';
const APP = 'apps/standalone/src-tauri/gen/apple/build/arm64-sim/Presence.app';
const STAMP = 'apps/standalone/src-tauri/gen/apple/build/.ios-sim-stamp';
const HAPP = 'workdir/presence.happ';
const rebuild = process.argv.includes('--rebuild');

function die(message) {
  console.error(`ios-sim: ${message}`);
  process.exit(1);
}

function out(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function run(cmd, args, env = {}) {
  console.log(`ios-sim: ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) die(`${cmd} ${args.join(' ')} failed (exit ${r.status}).`);
}

function has(cmd, args) {
  return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// 1. Tools.
if (process.platform !== 'darwin') die('this needs macOS with Xcode.');
if (!has('xcrun', ['--find', 'simctl'])) {
  die('Xcode is missing. Install it, then run: sudo xcode-select -s /Applications/Xcode.app');
}
if (Number(process.versions.node.split('.')[0]) < 22) die('this needs Node 22 or later.');
if (!has('rustup', ['--version'])) die('rustup is missing. Install it from https://rustup.rs');
if (!out('rustup', ['target', 'list', '--installed']).split('\n').includes('aarch64-apple-ios-sim')) {
  run('rustup', ['target', 'add', 'aarch64-apple-ios-sim']);
}

// 2. Dependencies.
if (!existsSync('node_modules')) run('npm', ['ci']);

// 3. The released happ of this version.
const version = JSON.parse(readFileSync('ui/package.json', 'utf8')).version;
const release = JSON.parse(readFileSync('fixtures/releases.json', 'utf8')).find((r) => r.version === version);
if (!release) die(`fixtures/releases.json has no release ${version}; the app bundles a released happ.`);
if (!existsSync(HAPP) || sha256(readFileSync(HAPP)) !== release.hashes.happSha256) {
  run('npm', ['run', 'fetch:happ']);
}

// 4. Build, if the source changed since the last build.
// The contents of uncommitted changes, not just their names: `git status`
// lists a file once it is modified, so a second edit to it would not count.
const untracked = out('git', ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
const stamp = sha256(
  [
    out('git', ['rev-parse', 'HEAD']),
    sha256(execFileSync('git', ['diff', 'HEAD', '--binary'], { maxBuffer: 1 << 30 })),
    ...untracked.map((f) => `${f} ${existsSync(f) ? sha256(readFileSync(f)) : ''}`),
    sha256(readFileSync(HAPP)),
  ].join('\n'),
);
const built = existsSync(APP) && existsSync(STAMP) && readFileSync(STAMP, 'utf8') === stamp;
if (rebuild || !built) {
  run('npm', ['run', 'tauri', '-w', 'apps/standalone', '--', 'ios', 'build', '--target', 'aarch64-sim', '--debug'], {
    // whisper-rs-sys uses the bindings it ships (apps/standalone/src-tauri/.cargo/config.toml).
    WHISPER_DONT_GENERATE_BINDINGS: '1',
  });
  if (!existsSync(APP)) die(`the build finished but ${APP} is not there.`);
  writeFileSync(STAMP, stamp);
} else {
  console.log('ios-sim: no change since the last build; pass --rebuild to build again.');
}

// 5. A simulator: the booted one, IOS_SIM_DEVICE, or the newest iPhone.
const runtimes = JSON.parse(out('xcrun', ['simctl', 'list', 'devices', 'available', '-j'])).devices;
const devices = Object.entries(runtimes)
  .filter(([runtime]) => runtime.includes('iOS'))
  .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
  .flatMap(([, list]) => list);
const wanted = process.env.IOS_SIM_DEVICE;
const device =
  devices.find((d) => d.state === 'Booted') ??
  (wanted ? devices.filter((d) => d.name === wanted).at(-1) : devices.filter((d) => d.name.startsWith('iPhone')).at(-1));
if (!device) {
  die(wanted ? `no available simulator is named "${wanted}".` : 'no iPhone simulator is installed. Add one in Xcode, Settings, Components.');
}
if (device.state !== 'Booted') run('xcrun', ['simctl', 'boot', device.udid]);
// The window that shows the simulator, opened by path, not `open -a`: after
// an Xcode update LaunchServices may not know the new app yet ("Unable to
// find application named"). Xcode 26 and earlier ship Simulator.app under
// Contents/Developer/Applications; Xcode 27 has none and shows simulators in
// DeviceHub.app under Contents/Applications (observed with Xcode 27.3).
// Without either the app still installs and runs, with no window.
const developerDir = out('xcode-select', ['-p']);
const simulatorApp = [
  `${developerDir}/Applications/Simulator.app`,
  `${dirname(developerDir)}/Applications/DeviceHub.app`,
].find((p) => existsSync(p));
if (simulatorApp) {
  run('open', [simulatorApp]);
} else {
  console.log(`ios-sim: no Simulator.app or DeviceHub.app in ${dirname(developerDir)}; running with no simulator window.`);
}
run('xcrun', ['simctl', 'install', device.udid, APP]);
console.log(`ios-sim: launching on ${device.name}. The app's output follows.`);
run('xcrun', ['simctl', 'launch', '--console-pty', '--terminate-running-process', device.udid, BUNDLE_ID]);
