/**
 * Which build a seat runs: the Presence version, the build number of the
 * release workflows, the host (Moss or the stand-alone app) and the
 * operating system. Shown in a peer's connection details and our own, and
 * written into our logs, so that a report can name the build it came from.
 *
 * Peers learn it in the profile answer (`PeerProfileV1.build`,
 * `peer-profile-policy.ts`), only when that seat shares diagnostics
 * (`diagnostic-sharing.ts`). The pong carries nothing new: the profile hash
 * covers it, so a peer asks again after an upgrade.
 *
 * Pure: the caller passes the user agent and the build constants.
 */

export type BuildHost = 'moss' | 'standalone';
export type BuildPlatform = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'unknown';

export type BuildIdentity = {
  host: BuildHost;
  platform: BuildPlatform;
  version: string;
  /** The release workflows' build number; absent for a local build. */
  build?: string;
};

const HOSTS: readonly BuildHost[] = ['moss', 'standalone'];
const PLATFORMS: readonly BuildPlatform[] = ['macos', 'windows', 'linux', 'ios', 'android', 'unknown'];

/** Longest version and build number kept from a peer. Bound a message and
 *  the profile cache; NOT liveness. */
export const BUILD_VERSION_MAX_CHARS = 32;
export const BUILD_NUMBER_MAX_CHARS = 16;

const VERSION_PATTERN = /^[0-9A-Za-z.+-]+$/;

/**
 * The operating system from a user agent. Android before Linux, because an
 * Android user agent names both. An iPad on iPadOS 13 or later sends a
 * macOS user agent; `touchPoints` (`navigator.maxTouchPoints`) above 1 tells
 * it from a Mac.
 */
export function platformOf(userAgent: string, touchPoints = 0): BuildPlatform {
  if (/\bAndroid\b/.test(userAgent)) return 'android';
  if (/\b(iPhone|iPad|iPod)\b/.test(userAgent)) return 'ios';
  if (/\bMacintosh\b|\bMac OS X\b/.test(userAgent)) return touchPoints > 1 ? 'ios' : 'macos';
  if (/\bWindows\b/.test(userAgent)) return 'windows';
  if (/\bLinux\b|\bX11\b/.test(userAgent)) return 'linux';
  return 'unknown';
}

export function buildIdentity(s: {
  host: BuildHost;
  userAgent: string;
  touchPoints?: number;
  version: string;
  build: string;
}): BuildIdentity {
  const id: BuildIdentity = {
    host: s.host,
    platform: platformOf(s.userAgent, s.touchPoints),
    version: s.version,
  };
  if (s.build !== '') id.build = s.build;
  return id;
}

function ownField(raw: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(raw, key)
    ? (raw as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Validate an identity from the wire or from storage. Reads only the four
 * own properties and builds a fresh object. Refuses an unknown host, an
 * empty or over-long version, or a version with characters outside
 * `[0-9A-Za-z.+-]`. An unknown platform reads as `unknown`. A build number
 * that is over-long or not made of those characters is dropped.
 */
export function parseBuildIdentity(raw: unknown): BuildIdentity | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const host = ownField(raw, 'host');
  if (typeof host !== 'string' || !(HOSTS as readonly string[]).includes(host)) return undefined;
  const version = ownField(raw, 'version');
  if (
    typeof version !== 'string' ||
    version.length === 0 ||
    version.length > BUILD_VERSION_MAX_CHARS ||
    !VERSION_PATTERN.test(version)
  ) {
    return undefined;
  }
  const platformRaw = ownField(raw, 'platform');
  const platform =
    typeof platformRaw === 'string' && (PLATFORMS as readonly string[]).includes(platformRaw)
      ? (platformRaw as BuildPlatform)
      : 'unknown';
  const id: BuildIdentity = { host: host as BuildHost, platform, version };
  const build = ownField(raw, 'build');
  if (
    typeof build === 'string' &&
    build.length > 0 &&
    build.length <= BUILD_NUMBER_MAX_CHARS &&
    VERSION_PATTERN.test(build)
  ) {
    id.build = build;
  }
  return id;
}

const PLATFORM_NAMES: Record<BuildPlatform, string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
  unknown: 'an unknown system',
};

/** "0.17.7 (build 120), stand-alone app on macOS". The one copy of how a
 *  build is named, in the connection details' hover text and the logs. */
export function describeBuildIdentity(id: BuildIdentity): string {
  const build = id.build === undefined ? 'local build' : `build ${id.build}`;
  const host = id.host === 'moss' ? 'in Moss' : 'stand-alone app';
  return `${id.version} (${build}), ${host} on ${PLATFORM_NAMES[id.platform]}`;
}

/** "app: v0.17.7-120 linux", or "moss: v0.17.7-local macos": the host
 *  ("app" for the stand-alone app), the build and the operating system, for
 *  the stats line on a tile, where the full sentence took a line of its
 *  own. The full sentence goes in its hover text. */
export function describeBuildIdentityShort(id: BuildIdentity): string {
  const host = id.host === 'moss' ? 'moss' : 'app';
  return `${host}: v${id.version}-${id.build ?? 'local'} ${id.platform}`;
}

/** The identity as one stable string, for the profile hash. */
export function buildIdentityKey(id: BuildIdentity): string {
  return [id.host, id.platform, id.version, id.build ?? ''].join('\u0001');
}
