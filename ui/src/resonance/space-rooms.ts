// The space's rooms as the Resonance shell lists them, and how a listed
// room resolves to the cell `<presence-app>` enters. The lists themselves
// are presence-app's (`_groupRooms`, the cloned cells); this file only
// reshapes them and adds no source of its own.

import type { AppClient, RoleName } from '@holochain/client';
import { encodeHashToBase64 } from '@holochain/client';
import type { PresenceHost } from '../host/host';
import { RoomClient } from '../room/room-client';
import type { DescendentRoom } from '../types';
import { getCellTypes, groupRoomNetworkSeed } from '../utils';

/** The provisioned cell's role: the space's main room. */
export const MAIN_ROOM_ROLE = 'presence';

/**
 * One room of the space. `roleName` is the cell's role name, or undefined
 * for a shared room this device has not joined yet: that room has no cell,
 * and `networkSeed` is the seed its clone will be created with on entry
 * (as `shared-room-card.ts` does).
 */
export type RzRoom = {
  roleName: RoleName | undefined;
  networkSeed?: string;
  name: string;
  private: boolean;
};

const byName = (a: RzRoom, b: RzRoom) => a.name.localeCompare(b.name);

/** The main room first, then shared rooms, then private rooms, each by name. */
export function orderRooms(rooms: RzRoom[]): RzRoom[] {
  const main = rooms.filter(r => r.roleName === MAIN_ROOM_ROLE);
  const rest = rooms.filter(r => r.roleName !== MAIN_ROOM_ROLE);
  return [
    ...main,
    ...rest.filter(r => !r.private).sort(byName),
    ...rest.filter(r => r.private).sort(byName),
  ];
}

/** The space's rooms. The main room is named after the space. */
export async function loadSpaceRooms(input: {
  client: AppClient;
  spaceName: string | undefined;
  groupRooms: { room: DescendentRoom }[];
}): Promise<RzRoom[]> {
  const appInfo = await input.client.appInfo();
  if (!appInfo) throw new Error('AppInfo is null');
  const cells = getCellTypes(appInfo);
  const appletSeed = cells.provisioned.dna_modifiers.network_seed;
  const shared: RzRoom[] = input.groupRooms.map(({ room }) => {
    const seed = groupRoomNetworkSeed(appletSeed, room.network_seed_appendix);
    const cell = cells.cloned.find(c => c.dna_modifiers.network_seed === seed);
    return cell
      ? { roleName: cell.clone_id, name: room.name, private: false }
      : { roleName: undefined, networkSeed: seed, name: room.name, private: false };
  });
  const privateCells = cells.cloned.filter(c => c.dna_modifiers.network_seed.startsWith('privateRoom#'));
  const priv = await Promise.all(
    privateCells.map(async (cell): Promise<RzRoom> => {
      let name = cell.name;
      try {
        name = (await new RoomClient(input.client, cell.clone_id).getRoomInfo())?.name ?? name;
      } catch {
        // The cell's own name stands in.
      }
      return { roleName: cell.clone_id, name, private: true };
    })
  );
  return [
    { roleName: MAIN_ROOM_ROLE, name: input.spaceName ?? 'Main Room', private: false },
    ...shared,
    ...priv,
  ];
}

/** Joins in flight by network seed: a second click on the same unjoined room shares the first's clone. */
const joinsInFlight = new Map<string, Promise<{ roleName: RoleName; dnaHashB64: string }>>();

/**
 * The cell a listed room enters: its role name and DNA hash. A shared room
 * not joined yet is joined first, with a public clone, as the shared room
 * card does.
 */
export async function resolveRzRoom(
  client: AppClient,
  host: Pick<PresenceHost, 'createCloneCell'>,
  room: { roleName: RoleName | undefined; networkSeed?: string }
): Promise<{ roleName: RoleName; dnaHashB64: string }> {
  if (room.roleName === undefined) {
    const seed = room.networkSeed;
    if (!seed) throw new Error('A room with no cell needs a network seed.');
    const running = joinsInFlight.get(seed);
    if (running) return running;
    const join = joinRoom(client, host, seed).finally(() => joinsInFlight.delete(seed));
    joinsInFlight.set(seed, join);
    return join;
  }
  const appInfo = await client.appInfo();
  if (!appInfo) throw new Error('AppInfo is null');
  const cells = getCellTypes(appInfo);
  if (room.roleName === MAIN_ROOM_ROLE) {
    return { roleName: MAIN_ROOM_ROLE, dnaHashB64: encodeHashToBase64(cells.provisioned.cell_id[0]) };
  }
  const cell = cells.cloned.find(c => c.clone_id === room.roleName);
  if (!cell) throw new Error(`No cell for room ${room.roleName}`);
  return { roleName: cell.clone_id, dnaHashB64: encodeHashToBase64(cell.cell_id[0]) };
}

async function joinRoom(
  client: AppClient,
  host: Pick<PresenceHost, 'createCloneCell'>,
  networkSeed: string
): Promise<{ roleName: RoleName; dnaHashB64: string }> {
    // The list may predate a first join: a clone with this seed is the room.
    const appInfo = await client.appInfo();
    if (!appInfo) throw new Error('AppInfo is null');
    const existing = getCellTypes(appInfo).cloned.find(
      c => c.dna_modifiers.network_seed === networkSeed
    );
    if (existing) return { roleName: existing.clone_id, dnaHashB64: encodeHashToBase64(existing.cell_id[0]) };
    const cell = await host.createCloneCell(
      { role_name: MAIN_ROOM_ROLE, modifiers: { network_seed: networkSeed } },
      true
    );
    // Refresh the client's cached app info so the new role name resolves.
    await client.appInfo();
    return { roleName: cell.clone_id, dnaHashB64: encodeHashToBase64(cell.cell_id[0]) };
}
