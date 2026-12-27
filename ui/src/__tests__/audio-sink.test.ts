import { describe, it, expect, vi } from 'vitest';
import {
  applyAudioSink,
  audioSinkSupported,
  decideContextSinkRoute,
  sinkIdFor,
  type AudioSinkTarget,
} from '../audio-sink';

function target(sinkId: unknown, impl?: (id: string) => Promise<void>) {
  const calls: string[] = [];
  const t: AudioSinkTarget & { calls: string[] } = {
    sinkId,
    calls,
    setSinkId: async (id: string) => {
      calls.push(id);
      if (impl) await impl(id);
    },
  };
  return t;
}

describe('sinkIdFor', () => {
  it('maps the undefined selection to the default sink and passes ids through', () => {
    expect(sinkIdFor(undefined)).toBe('');
    expect(sinkIdFor('default')).toBe('default');
    expect(sinkIdFor('spk-2')).toBe('spk-2');
  });
});

describe('applyAudioSink', () => {
  it('a target without setSinkId (WebKitGTK, Firefox) is left alone', () => {
    expect(applyAudioSink({} as AudioSinkTarget, 'spk-2')).toBe('unsupported');
    expect(applyAudioSink(null, 'spk-2')).toBe('unsupported');
    expect(applyAudioSink(undefined, 'spk-2')).toBe('unsupported');
  });

  it('a target already on the wanted sink is not touched (idempotent per render)', () => {
    const t = target('spk-2');
    expect(applyAudioSink(t, 'spk-2')).toBe('unchanged');
    expect(t.calls).toEqual([]);
  });

  it('the default selection is the empty sink id, unchanged when already default', () => {
    const t = target('');
    expect(applyAudioSink(t, undefined)).toBe('unchanged');
    const back = target('spk-2');
    expect(applyAudioSink(back, undefined)).toBe('applied');
    expect(back.calls).toEqual(['']);
  });

  it('a different sink is applied', () => {
    const t = target('');
    expect(applyAudioSink(t, 'spk-2')).toBe('applied');
    expect(t.calls).toEqual(['spk-2']);
  });

  it('a rejected setSinkId reaches onError and nothing throws', async () => {
    const onError = vi.fn();
    const t = target('', async () => {
      throw new Error('NotFoundError');
    });
    expect(applyAudioSink(t, 'gone', onError)).toBe('applied');
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a synchronously throwing setSinkId reaches onError and nothing throws', () => {
    const onError = vi.fn();
    const t: AudioSinkTarget = {
      sinkId: '',
      setSinkId: () => {
        throw new Error('InvalidStateError');
      },
    };
    expect(() => applyAudioSink(t, 'spk-2', onError)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('audioSinkSupported', () => {
  const setSinkId = async () => {};
  it('true only when media elements and the AudioContext can both set a sink', () => {
    expect(audioSinkSupported({ mediaElement: { setSinkId }, audioContext: { setSinkId } })).toBe(true);
  });
  it('false when either playback target cannot (WebKit has neither)', () => {
    expect(audioSinkSupported({ mediaElement: {}, audioContext: {} })).toBe(false);
    // WKWebView: the context is bridged through an element (decideContextSinkRoute).
    expect(audioSinkSupported({ mediaElement: { setSinkId }, audioContext: {} })).toBe(true);
    expect(audioSinkSupported({ mediaElement: {}, audioContext: { setSinkId } })).toBe(false);
    expect(audioSinkSupported({ mediaElement: undefined, audioContext: undefined })).toBe(false);
  });
});

describe('decideContextSinkRoute', () => {
  const rows: Array<[string, boolean, boolean, boolean, string, string]> = [
    // name, contextHas, elementHas, outputChosen, route, reason
    ['Chromium, an output chosen', true, true, true, 'context', 'context-has-set-sink-id'],
    ['Chromium, no output chosen (the context still takes the default)', true, true, false, 'context', 'context-has-set-sink-id'],
    ['a context with setSinkId and elements without', true, false, true, 'context', 'context-has-set-sink-id'],
    ['WKWebView, an output chosen', false, true, true, 'bridge', 'element-only-engine'],
    ['WKWebView, no output chosen: no bridge, no added delay', false, true, false, 'destination', 'no-output-chosen'],
    ['WebKitGTK, an output chosen', false, false, true, 'destination', 'engine-cannot-set-a-sink'],
    ['WebKitGTK, no output chosen', false, false, false, 'destination', 'no-output-chosen'],
  ];
  it.each(rows)('%s', (_name, contextHasSetSinkId, elementHasSetSinkId, outputChosen, route, reason) => {
    expect(decideContextSinkRoute({ contextHasSetSinkId, elementHasSetSinkId, outputChosen })).toEqual({ route, reason });
  });
});
