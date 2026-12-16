/**
 * The AudioWorklet reader transcription uses where the browser has no
 * `MediaStreamTrackProcessor` (WebKit), over a fake `VoiceCapture`.
 */
import { describe, expect, it } from 'vitest';
import { TRACK_READER_MAX_QUEUED_FRAMES, workletTrackReader, type PcmCapture } from '../track-pcm-reader';

function fakeCapture(startResult: boolean | Error = true) {
  let onFrame: ((pcm: Float32Array, ts: number) => void) | undefined;
  let stops = 0;
  const started: Array<{ ctx: unknown; track: unknown; moduleUrl: string }> = [];
  let resolveStart!: () => void;
  const gate = new Promise<void>(r => (resolveStart = r));
  const capture: PcmCapture = {
    async start(ctx, track, cb, moduleUrl) {
      started.push({ ctx, track, moduleUrl });
      onFrame = cb;
      await gate;
      if (startResult instanceof Error) throw startResult;
      return startResult;
    },
    stop() {
      stops++;
    },
  };
  return {
    capture,
    started,
    stops: () => stops,
    finishStart: async () => {
      resolveStart();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
    frame: (value: number, length = 960) => onFrame!(new Float32Array(length).fill(value), 0),
  };
}

const ctx = {} as AudioContext;
const track = {} as MediaStreamTrack;

describe('workletTrackReader', () => {
  it('starts the capture on the given context and track, and a frame resolves a waiting read', async () => {
    const c = fakeCapture();
    const reader = workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'worklet.js' });
    expect(c.started).toEqual([{ ctx, track, moduleUrl: 'worklet.js' }]);
    await c.finishStart();
    const pending = reader.read();
    c.frame(0.25);
    const { done, value } = await pending;
    expect(done).toBe(false);
    expect(value!.numberOfFrames).toBe(960);
    // The shape `audioDataToPcm16` reads: copyTo with AudioData's options.
    const dst = new Float32Array(960);
    value!.copyTo(dst, { planeIndex: 0, format: 'f32-planar' });
    expect(dst[0]).toBe(0.25);
    expect(dst[959]).toBe(0.25);
    value!.close();
  });

  it('frames that arrive before a read wait in order, and the oldest is dropped past the bound', async () => {
    const c = fakeCapture();
    const reader = workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'w' });
    await c.finishStart();
    for (let i = 0; i < TRACK_READER_MAX_QUEUED_FRAMES + 2; i++) c.frame(i);
    const first = new Float32Array(1);
    (await reader.read()).value!.copyTo(first);
    expect(first[0]).toBe(2);
    const second = new Float32Array(1);
    (await reader.read()).value!.copyTo(second);
    expect(second[0]).toBe(3);
  });

  it('cancel stops the capture once, ends waiting reads, and later frames and reads give nothing', async () => {
    const c = fakeCapture();
    const reader = workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'w' });
    await c.finishStart();
    const pending = reader.read();
    await reader.cancel();
    expect(await pending).toEqual({ done: true });
    expect(c.stops()).toBe(1);
    c.frame(1);
    expect(await reader.read()).toEqual({ done: true });
    await reader.cancel();
    expect(c.stops()).toBe(1);
  });

  it('a capture that cannot start ends the reader (resolved false or rejected)', async () => {
    for (const result of [false, new Error('addModule failed')] as const) {
      const c = fakeCapture(result);
      const reader = workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'w' });
      const pending = reader.read();
      await c.finishStart();
      expect(await pending).toEqual({ done: true });
    }
  });

  it('a capture that cannot start says so once; one cancelled before it started does not', async () => {
    for (const result of [false, new Error('addModule failed')] as const) {
      const c = fakeCapture(result);
      let failed = 0;
      workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'w', onStartFailed: () => failed++ });
      await c.finishStart();
      expect(failed).toBe(1);
    }
    const c = fakeCapture(false);
    let failed = 0;
    const reader = workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'w', onStartFailed: () => failed++ });
    await reader.cancel();
    await c.finishStart();
    expect(failed).toBe(0);
    // A capture that started reports nothing.
    const ok = fakeCapture(true);
    let okFailed = 0;
    workletTrackReader({ ctx, track, capture: ok.capture, moduleUrl: 'w', onStartFailed: () => okFailed++ });
    await ok.finishStart();
    expect(okFailed).toBe(0);
  });

  it('a cancel before the capture has started still leaves no capture graph behind', async () => {
    const c = fakeCapture();
    const reader = workletTrackReader({ ctx, track, capture: c.capture, moduleUrl: 'w' });
    await reader.cancel();
    const stopsAtCancel = c.stops();
    await c.finishStart();
    // The start that completed after the cancel is stopped again.
    expect(c.stops()).toBeGreaterThan(stopsAtCancel);
  });
});
