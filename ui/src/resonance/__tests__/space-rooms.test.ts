/**
 * The shell's room list and room resolution (`space-rooms.ts`) over a fake
 * `AppClient` (`appInfo()` only) and a fake host (`createCloneCell` only).
 * `RoomClient` is mocked: `getRoomInfo` is the one call these functions make.
 */
import { describe, expect, it, vi } from 'vitest';
import { CellType, encodeHashToBase64, type AppClient } from '@holochain/client';

const roomInfo = vi.hoisted(() => ({
  byRole: {} as Record<string, { name: string } | Error>,
}));

vi.mock('../../room/room-client', () => ({
  RoomClient: class {
    constructor(_client: unknown, private roleName: string) {}
    async getRoomInfo() {
      const v = roomInfo.byRole[this.roleName];
      if (v instanceof Error) throw v;
      return v;
    }
  },
}));

import { loadSpaceRooms, resolveRzRoom } from '../space-rooms';
import { groupRoomNetworkSeed } from '../../utils';

const hash = (fill: number) => new Uint8Array(39).fill(fill);
const APPLET_SEED = 'applet-seed';

function cell(cloneId: string, seed: string, fill: number, name = cloneId) {
  return {
    type: CellType.Cloned,
    value: { clone_id: cloneId, name, cell_id: [hash(fill), hash(99)], dna_modifiers: { network_seed: seed } },
  };
}

function fakeClient(cloned: ReturnType<typeof cell>[]) {
  const appInfo = {
    cell_info: {
      presence: [
        {
          type: CellType.Provisioned,
          value: { cell_id: [hash(1), hash(99)], dna_modifiers: { network_seed: APPLET_SEED } },
        },
        ...cloned,
      ],
    },
  };
  return { appInfo: vi.fn(async () => appInfo) } as unknown as AppClient & { appInfo: ReturnType<typeof vi.fn> };
}

const groupRoom = (appendix: string, name: string) => ({
  room: { network_seed_appendix: appendix, name, dna_hash: hash(0), icon_src: undefined, meta_data: undefined },
});

describe('loadSpaceRooms', () => {
  it('names the main room after the space; a shared room with a cell gets its role name, one without gets its seed', async () => {
    const joinedSeed = groupRoomNetworkSeed(APPLET_SEED, 'u1');
    const client = fakeClient([cell('presence.0', joinedSeed, 2)]);
    const rooms = await loadSpaceRooms({
      client,
      spaceName: 'Riverside',
      groupRooms: [groupRoom('u1', 'Joined'), groupRoom('u2', 'Not joined')] as never,
    });
    expect(rooms).toEqual([
      { roleName: 'presence', name: 'Riverside', private: false },
      { roleName: 'presence.0', name: 'Joined', private: false },
      {
        roleName: undefined,
        networkSeed: groupRoomNetworkSeed(APPLET_SEED, 'u2'),
        name: 'Not joined',
        private: false,
      },
    ]);
  });

  it("names a private room from its room info, and falls back to the cell's name when that throws", async () => {
    roomInfo.byRole = { 'presence.1': { name: 'Book club' }, 'presence.2': new Error('zome call failed') };
    const client = fakeClient([
      cell('presence.1', 'privateRoom#a', 3),
      cell('presence.2', 'privateRoom#b', 4, 'cell name'),
    ]);
    const rooms = await loadSpaceRooms({ client, spaceName: 'S', groupRooms: [] });
    expect(rooms.filter(r => r.private)).toEqual([
      { roleName: 'presence.1', name: 'Book club', private: true },
      { roleName: 'presence.2', name: 'cell name', private: true },
    ]);
  });
});

describe('resolveRzRoom', () => {
  it('a shared room not joined yet is cloned once, as a public clone, with its seed', async () => {
    const client = fakeClient([]);
    const createCloneCell = vi.fn(async () => ({ clone_id: 'presence.5', cell_id: [hash(5), hash(99)] }));
    const out = await resolveRzRoom(client, { createCloneCell } as never, { roleName: undefined, networkSeed: 'seed-x' });
    expect(createCloneCell).toHaveBeenCalledTimes(1);
    expect(createCloneCell).toHaveBeenCalledWith(
      { role_name: 'presence', modifiers: { network_seed: 'seed-x' } },
      true
    );
    expect(out).toEqual({ roleName: 'presence.5', dnaHashB64: encodeHashToBase64(hash(5)) });
  });

  it('two concurrent resolves of one unjoined room create one clone (control: a second seed clones separately)', async () => {
    const client = fakeClient([]);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const createCloneCell = vi.fn(async () => {
      await gate;
      return { clone_id: 'presence.5', cell_id: [hash(5), hash(99)] };
    });
    const host = { createCloneCell } as never;
    const a = resolveRzRoom(client, host, { roleName: undefined, networkSeed: 'seed-y' });
    const b = resolveRzRoom(client, host, { roleName: undefined, networkSeed: 'seed-y' });
    const c = resolveRzRoom(client, host, { roleName: undefined, networkSeed: 'seed-z' });
    await new Promise(r => setTimeout(r, 0));
    release();
    const [ra, rb] = await Promise.all([a, b, c]);
    expect(ra).toEqual(rb);
    expect(createCloneCell).toHaveBeenCalledTimes(2);
    // A failed attempt does not hold the seed: a later click tries again.
    const failing = vi.fn(async () => {
      throw new Error('no');
    });
    await expect(
      resolveRzRoom(client, { createCloneCell: failing } as never, { roleName: undefined, networkSeed: 'seed-w' })
    ).rejects.toThrow('no');
    await expect(
      resolveRzRoom(client, { createCloneCell: failing } as never, { roleName: undefined, networkSeed: 'seed-w' })
    ).rejects.toThrow('no');
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('a seed that already has a clone (a stale list after a first join) resolves to it without cloning again', async () => {
    const client = fakeClient([cell('presence.5', 'seed-x', 5)]);
    const createCloneCell = vi.fn();
    const out = await resolveRzRoom(client, { createCloneCell } as never, { roleName: undefined, networkSeed: 'seed-x' });
    expect(createCloneCell).not.toHaveBeenCalled();
    expect(out).toEqual({ roleName: 'presence.5', dnaHashB64: encodeHashToBase64(hash(5)) });
  });

  it('the main room resolves to the provisioned cell, and a clone to its own cell', async () => {
    const client = fakeClient([cell('presence.0', 'privateRoom#a', 2)]);
    const host = { createCloneCell: vi.fn() } as never;
    expect(await resolveRzRoom(client, host, { roleName: 'presence' })).toEqual({
      roleName: 'presence',
      dnaHashB64: encodeHashToBase64(hash(1)),
    });
    expect(await resolveRzRoom(client, host, { roleName: 'presence.0' })).toEqual({
      roleName: 'presence.0',
      dnaHashB64: encodeHashToBase64(hash(2)),
    });
  });
});
