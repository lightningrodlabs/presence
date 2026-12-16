// @vitest-environment jsdom
/**
 * room-container's Hearth wiring (`room/room-container.ts`, `_startHearth`):
 * the real container and the real RoomClient/RoomStore over a fake
 * AppClient. `StreamsStore.connect` is stubbed (the call is not under test)
 * and `render` is stubbed, because room-view does not render under jsdom.
 * Timers are fake, so the Hearth's ping interval and the room store's agent
 * poll run on demand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../room/logs-graph', () => ({}));
// A spy over the real builder, so one test can make it throw.
vi.mock('../hearth-host', async importOriginal => {
  const real = await importOriginal<typeof import('../hearth-host')>();
  return { ...real, hearthHostFor: vi.fn(real.hearthHostFor) };
});

import { html } from 'lit';
import { readable } from '@holochain-open-dev/stores';
import { CellType } from '@holochain/client';
import '../../room/room-container';
import { StreamsStore } from '../../streams-store';
import { decodeDirectSignal } from '../../direct-signal';
import { HEARTH_ENABLED_IN_MOSS_KEY } from '../hearth-enabled';
import { HEARTH_PING_INTERVAL_MS } from '../hearth-reach-policy';
import { hearthHostFor } from '../hearth-host';
import { RoomHearth } from '../room-hearth';

const hash = (fill: number) => new Uint8Array(39).fill(fill);
const MY_KEY = hash(1);
const PEER_KEY = hash(2);
const DNA = hash(3);

function fakeClient(appInfoGate: Promise<void> = Promise.resolve()) {
  const sent: Array<{ msg_type: string; moduleId?: unknown }> = [];
  const client = {
    myPubKey: MY_KEY,
    installedAppId: 'presence',
    appInfo: async () => {
      await appInfoGate;
      return {
      installed_app_id: 'presence',
      cell_info: {
        presence: [
          {
            type: CellType.Provisioned,
            value: { cell_id: [DNA, MY_KEY], name: 'presence', dna_modifiers: {} },
          },
        ],
      },
      };
    },
    callZome: async (req: { fn_name: string }) => {
      if (req.fn_name === 'get_all_agents') {
        return [{ agent: PEER_KEY, joined_at: 1 }];
      }
      return null;
    },
    on: () => () => {},
    sendDirectSignal: async (req: { signal: Uint8Array }) => {
      const body = decodeDirectSignal(req.signal);
      if (!body.ok) return;
      let moduleId: unknown;
      try {
        moduleId = JSON.parse(body.value.payload).moduleId;
      } catch {
        moduleId = undefined;
      }
      sent.push({ msg_type: body.value.msg_type, moduleId });
    },
  };
  return { client, sent };
}

const hearthSends = (sent: Array<{ msg_type: string; moduleId?: unknown }>) =>
  sent.filter(s => s.msg_type === 'ModuleData' && s.moduleId === 'hearth');

let connect: { mockRestore(): void };
let storeDisconnect: ReturnType<typeof vi.fn>;
const mounted: HTMLElement[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  window.localStorage.clear();
  storeDisconnect = vi.fn();
  connect = vi.spyOn(StreamsStore, 'connect').mockResolvedValue({
    _signalsTargets: readable(new Set<string>()),
    _myModuleStates: readable({}),
    disconnect: storeDisconnect,
  } as unknown as StreamsStore);
});

afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  connect.mockRestore();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.localStorage.clear();
});

async function mountContainer(
  kind: 'moss' | 'standalone',
  beforeAppInfo?: (el: any) => void,
  hostExtra: Record<string, unknown> = {},
) {
  let open!: () => void;
  const gate = new Promise<void>(r => (open = r));
  const fake = fakeClient(gate);
  const el = document.createElement('room-container') as any;
  el.client = fake.client;
  const pending = readable({ status: 'pending' } as const);
  el._host = { kind, profiles: { myProfile: pending, profiles: { get: () => pending } }, ...hostExtra };
  el.roleName = 'presence';
  el.render = () => html``;
  document.body.appendChild(el);
  mounted.push(el);
  // firstUpdated has built the RoomStore and waits on appInfo.
  for (let i = 0; i < 50 && !el.roomStore; i++) await vi.advanceTimersByTimeAsync(0);
  beforeAppInfo?.(el);
  open();
  for (let i = 0; i < 50 && el.loading; i++) await vi.advanceTimersByTimeAsync(0);
  return { el, ...fake };
}

describe('room-container and the Hearth', () => {
  it('(a) stand-alone: the container has a started hearth after the join, which pings', async () => {
    const { el, sent } = await mountContainer('standalone');
    expect(el.loading).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(el.roomHearth).toBeDefined();
    await vi.advanceTimersByTimeAsync(HEARTH_PING_INTERVAL_MS + 1000);
    expect(hearthSends(sent).length).toBeGreaterThan(0);
  });

  it('(b) Moss with no stored switch: no hearth, and nothing is sent on the hearth module', async () => {
    const { el, sent } = await mountContainer('moss');
    expect(el.loading).toBe(false);
    expect(el.roomHearth).toBeUndefined();
    await vi.advanceTimersByTimeAsync(HEARTH_PING_INTERVAL_MS + 1000);
    expect(hearthSends(sent)).toEqual([]);
  });

  it('(b2) Moss with the switch on: a hearth', async () => {
    window.localStorage.setItem(HEARTH_ENABLED_IN_MOSS_KEY, 'true');
    const { el } = await mountContainer('moss');
    expect(el.roomHearth).toBeDefined();
  });

  it('(c) a Hearth start that throws: the join completes with no hearth and nothing left subscribed', async () => {
    // removeExpiredHearthHistories lists the stored keys; make that throw.
    window.localStorage.setItem('some-key', 'x');
    vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
      throw new Error('storage denied');
    });
    // Counts the subscriptions to the room store's agent list, which the
    // start takes before the step that throws.
    let active = 0;
    let taken = 0;
    const { el, sent } = await mountContainer('standalone', c => {
      const agents = c.roomStore.allAgents;
      c.roomStore.allAgents = {
        subscribe(run: (v: unknown) => void) {
          taken += 1;
          active += 1;
          const unsubscribe = agents.subscribe(run);
          return () => {
            active -= 1;
            unsubscribe();
          };
        },
      };
    });

    expect(el.loading).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(el.roomHearth).toBeUndefined();
    expect(taken).toBe(1);
    expect(active).toBe(0);
    await vi.advanceTimersByTimeAsync(HEARTH_PING_INTERVAL_MS * 2);
    expect(hearthSends(sent)).toEqual([]);
  });

  it('(d) removal of the container stops the hearth: no ping after it', async () => {
    const { el, sent } = await mountContainer('standalone');
    const hearth = el.roomHearth;
    const stop = vi.spyOn(hearth, 'stop');
    el.remove();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(el.roomHearth).toBeUndefined();
    const before = hearthSends(sent).length;
    await vi.advanceTimersByTimeAsync(HEARTH_PING_INTERVAL_MS * 3);
    expect(hearthSends(sent).length).toBe(before);
    expect(storeDisconnect).toHaveBeenCalled();
  });

  it('(e) dictation exists only where the host has local models', async () => {
    const without = await mountContainer('standalone');
    expect(without.el.roomHearth.dictation).toBeUndefined();
    without.el.remove();
    const withModels = await mountContainer('standalone', undefined, {
      localModels: { capabilities: async () => ({}), asr: {} },
    });
    expect(withModels.el.roomHearth.dictation).toBeDefined();
  });

  it('(f) dictation reads the call\'s live device track and opens no mic of its own', async () => {
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    const { el } = await mountContainer('standalone', undefined, {
      localModels: { capabilities: async () => ({ asr: { available: true } }), asr: { openSession: async () => { throw new Error('stop here'); } } },
    });
    const track = { readyState: 'live' } as unknown as MediaStreamTrack;
    el.streamsStore = { micSource: { deviceTrack: track }, _myModuleStates: readable({}), disconnect: vi.fn() };
    (globalThis as any).MediaStreamTrackProcessor = class {
      readable = { getReader: () => ({ cancel: async () => {} }) };
    };
    try {
      await expect(
        el.roomHearth.dictation.start({ interim() {}, final() {}, error() {} }),
      ).rejects.toThrow();
    } finally {
      delete (globalThis as any).MediaStreamTrackProcessor;
    }
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('(g) dictation is blocked while this user\'s own transcription is enabled in the call', async () => {
    const { el } = await mountContainer('standalone', undefined, {
      localModels: { capabilities: async () => ({}), asr: {} },
    });
    expect(el.roomHearth.dictation.blocked()).toBeUndefined();
    el.streamsStore = {
      disconnect: vi.fn(),
      _myModuleStates: readable({
        transcription: { active: true, payload: JSON.stringify({ enabled: true, requested: false }) },
      }),
    };
    expect(el.roomHearth.dictation.blocked()).toBe('transcription-running');
  });

  it('(h) a container removed while the app info loads starts no hearth (held by the guard after appInfo)', async () => {
    const start = vi.spyOn(RoomHearth.prototype, 'start');
    const { el } = await mountContainer('standalone', c => c.remove());
    expect(start).not.toHaveBeenCalled();
    expect(el.roomHearth).toBeUndefined();
  });

  it('(i) a StreamsStore.connect that rejects stops the hearth (final review A8)', async () => {
    connect.mockRestore();
    connect = vi.spyOn(StreamsStore, 'connect').mockRejectedValue(new Error('no call'));
    // The container's firstUpdated rejects as before; mark that rejection handled here.
    // (A plain replacement, not vi.spyOn: the spy's own promise tracking leaves the rejection unhandled.)
    const proto = customElements.get('room-container')!.prototype as any;
    const firstUpdated = proto.firstUpdated;
    proto.firstUpdated = function (this: unknown) {
      const done = firstUpdated.call(this);
      done.catch(() => {});
      return done;
    };
    try {
      const stop = vi.spyOn(RoomHearth.prototype, 'stop');
      const { el, sent } = await mountContainer('standalone');
      expect(stop).toHaveBeenCalledTimes(1);
      expect(el.roomHearth).toBeUndefined();
      const before = hearthSends(sent).length;
      await vi.advanceTimersByTimeAsync(HEARTH_PING_INTERVAL_MS * 3);
      expect(hearthSends(sent).length).toBe(before);
    } finally {
      proto.firstUpdated = firstUpdated;
    }
  });

  it('(j) a hearthHostFor that throws releases the profile subscription (final review A9)', async () => {
    vi.mocked(hearthHostFor).mockImplementationOnce(() => {
      throw new Error('cannot build the host');
    });
    let active = 0;
    const myProfile = {
      subscribe(run: (v: unknown) => void) {
        active += 1;
        run({ status: 'pending' });
        return () => {
          active -= 1;
        };
      },
    };
    const pending = readable({ status: 'pending' } as const);
    const { el } = await mountContainer('standalone', undefined, {
      profiles: { myProfile, profiles: { get: () => pending } },
    });
    expect(el.loading).toBe(false);
    expect(el.roomHearth).toBeUndefined();
    expect(active).toBe(0);
  });
  it('(k) a cleanup that throws after a failed start does not stop the join (final review C9)', async () => {
    vi.mocked(hearthHostFor).mockImplementationOnce(() => {
      throw new Error('cannot build the host');
    });
    const myProfile = {
      subscribe(run: (v: unknown) => void) {
        run({ status: 'pending' });
        return () => {
          throw new Error('cannot unsubscribe');
        };
      },
    };
    const pending = readable({ status: 'pending' } as const);
    const { el } = await mountContainer('standalone', undefined, {
      profiles: { myProfile, profiles: { get: () => pending } },
    });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(el.loading).toBe(false);
    expect(el.roomHearth).toBeUndefined();
    // The failed cleanup is not run a second time at removal.
    expect(() => (el as any)._stopHearth()).not.toThrow();
  });
});
