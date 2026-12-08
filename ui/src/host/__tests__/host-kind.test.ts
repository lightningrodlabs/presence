import { describe, expect, it } from 'vitest';
import { decideHostKind } from '../host-kind';

type Env = Parameters<typeof decideHostKind>[0];

const ROWS: Array<[name: string, env: Env, expected: ReturnType<typeof decideHostKind>]> = [
  ['weave context, no Tauri', { weaveContext: true, tauriEnv: undefined }, { kind: 'moss' }],
  [
    'weave context wins over a Tauri environment',
    { weaveContext: true, tauriEnv: { INSTALLED_APP_ID: 'presence-abc' } },
    { kind: 'moss' },
  ],
  [
    'Tauri environment bound to no app',
    { weaveContext: false, tauriEnv: { INSTALLED_APP_ID: '' } },
    { kind: 'standalone-home' },
  ],
  [
    'Tauri environment bound to an app',
    { weaveContext: false, tauriEnv: { INSTALLED_APP_ID: 'presence-abc' } },
    { kind: 'standalone-space', appId: 'presence-abc' },
  ],
  [
    'neither',
    { weaveContext: false, tauriEnv: undefined },
    { kind: 'unsupported', reason: 'no-host' },
  ],
];

describe('decideHostKind', () => {
  it.each(ROWS)('%s', (_name, env, expected) => {
    expect(decideHostKind(env)).toEqual(expected);
  });
});
