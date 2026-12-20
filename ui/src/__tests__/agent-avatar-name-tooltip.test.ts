// @vitest-environment jsdom
/**
 * <agent-avatar> with `nameTooltip` shows the nickname on hover (an
 * sl-tooltip around the avatar). The video-off strip turns it on, because
 * its avatars carry no name of their own.
 */
import { describe, it, expect, vi } from 'vitest';
import { html, render } from 'lit';

vi.mock('../shared/holo-identicon', () => ({}));

import { AgentAvatar } from '../lobby/agent-avatar';

const profile = { entry: { nickname: 'Alice', fields: {} } } as any;

function rendered(nameTooltip: boolean, p: any = profile): HTMLElement {
  const el = new AgentAvatar();
  el.nameTooltip = nameTooltip;
  const c = document.createElement('div');
  render(el.withNameTooltip(html`<i class="inner"></i>`, p), c);
  return c;
}

describe('agent-avatar nameTooltip', () => {
  it('wraps the avatar in a tooltip with the nickname', () => {
    const c = rendered(true);
    const tip = c.querySelector('sl-tooltip');
    expect(tip?.getAttribute('content')).toBe('Alice');
    expect(tip?.querySelector('.inner')).not.toBeNull();
  });

  it('off by default: no tooltip (control)', () => {
    const c = rendered(false);
    expect(c.querySelector('sl-tooltip')).toBeNull();
    expect(c.querySelector('.inner')).not.toBeNull();
  });

  it('no profile yet: no tooltip', () => {
    const c = rendered(true, null);
    expect(c.querySelector('sl-tooltip')).toBeNull();
  });
});

/** The wiring in render() (review M3): a real <agent-avatar> over a stub
 *  ProfilesView whose profile read is complete. */
describe('<agent-avatar> render() wires the tooltip', () => {
  async function mounted(opts: { nameTooltip: boolean; avatarMode: string }): Promise<AgentAvatar> {
    const { readable } = await import('@holochain-open-dev/stores');
    const el = document.createElement('agent-avatar') as AgentAvatar;
    el.agentPubKey = new Uint8Array(39).fill(7);
    el.nameTooltip = opts.nameTooltip;
    el.store = {
      config: { avatarMode: opts.avatarMode },
      profiles: { get: () => readable({ status: 'complete', value: profile }) },
    } as any;
    document.body.appendChild(el);
    await el.updateComplete;
    return el;
  }

  it.each(['avatar', 'identicon'])('avatar mode %s: the nickname tooltip renders', async mode => {
    const el = await mounted({ nameTooltip: true, avatarMode: mode });
    expect(el.shadowRoot!.querySelector('sl-tooltip')?.getAttribute('content')).toBe('Alice');
    el.remove();
  });

  it('control: nameTooltip off renders no tooltip', async () => {
    const el = await mounted({ nameTooltip: false, avatarMode: 'avatar' });
    expect(el.shadowRoot!.querySelector('sl-tooltip')).toBeNull();
    el.remove();
  });
});
