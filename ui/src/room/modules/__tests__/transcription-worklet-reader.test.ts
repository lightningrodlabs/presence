/**
 * Transcription where the browser has no `MediaStreamTrackProcessor` for
 * audio (WebKit: the stand-alone app on Linux, macOS and iOS). The pump
 * reads the DEVICE track through the AudioWorklet reader
 * (`track-pcm-reader.ts`) on MicSource's shared context.
 *
 * The rig is `transcription-device-track.test.ts`'s (the production
 * `MicSource` over fakes), with `workletTrackReader` replaced by a reader
 * the test feeds. The reader itself is tested in `track-pcm-reader.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from '@holochain-open-dev/stores';

const readers = vi.hoisted(() => ({
  built: [] as Array<{ ctx: unknown; track: unknown; cancelled: boolean; feed: (n?: number) => Promise<void> }>,
}));

vi.mock('../track-pcm-reader', () => ({
  workletTrackReader: ({ ctx, track }: { ctx: unknown; track: unknown }) => {
    const waiting: Array<(r: { done: boolean; value?: unknown }) => void> = [];
    const entry = {
      ctx,
      track,
      cancelled: false,
      feed: async (frames = 960) => {
        waiting.shift()!({
          done: false,
          value: { numberOfFrames: frames, copyTo: (dst: Float32Array) => dst.fill(0.1), close: () => {} },
        });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      },
    };
    readers.built.push(entry);
    return {
      read: () => new Promise(resolve => waiting.push(resolve)),
      cancel: async () => {
        entry.cancelled = true;
        for (const resolve of waiting.splice(0)) resolve({ done: true });
      },
    };
  },
}));

import type { StreamsStore } from '../../../streams-store';
import { MicSource } from '../../../mic-source';
import { ManualClock } from '../../../clock.testing';
import { transcriptionController } from '../transcription';

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  onended: (() => void) | null = null;
  constructor(public kind: 'audio' | 'video', public label = '') {}
  getSettings() { return { sampleRate: 48_000 }; }
  stop(): void {
    if (this.readyState === 'ended') return;
    this.readyState = 'ended';
    this.onended?.();
  }
}
class FakeStream {
  constructor(private tracks: FakeTrack[]) {}
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
}
class FakeAudioContext {
  readonly sampleRate = 48000;
  state = 'running';
  createMediaStreamSource(stream: FakeStream) {
    return { stream, connect: () => {}, disconnect: () => {} };
  }
  createMediaStreamDestination() {
    return { stream: new FakeStream([new FakeTrack('audio', 'mixed')]), channelCount: 2 };
  }
  resume = async () => {};
  close = async () => {};
}

function rig(device: FakeTrack) {
  const clock = new ManualClock(1_000);
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: async () => new FakeStream([device]) } },
    configurable: true,
    writable: true,
  });
  (globalThis as any).MediaStream = FakeStream;
  (globalThis as any).AudioContext = FakeAudioContext;
  let deviceId: string | undefined;
  const mic = new MicSource({
    getDeviceId: () => deviceId,
    setDeviceId: id => { deviceId = id; },
    onTrackChange: () => {},
    onMutedChange: () => {},
    onLifecycleChange: () => {},
    onMixinDropped: () => {},
    now: () => clock.now(),
  });
  const pushed: Int16Array[] = [];
  const localModels = {
    capabilities: async () => ({ asr: { available: true } }),
    asr: {
      openSession: async () => ({
        sessionId: 's1',
        onFinal: () => () => {},
        onError: () => () => {},
        onPartial: () => () => {},
        pushAudio: async (pcm: Int16Array) => { if (pcm.length > 0) pushed.push(pcm); },
        close: async () => {},
      }),
    },
  };
  const store = {
    myPubKeyB64: 'me',
    clock,
    localModels,
    micSource: mic,
    _myModuleStates: writable({
      conversation: { moduleId: 'conversation', active: true, payload: JSON.stringify({ micMuted: false }), updatedAt: 1 },
    }),
    _transcriptLog: writable(new Map()),
    sendModuleData: async () => {},
  } as unknown as StreamsStore;
  return { mic, store, pushed };
}

describe('transcription without MediaStreamTrackProcessor (WebKit)', () => {
  const g = globalThis as any;
  const saved = { processor: g.MediaStreamTrackProcessor, worklet: g.AudioWorkletNode, window: g.window };

  beforeEach(() => {
    readers.built.length = 0;
    delete g.MediaStreamTrackProcessor;
    g.AudioWorkletNode = class {};
    if (!g.window) g.window = { setInterval: vi.fn(() => 1), clearInterval: vi.fn(), localStorage: { getItem: () => null } };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    transcriptionController.unbind();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    g.MediaStreamTrackProcessor = saved.processor;
    g.AudioWorkletNode = saved.worklet;
    g.window = saved.window;
    delete g.navigator;
    delete g.MediaStream;
    delete g.AudioContext;
    vi.restoreAllMocks();
  });

  it('reads the device track through the worklet reader on MicSource\'s context, and its frames reach the session', async () => {
    const device = new FakeTrack('audio', 'device');
    const r = rig(device);
    await r.mic.acquire({ id: 'capture-reconciler' });

    transcriptionController.bind(r.store);
    expect(await transcriptionController.startCapture()).toBe(true);
    await vi.waitFor(() => expect(get(transcriptionController.isCapturing)).toBe(true));

    expect(readers.built).toHaveLength(1);
    expect(readers.built[0].track).toBe(device);
    expect(readers.built[0].ctx).toBe(r.mic.ensureAudioContext());

    await readers.built[0].feed();
    expect(r.pushed).toHaveLength(1);
    expect(r.pushed[0]).toHaveLength(960);
    expect(get(transcriptionController.lastError)).toBeNull();
  });

  it('a muted microphone pushes nothing, as on the other reader', async () => {
    const device = new FakeTrack('audio', 'device');
    const r = rig(device);
    await r.mic.acquire({ id: 'capture-reconciler' });
    transcriptionController.bind(r.store);
    await transcriptionController.startCapture();
    await vi.waitFor(() => expect(readers.built).toHaveLength(1));
    device.enabled = false;
    await readers.built[0].feed();
    expect(r.pushed).toHaveLength(0);
  });

  it('stopping cancels the reader', async () => {
    const device = new FakeTrack('audio', 'device');
    const r = rig(device);
    await r.mic.acquire({ id: 'capture-reconciler' });
    transcriptionController.bind(r.store);
    await transcriptionController.startCapture();
    await vi.waitFor(() => expect(readers.built).toHaveLength(1));
    await transcriptionController.stopCapture();
    expect(readers.built[0].cancelled).toBe(true);
  });

  it('with neither MediaStreamTrackProcessor nor AudioWorklet, capture does not start and says why', async () => {
    delete g.AudioWorkletNode;
    const r = rig(new FakeTrack('audio', 'device'));
    transcriptionController.bind(r.store);
    expect(await transcriptionController.startCapture()).toBe(false);
    expect(get(transcriptionController.lastError)).toMatch(/does not support/);
    expect(readers.built).toHaveLength(0);
  });
});
