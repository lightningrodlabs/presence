/**
 * Which host Presence runs in, decided once from what the page finds at
 * load (`presence-root.ts` gathers the input in one place). Pure: no
 * window, no clock.
 *
 * - A weave context is Moss, whatever else is present.
 * - The stand-alone app's Tauri plugin injects an environment whose
 *   `INSTALLED_APP_ID` is the space the window is bound to, or `''` when
 *   it is bound to none (the home screen).
 * - Neither is a page Presence cannot run in (a plain browser, or the
 *   hc-spin launcher, which no host implements).
 */
export type HostKind =
  | { kind: 'moss' }
  | { kind: 'standalone-home' }
  | { kind: 'standalone-space'; appId: string }
  | { kind: 'unsupported'; reason: 'no-host' };

export function decideHostKind(env: {
  weaveContext: boolean;
  tauriEnv: { INSTALLED_APP_ID: string } | undefined;
}): HostKind {
  if (env.weaveContext) return { kind: 'moss' };
  if (env.tauriEnv) {
    const appId = env.tauriEnv.INSTALLED_APP_ID;
    return appId === '' ? { kind: 'standalone-home' } : { kind: 'standalone-space', appId };
  }
  return { kind: 'unsupported', reason: 'no-host' };
}
