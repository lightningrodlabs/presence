// @vitest-environment jsdom
/**
 * `<rz-channel-view>` over a `RoomHearth` pair on `wirePair`: the header,
 * the channel filter, sending into the channel, read marks, "Start call"
 * and the live-call banner.
 */
import { encodeHashToBase64 } from '@holochain/client';
import { afterEach, describe, expect, it } from 'vitest';
import { makeFakeHearthHost, wirePair } from '../../hearth/hearth-host.testing';
import { RoomHearth } from '../../hearth/room-hearth';
import { FakeKeyValueStore } from '../../store-deps.testing';
import { channelStorage } from '../channel-storage';
import { ContextProvider } from '@lit/context';
import { readable } from '@holochain-open-dev/stores';
import { profilesViewContext, type ProfilesView } from '../../host/host';
import '../rz-channel-view';
import { RzChannelView } from '../rz-channel-view';
import { resonanceTokens } from '../tokens';

const pending = readable({ status: 'pending' } as const);
const fakeProfiles = {
  profiles: { get: () => pending },
  myProfile: pending,
  agentsProfiles: () => pending,
  config: { avatarMode: 'identicon' },
  client: { getAgentProfile: async () => undefined },
} as unknown as ProfilesView;

// Real hash keys: the ack mark decodes them.
const A = encodeHashToBase64(new Uint8Array(39).fill(1));
const B = encodeHashToBase64(new Uint8Array(39).fill(2));
const settle = () => new Promise(r => setTimeout(r, 0));
const mounted: HTMLElement[] = [];
const hearths: RoomHearth[] = [];

afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  for (const h of hearths.splice(0)) h.stop();
});

async function mountView(channelId = 'events', myNickname?: string) {
  const ha = makeFakeHearthHost({ myPubKey: A, agents: [B] });
  if (myNickname) ha.myNickname = () => myNickname;
  const hb = makeFakeHearthHost({ myPubKey: B, agents: [A] });
  wirePair(ha, hb);
  const mine = new RoomHearth(ha);
  const theirs = new RoomHearth(hb);
  mine.start();
  theirs.start();
  hearths.push(mine, theirs);
  // Make the peer hearth-reachable so sends have a target.
  await settle();
  const channelStore = channelStorage(new FakeKeyValueStore(), 'space-1');
  const el = document.createElement('rz-channel-view') as any;
  el.hearth = mine;
  el.channelId = channelId;
  el.spaceName = 'Riverside Co-op';
  el.memberCount = 9;
  el.mainRoomRole = 'presence';
  el.channelStore = channelStore;
  const container = document.createElement('div');
  new ContextProvider(container, { context: profilesViewContext, initialValue: fakeProfiles });
  container.appendChild(el);
  document.body.appendChild(container);
  mounted.push(container);
  await el.updateComplete;
  await settle();
  await el.updateComplete;
  return { el, mine, theirs, channelStore };
}

const texts = (el: any): string[] => {
  const sv = el.shadowRoot.querySelector('hearth-stream-view');
  return [...sv.shadowRoot.querySelectorAll('.msg-text')].map((n: any) => n.textContent.trim());
};

describe('rz-channel-view', () => {
  it('the header reads "# events" and "<space> · N members"', async () => {
    const { el } = await mountView();
    expect(el.shadowRoot.querySelector('.title').textContent.trim()).toBe('# events');
    expect(el.shadowRoot.querySelector('.subtitle').textContent.trim()).toBe('Riverside Co-op · 9 members');
  });

  it('shows only the messages of its channel', async () => {
    const { el, theirs } = await mountView('events');
    await theirs.sendText('in general', undefined, 'general');
    await theirs.sendText('in events', undefined, 'events');
    await theirs.sendText('no channel');
    await settle();
    await el.updateComplete;
    const sv = el.shadowRoot.querySelector('hearth-stream-view');
    await sv.updateComplete;
    expect(texts(el)).toEqual(['in events']);
  });

  it('sending from the input reaches the peer with channel events', async () => {
    const { el, theirs } = await mountView('events');
    const seen: Array<{ text: string; channel?: string }> = [];
    theirs.stream.messages.subscribe(m => {
      seen.length = 0;
      seen.push(...m.map(x => ({ text: x.text, channel: x.channel })));
    });
    const input = el.shadowRoot.querySelector('hearth-input') as any;
    await input.send({ text: 'hi' });
    await settle();
    expect(seen).toEqual([{ text: 'hi', channel: 'events' }]);
  });

  it('opening the view marks the newest message of the channel read', async () => {
    const { theirs, channelStore, el } = await mountView('events');
    await theirs.sendText('news', undefined, 'events');
    await settle();
    await el.updateComplete;
    const msgs = (() => {
      let v: any[] = [];
      theirs.stream.messages.subscribe(m => (v = m))();
      return v;
    })();
    expect(channelStore.lastRead().events).toBe(msgs[msgs.length - 1].created);
  });

  it('"Start call" fires rz-start-call', async () => {
    const { el } = await mountView();
    let fired = 0;
    el.addEventListener('rz-start-call', () => fired++);
    (el.shadowRoot.querySelector('.start-call') as HTMLElement).click();
    expect(fired).toBe(1);
  });

  it('with the main room live, a "Call in progress" banner with Join renders', async () => {
    const { el } = await mountView();
    expect(el.shadowRoot.querySelector('.banner')).toBeNull();
    const badge = el.shadowRoot.querySelector('rz-live-badge') as HTMLElement;
    expect((badge as any).roleName).toBe('presence');
    badge.dispatchEvent(new CustomEvent('rz-live-count', { detail: { count: 2 } }));
    await el.updateComplete;
    const banner = el.shadowRoot.querySelector('.banner') as HTMLElement;
    expect(banner.textContent).toContain('Call in progress');
    let fired = 0;
    el.addEventListener('rz-start-call', () => fired++);
    (banner.querySelector('.join') as HTMLElement).click();
    expect(fired).toBe(1);
  });

  it('our own call is open (minimized): no "Call in progress" banner', async () => {
    const { el } = await mountView();
    const badge = el.shadowRoot.querySelector('rz-live-badge') as HTMLElement;
    badge.dispatchEvent(new CustomEvent('rz-live-count', { detail: { count: 2 } }));
    el.inCall = true;
    await el.updateComplete;
    expect(el.shadowRoot.querySelector('.banner')).toBeNull();
    el.inCall = false; // control
    await el.updateComplete;
    expect(el.shadowRoot.querySelector('.banner')).not.toBeNull();
  });

  it('keeps one draft per channel: switching clears the box, a send goes to that channel, switching back restores', async () => {
    const { el, theirs } = await mountView('general');
    const seen: Array<{ text: string; channel?: string }> = [];
    theirs.stream.messages.subscribe(m => {
      seen.length = 0;
      seen.push(...m.map(x => ({ text: x.text, channel: x.channel })));
    });
    const box = () => el.shadowRoot.querySelector('hearth-input') as any;
    const type = async (text: string) => {
      box()._text = text;
      await box().updateComplete;
    };
    await type('for general');
    el.channelId = 'events';
    await el.updateComplete;
    await box().updateComplete;
    expect(box()._text).toBe('');
    await type('only events');
    await box()._send();
    await settle();
    expect(seen).toEqual([{ text: 'only events', channel: 'events' }]);
    el.channelId = 'general';
    await el.updateComplete;
    await box().updateComplete;
    expect(box()._text).toBe('for general');
  });

  it.each(['Bad Id!', ''])('a send with the invalid channel id %j is not sent', async bad => {
    const { el, mine } = await mountView('events');
    const calls: unknown[] = [];
    const real = mine.sendText.bind(mine);
    mine.sendText = ((...a: Parameters<typeof real>) => (calls.push(a), real(...a))) as typeof real;
    el.channelId = bad;
    await el.updateComplete;
    const kept = await (el.shadowRoot.querySelector('hearth-input') as any).send({ text: 'x' });
    expect(calls).toEqual([]);
    expect(kept).toEqual({ text: 'x' });
  });

  describe('chat messages (review fixes)', () => {
    async function chatMessages(el: any) {
      const sv = el.shadowRoot.querySelector('hearth-stream-view');
      await sv.updateComplete;
      return [...sv.shadowRoot.querySelectorAll('.chat-msg')] as HTMLElement[];
    }

    it('the avatar takes its colour from a defined token', async () => {
      const { el, theirs } = await mountView('events');
      await theirs.sendText('hello', undefined, 'events');
      await settle();
      await el.updateComplete;
      const [row] = await chatMessages(el);
      const style = row.querySelector('.chat-avatar')!.getAttribute('style')!;
      expect(style).toMatch(/background:\s*var\(--av-(sage|blue|amber|plum|rust|teal|slate)\)/);
      expect(style).not.toContain('--av---');
    });

    it('own messages show the own nickname and initials, and look like the others (no .mine hook, as in the design)', async () => {
      const { el, mine, theirs } = await mountView('events', 'Cameron Lee');
      await mine.sendText('mine', undefined, 'events');
      await theirs.sendText('theirs', undefined, 'events');
      await settle();
      await el.updateComplete;
      const rows = await chatMessages(el);
      const author = (r: HTMLElement) => r.querySelector('.chat-author')!.textContent!.trim();
      const own = rows.find(r => author(r) === 'Cameron Lee')!;
      expect(own.querySelector('.chat-avatar')!.textContent!.trim()).toBe('CL');
      expect(rows.some(r => author(r) !== 'Cameron Lee')).toBe(true);
      expect(rows.map(r => r.className)).toEqual(['chat-msg', 'chat-msg']);
    });

    it('own messages fall back to "you" with no profile', async () => {
      const { el, mine } = await mountView('events');
      await mine.sendText('mine', undefined, 'events');
      await settle();
      await el.updateComplete;
      const [own] = await chatMessages(el);
      expect(own.querySelector('.chat-author')!.textContent!.trim()).toBe('you');
    });
  });

  it('the composer is the skin input: "Message #<channel>", a plus button and a Lucide send button', async () => {
    const { el } = await mountView('events');
    const input = el.shadowRoot.querySelector('hearth-input');
    expect(input.getAttribute('skin')).toBe('resonance');
    expect(input.shadowRoot.querySelector('textarea').getAttribute('placeholder')).toBe('Message #events');
    expect(input.shadowRoot.querySelector('.send svg')).not.toBeNull();
    expect(input.shadowRoot.querySelector('hearth-attach-menu').shadowRoot.querySelector('.trigger svg')).not.toBeNull();
  });

  describe('theme and read marks (owner fix 5)', () => {
    it('carries no token sheet of its own, so it inherits the shell theme (control: the shell sheet is the token source)', async () => {
      const own = ([] as unknown[]).concat(RzChannelView.styles as unknown);
      expect(own.includes(resonanceTokens)).toBe(false);
      expect(own.some(s => String((s as { cssText?: string }).cssText).includes('--bg:'))).toBe(false);
      const { RzShell } = await import('../rz-shell');
      expect(([] as unknown[]).concat(RzShell.styles as unknown).includes(resonanceTokens)).toBe(true);
    });

    function watchReads(el: any) {
      const log: boolean[] = [];
      el.addEventListener('rz-channel-read', () => log.push(el.isUpdatePending));
      return log;
    }

    it('dispatches rz-channel-read only when the stored mark changed, and never inside an update', async () => {
      const { theirs, el } = await mountView('events');
      const log = watchReads(el);
      await theirs.sendText('one', undefined, 'events');
      await settle();
      await el.updateComplete;
      expect(log.length).toBe(1);
      // A message in another channel changes no mark of this one.
      await theirs.sendText('elsewhere', undefined, 'other');
      await settle();
      await el.updateComplete;
      expect(log.length).toBe(1);
      // Opening a channel that has no messages writes nothing.
      el.channelId = 'empty';
      await el.updateComplete;
      expect(log.length).toBe(1);
      // Opening one that has messages and is unread writes, outside willUpdate.
      el.channelId = 'other';
      await el.updateComplete;
      await settle();
      expect(log.length).toBe(2);
      expect(log.every(pending => pending === false)).toBe(true);
    });

    it('a re-render with an already-read channel dispatches nothing (control: the first read did)', async () => {
      const { theirs, el, channelStore } = await mountView('events');
      const log = watchReads(el);
      await theirs.sendText('one', undefined, 'events');
      await settle();
      await el.updateComplete;
      expect(log.length).toBe(1);
      const mark = channelStore.lastRead().events;
      el.spaceName = 'Renamed';
      el.channelId = 'events';
      await el.updateComplete;
      el.channelId = 'x';
      await el.updateComplete;
      el.channelId = 'events';
      await el.updateComplete;
      await settle();
      expect(channelStore.lastRead().events).toBe(mark);
      expect(log.length).toBe(1);
    });
  });
});
