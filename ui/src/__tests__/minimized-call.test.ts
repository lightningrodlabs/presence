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
import '../room/room-view';
import { transcriptionController } from '../room/modules/transcription';
import { ManualClock } from '../clock.testing';

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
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
    // `on`: the enter pane's room-online-agents subscribes to signals.
    appClient: { appInfo: () => new Promise(() => {}), on: () => () => {} },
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

    fire(container, 'minimize-call', { shape: 'circle' });
    await el.updateComplete;
    await container.updateComplete;
    expect(el._pageView).toBe(PageView.Home);
    expect(el._callOpen).toBe(true);
    expect(el._callView).toBe('minimized');
    expect(el.shadowRoot.querySelector('.home-scroll')).not.toBeNull();
    const minimized = el.shadowRoot.querySelector('room-container');
    expect(minimized).toBe(container);
    expect(minimized.hasAttribute('compact')).toBe(true);
    expect(minimized.parentElement.classList.contains('call-layer')).toBe(true);
    expect(minimized.parentElement.classList.contains('minimized')).toBe(true);
    // room-view sent a circle: the frame is a circle.
    expect(minimized.parentElement.classList.contains('circle')).toBe(true);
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

  it('rectangle view: the minimized frame is not a circle (control)', async () => {
    const { el, container } = await inCall();
    fire(container, 'minimize-call', { shape: 'rectangle' });
    await el.updateComplete;
    expect(container.parentElement.classList.contains('minimized')).toBe(true);
    expect(container.parentElement.classList.contains('circle')).toBe(false);
  });

  it('the frame shape is the one room-view sends, not a second read of its storage key (review M4)', async () => {
    window.localStorage.setItem('presence:circleView', 'false');
    const { el, container } = await inCall();
    fire(container, 'minimize-call', { shape: 'circle' });
    await el.updateComplete;
    expect(container.parentElement.classList.contains('circle')).toBe(true);
  });

  describe('the frame is kept on screen at the size of the shape it shows (review M5)', () => {
    const MARGIN = 8; // PANEL_EDGE_MARGIN (floating-panel.ts)
    async function minimizedAt(shape: 'circle' | 'rectangle', x: number) {
      window.localStorage.setItem('presence:minimizedCallPos', JSON.stringify({ x, y: 100 }));
      const { el, container } = await inCall();
      fire(container, 'minimize-call', { shape });
      await el.updateComplete;
      return parseFloat(container.parentElement.style.left);
    }

    it('a circle at the right edge stays there after a reload', async () => {
      const x = window.innerWidth - 180 - MARGIN;
      expect(await minimizedAt('circle', x)).toBe(x);
    });

    it('a rectangle at the same place is moved in by its own width (control)', async () => {
      const x = window.innerWidth - 180 - MARGIN;
      expect(await minimizedAt('rectangle', x)).toBe(window.innerWidth - 320 - MARGIN);
    });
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

/**
 * Leave-to-join (spec 2026-12-19 section 6). While a call is open (here,
 * minimized over the lobby), entering another room or leaving the space asks
 * first. The guard runs before `_enterRoom` writes any state and before the
 * room ownership is asked: an 'already-open' answer would show a notice whose
 * Back releases the LIVE call's lock, and an 'acquired' answer would replace
 * the open call's lock release (room-ownership.ts). So a cancel must leave
 * the ownership untouched, and a confirm must release the call's lock (by its
 * Leave) before the next acquire.
 */
describe('leave-to-join confirmation', () => {
  const OTHER = 'uhC0kother';

  /** A call open and minimized, with a stand-in ownership whose calls are
   *  recorded. Its `leave()` does what RoomContainer.leave does through
   *  room-view's quitRoom: it fires `quit-room`. */
  async function minimizedWithOwnership(
    outcome: 'acquired' | 'already-open' = 'acquired',
    host: Record<string, unknown> = {},
  ) {
    const callWal = { hrl: [new Uint8Array(39).fill(3), new Uint8Array(39)] };
    const r = await inCall(host, { roleName: 'presence', wal: callWal });
    const { el, container } = r;
    el._currentRoomName = 'Main Room';
    fire(container, 'minimize-call');
    await el.updateComplete;
    const ownership = {
      acquire: vi.fn(async (_dna: string, _opts?: unknown) => outcome),
      release: vi.fn(),
    };
    el._roomOwnership = ownership;
    container.leave = vi.fn(async () => {
      fire(container, 'quit-room', { leaveSettled: Promise.resolve() });
    });
    el._roomNameForRole = async (role: string) => (role === 'other-room' ? 'Garden' : 'Main Room');
    return { ...r, ownership, callWal };
  }

  /** What a room card's handler does: set the lobby selection, then enter. */
  function pickRoom(el: any): Promise<void> {
    el._selectedRoleName = 'other-room';
    el._selectedWal = { hrl: [new Uint8Array(39).fill(4), new Uint8Array(39)] };
    return el._enterRoom(OTHER);
  }

  async function dialog(el: any): Promise<HTMLElement> {
    await vi.waitFor(() => {
      expect(el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).not.toBeNull();
    });
    await el.updateComplete;
    return el.shadowRoot.querySelector('sl-dialog.leave-call-confirm');
  }

  it('entering another room asks, with the room text', async () => {
    const { el } = await minimizedWithOwnership();
    void pickRoom(el);
    const d = await dialog(el);
    expect(d.textContent).toContain('Leave Main Room to join Garden?');
    expect(d.querySelector('.confirm-leave')).not.toBeNull();
    expect(d.querySelector('.cancel-leave')).not.toBeNull();
  });

  it('cancel: the call stays open, its lock is held, nothing of the call layer changes', async () => {
    const { el, container, ownership, disconnect, callWal } = await minimizedWithOwnership('already-open');
    const entering = pickRoom(el);
    const d = await dialog(el);
    (d.querySelector('.cancel-leave') as HTMLElement).click();
    await entering;
    await el.updateComplete;

    expect(el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).toBeNull();
    expect(ownership.acquire).not.toHaveBeenCalled();
    expect(ownership.release).not.toHaveBeenCalled();
    expect(container.leave).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(el._callOpen).toBe(true);
    expect(el._callView).toBe('minimized');
    expect(el._pageView).toBe(PageView.Home);
    expect(el._roomAlreadyOpen).toBe(false);
    expect(el._currentRoomDnaB64).toBe('uhC0kroom');
    const after = el.shadowRoot.querySelector('room-container');
    expect(after).toBe(container);
    expect(after.roleName).toBe('presence');
    expect(after.wal).toBe(callWal);
    // The lobby selection goes back to the open call's room.
    expect(el._selectedRoleName).toBe('presence');
    expect(el._selectedWal).toBe(callWal);
  });

  it('confirm: Leave runs and releases the call\'s lock, then the new room is acquired and opened', async () => {
    const { el, container, ownership } = await minimizedWithOwnership('acquired');
    const entering = pickRoom(el);
    const d = await dialog(el);
    (d.querySelector('.confirm-leave') as HTMLElement).click();
    await entering;
    await el.updateComplete;

    expect(container.leave).toHaveBeenCalledTimes(1);
    expect(ownership.release).toHaveBeenCalledTimes(1);
    expect(ownership.acquire).toHaveBeenCalledTimes(1);
    expect(ownership.acquire.mock.calls[0][0]).toBe(OTHER);
    expect(ownership.release.mock.invocationCallOrder[0]).toBeLessThan(
      ownership.acquire.mock.invocationCallOrder[0],
    );
    expect(el._callOpen).toBe(true);
    expect(el._callView).toBe('full');
    expect(el._pageView).toBe(PageView.Room);
    expect(el._callRoleName).toBe('other-room');
    expect(el._currentRoomDnaB64).toBe(OTHER);
  });

  it('confirm into a room open elsewhere: the notice shows and its Back releases no live call', async () => {
    const { el, ownership } = await minimizedWithOwnership('already-open');
    const entering = pickRoom(el);
    const d = await dialog(el);
    (d.querySelector('.confirm-leave') as HTMLElement).click();
    await entering;
    await el.updateComplete;

    expect(el._callOpen).toBe(false);
    expect(el._roomAlreadyOpen).toBe(true);
    expect(ownership.release).toHaveBeenCalledTimes(1); // the call's Leave
    expect(ownership.release.mock.invocationCallOrder[0]).toBeLessThan(
      ownership.acquire.mock.invocationCallOrder[0],
    );
  });

  it('a Leave that does not end the call enters nothing', async () => {
    const { el, container, ownership } = await minimizedWithOwnership();
    container.leave = vi.fn(async () => {});
    const entering = pickRoom(el);
    const d = await dialog(el);
    (d.querySelector('.confirm-leave') as HTMLElement).click();
    await entering;
    expect(ownership.acquire).not.toHaveBeenCalled();
    expect(el._callRoleName).toBe('presence');
    expect(el._currentRoomDnaB64).toBe('uhC0kroom');
  });

  it('entering the room already open expands the call, with no dialog and no acquire', async () => {
    const { el, ownership } = await minimizedWithOwnership();
    el._selectedRoleName = 'presence';
    await el._enterRoom('uhC0kroom');
    await el.updateComplete;
    expect(el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).toBeNull();
    expect(ownership.acquire).not.toHaveBeenCalled();
    expect(el._callView).toBe('full');
    expect(el._pageView).toBe(PageView.Room);
  });

  it('the lobby back control asks with the space text; confirm leaves the call before leaving the space', async () => {
    const leaveSpace = vi.fn(async () => {});
    const { el, container } = await minimizedWithOwnership('acquired', { leaveSpace });
    const leaving = el._leaveSpace();
    const d = await dialog(el);
    expect(d.textContent).toContain('Leave Main Room to open your spaces?');
    expect(leaveSpace).not.toHaveBeenCalled();
    (d.querySelector('.confirm-leave') as HTMLElement).click();
    await leaving;
    expect(container.leave).toHaveBeenCalledTimes(1);
    expect(leaveSpace).toHaveBeenCalledTimes(1);
    expect((container.leave as any).mock.invocationCallOrder[0]).toBeLessThan(
      leaveSpace.mock.invocationCallOrder[0],
    );
  });

  it('the lobby back control: cancel stays in the space with the call open', async () => {
    const leaveSpace = vi.fn(async () => {});
    const { el, container } = await minimizedWithOwnership('acquired', { leaveSpace });
    const leaving = el._leaveSpace();
    const d = await dialog(el);
    (d.querySelector('.cancel-leave') as HTMLElement).click();
    await leaving;
    expect(leaveSpace).not.toHaveBeenCalled();
    expect(container.leave).not.toHaveBeenCalled();
    expect(el._callOpen).toBe(true);
  });

  it('the lobby back control: a Leave that does not end the call leaves no space', async () => {
    const leaveSpace = vi.fn(async () => {});
    const { el, container } = await minimizedWithOwnership('acquired', { leaveSpace });
    container.leave = vi.fn(async () => {});
    const leaving = el._leaveSpace();
    const d = await dialog(el);
    (d.querySelector('.confirm-leave') as HTMLElement).click();
    await leaving;
    expect(container.leave).toHaveBeenCalledTimes(1);
    expect(leaveSpace).not.toHaveBeenCalled();
    expect(el._callOpen).toBe(true);
  });

  it('with no call open there is no dialog: a room is entered and the space is left at once', async () => {
    const leaveSpace = vi.fn(async () => {});
    const el = document.createElement('presence-app') as any;
    el.host = {
      kind: 'standalone',
      view: { type: 'main' },
      appClient: { appInfo: () => new Promise(() => {}) },
      profiles: {},
      leaveSpace,
    };
    el.firstUpdated = () => {};
    el._pageView = PageView.Home;
    document.body.appendChild(el);
    await el.updateComplete;
    const ownership = { acquire: vi.fn(async () => 'acquired'), release: vi.fn() };
    el._roomOwnership = ownership;
    el._roomNameForRole = async () => 'Garden';

    await el._leaveSpace();
    expect(leaveSpace).toHaveBeenCalledTimes(1);

    el._selectedRoleName = 'other-room';
    await el._enterRoom(OTHER);
    await el.updateComplete;
    expect(ownership.acquire).toHaveBeenCalledTimes(1);
    expect(el._callOpen).toBe(true);
    expect(el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).toBeNull();
  });

  it('where the call cannot minimize (Moss), the guard does nothing', async () => {
    const r = await inCall({ kind: 'moss' });
    const ownership = { acquire: vi.fn(async () => 'acquired'), release: vi.fn() };
    r.el._roomOwnership = ownership;
    r.el._roomNameForRole = async () => 'Garden';
    r.el._selectedRoleName = 'other-room';
    await r.el._enterRoom(OTHER);
    await r.el.updateComplete;
    expect(r.el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).toBeNull();
    expect(ownership.acquire).toHaveBeenCalledTimes(1);
  });
});

/**
 * Final review I1: a Leave already running in the frame (its transcript
 * finalization still waiting) must hold the confirm of the lobby back
 * control and of a room card. Real: `RoomView.quitRoom` and
 * `RoomContainer.leave`. Stand-ins: the room view's store, its
 * transcription finalization (a promise the test releases), and the
 * `quit-room` bubbling from the view to the container (the view is not
 * rendered inside the loading container, so the test forwards the event).
 */
describe('a Leave already running in the frame', () => {
  const OTHER = 'uhC0kother';

  async function minimizedWithFrameLeave(host: Record<string, unknown> = {}) {
    const r = await inCall(host, { roleName: 'presence' });
    const { el, container } = r;
    el._currentRoomName = 'Main Room';
    fire(container, 'minimize-call');
    await el.updateComplete;
    const ownership = {
      acquire: vi.fn(async (_dna: string, _opts?: unknown) => 'acquired'),
      release: vi.fn(),
    };
    el._roomOwnership = ownership;
    el._roomNameForRole = async (role: string) => (role === 'other-room' ? 'Garden' : 'Main Room');

    const view = document.createElement('room-view') as any;
    const disconnect = vi.fn();
    view.streamsStore = {
      clock: new ManualClock(1_000),
      disconnect,
      logger: { endSession: vi.fn() },
    };
    view._myModuleStates = {
      value: {
        transcription: {
          moduleId: 'transcription',
          active: true,
          payload: JSON.stringify({ enabled: true, requested: true }),
          updatedAt: 1,
        },
      },
    };
    view._transcriptLog = { value: new Map() };
    view._speakerLabels.refresh = vi.fn(async () => {});
    let finish!: () => void;
    vi.spyOn(transcriptionController, 'stopAndAnnounce').mockImplementation(
      () => new Promise<void>(res => (finish = res)),
    );
    view.addEventListener('quit-room', (e: CustomEvent) => fire(container, 'quit-room', e.detail));
    Object.defineProperty(container, 'renderRoot', {
      configurable: true,
      value: { querySelector: (sel: string) => (sel === 'room-view' ? view : null) },
    });

    // The Leave click in the frame: its finalization waits.
    void view.quitRoom();
    await flush();
    expect(el._callOpen).toBe(true);
    return { ...r, ownership, view, disconnect, finishLeave: () => finish() };
  }

  async function confirmDialog(el: any): Promise<void> {
    await vi.waitFor(() => {
      expect(el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).not.toBeNull();
    });
    await el.updateComplete;
    (el.shadowRoot.querySelector('sl-dialog.leave-call-confirm .confirm-leave') as HTMLElement).click();
  }

  it('the lobby back control: confirm leaves the space only after the running Leave ended', async () => {
    const leaveSpace = vi.fn(async () => {});
    const { el, disconnect, finishLeave } = await minimizedWithFrameLeave({ leaveSpace });
    const leaving = el._leaveSpace();
    await confirmDialog(el);
    await flush();
    expect(leaveSpace).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();

    finishLeave();
    await leaving;
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(el._callOpen).toBe(false);
    expect(leaveSpace).toHaveBeenCalledTimes(1);
    expect(disconnect.mock.invocationCallOrder[0]).toBeLessThan(leaveSpace.mock.invocationCallOrder[0]);
  });

  it('a room card: confirm joins the clicked room once the running Leave ended', async () => {
    const { el, ownership, finishLeave } = await minimizedWithFrameLeave();
    el._selectedRoleName = 'other-room';
    el._selectedWal = { hrl: [new Uint8Array(39).fill(4), new Uint8Array(39)] };
    const entering = el._enterRoom(OTHER);
    await confirmDialog(el);
    await flush();
    expect(ownership.acquire).not.toHaveBeenCalled();

    finishLeave();
    await entering;
    await el.updateComplete;
    expect(ownership.release).toHaveBeenCalledTimes(1);
    expect(ownership.acquire).toHaveBeenCalledTimes(1);
    expect(ownership.acquire.mock.calls[0][0]).toBe(OTHER);
    expect(el._callOpen).toBe(true);
    expect(el._callRoleName).toBe('other-room');
    expect(el._pageView).toBe(PageView.Room);
  });
});

/**
 * Fix round 1 (Task 7 review, Important 1): the guard reads the lobby
 * selection at its entry, not after its awaits.
 */
describe('leave-to-join: the selection is read when the click happens', () => {
  async function minimized() {
    const callWal = { hrl: [new Uint8Array(39).fill(3), new Uint8Array(39)] };
    const r = await inCall({}, { roleName: 'presence', wal: callWal });
    const { el, container } = r;
    el._currentRoomName = 'Main Room';
    fire(container, 'minimize-call');
    await el.updateComplete;
    const ownership = {
      acquire: vi.fn(async (_dna: string, _opts?: unknown) => 'acquired' as const),
      release: vi.fn(),
    };
    el._roomOwnership = ownership;
    container.leave = vi.fn(async () => {
      fire(container, 'quit-room', { leaveSettled: Promise.resolve() });
    });
    return { ...r, ownership, callWal };
  }

  const openDialog = async (el: any) => {
    await vi.waitFor(() => {
      expect(el.shadowRoot.querySelector('sl-dialog.leave-call-confirm')).not.toBeNull();
    });
    await el.updateComplete;
    return el.shadowRoot.querySelector('sl-dialog.leave-call-confirm') as HTMLElement;
  };

  it('two quick card clicks: the second room is joined with its own role', async () => {
    const { el, ownership } = await minimized();
    // Room names resolve in the order the test chooses.
    const names: Array<(n: string) => void> = [];
    el._roomNameForRole = () => new Promise<string>(res => names.push(res));

    // As the real card handlers do: only _selectedRoleName is written.
    el._selectedRoleName = 'room-a';
    const a = el._enterRoom('uhC0kroomA');
    el._selectedRoleName = 'room-b';
    const b = el._enterRoom('uhC0kroomB');
    names[0]('Room A');
    await vi.waitFor(() => expect(names.length).toBe(2));
    names[1]('Room B');

    const d = await openDialog(el);
    expect(d.textContent).toContain('Room B');
    (d.querySelector('.confirm-leave') as HTMLElement).click();
    await Promise.all([a, b]);
    await el.updateComplete;

    expect(ownership.acquire).toHaveBeenCalledTimes(1);
    expect(ownership.acquire.mock.calls[0][0]).toBe('uhC0kroomB');
    expect(el._callRoleName).toBe('room-b');
    expect(el.shadowRoot.querySelectorAll('sl-dialog.leave-call-confirm').length).toBe(0);
  });

  it('a takeover while the question is open, then cancel: the enter pane keeps the call\'s room', async () => {
    const { el, callWal } = await minimized();
    el._roomNameForRole = async () => 'Garden';
    el._selectedRoleName = 'other-room';
    const entering = el._enterRoom('uhC0kother');
    const d = await openDialog(el);

    // What onKicked does (another window took the room over).
    el._roomAlreadyOpen = false;
    el._closeCall();
    el._pageView = PageView.EnterRoom;

    (d.querySelector('.cancel-leave') as HTMLElement).click();
    await entering;
    expect(el._selectedRoleName).toBe('presence');
    expect(el._selectedWal).toBe(callWal);

    // The enter pane's Enter: the call opens with the room's own role.
    await el._enterRoom(el._currentRoomDnaB64);
    expect(el._callRoleName).toBe('presence');
    expect(el._callWal).toBe(callWal);
  });
});
