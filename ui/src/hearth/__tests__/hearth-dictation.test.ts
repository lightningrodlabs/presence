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
  FakeSession,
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

/** Starts, and delivers the first audio frame, which `start` waits for. */
async function begin(
  s: { dictation: { start: (on: any) => Promise<{ stop(): Promise<void> }> }; on: unknown },
  frame: unknown = audioFrame([0, 0]),
) {
  const before = processor.readers.length;
  const started = s.dictation.start(s.on);
  started.catch(() => undefined);
  for (let i = 0; i < 20 && processor.readers.length === before; i++) await flush();
  processor.readers[before]?.push(frame);
  return started;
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
    const h = await begin(s);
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
    const h = await begin(s);
    expect(s.openMic).toHaveBeenCalledTimes(1);
    await h.stop();
  });

  it('with no call track it opens the mic once and releases it once on stop', async () => {
    const s = setup();
    const h = await begin(s);
    expect(s.openMic).toHaveBeenCalledTimes(1);
    expect(s.opened[0].released).toBe(0);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
  });

  it('stop() twice is safe: one close, one release', async () => {
    const s = setup();
    const h = await begin(s);
    await Promise.all([h.stop(), h.stop()]);
    await h.stop();
    expect(s.models.sessions[0].closed).toBe(1);
    expect(s.opened[0].released).toBe(1);
  });

  it('pushes the track audio to the session as PCM16 at the track rate', async () => {
    const s = setup();
    const h = await begin(s);
    expect(s.models.openOptions[0]).toMatchObject({ language: 'en', sampleRate: 48_000, channels: 1 });
    const frame = audioFrame([0, 0.5, -1, 2]);
    processor.readers[0].push(frame);
    await flush();
    expect(s.models.sessions[0].pushed.map(p => p.length)).toEqual([2, 4]);
    expect(frame.closed).toBe(true);
    await h.stop();
  });

  it('finals reach the callback cleaned of non-speech markers; empty ones are dropped', async () => {
    const s = setup();
    const h = await begin(s);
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
    const h = await begin(s);
    s.models.sessions[0].finalsOnClose = ['last words'];
    await h.stop();
    expect(s.events.final).toEqual(['last words']);
  });

  it('partials reach interim', async () => {
    const s = setup();
    const h = await begin(s);
    s.models.sessions[0].partial('hel');
    expect(s.events.interim).toEqual(['hel']);
    await h.stop();
  });

  it('a session error calls error and releases the mic; a later stop is a no-op', async () => {
    const s = setup();
    const h = await begin(s);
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
    const h = await begin(s);
    await flush();
    expect(s.events.error).toEqual([]);
    expect(s.opened[0].released).toBe(0);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
  });

  it('a call track that ends mid-session stops with an error and releases nothing it does not own', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    await begin(s);
    call.end();
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect(s.models.sessions[0].closed).toBe(1);
    expect(processor.readers[0].cancelled).toBe(1);
    expect(s.openMic).not.toHaveBeenCalled();
  });

  it('an opened mic that ends mid-session stops with an error and is released', async () => {
    const s = setup();
    await begin(s);
    s.opened[0].track.end();
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect(s.opened[0].released).toBe(1);
  });

  it('negative control: stopping removes the ended listener, so a later end reports nothing', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    const h = await begin(s);
    await h.stop();
    call.end();
    await flush();
    expect(s.events.error).toEqual([]);
  });

  it('a pump that ends on its own is an error', async () => {
    const s = setup();
    await begin(s);
    processor.readers[0].end();
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect(s.opened[0].released).toBe(1);
  });

  it('a refused session releases the mic and rejects', async () => {
    const s = setup({ models: fakeLocalModels({ openFails: true }) });
    await expect(begin(s)).rejects.toThrow();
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
    const h = await begin(s);
    await expect(s.dictation.start(s.on)).rejects.toThrow();
    expect(s.models.sessions).toHaveLength(1);
    await h.stop();
    const h2 = await begin(s);
    expect(s.models.sessions).toHaveLength(2);
    await h2.stop();
  });

  it('a start while the previous session is still closing fails at once; after the close it runs', async () => {
    const s = setup();
    const h = await begin(s);
    let open!: () => void;
    s.models.sessions[0].closeGate = new Promise<void>(r => (open = r));
    const stopping = h.stop();
    await flush();
    await expect(s.dictation.start(s.on)).rejects.toThrow('Dictation is still stopping');
    expect(s.models.sessions).toHaveLength(1);
    open();
    await stopping;
    const h2 = await begin(s);
    expect(s.models.sessions).toHaveLength(2);
    await h2.stop();
  });

  it('the opened mic is released before a close that never resolves, and a new start fails, not hangs', async () => {
    const s = setup();
    const h = await begin(s);
    s.models.sessions[0].closeGate = new Promise<void>(() => {});
    void h.stop();
    await flush();
    expect(s.opened[0].released).toBe(1);
    await expect(s.dictation.start(s.on)).rejects.toThrow('Dictation is still stopping');
  });

  it('the opened mic is released when pushAudio never resolves', async () => {
    const s = setup();
    const h = await begin(s);
    s.models.sessions[0].wedgePush = true;
    processor.readers[0].push(audioFrame([0.1]));
    await flush();
    void h.stop();
    await flush();
    expect(s.opened[0].released).toBe(1);
    expect(s.models.sessions[0].pushed.length).toBeGreaterThan(0);
  });

  it('a call track that is muted (enabled false) refuses to start and opens nothing', async () => {
    const call = new FakeTrack();
    call.enabled = false;
    const s = setup({ callTrack: call });
    await expect(s.dictation.start(s.on)).rejects.toThrow('Unmute to dictate');
    expect(s.openMic).not.toHaveBeenCalled();
    expect(s.models.sessions).toHaveLength(0);
    expect(processor.readers).toHaveLength(0);
  });

  it('muting the call track during a session stops it once with an error; the track is untouched', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    await begin(s);
    call.enabled = false;
    processor.readers[0].push(audioFrame([0.1]));
    await flush();
    expect(s.events.error).toHaveLength(1);
    expect((s.events.error[0] as Error).message).toBe('The microphone was muted');
    expect(s.models.sessions[0].closed).toBe(1);
    expect(call.stopped).toBe(0);
    expect(call.readyState).toBe('live');
    expect(call.enabled).toBe(false);
  });

  it('negative control: an enabled call track keeps running through more frames', async () => {
    const call = new FakeTrack();
    const s = setup({ callTrack: call });
    const h = await begin(s);
    processor.readers[0].push(audioFrame([0.1]));
    await flush();
    expect(s.events.error).toEqual([]);
    expect(s.models.sessions[0].closed).toBe(0);
    await h.stop();
  });

  it('a track dictation opened itself is not watched for mute', async () => {
    const s = setup();
    const h = await begin(s);
    s.opened[0].track.enabled = false;
    processor.readers[0].push(audioFrame([0.1]));
    await flush();
    expect(s.events.error).toEqual([]);
    await h.stop();
  });

  it('declares the sample rate of the first frame when it differs from the track setting', async () => {
    const s = setup();
    await (await begin(s, audioFrame([0, 0], 44_100))).stop();
    expect(s.models.openOptions[0]).toMatchObject({ sampleRate: 44_100 });
  });

  it('negative control: a frame with no rate keeps the track setting', async () => {
    const s = setup();
    await (await begin(s, audioFrame([0, 0]))).stop();
    expect(s.models.openOptions[0]).toMatchObject({ sampleRate: 48_000 });
  });

  it('stop() during start releases what start opened', async () => {
    // The caller cannot stop before it has a handle; the element drops a
    // handle that arrives after it went away, by calling stop() on it.
    const s = setup();
    const h = await begin(s);
    await h.stop();
    expect(s.opened[0].released).toBe(1);
    expect(s.models.sessions[0].closed).toBe(1);
  });

  it('never logs or writes dictated text to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const s = setup();
    const h = await begin(s);
    s.models.sessions[0].final('secret words');
    s.models.sessions[0].partial('secret par');
    await h.stop();
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret');
      spy.mockRestore();
    }
  });

  describe('a pending start can be cancelled', () => {
    const isAbort = (e: unknown) => (e as Error).name === 'AbortError';

    it('negative control: with no abort, a track that delivers no frame holds the mic and blocks a new start', async () => {
      const s = setup();
      void s.dictation.start(s.on).catch(() => undefined);
      await flush();
      expect(s.opened[0].released).toBe(0);
      await expect(s.dictation.start(s.on)).rejects.toThrow('already running');
    });

    it('abort while waiting for the first frame releases the mic once, rejects, and a new start can run', async () => {
      const s = setup();
      const ac = new AbortController();
      const started = s.dictation.start(s.on, { signal: ac.signal });
      const outcome = started.then(() => undefined, e => e);
      await flush();
      ac.abort();
      expect(isAbort(await outcome)).toBe(true);
      expect(s.opened[0].released).toBe(1);
      expect(processor.readers[0].cancelled).toBe(1);
      expect(s.models.sessions).toHaveLength(0);
      const h = await begin(s);
      await h.stop();
      expect(s.opened[1].released).toBe(1);
    });

    it('an already aborted signal opens nothing', async () => {
      const s = setup();
      const ac = new AbortController();
      ac.abort();
      await expect(s.dictation.start(s.on, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(s.openMic).not.toHaveBeenCalled();
    });

    it('abort while capabilities() never resolves rejects and leaves the dictation free', async () => {
      const s = setup({ models: fakeLocalModels({ capabilitiesGate: new Promise(() => {}) }) });
      const ac = new AbortController();
      const outcome = s.dictation.start(s.on, { signal: ac.signal }).then(() => undefined, e => e);
      await flush();
      ac.abort();
      expect(isAbort(await outcome)).toBe(true);
      expect(s.openMic).not.toHaveBeenCalled();
      const ac2 = new AbortController();
      const second = s.dictation.start(s.on, { signal: ac2.signal }).then(() => undefined, e => e);
      await flush();
      ac2.abort();
      expect(isAbort(await second)).toBe(true);
    });

    it('abort while openMic() is pending releases the mic when it arrives', async () => {
      const models = fakeLocalModels();
      let arrive!: () => void;
      let released = 0;
      const d = hearthDictationFor({
        localModels: models.api,
        micDeviceTrack: () => undefined,
        openMic: () =>
          new Promise(r => {
            arrive = () => r({ track: new FakeTrack() as unknown as MediaStreamTrack, release: () => void (released += 1) });
          }),
        transcriptionRunning: () => false,
      })!;
      const ac = new AbortController();
      const outcome = d.start({ interim() {}, final() {}, error() {} }, { signal: ac.signal }).then(() => undefined, e => e);
      await flush();
      ac.abort();
      expect(isAbort(await outcome)).toBe(true);
      arrive();
      await flush();
      expect(released).toBe(1);
    });

    it('abort while openSession() never resolves releases the mic; the late session is closed when it arrives', async () => {
      let open!: () => void;
      const s = setup({ models: fakeLocalModels({ openGate: new Promise<void>(r => (open = r)) }) });
      const ac = new AbortController();
      const outcome = s.dictation.start(s.on, { signal: ac.signal }).then(() => undefined, e => e);
      await flush();
      processor.readers[0].push(audioFrame([0, 0]));
      await flush();
      expect(s.opened[0].released).toBe(0);
      ac.abort();
      expect(isAbort(await outcome)).toBe(true);
      expect(s.opened[0].released).toBe(1);
      open();
      await flush();
      expect(s.models.sessions).toHaveLength(1);
      expect(s.models.sessions[0].closed).toBe(1);
    });

    it('a track that ends during the first-frame wait gives the microphone error and releases', async () => {
      const s = setup();
      const outcome = s.dictation.start(s.on).then(() => undefined, e => e);
      await flush();
      s.opened[0].track.end();
      expect(((await outcome) as Error).message).toBe('The microphone stopped');
      expect(s.opened[0].released).toBe(1);
      const h = await begin(s);
      await h.stop();
    });

    it('a stream error while waiting for the first frame is reported as the microphone, not the speech service', async () => {
      const s = setup();
      const outcome = s.dictation.start(s.on).then(() => undefined, e => e);
      await flush();
      processor.readers[0].fail(new Error('stream broke'));
      expect(((await outcome) as Error).message).toBe('The microphone stopped');
      expect(s.opened[0].released).toBe(1);
    });
  });

    describe('an abort in the microtasks right after a host promise settles (final review C3)', () => {
      const microtasks = async (k: number) => {
        for (let i = 0; i < k; i++) await Promise.resolve();
      };

      it.each([0, 1, 2, 3, 4, 5, 6])('after openMic resolves, abort %i microtasks later: the mic is released once', async k => {
        const models = fakeLocalModels();
        let arrive!: () => void;
        let released = 0;
        const d = hearthDictationFor({
          localModels: models.api,
          micDeviceTrack: () => undefined,
          openMic: () =>
            new Promise(r => {
              arrive = () =>
                r({ track: new FakeTrack() as unknown as MediaStreamTrack, release: () => void (released += 1) });
            }),
          transcriptionRunning: () => false,
        })!;
        const ac = new AbortController();
        const outcome = d.start({ interim() {}, final() {}, error() {} }, { signal: ac.signal }).then(
          handle => handle,
          () => undefined,
        );
        await flush();
        arrive();
        await microtasks(k);
        ac.abort();
        const handle = await outcome;
        await handle?.stop();
        await flush();
        expect(released).toBe(1);
        expect(models.sessions.every(x => x.closed === 1)).toBe(true);
      });

      it.each([0, 1, 2, 3, 4, 5, 6])(
        'after openSession resolves, abort %i microtasks later: start rejects, the mic is released once and the session closed once',
        async k => {
          const s = setup();
          const session = new FakeSession();
          let arrive!: () => void;
          (s.models.api.asr as { openSession: unknown }).openSession = () =>
            new Promise(r => (arrive = () => r(session)));
          const ac = new AbortController();
          const outcome = s.dictation.start(s.on, { signal: ac.signal }).then(
            handle => handle,
            () => undefined,
          );
          await flush();
          processor.readers[0].push(audioFrame([0, 0]));
          await flush();
          arrive();
          await microtasks(k);
          // Start's body has returned once the running session subscribed to finals.
          const abortedBeforeStartResolved = session.finalCbs.size === 0;
          ac.abort();
          const handle = await outcome;
          // A start that resolved after the abort hands over a mic and a session nobody asked for.
          if (abortedBeforeStartResolved) expect(handle).toBeUndefined();
          await handle?.stop();
          await flush();
          expect(s.opened[0].released).toBe(1);
          expect(session.closed).toBe(1);
        },
      );
    });
  });
