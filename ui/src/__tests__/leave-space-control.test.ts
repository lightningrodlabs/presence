// @vitest-environment jsdom
/**
 * The lobby header's back control (`presence-app.ts`): it renders iff the
 * host has `leaveSpace` (the stand-alone app; Moss has none), and a click
 * calls it. The lobby's own load is stubbed out: only the header is under
 * test.
 */
import { describe, expect, it, vi } from 'vitest';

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

  it('leaveCurrentRoom resolves at once with no room open', async () => {
    const el = await mountLobby({});
    await expect(el.leaveCurrentRoom()).resolves.toBeUndefined();
    el.remove();
  });

  it("leaveCurrentRoom awaits the room container's leave", async () => {
    const el = await mountLobby({ appClient: { appInfo: () => new Promise(() => {}) } });
    el._pageView = PageView.Room;
    el._callOpen = true; // a joined call (presence-app's `_callOpen`)
    el._callRoleName = 'presence'; // the open call's room
    el._selectedRoleName = 'presence';
    await el.updateComplete;
    const container = el.shadowRoot.querySelector('room-container');
    let finish!: () => void;
    container.leave = vi.fn(() => new Promise<void>(r => (finish = r)));
    let done = false;
    const leaving = el.leaveCurrentRoom().then(() => (done = true));
    await Promise.resolve();
    expect(container.leave).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    finish();
    await leaving;
    expect(done).toBe(true);
    el.remove();
  });
});

describe('RoomContainer.leave', () => {
  it("runs the room view's Leave path (quitRoom), awaited", async () => {
    const container = document.createElement('room-container') as any;
    const quitRoom = vi.fn(async () => {});
    container.renderRoot = { querySelector: (sel: string) => (sel === 'room-view' ? { quitRoom } : null) };
    await container.leave();
    expect(quitRoom).toHaveBeenCalledTimes(1);
  });

  it('resolves at once while the room view is not rendered', async () => {
    const container = document.createElement('room-container') as any;
    container.renderRoot = { querySelector: () => null };
    await expect(container.leave()).resolves.toBeUndefined();
  });
});
