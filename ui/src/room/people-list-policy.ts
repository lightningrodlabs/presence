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

/** What a person row marks with an icon, in display order. */
export type PersonBadge =
  | 'mic-muted'
  | 'camera-off'
  | 'hand-raised'
  | 'sharing-screen'
  | 'transcribing'
  | 'muted-by-you';

/** The icons of a present person's row. Each input is the person's own
 *  broadcast state, except `mutedByYou` (`StreamsStore._softMutedPeers`).
 *  `cameraOn` undefined (no payload, or a build before the field) shows
 *  nothing, as `peerCameraMayBeOn` (`peer-tile-policy.ts`) reads it. */
export function personBadges(inputs: {
  micMuted: boolean;
  cameraOn: boolean | undefined;
  handRaised: boolean;
  sharingScreen: boolean;
  transcribing: boolean;
  mutedByYou: boolean;
}): PersonBadge[] {
  const out: PersonBadge[] = [];
  if (inputs.micMuted) out.push('mic-muted');
  if (inputs.cameraOn === false) out.push('camera-off');
  if (inputs.handRaised) out.push('hand-raised');
  if (inputs.sharingScreen) out.push('sharing-screen');
  if (inputs.transcribing) out.push('transcribing');
  if (inputs.mutedByYou) out.push('muted-by-you');
  return out;
}

/** The line of a known agent who is not present: when we last heard a
 *  pong from them (`AgentInfo.lastSeen`, on the store clock). A paint
 *  read of a past stamp, NOT a liveness predicate: the group itself is
 *  decided by `_presentPeers`. */
export function describeAbsentPerson(
  lastSeen: number | undefined,
  now: number
): string {
  if (lastSeen === undefined) return 'not in the room';
  const minutes = Math.floor(Math.max(0, now - lastSeen) / 60_000);
  if (minutes < 1) return 'last seen under a minute ago';
  if (minutes < 60) return `last seen ${minutes} min ago`;
  return `last seen ${Math.floor(minutes / 60)} h ago`;
}
