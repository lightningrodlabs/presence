// @vitest-environment jsdom
/**
 * The lobby's avatar row (field report 2026-12-15: in Moss the row flashed
 * after Leave). `room-online-agents` passes a new array on every render;
 * the row resubscribed each time, and the profile read of an agent with no
 * group profile was pending again, which rendered nothing.
 */
import { describe, it, expect } from 'vitest';
import { writable } from 'svelte/store';
import type { AgentPubKey } from '@holochain/client';
import '../lobby/list-online-agents';
import type { ListOnlineAgents } from '../lobby/list-online-agents';
import type { ProfilesView } from '../host/host';

const agent = (n: number): AgentPubKey => {
  const a = new Uint8Array(39);
  a.set([132, 32, 36]);
  a[3] = n;
  return a as AgentPubKey;
};

function fakeStore() {
  const reads: Array<ReturnType<typeof writable<any>>> = [];
  const store = {
    agentsProfiles: (agents: AgentPubKey[]) => {
      const w = writable<any>({ status: 'pending' });
      (w as any).agents = agents;
      reads.push(w);
      return w;
    },
  } as unknown as ProfilesView;
  const complete = (i: number) =>
    reads[i].set({
      status: 'complete',
      value: new Map((reads[i] as any).agents.map((a: AgentPubKey) => [a, undefined])),
    });
  return { store, reads, complete };
}

async function mount(store: ProfilesView, agents: AgentPubKey[]) {
  const el = document.createElement('list-online-agents') as ListOnlineAgents;
  el.store = store;
  el.agents = agents;
  document.body.appendChild(el);
  await el.updateComplete;
  return el;
}

const rows = (el: ListOnlineAgents) => el.shadowRoot!.querySelectorAll('.column').length;

describe('list-online-agents', () => {
  it('a new array with the same agents does not resubscribe', async () => {
    const { store, reads, complete } = fakeStore();
    const el = await mount(store, [agent(1), agent(2)]);
    complete(0);
    await el.updateComplete;
    expect(rows(el)).toBe(2);

    el.agents = [agent(2), agent(1)];
    await el.updateComplete;

    expect(reads.length).toBe(1);
    expect(rows(el)).toBe(2);
  });

  it('a change of agents keeps the last rows while the new read is pending', async () => {
    const { store, reads, complete } = fakeStore();
    const el = await mount(store, [agent(1), agent(2)]);
    complete(0);
    await el.updateComplete;

    el.agents = [agent(1)];
    await el.updateComplete;
    expect(reads.length).toBe(2);
    expect(rows(el)).toBe(2);

    complete(1);
    await el.updateComplete;
    expect(rows(el)).toBe(1);
  });
});
