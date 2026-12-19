/**
 * The people tab of the side panel: who is listed where, and what each
 * row says. Pure. The groups read the present predicate
 * (`computePresentPeers`, `presence-policy.ts`, exposed as
 * `StreamsStore._presentPeers`) and the block list; the row line reads the
 * media slot's `connected` and the tile's status line (`describePeerTile`,
 * `peer-tile-policy.ts`), so the panel and the tile say the same thing.
 *
 * Replaces the split by `_connectionStatuses` ("WebRTC link" / "No WebRTC
 * link"), which read the init handshake: a peer on signals only showed as
 * "disconnected", and a known agent who had left showed beside it.
 */
import type { AgentPubKeyB64 } from '@holochain/client';

export type PeopleGroups = {
  /** In the room by the present predicate, sorted by pubkey. */
  present: AgentPubKeyB64[];
  /** Known to the room but not present, and not blocked. */
  absent: AgentPubKeyB64[];
  /** Blocked by this user for the call, present or not. */
  blocked: AgentPubKeyB64[];
};

export function groupPeople(inputs: {
  known: AgentPubKeyB64[];
  present: AgentPubKeyB64[];
  blocked: AgentPubKeyB64[];
}): PeopleGroups {
  const blocked = new Set(inputs.blocked);
  const present = new Set(inputs.present.filter(k => !blocked.has(k)));
  const all = new Set([...inputs.known, ...inputs.present, ...inputs.blocked]);
  const sorted = (keys: Iterable<AgentPubKeyB64>) =>
    [...keys].sort((a, b) => a.localeCompare(b));
  return {
    present: sorted(present),
    absent: sorted([...all].filter(k => !present.has(k) && !blocked.has(k))),
    blocked: sorted(blocked),
  };
}

/** The line under a present person's name: the carrier their media is
 *  on, then the tile's status line when it has one. */
export function describePresentPerson(inputs: {
  webrtcConnected: boolean;
  tileStatusLine: string | undefined;
}): string {
  const carrier = inputs.webrtcConnected ? 'WebRTC' : 'signals';
  return inputs.tileStatusLine
    ? `${carrier} · ${inputs.tileStatusLine}`
    : carrier;
}
