// Pins the Linux packaging of the stand-alone app
// (apps/standalone/src-tauri/tauri.conf.json, bundle.linux).
//
// WebKitGTK captures the camera and microphone through GStreamer, and the
// capture path works only with the plugins base, good, bad and pipewire
// findable at runtime (packages/signals-media/docs/webkitgtk-probe/FINDINGS.md);
// the flake's `tauri` shell adds bad, libav and pipewire for the same reason.
// A package without them installs and runs, and then has no camera: the
// symptom a two-seat run first showed on 2026-12-11, from another cause.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const CONF = new URL('../../../apps/standalone/src-tauri/tauri.conf.json', import.meta.url);
const linux = () => JSON.parse(readFileSync(CONF, 'utf8')).bundle.linux;

describe('stand-alone Linux bundle', () => {
  it('the .deb depends on the GStreamer plugins the capture path needs', () => {
    expect(linux().deb.depends).toEqual(
      expect.arrayContaining([
        'gstreamer1.0-plugins-good',
        'gstreamer1.0-plugins-bad',
        'gstreamer1.0-pipewire',
        'gstreamer1.0-libav',
      ]),
    );
  });

  it('the AppImage carries the GStreamer media framework', () => {
    expect(linux().appimage.bundleMediaFramework).toBe(true);
  });
});
