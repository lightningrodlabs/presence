/**
 * Whether this device shares diagnostics with the peers of its rooms: our
 * build (version, build number, host and operating system, in the profile
 * answer), our app version in the pong, and our logs in answer to a log
 * request. The one read of the switch; the lobby settings write it.
 *
 * Stored per device in `localStorage` under `DIAGNOSTIC_SHARING_KEY`, as
 * `'on'` or `'off'`. With nothing stored the default depends on the host:
 * off in Moss, where the user did not choose this app for its diagnostics,
 * and on in the stand-alone app, whose testers are the people the logs
 * serve (the room owner's decision of 2026-12-22).
 *
 * With sharing off a log request is answered with a refusal
 * (`DiagnosticSnapshot.declined`, `diagnostic-snapshot-policy.ts`), so the
 * requester can tell a refusal from a lost answer.
 */
import type { BuildHost } from './build-identity';

export const DIAGNOSTIC_SHARING_KEY = 'presence:shareDiagnostics';

export function diagnosticSharingDefault(host: BuildHost): boolean {
  return host === 'standalone';
}

export function readDiagnosticSharing(
  storage: Pick<Storage, 'getItem'>,
  host: BuildHost
): boolean {
  let stored: string | null = null;
  try {
    stored = storage.getItem(DIAGNOSTIC_SHARING_KEY);
  } catch {
    // A storage that refuses a read gives the default.
  }
  if (stored === 'on') return true;
  if (stored === 'off') return false;
  return diagnosticSharingDefault(host);
}

export function writeDiagnosticSharing(storage: Pick<Storage, 'setItem'>, on: boolean): void {
  try {
    storage.setItem(DIAGNOSTIC_SHARING_KEY, on ? 'on' : 'off');
  } catch {
    // A storage that refuses a write keeps the previous choice.
  }
}
