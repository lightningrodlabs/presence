/**
 * @vitest-environment jsdom
 *
 * The filmstrip sender keeps at most one clip in flight (spec
 * 2026-11-19, D1). Without the cap, clips queue on the conductor's one
 * ordered stream and the receiver's delay grows without limit; voice
 * waits behind them. A dropped clip consumes no seq, so a seq gap at the
 * receiver still means loss on the path.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { readable } from 'svelte/store';
import {
  filmstripController,
  FILMSTRIP_SEND_STALL_MS,
  __setMaxSendsInFlightForTest,
} from '../video-filmstrip';
import { voiceController } from '../voice';
import { SendTimings, signalsSendTimings, SEND_TIMINGS_MAX_SAMPLES } from '../send-timing';
import type { StreamsStore } from '../../../streams-store';

const PEER = 'uhCAkFakePeerPubKeyB64_____________________________';

type Pending = { body: string; resolve: () => void };

function makeFakeStore() {
  const pending: Pending[] = [];
  let now = 1000;
  const store = {
    logger: { logCustomMessage: () => {} },
    clock: { now: () => now },
    _signalsTargets: readable(new Set([PEER])),
    signalsCadence: () => ({ mode: 'full' }),
    voiceBatchEligible: () => true,
    sendModuleData: (_m: string, body: string) =>
      new Promise<void>(resolve => pending.push({ body, resolve })),
  } as unknown as StreamsStore;
  return {
    store,
    pending,
    advance: (ms: number) => { now += ms; },
  };
}

function deliverClip() {
  (filmstripController as any)._onWorkerMessage({
    data: {
      type: 'clip',
      bytes: new Uint8Array([1, 2, 3]).buffer,
      w: 64, h: 48, n: 1, p: 167, t0: 0, capturedAt: 0,
    },
  });
}

const seqOf = (p: Pending) => JSON.parse(p.body).seq as number;
const flush = () => new Promise(r => setTimeout(r, 0));

describe('filmstrip send cap', () => {
  let fake: ReturnType<typeof makeFakeStore>;

  beforeEach(() => {
    fake = makeFakeStore();
    (filmstripController as any).store = fake.store;
    (filmstripController as any)._clock = fake.store.clock;
    // `bind` is what resets the clip number; this suite sets the store directly.
    (filmstripController as any).seq = 0;
    signalsSendTimings.drain();
  });

  afterEach(async () => {
    __setMaxSendsInFlightForTest(1);
    fake.pending.forEach(p => p.resolve());
    await flush();
    await filmstripController.stopCapture();
    (filmstripController as any).store = null;
  });

  test('a second clip while one is in flight is dropped', () => {
    deliverClip();
    deliverClip();
    expect(fake.pending).toHaveLength(1);
  });

  test('a dropped clip consumes no seq', async () => {
    deliverClip();
    deliverClip(); // dropped
    fake.pending[0].resolve();
    await flush();
    deliverClip();
    expect(fake.pending.map(seqOf)).toEqual([0, 1]);
  });

  test('the slot frees when the send settles', async () => {
    deliverClip();
    fake.pending[0].resolve();
    await flush();
    deliverClip();
    expect(fake.pending).toHaveLength(2);
  });

  test('a stalled send is abandoned after FILMSTRIP_SEND_STALL_MS', () => {
    deliverClip();
    fake.advance(FILMSTRIP_SEND_STALL_MS + 1);
    deliverClip();
    expect(fake.pending).toHaveLength(2);
    expect((filmstripController as any)._droppedThisWindow).toBe(1);
  });

  test('negative control: with the cap off, both clips queue', () => {
    __setMaxSendsInFlightForTest(Infinity);
    deliverClip();
    deliverClip();
    expect(fake.pending).toHaveLength(2);
  });

  test('a settled clip send is timed', async () => {
    deliverClip();
    fake.advance(40);
    fake.pending[0].resolve();
    await flush();
    const { filmstrip } = signalsSendTimings.drain();
    expect(filmstrip).toHaveLength(1);
    expect(filmstrip[0].awaitMs).toBe(40);
    expect(filmstrip[0].bytes).toBe(fake.pending[0].body.length);
  });
});

describe('SendTimings', () => {
  test('records a settled send and empties on drain', async () => {
    const t = new SendTimings();
    let now = 0;
    let resolve!: () => void;
    const done = t.timeSend('voice', 120, () => now, new Promise<void>(r => (resolve = r)));
    now = 7;
    resolve();
    await done;
    expect(t.drain().voice).toEqual([{ bytes: 120, awaitMs: 7 }]);
    expect(t.drain()).toEqual({ voice: [], filmstrip: [] });
  });

  test('a rejected send is timed too', async () => {
    const t = new SendTimings();
    await t.timeSend('filmstrip', 10, () => 0, Promise.reject(new Error('x')));
    expect(t.drain().filmstrip).toHaveLength(1);
  });
});

describe('voice sends are timed', () => {
  afterEach(() => {
    (voiceController as any).store = null;
  });

  test('a voice batch send lands in the shared timings', async () => {
    const fake = makeFakeStore();
    (voiceController as any).store = fake.store;
    (voiceController as any)._clock = fake.store.clock;
    (voiceController as any).batchBuffer = [];
    signalsSendTimings.drain();
    const chunk = { byteLength: 1, copyTo: () => {}, timestamp: 0, type: 'key' };
    for (let i = 0; i < 3; i++) (voiceController as any).handleEncodedChunk(chunk);
    expect(fake.pending).toHaveLength(1);
    fake.pending[0].resolve();
    await flush();
    expect(signalsSendTimings.drain().voice).toHaveLength(1);
  });
});

describe('final review F3: send timings stay bounded and do not leak across captures', () => {
  test('SendTimings keeps at most SEND_TIMINGS_MAX_SAMPLES per kind', async () => {
    const t = new SendTimings();
    for (let i = 0; i < SEND_TIMINGS_MAX_SAMPLES + 50; i++) {
      await t.timeSend('voice', 1, () => 0, Promise.resolve());
    }
    expect(t.drain().voice).toHaveLength(SEND_TIMINGS_MAX_SAMPLES);
  });
});
