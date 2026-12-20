// @vitest-environment jsdom
/**
 * The minimized call (`presence-app.ts`, spec 2026-12-19 section 5). A call
 * open behind the lobby is `_pageView === PageView.Home && _callOpen`. The
 * `room-container` must never be removed or moved while the call is open:
 * its disconnectedCallback disconnects the store and ends the call. So
 * minimize and expand must keep the SAME element and change only the
 * layer's class and the container's `compact`.
 *
 * Real: `<presence-app>`, its `_enterRoom` (jsdom has no Web Locks, so the
 * room ownership answers 'no-lock-manager' and the room is entered), and
 * `<room-container>`. Stand-ins: the host, the app client (its `appInfo`
 * never resolves, so room-container stays loading and renders no room-view;
 * `canMinimize` on the container is what room-view's `.minimize-call`
 * reads, pinned in Task 5's tests), and the container's store (a
 * `disconnect` spy).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PageView } from '../presence-app';

afterEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
});

async function inCall(
  host: Record<string, unknown> = {},
  room: { roleName: string; wal?: unknown } = { roleName: 'presence' },
) {
  const el = document.createElement('presence-app') as any;
  el.host = {
    kind: 'standalone',
    view: { type: 'main' },
    appClient: { appInfo: () => new Promise(() => {}) },
    profiles: {},
    ...host,
  };
  el.firstUpdated = () => {}; // the lobby load is not under test
  el._pageView = PageView.Home;
  document.body.appendChild(el);
  await el.updateComplete;
  el._selectedRoleName = room.roleName;
  el._selectedWal = room.wal;
  await el._enterRoom('uhC0kroom');
  await el.updateComplete;
  const container = el.shadowRoot.querySelector('room-container') as any;
  expect(container).not.toBeNull();
  const disconnect = vi.fn();
  container.streamsStore = { disconnect };
  return { el, container, disconnect };
}

const fire = (target: Element, type: string, detail?: unknown) =>
  target.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));

describe('the minimized call (stand-alone)', () => {
  it('a joined room opens the call in the full layer', async () => {
    const { el, container } = await inCall();
    expect(el._callOpen).toBe(true);
    expect(el._callView).toBe('full');
    expect(el._pageView).toBe(PageView.Room);
    expect(container.parentElement.className).toContain('call-layer');
    expect(container.parentElement.classList.contains('full')).toBe(true);
    expect(container.hasAttribute('compact')).toBe(false);
    expect(container.canMinimize).toBe(true);
  });

  it('minimize shows the lobby and keeps the same room-container, compact; expand restores it', async () => {
    const { el, container, disconnect } = await inCall();

    fire(container, 'minimize-call');
    await el.updateComplete;
    await container.updateComplete;
    expect(el._pageView).toBe(PageView.Home);
    expect(el._callOpen).toBe(true);
    expect(el._callView).toBe('minimized');
    expect(el.shadowRoot.querySelector('.home-scroll')).not.toBeNull();
    const minimized = el.shadowRoot.querySelector('room-container');
    expect(minimized).toBe(container);
    expect(minimized.hasAttribute('compact')).toBe(true);
    expect(minimized.parentElement.className).toBe('call-layer minimized');
    expect(disconnect).not.toHaveBeenCalled();

    fire(container, 'expand-call');
    await el.updateComplete;
    await container.updateComplete;
    expect(el._pageView).toBe(PageView.Room);
    expect(el._callView).toBe('full');
    expect(el.shadowRoot.querySelector('.home-scroll')).toBeNull();
    const expanded = el.shadowRoot.querySelector('room-container');
    expect(expanded).toBe(container);
    expect(expanded.hasAttribute('compact')).toBe(false);
    expect(expanded.parentElement.className).toBe('call-layer full');
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('Leave from the compact frame closes the call and the lobby stays', async () => {
    const { el, container } = await inCall();
    fire(container, 'minimize-call');
    await el.updateComplete;

    fire(container, 'quit-room', { leaveSettled: Promise.resolve() });
    await el.updateComplete;
    expect(el._callOpen).toBe(false);
    expect(el.shadowRoot.querySelector('.call-layer')).toBeNull();
    expect(el.shadowRoot.querySelector('room-container')).toBeNull();
    expect(el._pageView).toBe(PageView.Home);
    expect(el.shadowRoot.querySelector('.home-scroll')).not.toBeNull();
  });

  it('Leave from the full view closes the call and the next call opens full', async () => {
    const { el, container } = await inCall();
    fire(container, 'minimize-call');
    await el.updateComplete;
    fire(container, 'expand-call');
    await el.updateComplete;
    fire(container, 'quit-room', {});
    await el.updateComplete;
    expect(el._callOpen).toBe(false);
    expect(el._pageView).toBe(PageView.Home);

    await el._enterRoom('uhC0kroom');
    await el.updateComplete;
    expect(el._callView).toBe('full');
  });

  it('leaveCurrentRoom while minimized runs the container\'s leave', async () => {
    const { el, container } = await inCall();
    fire(container, 'minimize-call');
    await el.updateComplete;
    container.leave = vi.fn(async () => {});
    await el.leaveCurrentRoom();
    expect(container.leave).toHaveBeenCalledTimes(1);
  });

  it('a room picked in the lobby while minimized does not reach the open call', async () => {
    const callWal = { hrl: [new Uint8Array(39).fill(3), new Uint8Array(39)] };
    const { el, container } = await inCall({}, { roleName: 'presence', wal: callWal });
    expect(container.roleName).toBe('presence');
    expect(container.wal).toBe(callWal);
    fire(container, 'minimize-call');
    await el.updateComplete;

    // A room card's handler sets these before it calls _enterRoom.
    el._selectedRoleName = 'other-room';
    el._selectedWal = { hrl: [new Uint8Array(39).fill(4), new Uint8Array(39)] };
    await el.updateComplete;

    const after = el.shadowRoot.querySelector('room-container');
    expect(after).toBe(container);
    expect(after.roleName).toBe('presence');
    expect(after.wal).toBe(callWal);
  });

  it('the minimized frame takes its stored position', async () => {
    window.localStorage.setItem('presence:minimizedCallPos', JSON.stringify({ x: 40, y: 50 }));
    const { el, container } = await inCall();
    fire(container, 'minimize-call');
    await el.updateComplete;
    const layer = container.parentElement as HTMLElement;
    expect(layer.style.left).toBe('40px');
    expect(layer.style.top).toBe('50px');
    // The full layer carries no position.
    fire(container, 'expand-call');
    await el.updateComplete;
    expect(layer.style.left).toBe('');
  });
});

describe('where the call cannot minimize', () => {
  it('a Moss host: canMinimize is false', async () => {
    const { container } = await inCall({ kind: 'moss' });
    expect(container.canMinimize).toBe(false);
  });

  it('a room in its own window (externalWindow): canMinimize is false', async () => {
    const { el, container } = await inCall();
    el.externalWindow = true;
    await el.updateComplete;
    expect(container.canMinimize).toBe(false);
  });
});
