/**
 * MicSource resumes a suspended shared AudioContext on the user's next
 * gesture. WebKit (WKWebView on macOS, WebKitGTK) starts a context created
 * outside a user gesture suspended and honours `resume()` only inside one,
 * so signals voice from a peer was received in full and never heard
 * (stand-alone app on macOS, 2026-12-14 log: 55,608 frames received, no
 * audio out). Chromium starts the same context running, which is why
 * Presence in Moss played it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { MicSource, type MicSourceBindings } from '../mic-source';

/** A WebKit-like context: `resume()` runs it only while `gesture` is true. */
class GestureGatedAudioContext extends EventTarget {
  static gesture = false;
  static last: GestureGatedAudioContext | null = null;
  state: AudioContextState | 'interrupted' = 'suspended';
  resumeCalls = 0;
  constructor() {
    super();
    GestureGatedAudioContext.last = this;
  }
  resume = async () => {
    this.resumeCalls += 1;
    if (GestureGatedAudioContext.gesture) this._set('running');
  };
  close = async () => {
    this._set('closed');
  };
  _set(s: AudioContextState | 'interrupted') {
    this.state = s;
    this.dispatchEvent(new Event('statechange'));
  }
}

function rig(gestureTarget: EventTarget) {
  const bindings: MicSourceBindings = {
    getDeviceId: () => undefined,
    setDeviceId: () => {},
    onTrackChange: () => {},
    onMutedChange: () => {},
    onLifecycleChange: () => {},
    onMixinDropped: () => {},
    now: () => 0,
    gestureTarget,
  };
  return new MicSource(bindings);
}

/** Dispatch a user gesture the way the page sees it: `resume()` is honoured
 *  only while the handler runs. */
async function gesture(target: EventTarget, type = 'pointerdown') {
  GestureGatedAudioContext.gesture = true;
  target.dispatchEvent(new Event(type));
  GestureGatedAudioContext.gesture = false;
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  delete (globalThis as any).AudioContext;
  GestureGatedAudioContext.gesture = false;
  GestureGatedAudioContext.last = null;
});

describe('MicSource resumes a suspended context on the next user gesture', () => {
  it('a context created suspended runs after the first gesture', async () => {
    (globalThis as any).AudioContext = GestureGatedAudioContext;
    const page = new EventTarget();
    const mic = rig(page);
    const ctx = mic.ensureAudioContext() as unknown as GestureGatedAudioContext;
    await Promise.resolve();
    expect(ctx.state).toBe('suspended'); // the creation-time resume is refused
    await gesture(page, 'keydown');
    expect(ctx.state).toBe('running');
  });

  it('negative control: without a gesture the context stays suspended', async () => {
    (globalThis as any).AudioContext = GestureGatedAudioContext;
    const page = new EventTarget();
    const mic = rig(page);
    const ctx = mic.ensureAudioContext() as unknown as GestureGatedAudioContext;
    mic.resumeAudioContextIfSuspended(); // the presence-tick resume
    await Promise.resolve();
    expect(ctx.state).toBe('suspended');
  });

  it('the listener is removed once the context runs', async () => {
    (globalThis as any).AudioContext = GestureGatedAudioContext;
    const page = new EventTarget();
    const mic = rig(page);
    const ctx = mic.ensureAudioContext() as unknown as GestureGatedAudioContext;
    await gesture(page);
    const calls = ctx.resumeCalls;
    await gesture(page);
    expect(ctx.resumeCalls).toBe(calls);
  });

  it('a context the platform suspends later is resumed by the next gesture', async () => {
    (globalThis as any).AudioContext = GestureGatedAudioContext;
    const page = new EventTarget();
    const mic = rig(page);
    const ctx = mic.ensureAudioContext() as unknown as GestureGatedAudioContext;
    await gesture(page);
    expect(ctx.state).toBe('running');
    ctx._set('interrupted');
    await gesture(page, 'touchend');
    expect(ctx.state).toBe('running');
  });

  it('dispose removes the listener', async () => {
    (globalThis as any).AudioContext = GestureGatedAudioContext;
    const page = new EventTarget();
    const mic = rig(page);
    const ctx = mic.ensureAudioContext() as unknown as GestureGatedAudioContext;
    mic.dispose();
    const calls = ctx.resumeCalls;
    await gesture(page);
    expect(ctx.resumeCalls).toBe(calls);
  });
});
