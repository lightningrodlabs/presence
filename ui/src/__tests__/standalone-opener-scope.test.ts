// Pins the stand-alone app's opener permission
// (apps/standalone/src-tauri/capabilities/*.json) to the one URL the About
// dialog opens. tauri-plugin-opener reads each `url` as a glob, so a
// wildcard here, or `opener:default`, would let any page script open any
// URL in the system browser, and no other test would fail.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { ISSUES_URL } from '../host/standalone-host';

const DIR = new URL('../../../apps/standalone/src-tauri/capabilities/', import.meta.url);

type Permission = string | { identifier: string; allow?: unknown };

function openerPermissions(): Permission[] {
  const out: Permission[] = [];
  for (const file of readdirSync(DIR).filter(f => f.endsWith('.json'))) {
    const cap = JSON.parse(readFileSync(new URL(file, DIR), 'utf8'));
    for (const p of cap.permissions as Permission[]) {
      const id = typeof p === 'string' ? p : p.identifier;
      if (id.startsWith('opener:')) out.push(p);
    }
  }
  return out;
}

describe('the opener capability', () => {
  it('grants open_url for the issues URL and nothing else', () => {
    expect(openerPermissions()).toEqual([
      { identifier: 'opener:allow-open-url', allow: [{ url: ISSUES_URL }] },
    ]);
  });

  it('the issues URL has no glob characters', () => {
    expect(ISSUES_URL).not.toMatch(/[*?[\]{}!]/);
  });
});
