/**
 * MicSource reports the shared AudioContext's state at its creation and
 * at every `statechange` while it is the current context, so an export
 * shows when WebKit suspended or interrupted it (macOS audio-drop
 * handoff, 2026-12-23).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { MicSource, type MicSourceBindings } from '../mic-source';

class FakeAudioContext extends EventTarget {
  static last: FakeAudioContext | null = null;
  state: string = 'suspended';
  sampleRate = 48000;
  constructor() {
    super();
    FakeAudioContext.last = this;
  }
  resume = async () => {};
  close = async () => {
    this._set('closed');
  };
  _set(s: string) {
    this.state = s;
    this.dispatchEvent(new Event('statechange'));
  }
}

function rig(seen: Array<[string, number]>, report = true) {
  const bindings: MicSourceBindings = {
    getDeviceId: () => undefined,
    setDeviceId: () => {},
    onTrackChange: () => {},
    onMutedChange: () => {},
    onLifecycleChange: () => {},
    onMixinDropped: () => {},
    now: () => 0,
    gestureTarget: new EventTarget(),
    ...(report ? { onAudioContextState: (s: AudioContextState, r: number) => seen.push([s, r]) } : {}),
  };
  return new MicSource(bindings);
}

afterEach(() => {
  delete (globalThis as any).AudioContext;
  FakeAudioContext.last = null;
});

describe('MicSource reports the shared context state', () => {
  it('reports creation and every state change of the current context', () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    const seen: Array<[string, number]> = [];
    const mic = rig(seen);
    mic.ensureAudioContext();
    const ctx = FakeAudioContext.last!;
    ctx._set('running');
    ctx._set('interrupted');
    ctx._set('running');
    expect(seen).toEqual([
      ['suspended', 48000],
      ['running', 48000],
      ['interrupted', 48000],
      ['running', 48000],
    ]);
  });

  it('a context that is no longer current reports nothing (control)', () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    const seen: Array<[string, number]> = [];
    const mic = rig(seen);
    mic.ensureAudioContext();
    const ctx = FakeAudioContext.last!;
    mic.dispose();
    seen.length = 0;
    ctx._set('running');
    expect(seen).toEqual([]);
  });

  it('a binding that throws does not break context creation', () => {
    (globalThis as any).AudioContext = FakeAudioContext;
    const bindings: MicSourceBindings = {
      getDeviceId: () => undefined,
      setDeviceId: () => {},
      onTrackChange: () => {},
      onMutedChange: () => {},
      onLifecycleChange: () => {},
      onMixinDropped: () => {},
      now: () => 0,
      gestureTarget: new EventTarget(),
      onAudioContextState: () => {
        throw new Error('logger broke');
      },
    };
    const mic = new MicSource(bindings);
    expect(mic.ensureAudioContext()).not.toBeNull();
  });
});
