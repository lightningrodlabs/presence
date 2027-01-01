/**
 * MicSource.setOutputDevice — the AudioContext half of the audio output
 * selection (`audio-sink.ts`). Signals voice playout connects to the shared
 * context's destination, so this is what moves signals-carried voice to
 * the chosen speaker.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { MicSource, type MicSourceBindings } from '../mic-source';

class FakeAudioContext {
  destination = { name: 'ctx.destination' };
  sinkId = '';
  state = 'running';
  sinkCalls: string[] = [];
  rejectNext = false;
  setSinkId = async (id: string) => {
    this.sinkCalls.push(id);
    if (this.rejectNext) {
      this.rejectNext = false;
      throw new Error('NotFoundError');
    }
    this.sinkId = id;
  };
  resume = async () => {};
  close = async () => {};
}

class NoSinkAudioContext {
  state = 'running';
  resume = async () => {};
  close = async () => {};
}

/** A media element as WKWebView has it: `setSinkId`, and a context without. */
class FakeBridgeElement {
  sinkId = '';
  sinkCalls: string[] = [];
  srcObject: unknown = null;
  paused = true;
  plays = 0;
  rejectPlay = false;
  listeners = new Map<string, () => void>();
  refuseSink = false;
  setSinkId = async (id: string) => {
    this.sinkCalls.push(id);
    if (this.refuseSink) throw new Error('NotAllowedError: A user gesture is required');
    this.sinkId = id;
  };
  play = async () => {
    this.plays += 1;
    if (this.rejectPlay) throw new Error('NotAllowedError');
    this.paused = false;
  };
  // A browser queues the pause event; it does not run inside pause().
  pause = () => {
    this.paused = true;
    queueMicrotask(() => this.listeners.get('pause')?.());
  };
  addEventListener = (type: string, fn: () => void) => {
    this.listeners.set(type, fn);
  };
}

/** WKWebView's AudioContext: no `setSinkId`, a destination, and stream destinations. */
class BridgeableAudioContext {
  state = 'running';
  destination = { name: 'ctx.destination' };
  streamDestinations: Array<{ stream: object }> = [];
  resume = async () => {};
  close = async () => {};
  createMediaStreamDestination = () => {
    const node = { stream: { id: `stream-${this.streamDestinations.length}` } };
    this.streamDestinations.push(node);
    return node;
  };
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

function rig(extra: Partial<MicSourceBindings> = {}) {
  const bindings: MicSourceBindings = {
    getDeviceId: () => undefined,
    setDeviceId: () => {},
    onTrackChange: () => {},
    onMutedChange: () => {},
    onLifecycleChange: () => {},
    onMixinDropped: () => {},
    now: () => 0,
    ...extra,
  };
  return new MicSource(bindings);
}

afterEach(() => {
  delete (globalThis as any).AudioContext;
});

describe('MicSource.setOutputDevice', () => {
  it('a choice made before the lazy context exists is applied when it is created', () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    const mic = rig();
    mic.setOutputDevice('spk-2');
    const ctx = (mic.ensureAudioContext() as unknown) as FakeAudioContext;
    expect(ctx.sinkCalls).toEqual(['spk-2']);
    expect(ctx.sinkId).toBe('spk-2');
  });

  it('a choice made after the context exists is applied immediately; the default clears it', () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    const mic = rig();
    const ctx = (mic.ensureAudioContext() as unknown) as FakeAudioContext;
    expect(ctx.sinkCalls).toEqual([]); // default selection on a default context: no call
    mic.setOutputDevice('spk-2');
    expect(ctx.sinkCalls).toEqual(['spk-2']);
    mic.setOutputDevice(undefined);
    expect(ctx.sinkCalls).toEqual(['spk-2', '']);
    expect(ctx.sinkId).toBe('');
  });

  it('a context without setSinkId is left alone and nothing throws', () => {
    (globalThis as any).AudioContext = NoSinkAudioContext;
    const mic = rig();
    expect(mic.ensureAudioContext()).not.toBeNull();
    expect(() => mic.setOutputDevice('spk-2')).not.toThrow();
  });

  it('a rejected setSinkId leaves the context on its previous sink and the selection is retried on a new context', async () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    const mic = rig();
    const ctx = (mic.ensureAudioContext() as unknown) as FakeAudioContext;
    ctx.rejectNext = true;
    mic.setOutputDevice('gone');
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.sinkId).toBe('');
    // The choice is held: a fresh context (after dispose) comes up on it.
    mic.dispose();
    const next = (mic.ensureAudioContext() as unknown) as FakeAudioContext;
    expect(next).not.toBe(ctx);
    expect(next.sinkCalls).toEqual(['gone']);
  });
});

describe('MicSource output bridge (a context without setSinkId, elements with it)', () => {
  function bridgeRig(opts: { rejectPlay?: boolean; refuseSink?: boolean } = {}) {
    (globalThis as any).AudioContext = BridgeableAudioContext;
    const elements: FakeBridgeElement[] = [];
    const gestures = new EventTarget();
    const mic = rig({
      gestureTarget: gestures,
      createAudioElement: () => {
        const el = new FakeBridgeElement();
        el.rejectPlay = opts.rejectPlay ?? false;
        el.refuseSink = opts.refuseSink ?? false;
        elements.push(el);
        return el as any;
      },
    });
    // The listeners held on the gesture target, `ensureAudioContext`'s
    // resume listeners (suspended contexts only) not among them here.
    const held: string[] = [];
    const add = gestures.addEventListener.bind(gestures);
    const remove = gestures.removeEventListener.bind(gestures);
    gestures.addEventListener = (type: string, ...rest: any[]) => {
      held.push(type);
      (add as any)(type, ...rest);
    };
    gestures.removeEventListener = (type: string, ...rest: any[]) => {
      held.splice(held.indexOf(type), 1);
      (remove as any)(type, ...rest);
    };
    return { mic, elements, held, gesture: () => gestures.dispatchEvent(new Event('pointerdown')) };
  }

  it('no output chosen: playout goes to ctx.destination and no element is made', async () => {
    const { mic, elements } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    await settle();
    expect(mic.playoutDestination()).toBe(ctx.destination);
    expect(elements).toHaveLength(0);
    expect(ctx.streamDestinations).toHaveLength(0);
  });

  it('a chosen output: the element takes the sink in the same call, and playout moves to the bridge once it plays', async () => {
    const { mic, elements } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    // Synchronous: WebKit allows setSinkId only inside the user's click.
    expect(elements).toHaveLength(1);
    expect(elements[0].sinkCalls).toEqual(['spk-2']);
    // Until the element plays, sound stays where it is audible.
    expect(mic.playoutDestination()).toBe(ctx.destination);
    await settle();
    expect(elements[0].srcObject).toBe(ctx.streamDestinations[0].stream);
    expect(elements[0].paused).toBe(false);
    // One place only: the bridge, not also ctx.destination.
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
  });

  it('a choice before the lazy context exists: the sink is set at the choice, the bridge attaches at creation', async () => {
    const { mic, elements } = bridgeRig();
    mic.setOutputDevice('spk-2');
    expect(elements[0].sinkCalls).toEqual(['spk-2']);
    expect(elements[0].plays).toBe(0);
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    await settle();
    // No second setSinkId: with no click it would be refused.
    expect(elements[0].sinkCalls).toEqual(['spk-2']);
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
  });

  it('a second choice moves the same element and keeps the one bridge', async () => {
    const { mic, elements } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    mic.setOutputDevice('spk-3');
    await settle();
    expect(elements).toHaveLength(1);
    expect(elements[0].sinkCalls).toEqual(['spk-2', 'spk-3']);
    expect(ctx.streamDestinations).toHaveLength(1);
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
  });

  it('back to no choice: playout returns to ctx.destination and the element stops', async () => {
    const { mic, elements } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    mic.setOutputDevice(undefined);
    await settle();
    expect(mic.playoutDestination()).toBe(ctx.destination);
    expect(elements[0].paused).toBe(true);
    expect(elements[0].srcObject).toBeNull();
    expect(elements[0].plays).toBe(1); // the stop did not restart it
  });

  it('an element that will not play: playout stays on ctx.destination (audible on the default output)', async () => {
    const { mic, elements } = bridgeRig({ rejectPlay: true });
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    expect(elements[0].plays).toBe(1);
    expect(mic.playoutDestination()).toBe(ctx.destination);
  });

  it('an element the platform paused: playout falls back, and returns when it plays again', async () => {
    const { mic, elements } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    elements[0].rejectPlay = true;
    elements[0].pause(); // not ours: the bridge is still wanted
    await settle();
    expect(mic.playoutDestination()).toBe(ctx.destination);
    expect(elements[0].plays).toBe(2); // one retry
    elements[0].rejectPlay = false;
    mic.setOutputDevice('spk-2'); // the user's next choice plays it again
    await settle();
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
  });

  it('an element the platform keeps pausing is played once more, then waits for a gesture', async () => {
    const { mic, elements, gesture } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    elements[0].pause();
    await settle();
    expect(elements[0].plays).toBe(2); // the one retry, which plays
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
    elements[0].pause();
    await settle();
    expect(elements[0].plays).toBe(2);
    expect(mic.playoutDestination()).toBe(ctx.destination);
    gesture();
    await settle();
    expect(elements[0].plays).toBe(3);
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
    // The gesture gives the next pause its one retry again.
    elements[0].pause();
    await settle();
    expect(elements[0].plays).toBe(4);
  });

  it('dispose stops the bridge; a new context gets a new one on the held choice', async () => {
    const { mic, elements } = bridgeRig();
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    mic.dispose();
    expect(elements[0].paused).toBe(true);
    expect(elements[0].srcObject).toBeNull();
    const next = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    await settle();
    expect(next).not.toBe(ctx);
    expect(mic.playoutDestination()).toBe(next.streamDestinations[0]);
    expect(elements).toHaveLength(1);
  });

  it('negative control: an element without setSinkId (WebKitGTK) gets no bridge', async () => {
    (globalThis as any).AudioContext = BridgeableAudioContext;
    const mic = rig({ createAudioElement: () => ({ srcObject: null, play: async () => {}, pause: () => {} }) as any });
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    expect(mic.playoutDestination()).toBe(ctx.destination);
    expect(ctx.streamDestinations).toHaveLength(0);
  });

  it('negative control: a context with setSinkId (Chromium) keeps its path and makes no element', async () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    let made = 0;
    const mic = rig({ createAudioElement: () => { made += 1; return new FakeBridgeElement() as any; } });
    const ctx = (mic.ensureAudioContext() as unknown) as FakeAudioContext & { destination?: unknown };
    mic.setOutputDevice('spk-2');
    await settle();
    expect(ctx.sinkCalls).toEqual(['spk-2']);
    expect(made).toBe(0);
    expect(mic.playoutDestination()).toBe(ctx.destination);
  });

  it('an element that did not play is played again on the next gesture', async () => {
    const { mic, elements, gesture } = bridgeRig({ rejectPlay: true });
    const ctx = (mic.ensureAudioContext() as unknown) as BridgeableAudioContext;
    mic.setOutputDevice('spk-2');
    await settle();
    expect(mic.playoutDestination()).toBe(ctx.destination);
    elements[0].rejectPlay = false; // inside a gesture WebKit lets it play
    gesture();
    await settle();
    expect(elements[0].plays).toBe(2);
    expect(mic.playoutDestination()).toBe(ctx.streamDestinations[0]);
    // Healthy: a later gesture does nothing more.
    gesture();
    await settle();
    expect(elements[0].plays).toBe(2);
    expect(elements[0].sinkCalls).toEqual(['spk-2']);
  });

  it('a refused sink (a choice made outside a gesture) is applied again on the next gesture', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { mic, elements, gesture } = bridgeRig({ refuseSink: true });
    mic.ensureAudioContext();
    mic.setOutputDevice('spk-2');
    await settle();
    expect(elements[0].sinkId).toBe('');
    elements[0].refuseSink = false;
    gesture();
    await settle();
    expect(elements[0].sinkCalls).toEqual(['spk-2', 'spk-2']);
    expect(elements[0].sinkId).toBe('spk-2');
    warn.mockRestore();
  });

  it('no gesture listener without a bridge, and none after the choice is cleared or after dispose', async () => {
    const { mic, elements, held, gesture } = bridgeRig({ rejectPlay: true });
    mic.ensureAudioContext();
    expect(held).toEqual([]);
    mic.setOutputDevice('spk-2');
    await settle();
    expect(held).toEqual(['pointerdown', 'keydown', 'touchend']);
    mic.setOutputDevice(undefined);
    expect(held).toEqual([]);
    gesture();
    await settle();
    expect(elements[0].plays).toBe(1);

    mic.setOutputDevice('spk-2');
    await settle();
    expect(elements[0].plays).toBe(2);
    mic.dispose();
    expect(held).toEqual([]);
    gesture();
    await settle();
    expect(elements[0].plays).toBe(2);
  });
});
