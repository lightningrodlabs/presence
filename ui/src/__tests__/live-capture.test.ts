import { describe, it, expect } from 'vitest';
import {
  LIVE_AUDIO_HEARTBEAT_MS,
  LiveCapture,
  coverRect,
  decideLivePublishing,
  type CaptureTimers,
  type LiveCaptureDeps,
  type SamplerLike,
  type VoiceCaptureLike,
} from '../live-capture';
import { MEDIA_LIVE_WINDOW_MS } from '../presence-policy';
import { LIVE_VIDEO } from '../live-link-policy';
import { i420Bytes } from '../live-frames';
import { ManualClock } from '../clock.testing';
import { FakeLiveSession } from '../store-deps.testing';
import type { RawVideoFrame } from '../host/live-media';

const settle = () => new Promise<void>(r => setTimeout(r, 0));

describe('decideLivePublishing', () => {
  const base = {
    sessionOpen: true,
    anyLiveAttempt: true,
    micOutputWanted: true,
    cameraWantedAndLive: true,
  };
  const table: Array<[string, Partial<typeof base>, ReturnType<typeof decideLivePublishing>]> = [
    [
      'no session',
      { sessionOpen: false },
      { audio: false, audioSource: 'mic', video: false, reason: 'no-session' },
    ],
    [
      'no live attempt',
      { anyLiveAttempt: false },
      { audio: false, audioSource: 'mic', video: false, reason: 'no-live-attempt' },
    ],
    [
      'publishing with the microphone and the camera',
      {},
      { audio: true, audioSource: 'mic', video: true, reason: 'publishing' },
    ],
    [
      'publishing without a microphone output: silent audio, still audio',
      { micOutputWanted: false },
      { audio: true, audioSource: 'silence', video: true, reason: 'publishing' },
    ],
    [
      'publishing without a camera',
      { cameraWantedAndLive: false },
      { audio: true, audioSource: 'mic', video: false, reason: 'publishing' },
    ],
    [
      'camera wanted and live but no live attempt gives video false',
      { anyLiveAttempt: false, cameraWantedAndLive: true },
      { audio: false, audioSource: 'mic', video: false, reason: 'no-live-attempt' },
    ],
  ];
  for (const [name, patch, want] of table) {
    it(name, () => {
      expect(decideLivePublishing({ ...base, ...patch })).toEqual(want);
    });
  }
});

describe('the heartbeat interval', () => {
  it('is one second and under the media-flowing window', () => {
    expect(LIVE_AUDIO_HEARTBEAT_MS).toBe(1000);
    expect(LIVE_AUDIO_HEARTBEAT_MS).toBeLessThan(MEDIA_LIVE_WINDOW_MS);
  });
});

describe('coverRect', () => {
  const table: Array<[string, [number, number], { dx: number; dy: number; dw: number; dh: number }]> =
    [
      ['same ratio', [1280, 720], { dx: 0, dy: 0, dw: 640, dh: 360 }],
      ['taller source is cropped top and bottom', [640, 480], { dx: 0, dy: -60, dw: 640, dh: 480 }],
      ['wider source is cropped left and right', [1280, 360], { dx: -320, dy: 0, dw: 1280, dh: 360 }],
    ];
  for (const [name, [w, h], want] of table) {
    it(name, () => {
      expect(coverRect(w, h, 640, 360)).toEqual(want);
    });
  }
});

// ---------------------------------------------------------------------------

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  settings: { width?: number; height?: number; frameRate?: number } | undefined = {
    width: 1280,
    height: 720,
    frameRate: 30,
  };
  getSettings() {
    return this.settings ?? {};
  }
}
const asTrack = (t: FakeTrack) => t as unknown as MediaStreamTrack;

class FakeVoiceCapture implements VoiceCaptureLike {
  onFrame?: (pcm: Float32Array, ts: number) => void;
  starts: Array<{ track: unknown; url: string }> = [];
  replaced: unknown[] = [];
  stops = 0;
  result = true;
  async start(
    _ctx: AudioContext,
    track: MediaStreamTrack,
    onFrame: (pcm: Float32Array, ts: number) => void,
    url: string,
  ): Promise<boolean> {
    this.starts.push({ track, url });
    if (this.result) this.onFrame = onFrame;
    return this.result;
  }
  replaceTrack(_ctx: AudioContext, track: MediaStreamTrack): void {
    this.replaced.push(track);
  }
  stop(): void {
    this.stops++;
    this.onFrame = undefined;
  }
  block(): void {
    this.onFrame?.(new Float32Array(960).fill(0.5), 0);
  }
}

class FakeSampler implements SamplerLike {
  onSample?: (b: ImageBitmap, t0: number) => void;
  starts: Array<{ track: unknown; periodMs: number }> = [];
  replaced: unknown[] = [];
  stops = 0;
  result = true;
  lastStartFailure: SamplerLike['lastStartFailure'] = null;
  async start(
    track: MediaStreamTrack,
    periodMs: number,
    onSample: (b: ImageBitmap, t0: number) => void,
  ): Promise<boolean> {
    this.starts.push({ track, periodMs });
    if (this.result) this.onSample = onSample;
    return this.result;
  }
  replaceTrack(track: MediaStreamTrack): void {
    this.replaced.push(track);
  }
  stop(): void {
    this.stops++;
  }
}

class FakeBitmap {
  closed = 0;
  close(): void {
    this.closed++;
  }
}

function rig(
  opts: {
    ctx?: boolean;
    canvas?: LiveCaptureDeps['makeCanvas'];
    makeVoice?: () => VoiceCaptureLike;
    makeSampler?: () => SamplerLike;
    micNull?: boolean;
    camNull?: boolean;
    camThrows?: string;
  } = {},
) {
  const clock = new ManualClock(0);
  const voice = new FakeVoiceCapture();
  const sampler = new FakeSampler();
  const micTrack = new FakeTrack();
  const camTrack = new FakeTrack();
  const log = {
    micAcquires: 0,
    micReleases: 0,
    camAcquires: 0,
    camReleases: 0,
    micCb: undefined as undefined | ((t: MediaStreamTrack | null) => void),
    camCb: undefined as undefined | ((t: MediaStreamTrack | null) => void),
    drawn: [] as unknown[],
    resumes: 0,
    logs: [] as string[],
    canvases: [] as Array<[number, number]>,
  };
  let camGate: Promise<void> | undefined;
  let micGate: Promise<void> | undefined;
  const deps: LiveCaptureDeps = {
    acquireMic: async cb => {
      log.micAcquires++;
      log.micCb = cb;
      if (micGate) await micGate;
      if (opts.micNull) return null;
      return { track: asTrack(micTrack), release: () => void log.micReleases++ };
    },
    acquireCamera: async cb => {
      log.camAcquires++;
      log.camCb = cb;
      if (camGate) await camGate;
      if (opts.camThrows) throw new Error(opts.camThrows);
      if (opts.camNull) return null;
      return { track: asTrack(camTrack), release: () => void log.camReleases++ };
    },
    audioContext: () => (opts.ctx === false ? null : ({} as AudioContext)),
    resumeAudioContext: () => void log.resumes++,
    log: m => void log.logs.push(m),
    workletModuleUrl: 'worklet://x',
    makeCanvas: opts.canvas ?? ((w, h) => {
      log.canvases.push([w, h]);
      return {
        drawImage: b => void log.drawn.push(b),
        rgba: () => new Uint8ClampedArray(w * h * 4).fill(128),
      };
    }),
    timers: clock as unknown as CaptureTimers,
    now: () => clock.now(),
    makeVoiceCapture: opts.makeVoice ?? (() => voice),
    makeSampler: opts.makeSampler ?? (() => sampler),
  };
  const session = new FakeLiveSession('aa'.repeat(32), 'p/1', {
    endpointId: 'aa'.repeat(32),
    relayUrl: undefined,
    directAddrs: [],
  } as never);
  const audioBlocks: Float32Array[] = [];
  const videoFrames: RawVideoFrame[] = [];
  session.pushAudio = s => void audioBlocks.push(s.slice());
  session.pushVideo = f => void videoFrames.push({ ...f, data: f.data.slice() });
  const capture = new LiveCapture(deps);
  return {
    clock, voice, sampler, micTrack, camTrack, log, session, audioBlocks, videoFrames, capture,
    holdMic: () => {
      let open!: () => void;
      micGate = new Promise<void>(r => (open = r));
      return () => {
        micGate = undefined;
        open();
      };
    },
    holdCamera: () => {
      let open!: () => void;
      camGate = new Promise<void>(r => (open = r));
      return () => {
        camGate = undefined;
        open();
      };
    },
  };
}

const MIC = { audio: true, audioSource: 'mic', video: false } as const;
const SILENCE = { audio: true, audioSource: 'silence', video: false } as const;
const OFF = { audio: false, audioSource: 'silence', video: false } as const;
const VIDEO = { audio: false, audioSource: 'silence', video: true } as const;

describe('LiveCapture audio', () => {
  it('pushes each microphone block and acquires once, as consumer live, through the worklet', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.log.micAcquires).toBe(1);
    expect(r.voice.starts).toEqual([{ track: asTrack(r.micTrack), url: 'worklet://x' }]);
    r.voice.block();
    r.voice.block();
    expect(r.audioBlocks).toHaveLength(2);
    expect(r.audioBlocks[0]).toHaveLength(960);
    expect(r.audioBlocks[0][0]).toBe(0.5);
  });

  it('a track swap rebinds the capture graph', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    const next = new FakeTrack();
    r.log.micCb?.(asTrack(next));
    expect(r.voice.replaced).toEqual([asTrack(next)]);
  });

  it('an ended microphone track pushes the silent heartbeat, one block per LIVE_AUDIO_HEARTBEAT_MS', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.micTrack.readyState = 'ended';
    r.voice.block();
    expect(r.audioBlocks).toHaveLength(0);
    r.clock.advance(LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(1);
    expect(r.audioBlocks[0]).toHaveLength(960);
    expect(r.audioBlocks[0].every(v => v === 0)).toBe(true);
    r.clock.advance(3 * LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(4);
  });

  it('source silence pushes the heartbeat and acquires no microphone', async () => {
    const r = rig();
    r.capture.reconcile(SILENCE, r.session);
    await settle();
    expect(r.log.micAcquires).toBe(0);
    expect(r.voice.starts).toHaveLength(0);
    r.clock.advance(2 * LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(2);
    expect(r.audioBlocks.every(b => b.length === 960 && b.every(v => v === 0))).toBe(true);
  });

  it('no audio context: the microphone path pushes nothing and the heartbeat runs', async () => {
    const r = rig({ ctx: false });
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.voice.starts).toHaveLength(0);
    r.clock.advance(LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(1);
  });

  it('a capture graph that fails to start leaves the heartbeat running', async () => {
    const r = rig();
    r.voice.result = false;
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.clock.advance(LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(1);
  });

  it('microphone blocks flowing: no heartbeat block is added', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    let blocks = 0;
    for (let i = 0; i < 150; i++) {
      r.voice.block();
      blocks++;
      r.clock.advance(20);
    }
    expect(r.audioBlocks).toHaveLength(blocks);
  });

  it('a muted track delivers silent blocks and they are pushed like any other', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.micTrack.enabled = false;
    r.voice.block();
    expect(r.audioBlocks).toHaveLength(1);
  });

  it('audio off: no block after reconcile, and the microphone is released', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    expect(r.log.micReleases).toBe(1);
    expect(r.voice.stops).toBeGreaterThan(0);
    r.clock.advance(5 * LIVE_AUDIO_HEARTBEAT_MS);
    r.voice.block();
    expect(r.audioBlocks).toHaveLength(0);
  });

  it('a source change from the microphone to silence releases the microphone', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.capture.reconcile(SILENCE, r.session);
    expect(r.log.micReleases).toBe(1);
    r.clock.advance(LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(1);
  });

  it('a push into a closed session does not stop the heartbeat', async () => {
    const r = rig();
    let n = 0;
    r.session.pushAudio = () => {
      n++;
      throw new Error('closed');
    };
    r.capture.reconcile(SILENCE, r.session);
    await settle();
    r.clock.advance(2 * LIVE_AUDIO_HEARTBEAT_MS);
    expect(n).toBe(2);
  });

  it('a context that suspends after the graph was built is asked to resume on the next reconcile', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    const before = r.log.resumes;
    r.capture.reconcile(MIC, r.session);
    expect(r.log.resumes).toBe(before + 1);
    r.capture.reconcile(MIC, r.session);
    expect(r.log.resumes).toBe(before + 2);
  });

  it('silence does not touch the audio context', async () => {
    const r = rig();
    r.capture.reconcile(SILENCE, r.session);
    r.capture.reconcile(SILENCE, r.session);
    expect(r.log.resumes).toBe(0);
  });

  it('a throwing voice-capture factory holds no handle, logs, keeps the heartbeat and retries', async () => {
    let fail = true;
    const r = rig({
      makeVoice: () => {
        if (fail) throw new Error('no worklet');
        return new FakeVoiceCapture();
      },
    });
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.log.micReleases).toBe(1);
    expect(r.log.logs.join()).toContain('no worklet');
    r.clock.advance(LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(1);
    fail = false;
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.log.micAcquires).toBe(2);
  });

  it('a voice capture whose start throws is stopped and releases the handle', async () => {
    const bad = new FakeVoiceCapture();
    bad.start = async () => {
      throw new Error('boom');
    };
    const r = rig({ makeVoice: () => bad });
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.log.micReleases).toBe(1);
    expect(bad.stops).toBe(1);
  });

  it('an audio context read that throws is contained', async () => {
    const r = rig();
    (r.capture as unknown as { deps: LiveCaptureDeps }).deps.audioContext = () => {
      throw new Error('ctx');
    };
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.log.micReleases).toBe(1);
    expect(r.log.logs.join()).toContain('ctx');
  });

  it('with acquireMic pending for 3 s the heartbeat pushed three blocks', async () => {
    const r = rig();
    const open = r.holdMic();
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.clock.advance(3 * LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(3);
    open();
    await settle();
  });

  it('with acquireMic resolving null the heartbeat keeps pushing', async () => {
    const r = rig({ micNull: true });
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.clock.advance(2 * LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(2);
  });

  it('reconcile three times while a start is pending makes one acquire', async () => {
    const r = rig();
    const open = r.holdMic();
    r.capture.reconcile(MIC, r.session);
    r.capture.reconcile(MIC, r.session);
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(r.log.micAcquires).toBe(1);
    open();
    await settle();
    expect(r.log.micAcquires).toBe(1);
  });

  it('mic to silence to mic before the first acquire resolves ends with one held handle', async () => {
    const r = rig();
    const open = r.holdMic();
    r.capture.reconcile(MIC, r.session);
    await settle();
    r.capture.reconcile(SILENCE, r.session);
    r.capture.reconcile(MIC, r.session);
    await settle();
    // The second start waits: one acquire so far.
    expect(r.log.micAcquires).toBe(1);
    open();
    await settle();
    expect(r.log.micAcquires).toBe(2);
    expect(r.log.micReleases).toBe(1);
    r.voice.block();
    expect(r.audioBlocks).toHaveLength(1);
  });

  it('stop releases everything', async () => {
    const r = rig();
    r.capture.reconcile({ audio: true, audioSource: 'mic', video: true }, r.session);
    await settle();
    r.capture.stop();
    expect(r.log.micReleases).toBe(1);
    expect(r.log.camReleases).toBe(1);
    expect(r.sampler.stops).toBeGreaterThan(0);
    r.clock.advance(5 * LIVE_AUDIO_HEARTBEAT_MS);
    expect(r.audioBlocks).toHaveLength(0);
  });
});

describe('LiveCapture video', () => {
  const sampleOnce = (r: ReturnType<typeof rig>) => {
    const b = new FakeBitmap();
    r.sampler.onSample?.(b as unknown as ImageBitmap, 0);
    return b;
  };

  it('one sample is one pushVideo of an I420 frame at 640x360, and the bitmap is closed', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camAcquires).toBe(1);
    expect(r.sampler.starts).toEqual([
      { track: asTrack(r.camTrack), periodMs: 1000 / LIVE_VIDEO.fps },
    ]);
    const b = sampleOnce(r);
    expect(r.videoFrames).toHaveLength(1);
    expect(r.videoFrames[0].width).toBe(640);
    expect(r.videoFrames[0].height).toBe(360);
    expect(r.videoFrames[0].data.length).toBe(i420Bytes(640, 360));
    expect(r.log.drawn).toEqual([b]);
    expect(b.closed).toBe(1);
  });

  it('reuses one I420 buffer across frames', async () => {
    const r = rig();
    const seen: Uint8Array[] = [];
    r.session.pushVideo = f => void seen.push(f.data);
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    sampleOnce(r);
    sampleOnce(r);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(r.log.canvases).toEqual([[640, 360]]);
  });

  it('a push that throws neither breaks the loop nor leaks the bitmap', async () => {
    const r = rig();
    let n = 0;
    r.session.pushVideo = () => {
      n++;
      throw new Error('closed');
    };
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    const a = sampleOnce(r);
    const b = sampleOnce(r);
    expect(n).toBe(2);
    expect(a.closed).toBe(1);
    expect(b.closed).toBe(1);
  });

  it('a canvas that cannot be made leaves no camera held', async () => {
    const r = rig({
      canvas: () => {
        throw new Error('no 2d context');
      },
    });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camReleases).toBe(1);
  });

  it('a read that throws closes the bitmap and the next frame still goes', async () => {
    let fail = true;
    const r = rig({
      canvas: (w, h) => ({
        drawImage: () => {},
        rgba: () => {
          if (fail) throw new Error('canvas');
          return new Uint8ClampedArray(w * h * 4);
        },
      }),
    });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    const a = sampleOnce(r);
    fail = false;
    const b = sampleOnce(r);
    expect(a.closed).toBe(1);
    expect(b.closed).toBe(1);
    expect(r.videoFrames).toHaveLength(1);
  });

  it('a bitmap that arrives after video was turned off is closed and not pushed', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    const b = sampleOnce(r);
    expect(r.videoFrames).toHaveLength(0);
    expect(b.closed).toBe(1);
  });

  it('video off releases the camera and stops the sampler', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    expect(r.log.camReleases).toBe(1);
    expect(r.sampler.stops).toBeGreaterThan(0);
  });

  it('a camera that arrives after video was turned off is released', async () => {
    const r = rig();
    const open = r.holdCamera();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    open();
    await settle();
    expect(r.log.camReleases).toBe(1);
    expect(r.sampler.starts).toHaveLength(0);
  });

  it('a sampler that throws on start leaves no camera held, logs, and starts again next reconcile', async () => {
    let fail = true;
    const bad = new FakeSampler();
    bad.start = async () => {
      if (fail) throw new Error('sampler boom');
      return true;
    };
    const r = rig({ makeSampler: () => bad });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camReleases).toBe(1);
    expect(r.log.logs.join()).toContain('sampler boom');
    fail = false;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camAcquires).toBe(2);
  });

  it('a throwing sampler factory leaves no camera held', async () => {
    const r = rig({
      makeSampler: () => {
        throw new Error('no sampler');
      },
    });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camReleases).toBe(1);
  });

  it('video false then true before the first acquire resolves ends with one held camera and frames pushed', async () => {
    const r = rig();
    const open = r.holdCamera();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camAcquires).toBe(1);
    open();
    await settle();
    expect(r.log.camAcquires).toBe(2);
    expect(r.log.camReleases).toBe(1);
    sampleOnce(r);
    expect(r.videoFrames).toHaveLength(1);
  });

  it('reconcile three times while a camera start is pending makes one acquire', async () => {
    const r = rig();
    const open = r.holdCamera();
    r.capture.reconcile(VIDEO, r.session);
    r.capture.reconcile(VIDEO, r.session);
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camAcquires).toBe(1);
    open();
    await settle();
    expect(r.log.camAcquires).toBe(1);
  });

  it('a sampler that fails to start releases the camera', async () => {
    const r = rig();
    r.sampler.result = false;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(r.log.camReleases).toBe(1);
  });

  it('a camera track swap re-points the sampler', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    const next = new FakeTrack();
    r.log.camCb?.(asTrack(next));
    expect(r.sampler.replaced).toEqual([asTrack(next)]);
  });
});

describe('LiveCapture lines in the exported log', () => {
  const sampleOnce = (r: ReturnType<typeof rig>) =>
    r.sampler.onSample?.(new FakeBitmap() as unknown as ImageBitmap, 0);
  const lines = (r: ReturnType<typeof rig>, prefix: string) =>
    r.log.logs.filter(l => l.startsWith(prefix));

  it('a camera that opens writes the acquire with its settings and the sampler start with its time, once', async () => {
    const r = rig();
    r.sampler.start = async (track, periodMs, onSample) => {
      r.sampler.starts.push({ track, periodMs });
      r.clock.advance(40);
      r.sampler.onSample = onSample;
      return true;
    };
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(VIDEO, r.session);
    expect(lines(r, 'LiveCapture camera')).toEqual([
      'LiveCapture camera acquire=ok size=1280x720 fps=30',
    ]);
    expect(lines(r, 'LiveCapture sampler')).toEqual(['LiveCapture sampler start=ok ms=40']);
  });

  it('frames write no line', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    const before = r.log.logs.length;
    for (let i = 0; i < 50; i++) sampleOnce(r);
    r.capture.reconcile(VIDEO, r.session);
    expect(r.videoFrames).toHaveLength(50);
    expect(r.log.logs.length).toBe(before);
  });

  it('a track with no settings reads as dashes', async () => {
    const r = rig();
    r.camTrack.settings = undefined;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture camera')).toEqual(['LiveCapture camera acquire=ok size=- fps=-']);
  });

  it('an acquire that gives null writes it and the stop', async () => {
    const r = rig({ camNull: true });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture')).toEqual([
      'LiveCapture camera acquire=null',
      'LiveCapture video stop reason=start-failed',
    ]);
  });

  it('an acquire that throws writes its text', async () => {
    const r = rig({ camThrows: 'NotReadableError: busy' });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture camera')).toEqual([
      'LiveCapture camera acquire=error err=NotReadableError: busy',
    ]);
  });

  it('a sampler that does not start writes failed and the stop', async () => {
    const r = rig();
    r.sampler.result = false;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler')).toEqual(['LiveCapture sampler start=failed ms=0']);
    expect(lines(r, 'LiveCapture video stop')).toEqual(['LiveCapture video stop reason=start-failed']);
  });

  it('a sampler start that throws writes failed with the text', async () => {
    const bad = new FakeSampler();
    bad.start = async () => {
      throw new Error('sampler boom');
    };
    const r = rig({ makeSampler: () => bad });
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler')).toEqual([
      'LiveCapture sampler start=failed ms=0 err=sampler boom',
    ]);
    expect(lines(r, 'LiveCapture video stop')).toEqual(['LiveCapture video stop reason=start-failed']);
  });

  it('the same failure on each retry is written once, until a start succeeds', async () => {
    const r = rig();
    r.sampler.result = false;
    for (let i = 0; i < 3; i++) {
      r.capture.reconcile(VIDEO, r.session);
      await settle();
    }
    expect(r.log.camAcquires).toBe(3);
    expect(lines(r, 'LiveCapture sampler')).toEqual(['LiveCapture sampler start=failed ms=0']);
    expect(lines(r, 'LiveCapture video stop')).toHaveLength(1);
    r.sampler.result = true;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    r.sampler.result = false;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler')).toEqual([
      'LiveCapture sampler start=failed ms=0',
      'LiveCapture sampler start=ok ms=0 failed=3 since=0',
      'LiveCapture sampler start=failed ms=0',
    ]);
  });

  it('a failed start names why and the element readyState when the sampler reports them', async () => {
    const r = rig();
    r.sampler.result = false;
    r.sampler.lastStartFailure = { why: 'timeout', readyState: 0 };
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler')).toEqual([
      'LiveCapture sampler start=failed ms=0 why=timeout ready=0',
    ]);
  });

  it('a failed start writes the track state and the page visibility and focus when reported', async () => {
    const r = rig();
    r.sampler.result = false;
    r.sampler.lastStartFailure = {
      why: 'timeout', readyState: 0, track: 'live', muted: true, page: 'visible', focused: false,
    };
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler')).toEqual([
      'LiveCapture sampler start=failed ms=0 why=timeout ready=0 track=live muted=1 page=visible focus=0',
    ]);
  });

  it('a start that succeeds after failed tries counts them and the time since the first', async () => {
    const r = rig();
    r.sampler.result = false;
    for (let i = 0; i < 3; i++) {
      r.capture.reconcile(VIDEO, r.session);
      await settle();
      r.clock.advance(2000);
    }
    r.sampler.result = true;
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler start=ok')).toEqual([
      'LiveCapture sampler start=ok ms=0 failed=3 since=6000',
    ]);
    // The count starts again after a success.
    r.capture.reconcile(OFF, r.session);
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    expect(lines(r, 'LiveCapture sampler start=ok').slice(-1)[0]).toBe('LiveCapture sampler start=ok ms=0');
  });

  it('video turned off after failed tries writes the count on the stop', async () => {
    const r = rig();
    r.sampler.result = false;
    for (let i = 0; i < 2; i++) {
      r.capture.reconcile(VIDEO, r.session);
      await settle();
      r.clock.advance(1000);
    }
    r.capture.reconcile(OFF, r.session);
    expect(lines(r, 'LiveCapture video stop reason=want-off')).toEqual([
      'LiveCapture video stop reason=want-off failed=2 since=2000',
    ]);
  });

  it('video off writes one stop with its reason, however many reconciles follow', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.reconcile(OFF, r.session);
    r.capture.reconcile(OFF, r.session);
    expect(lines(r, 'LiveCapture video stop')).toEqual(['LiveCapture video stop reason=want-off']);
  });

  it('stop at teardown writes its reason', async () => {
    const r = rig();
    r.capture.reconcile(VIDEO, r.session);
    await settle();
    r.capture.stop();
    expect(lines(r, 'LiveCapture video stop')).toEqual(['LiveCapture video stop reason=teardown']);
  });

  it('the camera toggled off and on twice writes each acquire, start and stop', async () => {
    const r = rig();
    for (let i = 0; i < 2; i++) {
      r.capture.reconcile(VIDEO, r.session);
      await settle();
      r.capture.reconcile(OFF, r.session);
    }
    expect(lines(r, 'LiveCapture')).toEqual([
      'LiveCapture camera acquire=ok size=1280x720 fps=30',
      'LiveCapture sampler start=ok ms=0',
      'LiveCapture video stop reason=want-off',
      'LiveCapture camera acquire=ok size=1280x720 fps=30',
      'LiveCapture sampler start=ok ms=0',
      'LiveCapture video stop reason=want-off',
    ]);
  });

  it('a microphone capture that starts writes one line, and blocks write none', async () => {
    const r = rig();
    r.capture.reconcile(MIC, r.session);
    await settle();
    for (let i = 0; i < 20; i++) r.voice.block();
    r.capture.reconcile(MIC, r.session);
    expect(lines(r, 'LiveCapture')).toEqual(['LiveCapture mic capture start=ok ms=0']);
  });

  it('a microphone capture that does not start writes failed once across retries', async () => {
    const r = rig();
    r.voice.result = false;
    for (let i = 0; i < 3; i++) {
      r.capture.reconcile(MIC, r.session);
      await settle();
    }
    expect(r.voice.starts).toHaveLength(3);
    expect(lines(r, 'LiveCapture')).toEqual(['LiveCapture mic capture start=failed ms=0']);
  });

  it('a microphone capture start that throws writes its text', async () => {
    const bad = new FakeVoiceCapture();
    bad.start = async () => {
      throw new Error('boom');
    };
    const r = rig({ makeVoice: () => bad });
    r.capture.reconcile(MIC, r.session);
    await settle();
    expect(lines(r, 'LiveCapture')).toEqual(['LiveCapture mic capture start=failed ms=0 err=boom']);
  });

  it('a microphone acquire that gives null writes it once across retries', async () => {
    const r = rig({ micNull: true });
    for (let i = 0; i < 3; i++) {
      r.capture.reconcile(MIC, r.session);
      await settle();
    }
    expect(lines(r, 'LiveCapture')).toEqual(['LiveCapture mic acquire=null']);
  });
});
