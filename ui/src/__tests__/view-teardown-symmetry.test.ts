// @vitest-environment jsdom
/**
 * Teardown-symmetry pins for the four leaks fixed by the 2026-08 retro
 * (MAINTAINABILITY_ASSESSMENT.md §7.4 item 1, §7.5 item 5's first step):
 *
 *   1. room-view's document-level keydown listener is removed on disconnect.
 *   2. room-view's asset-store unsubscriber is invoked on disconnect.
 *   3. RoomView.disconnectedCallback and PresenceApp.disconnectedCallback
 *      reach super.disconnectedCallback() — without it Lit never runs
 *      hostDisconnected on the reactive controllers, so every
 *      StoreSubscriber outlives its element. The controller spy below is
 *      the direct pin: it fails if the super call is dropped again.
 *   4. StreamsStore.static connect holds exactly ONE allAgents
 *      subscription and disconnect() releases it (it used to hold two,
 *      releasing neither, which kept the room store's lazy polling alive
 *      past the room).
 *
 * Scope, stated honestly: these tests drive the lifecycle methods directly
 * on constructed (never-mounted) elements — they pin the teardown halves
 * and the add/remove listener symmetry by reference, not a full
 * mount/render cycle. A full jsdom mount of room-view needs a fake-deps
 * mount harness (22 store subscriptions, weave context, shoelace render
 * paths) that does not exist yet; if one lands, fold these pins into it.
 * The static-connect test IS end-to-end over the real connect()/
 * disconnect() glue, on real jsdom storage and the real transports.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

// logs-graph pulls plotly.js, which does not survive jsdom import; the
// element is render-only courtesy UI (Phase 5 demotion) and irrelevant to
// teardown. Everything else loads for real.
vi.mock('../room/logs-graph', () => ({}));

import '../room/room-view';
import '../presence-app';
import '../room/elements/audio-level-meter';
import '../room/elements/peer-stats-panel';
import '../room/elements/own-stats-panel';
import { StreamsStore } from '../streams-store';
import { transcriptionController } from '../room/modules/transcription';
import { PresenceLogger } from '../logging';
import { RoomHearth } from '../hearth/room-hearth';
import { makeFakeHearthHost } from '../hearth/hearth-host.testing';

function makeRoomView(): any {
  const el = document.createElement('room-view') as any;
  // The only store member disconnectedCallback touches.
  el.streamsStore = { disconnect: vi.fn() };
  return el;
}

describe('RoomView.disconnectedCallback (leaks 1–3)', () => {
  it('removes the document-level keydown handler it registered', () => {
    const el = makeRoomView();
    // What firstUpdated does — same property reference.
    document.addEventListener('keydown', el.keyDownListener);
    el.closeClosables = vi.fn();

    // Negative control: while registered, Escape reaches the handler —
    // proving the dispatch probe can detect a leaked listener.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(el.closeClosables).toHaveBeenCalledTimes(1);

    el.disconnectedCallback();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(el.closeClosables).toHaveBeenCalledTimes(1); // unchanged: removed
  });

  it('invokes the retained asset-store unsubscriber', () => {
    const el = makeRoomView();
    el._unsubscribe = vi.fn();
    el.disconnectedCallback();
    expect(el._unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('reaches super.disconnectedCallback so controllers get hostDisconnected', () => {
    const el = makeRoomView();
    const hostDisconnected = vi.fn();
    el.addController({ hostDisconnected });
    el.disconnectedCallback();
    expect(hostDisconnected).toHaveBeenCalledTimes(1);
  });

  it('still tells the store to disconnect', () => {
    const el = makeRoomView();
    el.disconnectedCallback();
    expect(el.streamsStore.disconnect).toHaveBeenCalledWith(
      'room-view-disconnectedCallback'
    );
  });
});

describe('RoomView intent-diff subscription (Task 6)', () => {
  it('the intentDiffs StoreSubscriber is released on disconnect', () => {
    // Task 6 adds `_intentDiffs`/`_localIntent` StoreSubscribers for the
    // diff surfaces; like every other StoreSubscriber they must ride the
    // super.disconnectedCallback() teardown. This drives a REAL subscribe
    // (hostUpdate) over a counting store and asserts the disconnect
    // releases it — not a no-op, so an orphaned subscription fails here.
    const el = makeRoomView();
    let active = 0;
    let subscribeCalls = 0;
    (el.streamsStore as any).intentDiffs = {
      subscribe(cb: (v: unknown) => void) {
        subscribeCalls += 1;
        active += 1;
        cb([]);
        return () => {
          active -= 1;
        };
      },
    };

    // hostUpdate is what Lit calls to (re)subscribe; drive it directly.
    el._intentDiffs.hostUpdate();
    expect(subscribeCalls).toBe(1);
    expect(active).toBe(1);

    el.disconnectedCallback();
    expect(active).toBe(0);
  });
});

describe('RoomView live-visit subscription (room transcripts)', () => {
  it('the liveVisit StoreSubscriber is released on disconnect', () => {
    // `_liveVisit` subscribes to the controller singleton's `liveVisit`,
    // which outlives every room-view; like every other StoreSubscriber it
    // must ride the super.disconnectedCallback() teardown. This drives a
    // REAL subscribe (hostUpdate) through a counting wrapper and asserts
    // the disconnect releases it — not a no-op, so an orphaned
    // subscription fails here.
    const el = makeRoomView();
    let active = 0;
    let subscribeCalls = 0;
    const live = transcriptionController.liveVisit as any;
    const realSubscribe = live.subscribe.bind(live);
    const spy = vi.spyOn(live, 'subscribe').mockImplementation((cb: any) => {
      subscribeCalls += 1;
      active += 1;
      const unsub = realSubscribe(cb);
      return () => {
        active -= 1;
        unsub();
      };
    });

    try {
      // hostUpdate is what Lit calls to (re)subscribe; drive it directly.
      el._liveVisit.hostUpdate();
      expect(subscribeCalls).toBe(1);
      expect(active).toBe(1);

      el.disconnectedCallback();
      expect(active).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('RoomView transcription lastError subscription (Task 4 review I2)', () => {
  it('firstUpdated takes exactly one lastError subscription and disconnect releases it', () => {
    // The controller is a module singleton: a subscription the element
    // does not release keeps notifying the detached element for the life
    // of the page. Drives the REAL firstUpdated up to its first await
    // (getRoomInfo never resolves here) through a counting wrapper.
    const el = makeRoomView();
    el.streamsStore.onEvent = vi.fn();
    el.roomStore = { client: { getRoomInfo: () => new Promise(() => {}) } };
    el._updateGrid = vi.fn();
    el._probeAsrAvailability = vi.fn();
    el.notifyError = vi.fn();
    let active = 0;
    let subscribeCalls = 0;
    const lastError = transcriptionController.lastError as any;
    const realSubscribe = lastError.subscribe.bind(lastError);
    const spy = vi.spyOn(lastError, 'subscribe').mockImplementation((cb: any) => {
      subscribeCalls += 1;
      active += 1;
      const unsub = realSubscribe(cb);
      return () => {
        active -= 1;
        unsub();
      };
    });

    try {
      void el.firstUpdated();
      expect(subscribeCalls).toBe(1);
      expect(active).toBe(1);

      el.disconnectedCallback();
      expect(active).toBe(0);

      // The detached element no longer reacts to controller errors.
      transcriptionController.lastError.set('after-leave');
      expect(el.notifyError).not.toHaveBeenCalled();
    } finally {
      transcriptionController.lastError.set(null);
      spy.mockRestore();
    }
  });
});

describe('RoomView system-audio subscription (spec Section 4)', () => {
  it('the systemAudio StoreSubscriber is released on disconnect', () => {
    const el = makeRoomView();
    let active = 0;
    (el.streamsStore as any).systemAudio = {
      subscribe(cb: (v: unknown) => void) {
        active += 1;
        cb(null);
        return () => { active -= 1; };
      },
    };
    el._systemAudio.hostUpdate();
    expect(active).toBe(1);
    el.disconnectedCallback();
    expect(active).toBe(0);
  });
});

describe('RoomView Hearth unread subscription (room Hearth)', () => {
  it('a room-view with a hearth subscribes to unread once and releases it on disconnect', () => {
    const el = makeRoomView();
    const hearth = new RoomHearth(makeFakeHearthHost());
    let active = 0;
    let taken = 0;
    const unread = hearth.unread;
    (hearth as any).unread = {
      subscribe(cb: (v: unknown) => void) {
        taken += 1;
        active += 1;
        const unsubscribe = unread.subscribe(cb);
        return () => {
          active -= 1;
          unsubscribe();
        };
      },
    };
    el.hearth = hearth;
    // What connectedCallback and willUpdate do.
    el._syncHearthUnread();
    el._syncHearthUnread();
    expect(taken).toBe(1);
    expect(active).toBe(1);

    el.disconnectedCallback();
    expect(active).toBe(0);
    hearth.stop();
  });

  it('negative control: with no hearth nothing is taken', () => {
    const el = makeRoomView();
    el._syncHearthUnread();
    expect(el._hearthUnreadUnsub).toBeUndefined();
    el.disconnectedCallback();
  });
});

describe('PresenceApp.disconnectedCallback (leak 3, second copy)', () => {
  it('reaches super.disconnectedCallback so controllers get hostDisconnected', () => {
    const el = document.createElement('presence-app') as any;
    const hostDisconnected = vi.fn();
    el.addController({ hostDisconnected });
    el.disconnectedCallback();
    expect(hostDisconnected).toHaveBeenCalledTimes(1);
  });
});

describe('PresenceApp removed during a call (a rebind the page did not start)', () => {
  it('tears the call down locally: store disconnected, logger ended and destroyed, no timer armed', async () => {
    // presence-root keys <presence-app> on the app id, so a rebind removes
    // the element mid-call. The removal reaches room-container's
    // disconnectedCallback through the shadow tree; this drives the REAL
    // element tree with a started store on the fake clock. The fake bus
    // accepts the LeaveUi the disconnect sends, which the real conductor
    // refuses once the window is rebound: delivery is NOT claimed here.
    // A page-started switch leaves first (space-switch-leave.test.ts).
    const { makeFakeDeps, FakeLogger } = await import('../store-deps.testing');
    const { ManualClock } = await import('../clock.testing');
    const { PageView } = await import('../presence-app');
    const { encodeHashToBase64 } = await import('@holochain/client');
    const clock = new ManualClock(1_000_000);
    const fakes = makeFakeDeps({ clock });
    const store = new StreamsStore(fakes.deps, new FakeLogger().asPresenceLogger());
    store.start();
    const peer = encodeHashToBase64(new Uint8Array(39).fill(2));
    store._knownAgents.set({
      [peer]: { pubkey: peer, type: 'known', lastSeen: clock.now(), appVersion: undefined },
    } as any);
    expect(clock.pendingTimerCount).toBeGreaterThan(0);

    const el = document.createElement('presence-app') as any;
    el.host = {
      kind: 'standalone',
      view: { type: 'main' },
      // room-container's own connect awaits appInfo; it never resolves
      // here, and the started store above is handed in instead.
      appClient: { appInfo: () => new Promise(() => {}) },
      profiles: {},
    };
    el.firstUpdated = () => {}; // the lobby load is not under test
    el._pageView = PageView.Room;
    el._selectedRoleName = 'presence';
    document.body.appendChild(el);
    await el.updateComplete;
    const container = el.shadowRoot.querySelector('room-container') as any;
    expect(container).not.toBeNull();
    container.streamsStore = store;
    const logger = { endSession: vi.fn(), destroy: vi.fn() };
    container._presenceLogger = logger;

    el.remove();

    // disconnect() ran (it is what sends LeaveUi).
    expect(fakes.bus.sentOfType('LeaveUi')).toHaveLength(1);
    expect(clock.pendingTimerCount).toBe(0);
    expect(logger.endSession).toHaveBeenCalledTimes(1);
    expect(logger.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('PresenceApp removed while its lobby loads', () => {
  // After a rebind the old client's calls by role name would resolve
  // against the next space's app, and anything armed after
  // disconnectedCallback is never released. firstUpdated stops at the
  // first await that resolves after removal.
  async function mountLoading(appClient: Record<string, unknown>) {
    const { ManualClock } = await import('../clock.testing');
    const { PassivePresenceTracker } = await import('../passive-presence');
    const clock = new ManualClock(1_000_000);
    const el = document.createElement('presence-app') as any;
    el._mainRoomPresence = new PassivePresenceTracker(() => {}, clock);
    el.host = { kind: 'standalone', view: { type: 'main' }, appClient, profiles: {} };
    document.body.appendChild(el);
    await el.updateComplete;
    return { el, clock };
  }

  const appInfo = async () => {
    const { CellType } = await import('@holochain/client');
    return {
      installed_app_id: 'presence-a',
      cell_info: {
        presence: [
          {
            type: CellType.Provisioned,
            value: { cell_id: [new Uint8Array(39).fill(9), new Uint8Array(39).fill(1)] },
          },
        ],
      },
    };
  };

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>(r => (resolve = r));
    return { promise, resolve };
  }

  it('removed while appInfo is pending: no zome call, no tracker, no signal subscription', async () => {
    const info = deferred<unknown>();
    const client = {
      appInfo: vi.fn(() => info.promise),
      callZome: vi.fn(async () => []),
      on: vi.fn(() => () => {}),
    };
    const { el, clock } = await mountLoading(client);
    expect(client.appInfo).toHaveBeenCalled();
    el.remove();
    info.resolve(await appInfo());
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(client.callZome).not.toHaveBeenCalled();
    expect(client.on).not.toHaveBeenCalled();
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('removed while the room list is pending: no tracker, no signal subscription', async () => {
    const rooms = deferred<unknown>();
    const client = {
      appInfo: vi.fn(appInfo),
      callZome: vi.fn(() => rooms.promise),
      on: vi.fn(() => () => {}),
    };
    const { el, clock } = await mountLoading(client);
    await vi.waitFor(() => expect(client.callZome).toHaveBeenCalled());
    el.remove();
    rooms.resolve([]);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(client.on).not.toHaveBeenCalled();
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('negative control: left in the page, the same load arms the tracker and subscribes', async () => {
    const client = {
      appInfo: vi.fn(appInfo),
      callZome: vi.fn(async () => []),
      on: vi.fn(() => () => {}),
    };
    const { el, clock } = await mountLoading(client);
    await vi.waitFor(() => expect(client.on).toHaveBeenCalled());
    expect(clock.pendingTimerCount).toBeGreaterThan(0);
    el.remove();
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe('RoomView split-drag listeners (Round 3 item 4b(2))', () => {
  it('a teardown mid-drag releases the document-level drag listeners', () => {
    const el = makeRoomView();
    el._onResizeStart(new MouseEvent('mousedown'));
    expect(el._isResizing).toBe(true);
    expect(el._releaseResizeListeners).toBeDefined();

    el.disconnectedCallback();
    expect(el._releaseResizeListeners).toBeUndefined();
    // Dispatch probe: with the listeners gone, mouseup no longer reaches
    // onEnd, so _isResizing stays true — proving removal, not a no-op.
    document.dispatchEvent(new MouseEvent('mouseup'));
    expect(el._isResizing).toBe(true);
  });

  it('negative control: the happy-path mouseup still ends the drag and releases once', () => {
    const el = makeRoomView();
    el._onResizeStart(new MouseEvent('mousedown'));
    document.dispatchEvent(new MouseEvent('mouseup'));
    expect(el._isResizing).toBe(false);
    expect(el._releaseResizeListeners).toBeUndefined();
  });

  it('re-entry (a second start mid-drag) releases the first set — add/remove counts balance (review F3)', () => {
    const el = makeRoomView();
    const added = vi.spyOn(document, 'addEventListener');
    const removed = vi.spyOn(document, 'removeEventListener');
    const dragTypes = new Set(['mousemove', 'mouseup', 'touchmove', 'touchend']);
    const countDrag = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.filter(c => dragTypes.has(c[0] as string)).length;

    try {
      // Two starts (second finger's touchstart mid-drag), then teardown.
      el._onResizeStart(new MouseEvent('mousedown'));
      el._onResizeStart(new MouseEvent('mousedown'));
      el.disconnectedCallback();
      // 8 adds (2 starts × 4 listeners) must be matched by 8 removes
      // (4 on re-entry + 4 on disconnect). Pre-fix the re-entry
      // overwrote the release closure and only 4 were ever removed —
      // the first drag's listeners were orphaned permanently.
      expect(countDrag(added)).toBe(8);
      expect(countDrag(removed)).toBe(countDrag(added));
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });
});

describe('PresenceApp room lock (Round 3 item 4b(3))', () => {
  it('disconnectedCallback releases the Web Lock and closes the room BroadcastChannel', async () => {
    // The protocol moved into RoomOwnership (view-layer round); the pin
    // now drives a REAL acquire over fake seams and asserts the element
    // teardown reaches release() — lock let go, channel closed.
    const { RoomOwnership } = await import('../room-ownership');
    let lockReleased = false;
    const channel = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage: vi.fn(),
      close: vi.fn(),
    };
    const ownership = new RoomOwnership({
      getLocks: () => ({
        async request(_name: string, _opts: object, cb: (lock: object | null) => unknown) {
          const held = cb({});
          void Promise.resolve(held).then(() => {
            lockReleased = true;
          });
        },
      }),
      openChannel: () => channel,
      clock: { now: () => 0, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {} },
    });
    expect(await ownership.acquire('dna1', { onKicked: () => {} })).toBe(
      'acquired'
    );
    expect(ownership.holding).toBe(true);

    const el = document.createElement('presence-app') as any;
    el._roomOwnership = ownership;
    el.disconnectedCallback();
    await Promise.resolve();
    expect(ownership.holding).toBe(false);
    expect(lockReleased).toBe(true);
    expect(channel.close).toHaveBeenCalledTimes(1);
    expect(el._roomAlreadyOpen).toBe(false);
  });
});

describe('interval re-arm on Lit DOM reuse (Round 3 item 4b(4))', () => {
  // repeat() can disconnect and reconnect an element without ever running
  // firstUpdated again; an interval armed only in firstUpdated stays dead
  // after reuse. clock.ts/timer.ts/peer-filmstrip.ts already re-arm in
  // connectedCallback; these pin the two components that did not.
  const reuseCycle = (tag: string) => {
    const el = document.createElement(tag) as any;
    document.body.appendChild(el);
    expect(el._intervalId, `${tag}: armed on first connect`).toBeTruthy();
    document.body.removeChild(el);
    expect(el._intervalId, `${tag}: cleared on disconnect`).toBeFalsy();
    document.body.appendChild(el);
    const rearmed = el._intervalId;
    document.body.removeChild(el);
    expect(rearmed, `${tag}: re-armed on reconnect (the frozen-meter bug)`).toBeTruthy();
  };

  it('audio-level-meter re-arms its level poll on reconnect', () => {
    reuseCycle('audio-level-meter');
  });

  it('peer-stats-panel re-arms its 1Hz stats poll on reconnect', () => {
    reuseCycle('peer-stats-panel');
  });

  it('own-stats-panel re-arms its 1Hz stats poll on reconnect', () => {
    reuseCycle('own-stats-panel');
  });
});

describe('StreamsStore.connect allAgents subscription (leak 4)', () => {
  beforeAll(() => {
    // jsdom has no mediaDevices; static connect stores it in the deps
    // record and start() assigns ondevicechange.
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { enumerateDevices: async () => [], ondevicechange: null },
      configurable: true,
    });
  });

  it('subscribes exactly once and disconnect() releases it', async () => {
    const allAgents = {
      subscribeCalls: 0,
      active: 0,
      subscribe(cb: (val: any) => void) {
        this.subscribeCalls += 1;
        this.active += 1;
        cb({ status: 'complete', value: [] });
        return () => {
          this.active -= 1;
        };
      },
    };
    const roomStore = {
      client: {
        client: { myPubKey: new Uint8Array([1, 2, 3, 4]) },
        onSignal: () => () => {},
        sendMessage: async () => {},
        networkSource: () => ({
          stats: async () => { throw new Error('no conductor'); },
          agentInfos: async () => [],
        }),
      },
      allAgents,
    } as any;

    const store = await StreamsStore.connect(
      roomStore,
      new PresenceLogger(),
      {},
      'room-key'
    );
    // One subscription serving both the load gate and ongoing updates —
    // the doubled load-gate subscription is the regression this pins.
    expect(allAgents.subscribeCalls).toBe(1);
    expect(allAgents.active).toBe(1);

    store.disconnect('view-teardown-symmetry-test');
    expect(allAgents.active).toBe(0);
  });
});

describe('module-annotations-share-overlay teardown (share annotations)', () => {
  it('disconnect releases both store subscriptions, the video listeners and the ResizeObserver', async () => {
    const observed: Array<{ disconnected: boolean }> = [];
    class FakeResizeObserver {
      private rec = { disconnected: false };
      constructor(_cb: unknown) {
        observed.push(this.rec);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        this.rec.disconnected = true;
      }
    }
    (globalThis as any).ResizeObserver = FakeResizeObserver;
    try {
      await import('../room/modules/annotations');
      let active = 0;
      const pushes: Array<(v: unknown) => void> = [];
      const counting = (value: unknown) => ({
        subscribe(cb: (v: unknown) => void) {
          active += 1;
          pushes.push(cb);
          cb(value);
          return () => {
            active -= 1;
          };
        },
      });
      const frame = document.createElement('div');
      const video = document.createElement('video');
      let listeners = 0;
      const add = video.addEventListener.bind(video);
      const remove = video.removeEventListener.bind(video);
      video.addEventListener = ((...args: Parameters<typeof add>) => {
        listeners += 1;
        return add(...args);
      }) as typeof video.addEventListener;
      video.removeEventListener = ((...args: Parameters<typeof remove>) => {
        listeners -= 1;
        return remove(...args);
      }) as typeof video.removeEventListener;
      frame.appendChild(video);
      const el = document.createElement('module-annotations-share-overlay') as any;
      el.sharerPubKeyB64 = 'uhCAksharer';
      el.shareModuleId = 'screen-share';
      el.context = {
        isMe: false,
        connected: true,
        circleView: false,
        myPubKeyB64: 'uhCAkme',
        streamsStore: { _myModuleStates: counting({}), _peerModuleStates: counting({}), clock: { now: () => 0 } },
      };
      frame.appendChild(el);
      document.body.appendChild(frame);
      await el.updateComplete;
      expect(active).toBe(2);
      expect(listeners).toBe(2);
      expect(observed).toHaveLength(1);

      frame.remove();
      expect(active).toBe(0);
      expect(listeners).toBe(0);
      expect(observed[0].disconnected).toBe(true);

      // Reconnect (a repeat() move): subscribe again, fresh values flow.
      const frame2 = document.createElement('div');
      const video2 = document.createElement('video');
      const add2 = video2.addEventListener.bind(video2);
      const remove2 = video2.removeEventListener.bind(video2);
      video2.addEventListener = ((...args: Parameters<typeof add2>) => {
        listeners += 1;
        return add2(...args);
      }) as typeof video2.addEventListener;
      video2.removeEventListener = ((...args: Parameters<typeof remove2>) => {
        listeners -= 1;
        return remove2(...args);
      }) as typeof video2.removeEventListener;
      frame2.appendChild(video2);
      frame2.appendChild(el);
      document.body.appendChild(frame2);
      await el.updateComplete;
      expect(active).toBe(2);
      expect(listeners).toBe(2);
      const fresh = { annotations: { moduleId: 'annotations', active: true, payload: '{}', updatedAt: 9 } };
      pushes[pushes.length - 2](fresh);
      expect(el._mineStates).toEqual(fresh);
      frame2.remove();
      expect(active).toBe(0);
    } finally {
      delete (globalThis as any).ResizeObserver;
    }
  });
});

describe('PeerScreenFilmstrip teardown (screen share over signals)', () => {
  it('every carrier subscription taken on connect is released on disconnect, across a move', async () => {
    await import('../room/elements/peer-screen-filmstrip');
    const { screenFilmstripController } = await import('../room/modules/screen-filmstrip');
    let subscribes = 0;
    let unsubscribes = 0;
    const spy = vi.spyOn(screenFilmstripController, 'subscribe').mockImplementation(() => {
      subscribes += 1;
      return () => {
        unsubscribes += 1;
      };
    });
    try {
      const frame = document.createElement('div');
      const el = document.createElement('peer-screen-filmstrip') as any;
      el.agentPubKeyB64 = 'uhCAksharer';
      frame.appendChild(el);
      document.body.appendChild(frame);
      await el.updateComplete;
      expect(subscribes).toBeGreaterThan(0);
      expect(subscribes - unsubscribes).toBe(1);

      frame.remove();
      expect(unsubscribes).toBe(subscribes);

      // Reconnect (a repeat() move): one live subscription again.
      const frame2 = document.createElement('div');
      frame2.appendChild(el);
      document.body.appendChild(frame2);
      await el.updateComplete;
      expect(subscribes - unsubscribes).toBe(1);
      frame2.remove();
      expect(unsubscribes).toBe(subscribes);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PeerScreenFilmstrip native mode teardown', () => {
  it('the subscription is released on disconnect and retaken on reconnect', async () => {
    await import('../room/elements/peer-screen-filmstrip');
    let live = 0;
    let total = 0;
    const source = {
      subscribe: () => {
        live += 1;
        total += 1;
        return () => {
          live -= 1;
        };
      },
      latest: () => null,
    };
    const frame = document.createElement('div');
    const el = document.createElement('peer-screen-filmstrip') as any;
    el.nativeSource = source;
    frame.appendChild(el);
    document.body.appendChild(frame);
    await el.updateComplete;
    expect(live).toBe(1);
    frame.remove();
    expect(live).toBe(0);
    const frame2 = document.createElement('div');
    frame2.appendChild(el);
    document.body.appendChild(frame2);
    await el.updateComplete;
    expect(live).toBe(1);
    expect(total).toBe(2);
    frame2.remove();
    expect(live).toBe(0);
  });
});
