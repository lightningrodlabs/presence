/**
 * Dictation (`hearth-dictation.ts`) against a fake `LocalModelsApi`: no real
 * ASR session runs in this suite. The pump, the mic ownership rules and the
 * stop rules are what is pinned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hearthDictationFor, cleanTranscript } from '../hearth-dictation';
import {
  audioFrame,
  fakeLocalModels,
  FakeTrack,
  installFakeProcessor,
} from './hearth-dictation-fakes';

let processor: ReturnType<typeof installFakeProcessor>;
beforeEach(() => {
  processor = installFakeProcessor();
});
afterEach(() => {
  processor.uninstall();
});

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

function setup(
  over: {
    callTrack?: FakeTrack;
    transcriptionRunning?: boolean;
    models?: ReturnType<typeof fakeLocalModels>;
  } = {},
) {
  const models = over.models ?? fakeLocalModels();
  const opened: Array<{ track: FakeTrack; released: number }> = [];
  const openMic = vi.fn(async () => {
    const entry = { track: new FakeTrack(), released: 0 };
    opened.push(entry);
    return {
      track: entry.track as unknown as MediaStreamTrack,
      release: () => {
        entry.released += 1;
      },
    };
  });
  const state = { running: over.transcriptionRunning ?? false };
  const dictation = hearthDictationFor({
    localModels: models.api,
    micDeviceTrack: () => over.callTrack as unknown as MediaStreamTrack | undefined,
    openMic,
    transcriptionRunning: () => state.running,
  })!;
  const events = { interim: [] as string[], final: [] as string[], error: [] as unknown[] };
  const on = {
    interim: (t: string) => events.interim.push(t),
    final: (t: string) => events.final.push(t),
    error: (e: unknown) => events.error.push(e),
  };
  return { dictation, models, openMic, opened, events, on, state };
}

describe('hearthDictationFor', () => {
  it('is undefined without local models', () => {
    expect(
      hearthDictationFor({
        localModels: undefined,
        micDeviceTrack: () => undefined,
        openMic: async () => {
          throw new Error('unused');
        },
        transcriptionRunning: () => false,
      }),
    ).toBeUndefined();
  });

  it('blocked() gives the reason while the live transcript runs, and start refuses', async () => {
    const s = setup({ transcriptionRunning: true });
    expect(s.dictation.blocked()).toBe('transcription-running');
    await expect(s.dictation.start(s.on)).rejects.toThrow();
    expect(s.openMic).not.toHaveBeenCalled();
    expect(s.models.sessions).toHaveLength(0);
    s.state.running = false;
    expect(s.dictation.blocked()).toBeUndefined();
  });

  it('with a live call track it reads that track and opens no device', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    const h = await s.dictation.start(s.on);
    expect(s.openMic).not.toHaveBeenCalled();
    expect(processor.readers[0].track).toBe(call);
    await h.stop();
    // It never stops, mutes or replaces the call's track.
    expect(call.stopped).toBe(0);
    expect(call.enabled).toBe(true);
    expect(call.readyState).toBe('live');
  });

  it('a call track that already ended is not used: the mic is opened', async () => {
    const call = new FakeTrack();
    call.readyState = 'ended';
    const s = setup({ callTrack: call });
    const h = await s.dictation.start(s.on);
    expect(s.openMic).toHaveBeenCalledTimes(1);
    await h.stop();
  });

  it('with no call track it opens the mic once and releases it once on stop', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    expect(s.openMic).toHaveBeenCalledTimes(1);
    expect(s.opened[0].released).toBe(0);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
  });

  it('stop() twice is safe: one close, one release', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    await Promise.all([h.stop(), h.stop()]);
    await h.stop();
    expect(s.models.sessions[0].closed).toBe(1);
    expect(s.opened[0].released).toBe(1);
  });

  it('pushes the track audio to the session as PCM16 at the track rate', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    expect(s.models.openOptions[0]).toMatchObject({ language: 'en', sampleRate: 48_000, channels: 1 });
    const frame = audioFrame([0, 0.5, -1, 2]);
    processor.readers[0].push(frame);
    await flush();
    expect(s.models.sessions[0].pushed).toEqual([{ length: 4, end: undefined }]);
    expect(frame.closed).toBe(true);
    await h.stop();
  });

  it('finals reach the callback cleaned of non-speech markers; empty ones are dropped', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    const session = s.models.sessions[0];
    session.final('hello world');
    session.final('[BLANK_AUDIO]');
    session.final(' (upbeat music) fine  ');
    expect(s.events.final).toEqual(['hello world', 'fine']);
    expect(cleanTranscript('...')).toBe('');
    await h.stop();
  });

  it('a final delivered while the session closes still reaches the callback', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    s.models.sessions[0].finalsOnClose = ['last words'];
    await h.stop();
    expect(s.events.final).toEqual(['last words']);
  });

  it('partials reach interim', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    s.models.sessions[0].partial('hel');
    expect(s.events.interim).toEqual(['hel']);
    await h.stop();
  });

  it('a session error calls error and releases the mic; a later stop is a no-op', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    s.models.sessions[0].fail('model crashed');
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect((s.events.error[0] as Error).message).toBe('model crashed');
    expect(s.opened[0].released).toBe(1);
    expect(processor.readers[0].cancelled).toBe(1);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
  });

  it('negative control: a session that never errors keeps the mic until stop', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    await flush();
    expect(s.events.error).toEqual([]);
    expect(s.opened[0].released).toBe(0);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
  });

  it('a call track that ends mid-session stops with an error and releases nothing it does not own', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    await s.dictation.start(s.on);
    call.end();
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect(s.models.sessions[0].closed).toBe(1);
    expect(processor.readers[0].cancelled).toBe(1);
    expect(s.openMic).not.toHaveBeenCalled();
  });

  it('an opened mic that ends mid-session stops with an error and is released', async () => {
    const s = setup();
    await s.dictation.start(s.on);
    s.opened[0].track.end();
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect(s.opened[0].released).toBe(1);
  });

  it('negative control: stopping removes the ended listener, so a later end reports nothing', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    const h = await s.dictation.start(s.on);
    await h.stop();
    call.end();
    await flush();
    expect(s.events.error).toEqual([]);
  });

  it('a pump that ends on its own is an error', async () => {
    const s = setup();
    await s.dictation.start(s.on);
    processor.readers[0].end();
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect(s.opened[0].released).toBe(1);
  });

  it('a refused session releases the mic and rejects', async () => {
    const s = setup({ models: fakeLocalModels({ openFails: true }) });
    await expect(s.dictation.start(s.on)).rejects.toThrow();
    expect(s.opened[0].released).toBe(1);
  });

  it('a host with no speech model rejects before the mic is opened', async () => {
    const s = setup({ models: fakeLocalModels({ available: false }) });
    await expect(s.dictation.start(s.on)).rejects.toThrow();
    expect(s.openMic).not.toHaveBeenCalled();
  });

  it('without MediaStreamTrackProcessor start rejects with a clear error and opens nothing', async () => {
    processor.uninstall();
    const s = setup();
    await expect(s.dictation.start(s.on)).rejects.toThrow(/cannot capture audio/);
    expect(s.openMic).not.toHaveBeenCalled();
    expect(s.models.sessions).toHaveLength(0);
  });

  it('a mic that cannot be opened rejects and opens no session', async () => {
    const models = fakeLocalModels();
    const d = hearthDictationFor({
      localModels: models.api,
      micDeviceTrack: () => undefined,
      openMic: async () => {
        throw new Error('denied');
      },
      transcriptionRunning: () => false,
    })!;
    await expect(d.start({ interim() {}, final() {}, error() {} })).rejects.toThrow('denied');
    expect(models.sessions).toHaveLength(0);
  });

  it('a second start while one runs is refused; it may start again after stop', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    await expect(s.dictation.start(s.on)).rejects.toThrow();
    expect(s.models.sessions).toHaveLength(1);
    await h.stop();
    const h2 = await s.dictation.start(s.on);
    expect(s.models.sessions).toHaveLength(2);
    await h2.stop();
  });

  it('a start while the previous session is still closing waits for the close', async () => {
    const s = setup();
    const h = await s.dictation.start(s.on);
    let open!: () => void;
    s.models.sessions[0].closeGate = new Promise<void>(r => (open = r));
    const stopping = h.stop();
    await flush();
    const second = s.dictation.start(s.on);
    await flush();
    expect(s.models.sessions).toHaveLength(1);
    open();
    await stopping;
    const h2 = await second;
    expect(s.models.sessions).toHaveLength(2);
    await h2.stop();
  });

  it('stop() during start releases what start opened', async () => {
    // The caller cannot stop before it has a handle; the element drops a
    // handle that arrives after it went away, by calling stop() on it.
    const s = setup();
    const h = await s.dictation.start(s.on);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
    expect(s.models.sessions[0].closed).toBe(1);
  });

  it('never logs or writes dictated text to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const s = setup();
    const h = await s.dictation.start(s.on);
    s.models.sessions[0].final('secret words');
    s.models.sessions[0].partial('secret par');
    await h.stop();
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret');
      spy.mockRestore();
    }
  });
});
