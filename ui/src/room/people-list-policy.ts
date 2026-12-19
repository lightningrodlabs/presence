/**
 * The people tab of the side panel: who is listed where, and what each
 * row says. Pure. The groups read the present predicate
 * (`computePresentPeers`, `presence-policy.ts`, exposed as
 * `StreamsStore._presentPeers`) and the block list; the row line reads the
 * carrier authority (`carrierFor`, `transport/carrier-coverage.ts`) and
 * the tile's status line (`describePeerTile`, `peer-tile-policy.ts`), so
 * the panel and the tile say the same thing.
 *
 * Replaces the split by `_connectionStatuses` ("WebRTC link" / "No WebRTC
 * link"), which read the init handshake: a peer on signals only showed as
 * "disconnected", and a known agent who had left showed beside it.
 */
import type { AgentPubKeyB64 } from '@holochain/client';
import type { CarrierCoverage } from '../transport/carrier-coverage';
import {
  CANT_CONNECT_NO_CONTROL_COPY,
  type PeerTileState,
} from '../peer-tile-policy';

export type PeopleGroups = {
  /** This user first, then the others in the room by the present
   *  predicate, sorted by pubkey. */
  present: AgentPubKeyB64[];
  /** Known to the room but not present, and not blocked. */
  absent: AgentPubKeyB64[];
  /** Blocked by this user and known to this room or present. The block
   *  list is per browser tab, not per room (sessionStorage `blockedAgents`),
   *  so an agent blocked in another room is left out. */
  blocked: AgentPubKeyB64[];
};

export function groupPeople(inputs: {
  /** This user's key. Never in `_presentPeers`, which holds the others. */
  self: AgentPubKeyB64;
  known: AgentPubKeyB64[];
  present: AgentPubKeyB64[];
  blocked: AgentPubKeyB64[];
}): PeopleGroups {
  const blocked = new Set(inputs.blocked);
  blocked.delete(inputs.self);
  const present = new Set(
    inputs.present.filter(k => !blocked.has(k) && k !== inputs.self)
  );
  const all = new Set(
    [...inputs.known, ...inputs.present].filter(k => k !== inputs.self)
  );
  const sorted = (keys: Iterable<AgentPubKeyB64>) =>
    [...keys].sort((a, b) => a.localeCompare(b));
  return {
    present: [inputs.self, ...sorted(present)],
    absent: sorted([...all].filter(k => !present.has(k) && !blocked.has(k))),
    blocked: sorted([...all].filter(k => blocked.has(k))),
  };
}

/** The line under a present person's name: the carrier their media is
 *  on, then the tile's status line when it has one. The tab has no
 *  Reconnect control, so a tile that says "try Reconnect" (`silent-act`)
 *  reads `CANT_CONNECT_NO_CONTROL_COPY` here. */
export function describePresentPerson(inputs: {
  carrier: CarrierCoverage['carrier'];
  tile: Pick<PeerTileState, 'statusLine' | 'reason'>;
}): string {
  const carrier = inputs.carrier === 'webrtc' ? 'WebRTC' : 'Signals';
  const line =
    inputs.tile.reason === 'silent-act'
      ? CANT_CONNECT_NO_CONTROL_COPY
      : inputs.tile.statusLine;
  return line ? `${carrier} · ${line}` : carrier;
}
