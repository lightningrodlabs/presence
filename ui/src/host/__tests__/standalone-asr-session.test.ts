/**
 * The stand-alone app's speech session against a fake engine. The rules are
 * those of Moss's session (`src/main/asr/session.ts`), whose copy this is.
 */
import { describe, expect, it } from 'vitest';
import type { AsrFinalEvent } from '@theweave/api';
import { StandaloneAsrSession, type AsrEngine, type AsrEngineResult } from '../standalone-asr-session';

const RATE = 16_000;
const chunkMs = 100;
const loud = () => new Int16Array((RATE * chunkMs) / 1000).fill(8000);
const quiet = () => new Int16Array((RATE * chunkMs) / 1000).fill(0);

function fakeEngine() {
  const calls: Array<{ samples: number; language?: string }> = [];
  const pending: Array<{ resolve: (r: AsrEngineResult) => void; reject: (e: Error) => void }> = [];
  const engine: AsrEngine = {
    transcribe(pcm, opts) {
      calls.push({ samples: pcm.length, language: opts.language });
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
  };
  const answer = async (text: string, tStart = 0, tEnd = 100) => {
    pending.shift()!.resolve({ segments: text ? [{ text, tStart, tEnd }] : [] });
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const fail = async (message: string) => {
    pending.shift()!.reject(new Error(message));
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { engine, calls, answer, fail, pending };
}

function open(opts: ConstructorParameters<typeof StandaloneAsrSession>[3] = {}) {
  const e = fakeEngine();
  let closes = 0;
  const session = new StandaloneAsrSession('s1', e.engine, () => closes++, { sampleRate: RATE, ...opts });
  const finals: AsrFinalEvent[] = [];
  const errors: Error[] = [];
  session.onFinal(f => finals.push(f));
  session.onError(err => errors.push(err));
  return { ...e, session, finals, errors, closes: () => closes };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('when an utterance is committed', () => {
  it('speech followed by the silence window commits; the push does not wait for the decode', async () => {
    const t = open({ vadSilenceMs: 300 });
    await t.session.pushAudio(loud());
    await t.session.pushAudio(loud());
    await t.session.pushAudio(quiet());
    await t.session.pushAudio(quiet());
    expect(t.calls).toHaveLength(0);
    await t.session.pushAudio(quiet()); // 300 ms of silence
    await settle();
    expect(t.calls).toEqual([{ samples: 5 * 1600, language: undefined }]);
    expect(t.finals).toHaveLength(0); // the decode is still running
    await t.answer('hello', 0, 200);
    expect(t.finals).toEqual([{ text: 'hello', tStart: 0, tEnd: 200, lang: undefined }]);
  });

  it('silence alone is never sent, and only two seconds of it are kept ahead of speech', async () => {
    const t = open();
    for (let i = 0; i < 50; i++) await t.session.pushAudio(quiet()); // 5 s
    await settle();
    expect(t.calls).toHaveLength(0);
    await t.session.pushAudio(loud());
    await t.session.pushAudio(new Int16Array(0), true);
    await settle();
    // 2 s of pre-roll and the speech chunk.
    expect(t.calls[0].samples).toBe(21 * 1600);
    // The dropped 3 s still count on the session clock.
    await t.answer('late', 2000, 2100);
    expect(t.finals[0].tStart).toBe(3000 + 2000);
  });

  it('the caller ends an utterance with endOfUtterance, and an empty push with nothing buffered is a no-op', async () => {
    const t = open();
    await t.session.pushAudio(new Int16Array(0), true);
    await t.session.pushAudio(loud(), true);
    await settle();
    expect(t.calls).toHaveLength(1);
  });

  it('maxBufferMs commits speech that never pauses', async () => {
    const t = open({ maxBufferMs: 500 });
    for (let i = 0; i < 5; i++) await t.session.pushAudio(loud());
    await settle();
    expect(t.calls).toEqual([{ samples: 5 * 1600, language: undefined }]);
  });

  it('with vad off only the caller and the cap commit, and silence is kept', async () => {
    const t = open({ vad: false });
    for (let i = 0; i < 30; i++) await t.session.pushAudio(quiet());
    await settle();
    expect(t.calls).toHaveLength(0);
    await t.session.pushAudio(new Int16Array(0), true);
    await settle();
    expect(t.calls[0].samples).toBe(30 * 1600);
  });
});

describe('what the engine is given', () => {
  it('48 kHz audio arrives as 16 kHz, with the session language', async () => {
    const t = open({ sampleRate: 48_000, language: 'en' });
    await t.session.pushAudio(new Int16Array(4800).fill(8000), true);
    await settle();
    expect(t.calls).toEqual([{ samples: 1600, language: 'en' }]);
  });

  it('decodes run one at a time and finals keep the audio order, placed on the session clock', async () => {
    const t = open();
    await t.session.pushAudio(loud(), true);
    await t.session.pushAudio(loud(), true);
    await settle();
    expect(t.calls).toHaveLength(1); // the second waits for the first
    await t.answer('one', 0, 100);
    expect(t.calls).toHaveLength(2);
    await t.answer('two', 0, 100);
    expect(t.finals.map(f => [f.text, f.tStart])).toEqual([
      ['one', 0],
      ['two', 100],
    ]);
  });
});

describe('close and failure', () => {
  it('close commits what is buffered, delivers its final, then releases the engine once', async () => {
    const t = open();
    await t.session.pushAudio(loud());
    const closing = t.session.close();
    await settle();
    expect(t.calls).toHaveLength(1);
    expect(t.closes()).toBe(0);
    await t.answer('last');
    await closing;
    expect(t.finals.map(f => f.text)).toEqual(['last']);
    expect(t.closes()).toBe(1);
    await t.session.close();
    expect(t.closes()).toBe(1);
    await expect(t.session.pushAudio(loud())).rejects.toThrow(/closed/);
  });

  it('a failed decode is reported once, ends the session and releases the engine once', async () => {
    const t = open();
    await t.session.pushAudio(loud(), true);
    await t.session.pushAudio(loud(), true);
    await settle();
    await t.fail('decode failed');
    expect(t.errors.map(e => e.message)).toEqual(['decode failed']);
    expect(t.closes()).toBe(1);
    await settle();
    expect(t.calls).toHaveLength(1); // the queued batch is dropped
    await t.session.close();
    expect(t.closes()).toBe(1);
    // A listener that subscribes afterwards still hears it.
    const late: Error[] = [];
    t.session.onError(e => late.push(e));
    await settle();
    expect(late.map(e => e.message)).toEqual(['decode failed']);
  });

  it('abort drops buffered audio and a decode that returns afterwards emits nothing', async () => {
    const t = open();
    await t.session.pushAudio(loud(), true);
    await settle();
    await t.session.pushAudio(loud());
    t.session.abort(new Error('speech model changed'));
    expect(t.errors.map(e => e.message)).toEqual(['speech model changed']);
    await t.answer('too late');
    expect(t.finals).toHaveLength(0);
    expect(t.calls).toHaveLength(1);
    expect(t.closes()).toBe(1);
  });
});
