// @vitest-environment jsdom
/**
 * The Hearth panel, stream view, input and attach menu under the Resonance
 * skin (the design's "Call thread" panel); room-view's header is pinned in
 * room-view-hearth-render.test.ts. Each case has a classic control.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextProvider } from '@lit/context';
import { readable as holoReadable } from '@holochain-open-dev/stores';

import '../elements/hearth-panel';
import '../elements/hearth-input';
import '../elements/hearth-attach-menu';
import { profilesViewContext, type ProfilesView } from '../../host/host';
import { makeFakeHearthHost } from '../hearth-host.testing';
import { RoomHearth } from '../room-hearth';
import { rzIcon } from '../../resonance/icon';

const mounted: HTMLElement[] = [];
const hearths: RoomHearth[] = [];

afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  for (const h of hearths.splice(0)) h.stop();
  window.localStorage.clear();
});

const pending = holoReadable({ status: 'pending' } as const);
const fakeProfiles = {
  profiles: { get: () => pending },
  myProfile: pending,
  agentsProfiles: () => pending,
  config: { avatarMode: 'identicon' },
  client: { getAgentProfile: async () => undefined },
} as unknown as ProfilesView;

const settle = async (el: Element) => {
  for (let i = 0; i < 3; i++) {
    await new Promise(r => setTimeout(r, 0));
    const waits: Promise<unknown>[] = [];
    const visit = (n: Element) => {
      const l = n as unknown as { updateComplete?: Promise<unknown> };
      if (l.updateComplete) waits.push(l.updateComplete);
      n.shadowRoot?.querySelectorAll('*').forEach(visit);
    };
    visit(el);
    await Promise.all(waits);
  }
};

function container() {
  const c = document.createElement('div');
  new ContextProvider(c, { context: profilesViewContext, initialValue: fakeProfiles });
  document.body.appendChild(c);
  mounted.push(c);
  return c;
}

async function mountPanel(skin: string | undefined) {
  const host = makeFakeHearthHost({ myPubKey: 'uhCAkme', agents: ['uhCAkme', 'uhCAkana'] });
  const hearth = new RoomHearth(host);
  hearth.start();
  hearths.push(hearth);
  host.deliver('uhCAkana', { t: 'Msg', created: host.clock.now(), text: 'hello' });
  const el = document.createElement('hearth-panel') as any;
  el.hearth = hearth;
  if (skin) {
    el.skin = skin;
    el.sendIcon = rzIcon('send', 20);
    el.attachIcon = rzIcon('plus', 20);
  }
  container().appendChild(el);
  await settle(el);
  return el;
}

describe('hearth-panel under the skin', () => {
  it('shows messages as the thread (chat variant), the input in the skin with "Message the Hearth"', async () => {
    const el = await mountPanel('resonance');
    expect(el.getAttribute('skin')).toBe('resonance');
    const stream = el.shadowRoot.querySelector('hearth-stream-view');
    expect(stream.getAttribute('variant')).toBe('chat');
    expect(stream.shadowRoot.querySelector('.chat-msg')).not.toBeNull();
    const input = el.shadowRoot.querySelector('hearth-input');
    expect(input.getAttribute('skin')).toBe('resonance');
    const ta = input.shadowRoot.querySelector('textarea');
    expect(ta.getAttribute('placeholder')).toBe('Message the Hearth');
    const send = input.shadowRoot.querySelector('.send');
    expect(send.querySelector('svg')).not.toBeNull();
    expect(send.querySelector('sl-icon')).toBeNull();
    const menu = input.shadowRoot.querySelector('hearth-attach-menu');
    expect(menu.getAttribute('skin')).toBe('resonance');
    expect(menu.shadowRoot.querySelector('.trigger svg')).not.toBeNull();
  });

  it('control: no skin, bubbles, the room placeholder and the Moss send icon', async () => {
    const el = await mountPanel(undefined);
    expect(el.hasAttribute('skin')).toBe(false);
    const stream = el.shadowRoot.querySelector('hearth-stream-view');
    expect(stream.hasAttribute('variant') && stream.getAttribute('variant') === 'chat').toBe(false);
    expect(stream.shadowRoot.querySelector('.msg')).not.toBeNull();
    const input = el.shadowRoot.querySelector('hearth-input');
    expect(input.hasAttribute('skin')).toBe(false);
    expect(input.shadowRoot.querySelector('textarea').getAttribute('placeholder')).toBe('Write to the room…');
    expect(input.shadowRoot.querySelector('.send sl-icon')).not.toBeNull();
    expect(input.shadowRoot.querySelector('hearth-attach-menu').shadowRoot.querySelector('.trigger sl-icon')).not.toBeNull();
  });

  it('the avatar size comes from --chat-avatar-size (28 px in the panel), 32 px by default', () => {
    const stream = readFileSync(join(__dirname, '..', 'elements', 'hearth-stream-view.ts'), 'utf8');
    expect(stream).toMatch(/\.chat-avatar\s*\{[^}]*width:\s*var\(--chat-avatar-size,\s*32px\)/);
    const panel = readFileSync(join(__dirname, '..', 'elements', 'hearth-panel.ts'), 'utf8');
    expect(panel).toMatch(/:host\(\[skin='resonance'\]\) hearth-stream-view\s*\{[^}]*--chat-avatar-size:\s*28px/);
  });

  it('the skin input styles: 12 px radius field on --surface, square sage send button', () => {
    const input = readFileSync(join(__dirname, '..', 'elements', 'hearth-input.ts'), 'utf8');
    expect(input).toMatch(/:host\(\[skin='resonance'\]\) textarea\s*\{[^}]*border-radius:\s*var\(--r-md/);
    expect(input).toMatch(/:host\(\[skin='resonance'\]\) textarea\s*\{[^}]*background:\s*var\(--surface/);
    expect(input).toMatch(/:host\(\[skin='resonance'\]\) \.send\s*\{[^}]*background:\s*var\(--accent/);
    expect(input).toMatch(/:host\(\[skin='resonance'\]\) \.send\s*\{[^}]*border-radius:\s*var\(--r-md/);
    const menu = readFileSync(join(__dirname, '..', 'elements', 'hearth-attach-menu.ts'), 'utf8');
    expect(menu).toMatch(/:host\(\[skin='resonance'\]\) \.trigger\s*\{[^}]*background:\s*var\(--raised/);
  });
});
