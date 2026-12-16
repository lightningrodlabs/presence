// What the confirmation mark of our own message shows. A message is
// confirmed by a peer when that peer's Ack arrived (`HearthStream.acks`).

import type { AgentPubKeyB64 } from '@holochain/client';

export type AckMark =
  | { marks: 0; reason: 'unconfirmed' }
  | { marks: 1; reason: 'some-confirmed' }
  | { marks: 2; reason: 'all-reachable-confirmed' };

/**
 * Two marks when every peer reachable now confirmed (and at least one is
 * reachable), one when any peer confirmed, none before that. A peer who
 * confirmed and then left still counts for one mark: the message reached it.
 */
export function decideAckMark(input: {
  confirmed: AgentPubKeyB64[];
  reachable: AgentPubKeyB64[];
}): AckMark {
  const { confirmed, reachable } = input;
  if (confirmed.length === 0) return { marks: 0, reason: 'unconfirmed' };
  if (reachable.length > 0 && reachable.every(a => confirmed.includes(a))) {
    return { marks: 2, reason: 'all-reachable-confirmed' };
  }
  return { marks: 1, reason: 'some-confirmed' };
}
