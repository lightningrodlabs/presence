// @vitest-environment jsdom
/**
 * The lobby header's back control (`presence-app.ts`): it renders iff the
 * host has `leaveSpace` (the stand-alone app; Moss has none), and a click
 * calls it. The lobby's own load is stubbed out: only the header is under
 * test.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../room/logs-graph', () => ({}));

import { PageView } from '../presence-app';

async function mountLobby(host: Record<string, unknown>) {
  const el = document.createElement('presence-app') as any;
  el.host = { kind: 'standalone', view: { type: 'main' }, appClient: {}, profiles: {}, ...host };
  el.firstUpdated = () => {};
  el._pageView = PageView.Home;
  document.body.appendChild(el);
  await el.updateComplete;
  return el;
}

describe('lobby back control', () => {
  it('renders and calls leaveSpace when the host has it', async () => {
    const leaveSpace = vi.fn(async () => {});
    const el = await mountLobby({ leaveSpace });
    const back = el.shadowRoot.querySelector('.back-to-spaces') as HTMLButtonElement;
    expect(back).not.toBeNull();
    back.click();
    expect(leaveSpace).toHaveBeenCalledTimes(1);
    el.remove();
  });

  it('is absent when the host has no leaveSpace (Moss)', async () => {
    const el = await mountLobby({ kind: 'moss' });
    expect(el.shadowRoot.querySelector('.top-bar')).not.toBeNull();
    expect(el.shadowRoot.querySelector('.back-to-spaces')).toBeNull();
    el.remove();
  });
});
