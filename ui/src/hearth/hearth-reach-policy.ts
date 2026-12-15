// Who gets a Hearth message. Pure: the owner gathers the last-heard stamps and
// the blocked list. Template: `ui/src/transport/media-event-policy.ts`.

import type { AgentPubKeyB64 } from '@holochain/client';

/** How often the owner pings the room's agents. Serves reachability pacing, NOT liveness. */
export const HEARTH_PING_INTERVAL_MS = 8000;
/**
 * An agent heard from within this long (three ping intervals plus slack) is
 * reachable for Hearth. Its own window: not the presence predicate, and not a
 * liveness clock for anything else.
 */
export const HEARTH_REACHABLE_MS = 26_000;

export type HearthScope = 'room';

export function reachableAgents(
  lastHeard: ReadonlyMap<AgentPubKeyB64, number>,
  now: number,
): AgentPubKeyB64[] {
  const out: AgentPubKeyB64[] = [];
  for (const [agent, at] of lastHeard) {
    // A stamp ahead of now means the clock stepped back: that stamp says
    // nothing about the last HEARTH_REACHABLE_MS, so it is not reachable.
    if (at <= now && now - at < HEARTH_REACHABLE_MS) out.push(agent);
  }
  return out;
}

export type HearthTargetDecision = {
  targets: AgentPubKeyB64[];
  reason: 'room-reachable' | 'nobody-reachable';
};

export function decideHearthTargets(s: {
  scope: HearthScope;
  reachable: AgentPubKeyB64[];
  blocked: AgentPubKeyB64[];
  me: AgentPubKeyB64;
}): HearthTargetDecision {
  switch (s.scope) {
    case 'room': {
      const targets = s.reachable.filter(a => a !== s.me && !s.blocked.includes(a));
      return targets.length > 0
        ? { targets, reason: 'room-reachable' }
        : { targets: [], reason: 'nobody-reachable' };
    }
    default: {
      const _exhaustive: never = s.scope;
      return _exhaustive;
    }
  }
}
