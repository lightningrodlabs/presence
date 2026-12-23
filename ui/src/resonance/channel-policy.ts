import type { AgentPubKeyB64 } from '@holochain/client';
import { DEFAULT_CHANNEL_ID, isChannelId } from '../hearth/hearth-payload';
import { channelOf, type HearthMessage } from '../hearth/hearth-stream';

/**
 * Channels known per space. A memory and screen bound on what a peer can make
 * us list; NOT liveness.
 */
export const MAX_CHANNELS = 50;

export type ChannelSummary = { id: string; last?: HearthMessage; unread: number };

/**
 * The channel list of a space: `general` first, then channels by their newest
 * message, then channels with no message by name. Unread counts messages from
 * others above the channel's read mark. Cut to `MAX_CHANNELS`, keeping the
 * channels with the newest messages.
 */
export function summarizeChannels(input: {
  messages: HearthMessage[];
  created: string[];
  lastRead: Record<string, number>;
  myPubKey: AgentPubKeyB64;
}): ChannelSummary[] {
  const byId = new Map<string, ChannelSummary>();
  const get = (id: string): ChannelSummary => {
    let s = byId.get(id);
    if (!s) byId.set(id, (s = { id, unread: 0 }));
    return s;
  };
  get(DEFAULT_CHANNEL_ID);
  for (const id of input.created) if (isChannelId(id)) get(id);
  for (const m of input.messages) {
    const id = channelOf(m);
    if (!isChannelId(id)) continue;
    const s = get(id);
    if (!s.last || m.created > s.last.created) s.last = m;
    if (m.from !== input.myPubKey && m.created > (input.lastRead[id] ?? 0)) s.unread++;
  }
  const others = [...byId.values()].filter((s) => s.id !== DEFAULT_CHANNEL_ID);
  others.sort((a, b) => {
    if (a.last && b.last) return b.last.created - a.last.created || (a.id < b.id ? -1 : 1);
    if (a.last) return -1;
    if (b.last) return 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return [byId.get(DEFAULT_CHANNEL_ID)!, ...others].slice(0, MAX_CHANNELS);
}

/** A user-typed name as a channel id, or undefined when nothing valid is left. */
export function channelIdFromName(name: string): string | undefined {
  const id = name
    .toLowerCase()
    .replace(/[ _]/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 40);
  return isChannelId(id) ? id : undefined;
}
