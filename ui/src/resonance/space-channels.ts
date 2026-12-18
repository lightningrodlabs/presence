// The space's channels: one Hearth on the space's main cell, on its own
// wire module id so a peer without the skin never sees its traffic. The
// room Hearth in room-container.ts is unchanged and keeps `hearth`.

import type { AsyncReadable } from '@holochain-open-dev/stores';
import { encodeHashToBase64, type AgentPubKey, type AgentPubKeyB64 } from '@holochain/client';
import type { Clock } from '../clock';
import type { ProfilesView } from '../host/host';
import { hearthHostFor, nicknameReaders } from '../hearth/hearth-host';
import { RoomHearth } from '../hearth/room-hearth';
import type { RoomClient } from '../room/room-client';

/** Wire module id of the space's channels. The room Hearth keeps 'hearth'. */
export const CHANNELS_MODULE_ID = 'channels';

export function startSpaceChannels(input: {
  roomClient: RoomClient;
  spaceKey: string;
  profiles: ProfilesView;
  /** The main cell's agents (self excluded), as `RoomStore.allAgents`. */
  allAgents: AsyncReadable<AgentPubKey[]>;
  local: Storage;
  session: Storage;
  idb: IDBFactory | undefined;
  clock: Clock;
  log: (line: string) => void;
}): { hearth: RoomHearth; stop(): void } {
  let agents: AgentPubKeyB64[] = [];
  const unsubscribeAgents = input.allAgents.subscribe(status => {
    if (status.status === 'complete') agents = status.value.map(a => encodeHashToBase64(a));
  });
  let nicknames: ReturnType<typeof nicknameReaders> | undefined;
  let dispose: (() => void) | undefined;
  const release = () => {
    dispose?.();
    nicknames?.dispose();
    unsubscribeAgents();
  };
  try {
    nicknames = nicknameReaders(input.profiles);
    const built = hearthHostFor({
      roomClient: input.roomClient,
      roomAgents: () => agents,
      roomKey: `${input.spaceKey}#channels`,
      clock: input.clock,
      local: input.local,
      session: input.session,
      idb: input.idb,
      myNickname: nicknames.myNickname,
      nicknameOf: nicknames.nicknameOf,
      nicknameChanges: nicknames.nicknameChanges,
      moduleId: CHANNELS_MODULE_ID,
      log: input.log,
    });
    dispose = built.dispose;
    const hearth = new RoomHearth(built.host);
    hearth.start();
    let stopped = false;
    return {
      hearth,
      stop() {
        if (stopped) return;
        stopped = true;
        hearth.stop();
        release();
      },
    };
  } catch (e) {
    release();
    throw e;
  }
}
