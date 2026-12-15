// Adapted from Moss `src/renderer/src/groups/stream.ts` at 3ae5522c.
// Changes: Stream -> HearthStream; one stream per room, so no id; the Msg/Ack/
// Ping payload union is gone (acks go through `addAck`, a ping is no message);
// agents are base64 strings, so acks need no HoloHashMap; updates are
// immutable; stores come from `@holochain-open-dev/stores`.

import type { AgentPubKeyB64 } from '@holochain/client';
import { derived, get, writable, type Readable, type Writable } from '@holochain-open-dev/stores';
import type { Attachment } from './hearth-attachment.js';

export type HearthMessage = {
  created: number;
  text: string;
  attachment?: Attachment;
  from: AgentPubKeyB64;
  received: number;
};

export class HearthStream {
  private byCreated = new Map<number, HearthMessage>();
  private store: Writable<HearthMessage[]> = writable([]);
  private _acks: Writable<Record<number, AgentPubKeyB64[]>> = writable({});
  messages: Readable<HearthMessage[]>;
  acks: Readable<Record<number, AgentPubKeyB64[]>> = derived(this._acks, a => a);

  constructor() {
    this.messages = derived(this.store, s => [...s].sort((a, b) => a.created - b.created));
  }

  /** Returns whether the message adds something new; a peer can send the same one again. */
  addMessage(m: HearthMessage): boolean {
    if (this.byCreated.has(m.created)) return false;
    this.byCreated.set(m.created, m);
    this.store.update(messages => [...messages, m]);
    return true;
  }

  addAck(created: number, from: AgentPubKeyB64): void {
    this._acks.update(acks => {
      const known = acks[created] ?? [];
      if (known.includes(from)) return acks;
      return { ...acks, [created]: [...known, from] };
    });
  }

  /** Completes a message whose attachment was loaded after its text. */
  setAttachment(created: number, a: Attachment): void {
    const m = this.byCreated.get(created);
    if (!m) return;
    const completed = { ...m, attachment: a };
    this.byCreated.set(created, completed);
    this.store.update(messages => messages.map(x => (x.created === created ? completed : x)));
  }

  /** Returns whether any message was removed. */
  removeReceivedBefore(time: number): boolean {
    const expired = get(this.store).filter(m => m.received < time);
    if (expired.length === 0) return false;
    for (const m of expired) this.byCreated.delete(m.created);
    this._acks.update(acks => {
      const next = { ...acks };
      for (const m of expired) delete next[m.created];
      return next;
    });
    this.store.update(messages => messages.filter(m => m.received >= time));
    return true;
  }

  findMessage(created: number): HearthMessage | undefined {
    return this.byCreated.get(created);
  }
}
