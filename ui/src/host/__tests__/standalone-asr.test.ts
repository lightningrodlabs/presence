/**
 * `standaloneAsr` over a fake bridge: the `localModels` surface and the
 * speech model list, as `asr.rs` serializes them.
 */
import { describe, expect, it } from 'vitest';
import { ASR_IDLE_UNLOAD_MS, SPEECH_MODEL_CHANGED, capabilitiesOf, standaloneAsr, type AsrBridge } from '../standalone-asr';
import type { Clock } from '../../clock';

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set(nextId, { at: now + ms, fn });
      return nextId++;
    },
    clearTimeout: id => {
      if (id !== undefined) timers.delete(id);
    },
    setInterval: () => 0,
    clearInterval: () => undefined,
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  return { clock, advance, pending: () => timers.size };
}

function fakeBridge(initial: { model: string | null } = { model: 'base.en-q5_1' }) {
  let model = initial.model;
  const calls: Array<{ cmd: string; args?: unknown; options?: unknown }> = [];
  let warmUpFails = false;
  const bridge: AsrBridge = {
    async invoke(cmd, args, options) {
      calls.push({ cmd, args, options });
      switch (cmd) {
        case 'asr_status':
          return {
            model,
            latency_tier: model ? 'ok' : null,
            languages: model ? ['en'] : [],
            state: 'idle',
          };
        case 'asr_warm_up':
          if (warmUpFails) throw 'could not load base.en-q5_1';
          return null;
        case 'asr_transcribe':
          return { segments: [{ text: 'hi', t_start: 10, t_end: 250 }], lang: null, infer_ms: 5, model };
        case 'asr_set_active_model':
          model = (args as { id: string | null }).id;
          return null;
        case 'asr_remove_model':
          if ((args as { id: string }).id === model) model = null;
          return null;
        case 'asr_models':
          return [
            {
              id: 'base.en-q5_1',
              size_bytes: 59_721_011,
              latency_tier: 'ok',
              english_only: true,
              installed: true,
              active: model === 'base.en-q5_1',
              downloading: null,
              download_error: null,
            },
            {
              id: 'tiny-q5_1',
              size_bytes: 32_152_673,
              latency_tier: 'fast',
              english_only: false,
              installed: false,
              active: false,
              downloading: 1000,
              download_error: null,
            },
          ];
        default:
          return null;
      }
    },
  };
  return { bridge, calls, of: (cmd: string) => calls.filter(c => c.cmd === cmd), failWarmUp: () => (warmUpFails = true) };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('capabilities', () => {
  it('available iff a model is chosen', () => {
    expect(capabilitiesOf({ model: null, latency_tier: null, languages: ['en'], state: 'idle' }).asr).toEqual({
      available: false,
      languages: [],
      streaming: false,
      model: '',
      latencyTier: 'ok',
    });
    expect(
      capabilitiesOf({ model: 'tiny-q5_1', latency_tier: 'fast', languages: ['en', 'de'], state: 'ready' }).asr
    ).toEqual({ available: true, languages: ['en', 'de'], streaming: false, model: 'tiny-q5_1', latencyTier: 'fast' });
  });

  it('reads the status each time, so a model chosen later shows', async () => {
    const b = fakeBridge({ model: null });
    const { localModels, speechModels } = standaloneAsr({ bridge: b.bridge, clock: fakeClock().clock });
    expect((await localModels.capabilities()).asr.available).toBe(false);
    await speechModels.setActive('base.en-q5_1');
    expect((await localModels.capabilities()).asr.available).toBe(true);
  });
});

describe('sessions', () => {
  it('openSession loads the model first, and rejects without one or when it cannot load', async () => {
    const none = fakeBridge({ model: null });
    await expect(standaloneAsr({ bridge: none.bridge, clock: fakeClock().clock }).localModels.asr.openSession()).rejects.toThrow(
      /no speech model/
    );
    expect(none.of('asr_warm_up')).toHaveLength(0);

    const broken = fakeBridge();
    broken.failWarmUp();
    await expect(
      standaloneAsr({ bridge: broken.bridge, clock: fakeClock().clock }).localModels.asr.openSession()
    ).rejects.toBe('could not load base.en-q5_1');

    const ok = fakeBridge();
    await standaloneAsr({ bridge: ok.bridge, clock: fakeClock().clock }).localModels.asr.openSession();
    expect(ok.of('asr_warm_up')).toHaveLength(1);
  });

  it('an utterance crosses the bridge once, as raw 16 kHz PCM16 bytes with the language header', async () => {
    const b = fakeBridge();
    const { localModels } = standaloneAsr({ bridge: b.bridge, clock: fakeClock().clock });
    const session = await localModels.asr.openSession({ sampleRate: 48_000, language: 'en' });
    const finals: unknown[] = [];
    session.onFinal(f => finals.push(f));
    await session.pushAudio(new Int16Array(4800).fill(8000), true);
    await settle();
    const [call] = b.of('asr_transcribe');
    expect(call.args).toBeInstanceOf(Uint8Array);
    expect((call.args as Uint8Array).byteLength).toBe(1600 * 2);
    expect(call.options).toEqual({ headers: { 'x-asr-language': 'en' } });
    expect(finals).toEqual([{ text: 'hi', tStart: 10, tEnd: 250, lang: undefined }]);
  });

  it('no language means no header: whisper detects it', async () => {
    const b = fakeBridge();
    const session = await standaloneAsr({ bridge: b.bridge, clock: fakeClock().clock }).localModels.asr.openSession();
    await session.pushAudio(new Int16Array(1600).fill(8000), true);
    await settle();
    expect(b.of('asr_transcribe')[0].options).toBeUndefined();
  });

  it('the model is unloaded once no session was open for the idle time, and not while one is', async () => {
    const b = fakeBridge();
    const c = fakeClock();
    const { localModels } = standaloneAsr({ bridge: b.bridge, clock: c.clock });
    const first = await localModels.asr.openSession();
    const second = await localModels.asr.openSession();
    await first.close();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(0);
    await second.close();
    c.advance(ASR_IDLE_UNLOAD_MS - 1);
    expect(b.of('asr_unload')).toHaveLength(0);
    // A session opened inside the idle time keeps the model.
    const third = await localModels.asr.openSession();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(0);
    await third.close();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(1);
  });

  it('a warm-up that no session follows (a declined request) unloads after the idle time', async () => {
    const b = fakeBridge();
    const c = fakeClock();
    const { localModels } = standaloneAsr({ bridge: b.bridge, clock: c.clock });
    await localModels.asr.warmUp();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(1);
  });

  it('a warm-up during a session does not arm the unload', async () => {
    const b = fakeBridge();
    const c = fakeClock();
    const { localModels } = standaloneAsr({ bridge: b.bridge, clock: c.clock });
    const session = await localModels.asr.openSession();
    await localModels.asr.warmUp();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(0);
    await session.close();
  });

  it('an open disarms the unload before it awaits anything, so the unload cannot land during the open', async () => {
    const b = fakeBridge();
    const c = fakeClock();
    const { localModels } = standaloneAsr({ bridge: b.bridge, clock: c.clock });
    await (await localModels.asr.openSession()).close();
    expect(c.pending()).toBe(1);
    const opening = localModels.asr.openSession();
    // Synchronously, before the open's first await settles.
    expect(c.pending()).toBe(0);
    c.advance(ASR_IDLE_UNLOAD_MS);
    await (await opening).close();
    expect(b.of('asr_unload')).toHaveLength(0);
  });

  it('a failed open arms the unload again', async () => {
    const b = fakeBridge();
    const c = fakeClock();
    const { localModels } = standaloneAsr({ bridge: b.bridge, clock: c.clock });
    b.failWarmUp();
    await expect(localModels.asr.openSession()).rejects.toBeDefined();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(1);
  });

  it('dispose stops the idle timer, so a replaced host does not unload under the next one', async () => {
    const b = fakeBridge();
    const c = fakeClock();
    const asr = standaloneAsr({ bridge: b.bridge, clock: c.clock });
    await (await asr.localModels.asr.openSession()).close();
    asr.dispose();
    c.advance(ASR_IDLE_UNLOAD_MS);
    expect(b.of('asr_unload')).toHaveLength(0);
  });

  it('status maps the three states and reads anything else as idle', async () => {
    const bridge: AsrBridge = { invoke: async () => ({ model: 'x', latency_tier: 'ok', languages: [], state: 'ready' }) };
    expect(await standaloneAsr({ bridge, clock: fakeClock().clock }).localModels.asr.status()).toBe('ready');
    const odd: AsrBridge = { invoke: async () => ({ model: 'x', latency_tier: 'ok', languages: [], state: 'weird' }) };
    expect(await standaloneAsr({ bridge: odd, clock: fakeClock().clock }).localModels.asr.status()).toBe('idle');
  });
});

describe('the speech model list', () => {
  it('maps the Rust rows', async () => {
    const { speechModels } = standaloneAsr({ bridge: fakeBridge().bridge, clock: fakeClock().clock });
    expect(await speechModels.list()).toEqual([
      {
        id: 'base.en-q5_1',
        sizeBytes: 59_721_011,
        latencyTier: 'ok',
        englishOnly: true,
        installed: true,
        active: true,
        downloading: undefined,
        downloadError: undefined,
      },
      {
        id: 'tiny-q5_1',
        sizeBytes: 32_152_673,
        latencyTier: 'fast',
        englishOnly: false,
        installed: false,
        active: false,
        downloading: 1000,
        downloadError: undefined,
      },
    ]);
  });

  it('choosing another model, or removing the active one, ends open sessions as Moss does', async () => {
    for (const change of ['setActive', 'remove'] as const) {
      const b = fakeBridge();
      const { localModels, speechModels } = standaloneAsr({ bridge: b.bridge, clock: fakeClock().clock });
      const session = await localModels.asr.openSession();
      const errors: string[] = [];
      session.onError(e => errors.push(e.message));
      if (change === 'setActive') await speechModels.setActive('tiny-q5_1');
      else await speechModels.remove('base.en-q5_1');
      expect(errors).toEqual([SPEECH_MODEL_CHANGED]);
    }
  });

  it('choosing the same model, or removing another one, leaves sessions open', async () => {
    const b = fakeBridge();
    const { localModels, speechModels } = standaloneAsr({ bridge: b.bridge, clock: fakeClock().clock });
    const session = await localModels.asr.openSession();
    const errors: string[] = [];
    session.onError(e => errors.push(e.message));
    await speechModels.setActive('base.en-q5_1');
    await speechModels.remove('tiny-q5_1');
    expect(errors).toEqual([]);
  });
});
