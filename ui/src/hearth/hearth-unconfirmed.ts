// Adapted from Moss `src/renderer/src/groups/foyer-unconfirmed.ts` at 3ae5522c.
// Changes: Foyer -> Hearth names; peers are base64 strings and the message is
// its `created` stamp (one stream per room, no stream id); the ambient clock
// calls are replaced by the injected Clock; the failure of a
// resend is not logged, because the error text could carry message content.

import type { AgentPubKeyB64 } from '@holochain/client';
import type { Clock } from '../clock.js';

/** How long a peer has to confirm a message before it is sent again. Doubles with each attempt. Resend pacing, NOT liveness. */
export const RESEND_AFTER_MS = 5000;
/** The longest wait between two resends. Resend pacing, NOT liveness. */
export const MAX_RESEND_AFTER_MS = 5 * 60 * 1000;

type Entry = { created: number; lastSent: number; attempts: number; wanted: boolean };
type Peer = {
  agent: AgentPubKeyB64;
  entries: Map<number, Entry>;
  timer?: number;
};

/**
 * The messages that peers did not confirm. A signal from a peer shows that it
 * is reachable, so its messages are sent again. The waiting time keeps a busy
 * or hostile peer from causing a new copy with every signal.
 */
export class UnconfirmedMessages {
  private peers = new Map<AgentPubKeyB64, Peer>();

  /** `resend` returns undefined when the message no longer exists. */
  constructor(
    private clock: Clock,
    private resend: (peer: AgentPubKeyB64, created: number) => Promise<void> | undefined,
  ) {}

  sent(peer: AgentPubKeyB64, created: number): void {
    const p: Peer = this.peers.get(peer) ?? { agent: peer, entries: new Map() };
    this.peers.set(peer, p);
    p.entries.set(created, { created, lastSent: this.clock.now(), attempts: 0, wanted: false });
  }

  confirmed(peer: AgentPubKeyB64, created: number): void {
    this.peers.get(peer)?.entries.delete(created);
  }

  heardFrom(peer: AgentPubKeyB64): void {
    const p = this.peers.get(peer);
    if (!p) return;
    for (const entry of p.entries.values()) entry.wanted = true;
    this.flush(p);
  }

  stop(): void {
    for (const p of this.peers.values()) this.clock.clearTimeout(p.timer);
    this.peers.clear();
  }

  /** Sends what is due, and comes back for what was asked for too early. */
  private flush(peer: Peer): void {
    this.clock.clearTimeout(peer.timer);
    peer.timer = undefined;
    const now = this.clock.now();
    let next = Infinity;
    for (const entry of [...peer.entries.values()]) {
      if (!entry.wanted) continue;
      const wait = Math.min(RESEND_AFTER_MS * 2 ** entry.attempts, MAX_RESEND_AFTER_MS);
      const due = entry.lastSent + wait;
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      const sending = this.resend(peer.agent, entry.created);
      if (!sending) {
        peer.entries.delete(entry.created);
        continue;
      }
      sending.catch(() => {});
      entry.lastSent = now;
      entry.attempts++;
      entry.wanted = false;
    }
    if (next !== Infinity) peer.timer = this.clock.setTimeout(() => this.flush(peer), next - now);
  }
}
