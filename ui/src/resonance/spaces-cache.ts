import type { KeyValueStore } from '../store-deps';
import type { SpaceSummary } from '../host/host';

/** Where the last spaces list is kept, so the switch skeleton draws at once. */
export const SPACES_CACHE_KEY = 'presence:spacesCache';

let memory: SpaceSummary[] | undefined;

/** The last spaces list this page saw (memory first, then storage). */
export function cachedSpaces(store: KeyValueStore): SpaceSummary[] {
  if (memory) return memory;
  try {
    const raw = JSON.parse(store.getItem(SPACES_CACHE_KEY) ?? '[]');
    if (Array.isArray(raw)) {
      memory = raw.filter(
        (s): s is SpaceSummary => typeof s?.appId === 'string' && typeof s?.name === 'string'
      );
      return memory;
    }
  } catch {
    // a damaged cache is an empty one
  }
  return [];
}

export function setCachedSpaces(store: KeyValueStore, spaces: SpaceSummary[]): void {
  memory = spaces;
  try {
    store.setItem(SPACES_CACHE_KEY, JSON.stringify(spaces));
  } catch {
    // storage full: the memory copy still serves this page
  }
}

/** Text of the overlay: the target space's name, or "your spaces" for home. */
export function openingLabel(spaces: SpaceSummary[], appId: string | null): string {
  if (appId === null) return 'Opening your spaces…';
  const name = spaces.find(s => s.appId === appId)?.name;
  return name ? `Opening ${name}…` : 'Opening your space…';
}

/** Test seam: forget the memory copy. */
export function resetSpacesCacheMemory(): void {
  memory = undefined;
}
