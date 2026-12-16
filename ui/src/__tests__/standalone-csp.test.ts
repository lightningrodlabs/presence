// Pins the stand-alone app's release CSP
// (apps/standalone/src-tauri/tauri.conf.json, app.security.csp) against
// what the bundle loads.
//
// Shoelace's <sl-icon> loads its `src` with fetch(), and a fetch is checked
// against `connect-src`, not `img-src`. Every icon this ui builds with
// `wrapPathInSvg` is a `data:image/svg+xml` URL, so a `connect-src` without
// `data:` blanks every icon in a `tauri build` binary (final review C1,
// 2026-12-08). `tauri dev` applies no CSP, so a dev run cannot show it.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { wrapPathInSvg } from '@holochain-open-dev/elements';

const CONF = new URL(
  '../../../apps/standalone/src-tauri/tauri.conf.json',
  import.meta.url,
);

function cspDirectives(): Map<string, string[]> {
  const conf = JSON.parse(readFileSync(CONF, 'utf8'));
  const csp: string = conf.app.security.csp;
  const out = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) out.set(name, sources);
  }
  return out;
}

describe('stand-alone release CSP', () => {
  it('the icons this ui builds are data: URLs (the reason for the rule below)', () => {
    expect(wrapPathInSvg('M0 0h1v1H0z').startsWith('data:')).toBe(true);
  });

  it('connect-src allows data:, which sl-icon fetches', () => {
    expect(cspDirectives().get('connect-src')).toContain('data:');
  });

  // The live media bridge (`crates/weave-live-bridge`) listens on a port the
  // system picks, on this machine only.
  it('connect-src allows a WebSocket to this machine, which the live media client opens', () => {
    expect(cspDirectives().get('connect-src')).toContain('ws://127.0.0.1:*');
  });
});
