import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VoiceCarrier } from '../voice-carrier.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import type { OpusPacket, VoiceHost } from '../types.js';

/**
 * Bind/unbind symmetry: "the receive side is live once bound" (design spec
 * decision 3) has to mean the reverse too — an unbound carrier holds no
 * per-peer state, closes what it opened, and opens nothing new.
 * Constrains: src/voice-carrier.ts (`bind`/`unbind`/`isBound`).
 */

class StubDecodedAudioData {
  numberOfFrames: number;

  constructor(
    public timestamp: number,
    private samples: number[]
  ) {
    this.numberOfFrames = samples.length;
  }

  copyTo(dest: Float32Array, opts: { planeIndex: number; format?: string }): void {
    if (opts.format !== 'f32-planar') throw new Error('unsupported format');
    dest.set(this.samples);
  }

  close(): void {}
}

/** Emits one decoded block per packet so the playout path (and with it
 *  `peerAudioLevels`) actually runs. */
class StubAudioDecoder {
  static instances: StubAudioDecoder[] = [];

  state = 'configured';

  private output: (data: unknown) => void;

  constructor(init: { output: (data: unknown) => void }) {
    this.output = init.output;
    StubAudioDecoder.instances.push(this);
  }

  configure(_config: unknown): void {}

  decode(chunk: { timestamp: number }): void {
    this.output(new StubDecodedAudioData(chunk.timestamp, [0.5, -0.25, 0.5, 0]));
  }

  close(): void {
    this.state = 'closed';
  }
}

class StubEncodedAudioChunk {
  timestamp: number;

  constructor(opts: { type: string; timestamp: number; data: unknown }) {
    this.timestamp = opts.timestamp;
  }
}

class StubAudioEncoder {
  static instances: StubAudioEncoder[] = [];

  state = 'configured';

  constructor(_init: unknown) {
    StubAudioEncoder.instances.push(this);
  }

  configure(_config: unknown): void {}

  encode(_data: unknown): void {}

  close(): void {
    this.state = 'closed';
  }
}

class StubAudioData {
  constructor(public init: unknown) {}

  close(): void {}
}

const fakeAudioContext = (): AudioContext =>
  ({
    currentTime: 0,
    sampleRate: 48000,
    destination: {},
    createBuffer: (_channels: number, length: number) => ({
      getChannelData: () => new Float32Array(length),
    }),
    createBufferSource: () => ({
      buffer: null,
      connect: () => {},
      start: () => {},
      stop: () => {},
    }),
  }) as unknown as AudioContext;

const peer = 'uhCAk_lifecycle_peer';

const framePayload = (seq: number, ep: number) =>
  JSON.stringify({
    seq,
    ts: seq * 20_000,
    type: 'key' as const,
    data: btoa('opus'),
    wts: Date.now(),
    ep,
  });

const packet = (): OpusPacket => ({
  type: 'key',
  timestampUs: 20_000,
  data: Uint8Array.from([7]),
});

let voice: VoiceCarrier;

const silenceErrors = () => vi.spyOn(console, 'error').mockImplementation(() => {});

const bindHost = (clock: ManualClock) => {
  const fake = makeFakeHost({ targets: [peer], clock });
  const host: VoiceHost = { ...fake.host, audioContext: () => fakeAudioContext() };
  voice.bind(host);
  return fake;
};

describe('VoiceCarrier bind/unbind symmetry', () => {
  beforeEach(() => {
    StubAudioDecoder.instances = [];
    const g = globalThis as Record<string, unknown>;
    g.AudioDecoder = StubAudioDecoder;
    g.EncodedAudioChunk = StubEncodedAudioChunk;
    g.AudioEncoder = StubAudioEncoder;
    g.AudioData = StubAudioData;
    voice = new VoiceCarrier();
  });

  afterEach(() => {
    voice.unbind();
    const g = globalThis as Record<string, unknown>;
    delete g.AudioDecoder;
    delete g.EncodedAudioChunk;
    delete g.AudioEncoder;
    delete g.AudioData;
  });

  it('binds, receives, then unbind drops every per-peer map and closes the decoder', () => {
    const clock = new ManualClock(1_000_000);
    bindHost(clock);
    expect(voice.isBound).toBe(true);

    voice.receiveFrame(peer, framePayload(1, 4242));
    // Send stamps come from the same path the carrier uses in capture.
    (voice as unknown as { handleEncodedPacket(p: OpusPacket): void }).handleEncodedPacket(
      packet()
    );
    // Close the ~1s stats window on the next arrival.
    const state = (voice as unknown as { peers: Map<string, { windowStartMs: number }> }).peers.get(
      peer
    )!;
    state.windowStartMs = Date.now() - 2000;
    voice.receiveFrame(peer, framePayload(2, 4242));

    expect(voice.peerLastRecvMs.get(peer)).toBe(1_000_000);
    expect(voice.peerLastSentMs.get(peer)).toBe(1_000_000);
    expect(voice.peerAudioLevels.get(peer)).toBeCloseTo(0.5, 5);
    // Jitter is a wall-clock inter-arrival measure — pin that the window
    // wrote an entry and that loss is accounted, not the timing value.
    const stats = voice.voiceRxStats.get(peer)!;
    expect(stats.lossPercent).toBe(0);
    expect(typeof stats.jitterMs).toBe('number');
    expect(StubAudioDecoder.instances).toHaveLength(1);

    voice.unbind();

    expect(voice.isBound).toBe(false);
    expect(voice.peerLastRecvMs.size).toBe(0);
    expect(voice.peerLastSentMs.size).toBe(0);
    expect(voice.peerAudioLevels.size).toBe(0);
    expect(voice.voiceRxStats.size).toBe(0);
    expect(
      (voice as unknown as { peers: Map<string, unknown> }).peers.size
    ).toBe(0);
    expect(StubAudioDecoder.instances[0].state).toBe('closed');
  });

  it('a peer muted by the listener is received and metered but not played; unmute plays again; unbind forgets', () => {
    const clock = new ManualClock(1_000_000);
    const fake = makeFakeHost({ targets: [peer], clock });
    let connects = 0;
    let starts = 0;
    const ctx = {
      ...(fakeAudioContext() as unknown as Record<string, unknown>),
      createBufferSource: () => ({
        buffer: null,
        connect: () => { connects += 1; },
        start: () => { starts += 1; },
        stop: () => {},
      }),
    } as unknown as AudioContext;
    voice.bind({ ...fake.host, audioContext: () => ctx } as VoiceHost);

    // Control: an unmuted peer's frame reaches the destination.
    voice.receiveFrame(peer, framePayload(1, 4242));
    expect(connects).toBe(1);
    expect(starts).toBe(1);

    voice.setPeerMuted(peer, true);
    expect(voice.isPeerMuted(peer)).toBe(true);
    voice.peerAudioLevels.delete(peer);
    voice.receiveFrame(peer, framePayload(2, 4242));
    expect(connects).toBe(1); // not played
    expect(starts).toBe(2); // scheduled as usual
    expect(voice.peerAudioLevels.get(peer)).toBeCloseTo(0.5, 5); // still metered
    expect(voice.peerLastRecvMs.get(peer)).toBe(1_000_000);

    voice.setPeerMuted(peer, false);
    voice.receiveFrame(peer, framePayload(3, 4242));
    expect(connects).toBe(2);

    voice.setPeerMuted(peer, true);
    voice.unbind();
    expect(voice.isPeerMuted(peer)).toBe(false);
  });

  it('playout connects to the host\'s playoutDestination, and to ctx.destination without one', () => {
    const clock = new ManualClock(1_000_000);
    const fake = makeFakeHost({ targets: [peer], clock });
    const connected: unknown[] = [];
    const base = fakeAudioContext() as unknown as Record<string, unknown>;
    const ctx = {
      ...base,
      createBufferSource: () => ({
        buffer: null,
        connect: (node: unknown) => { connected.push(node); },
        start: () => {},
        stop: () => {},
      }),
    } as unknown as AudioContext;
    const bridge = { name: 'bridge' } as unknown as AudioNode;
    let dest: AudioNode | null = bridge;
    voice.bind({ ...fake.host, audioContext: () => ctx, playoutDestination: () => dest } as VoiceHost);
    voice.receiveFrame(peer, framePayload(1, 4242));
    // Once, to the bridge only: not also to ctx.destination.
    expect(connected).toEqual([bridge]);
    // Read per frame: the host can move playout while a peer talks.
    dest = null;
    voice.receiveFrame(peer, framePayload(2, 4242));
    expect(connected).toEqual([bridge, ctx.destination]);
    voice.unbind();

    // The squelch follows too.
    const squelch: unknown[] = [];
    const gainNode = { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (n: unknown) => { squelch.push(n); } };
    const sctx = {
      ...base,
      createBufferSource: () => ({ buffer: null, connect: () => {}, start: () => {}, stop: () => {} }),
      createBiquadFilter: () => ({ type: '', frequency: { value: 0 }, Q: { value: 0 }, connect: () => {} }),
      createGain: () => gainNode,
    } as unknown as AudioContext;
    voice.bind({ ...fake.host, audioContext: () => sctx, playoutDestination: () => bridge } as VoiceHost);
    voice.playSquelch('up');
    expect(squelch).toEqual([bridge]);
    voice.unbind();

    // Control: a host without the member plays on ctx.destination.
    connected.length = 0;
    voice.bind({ ...fake.host, audioContext: () => ctx } as VoiceHost);
    voice.receiveFrame(peer, framePayload(1, 5252));
    expect(connected).toEqual([ctx.destination]);
  });

  it('a frame received while unbound opens no decoder', () => {
    expect(voice.isBound).toBe(false);
    voice.receiveFrame(peer, framePayload(1, 4242));
    expect(StubAudioDecoder.instances).toHaveLength(0);
    expect(voice.peerLastRecvMs.size).toBe(0);
  });

  it('a frame received after unbind opens no decoder either', () => {
    bindHost(new ManualClock(1_000_000));
    voice.receiveFrame(peer, framePayload(1, 4242));
    expect(StubAudioDecoder.instances).toHaveLength(1);

    voice.unbind();
    voice.receiveFrame(peer, framePayload(2, 4242));
    expect(StubAudioDecoder.instances).toHaveLength(1);
    expect(voice.peerLastRecvMs.size).toBe(0);
  });

  it('sends nothing while unbound', () => {
    const fake = bindHost(new ManualClock(1_000_000));
    voice.unbind();
    (voice as unknown as { handleEncodedPacket(p: OpusPacket): void }).handleEncodedPacket(
      packet()
    );
    expect(fake.sent).toHaveLength(0);
  });

  it('unbind disarms every timer it armed on the host clock: the reorder wait, the owed ack and the heartbeat', () => {
    const clock = new ManualClock(1_000_000);
    const fake = bindHost(clock);
    fake.attach({ voice });
    fake.deliver('voice', peer, framePayload(1, 4242)); // acked at once; heartbeat armed
    clock.advance(60);
    fake.deliver('voice', peer, framePayload(2, 4242)); // ack owed, timer armed
    fake.deliver('voice', peer, framePayload(4, 4242)); // waits for 3
    expect(clock.pendingTimers).toBe(3);
    const sentBefore = fake.sent.length;

    voice.unbind();
    expect(clock.pendingTimers).toBe(0);
    clock.advance(60_000);
    expect(fake.sent.length).toBe(sentBefore);
  });

  it('a second bind without unbind disarms the first host\'s timers', () => {
    const clock1 = new ManualClock(1_000_000);
    const fake1 = bindHost(clock1);
    fake1.attach({ voice });
    fake1.deliver('voice', peer, framePayload(1, 4242)); // acked; heartbeat armed
    fake1.deliver('voice', peer, framePayload(3, 4242)); // waits for 2
    expect(clock1.pendingTimers).toBeGreaterThan(0);
    const sent1 = fake1.sent.length;
    const logs1 = fake1.logs.length;

    const clock2 = new ManualClock(5_000);
    const fake2 = bindHost(clock2);
    expect(clock1.pendingTimers).toBe(0);
    clock1.advance(60_000);
    clock2.advance(60_000);
    expect(fake1.sent.length).toBe(sent1);
    expect(fake1.logs.length).toBe(logs1);
    expect(fake2.sent).toHaveLength(0);
    expect(fake2.logs).toHaveLength(0);
  });

  it('presence stamps ride the host clock, not wall clock', () => {
    const clock = new ManualClock(5_000);
    bindHost(clock);
    voice.receiveFrame(peer, framePayload(1, 4242));
    expect(voice.peerLastRecvMs.get(peer)).toBe(5_000);
    clock.advance(1_000);
    voice.receiveFrame(peer, framePayload(2, 4242));
    expect(voice.peerLastRecvMs.get(peer)).toBe(6_000);
  });
});

/**
 * `VoiceCapture.start` returning false is the carrier's failure signal for
 * the whole capture path — including every graph-construction throw, which
 * `VoiceCapture` contains rather than rejecting. What must follow is a full
 * teardown: the device handle released, the encoder closed, and the next
 * attempt actually retrying (the `if (this.micHandle) return true` early
 * return would otherwise report success over a dead pipeline).
 * Constrains: src/voice-carrier.ts (`startCapture`), src/voice-capture.ts.
 */
describe('VoiceCarrier.startCapture failure arm', () => {
  let errors: ReturnType<typeof silenceErrors>;

  beforeEach(() => {
    StubAudioEncoder.instances = [];
    const g = globalThis as Record<string, unknown>;
    g.AudioDecoder = StubAudioDecoder;
    g.EncodedAudioChunk = StubEncodedAudioChunk;
    g.AudioEncoder = StubAudioEncoder;
    g.AudioData = StubAudioData;
    g.AudioWorkletNode = class {
      constructor(..._args: unknown[]) {}
    };
    errors = silenceErrors();
    voice = new VoiceCarrier();
  });

  afterEach(() => {
    errors.mockRestore();
    const g = globalThis as Record<string, unknown>;
    delete g.AudioDecoder;
    delete g.EncodedAudioChunk;
    delete g.AudioEncoder;
    delete g.AudioData;
    delete g.AudioWorkletNode;
  });

  const hostWithMicSpy = () => {
    const releases: number[] = [];
    let acquires = 0;
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const host: VoiceHost = {
      ...fake.host,
      acquireMic: async () => {
        acquires += 1;
        return {
          track: { enabled: true } as MediaStreamTrack,
          release: () => releases.push(acquires),
        };
      },
    };
    return { host, releases, acquireCount: () => acquires };
  };

  it('releases the mic and closes the encoder when capture.start resolves false, and retries next time', async () => {
    const { host, releases, acquireCount } = hostWithMicSpy();
    voice.bind(host);
    let starts = 0;
    (voice as any).capture = {
      start: async () => {
        starts += 1;
        return false;
      },
      stop() {},
      replaceTrack() {},
    };

    expect(await voice.startCapture()).toBe(false);
    expect(starts).toBe(1);
    expect(acquireCount()).toBe(1);
    // Teardown ran: device released, encoder closed, no handle retained.
    expect(releases).toEqual([1]);
    expect(StubAudioEncoder.instances[0].state).toBe('closed');
    expect((voice as any).micHandle).toBeNull();
    expect((voice as any).encoder).toBeNull();

    // The next attempt actually attempts — no `if (this.micHandle) return
    // true` short-circuit over a dead pipeline.
    expect(await voice.startCapture()).toBe(false);
    expect(starts).toBe(2);
    expect(acquireCount()).toBe(2);
    expect(releases).toEqual([1, 2]);
  });

  it('contains an acquireMic REJECTION — resolves false, holds nothing, retries next time', async () => {
    // A denied permission prompt reaches the carrier as a rejection, not
    // as a resolved null. `startCapture`'s contract is a boolean; an
    // escaping rejection would skip every caller's own unwind (and, under
    // vitest, surface as an unhandled rejection).
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    let acquires = 0;
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      acquireMic: async () => {
        acquires += 1;
        throw new Error('NotAllowedError: permission denied');
      },
    };
    voice.bind(host);
    let starts = 0;
    (voice as any).capture = {
      start: async () => {
        starts += 1;
        return true;
      },
      stop() {},
      replaceTrack() {},
    };

    await expect(voice.startCapture()).resolves.toBe(false);
    expect(acquires).toBe(1);
    // Nothing downstream of acquisition ran, and nothing is held.
    expect(starts).toBe(0);
    expect((voice as any).micHandle).toBeNull();
    expect((voice as any).encoder).toBeNull();
    expect(errors).toHaveBeenCalledWith(
      'voice: acquireMic failed',
      expect.any(Error)
    );

    // The failure did not latch a handle: the next attempt acquires again.
    await expect(voice.startCapture()).resolves.toBe(false);
    expect(acquires).toBe(2);
  });

  it('succeeds and holds the handle when capture.start resolves true', async () => {
    const { host, releases, acquireCount } = hostWithMicSpy();
    voice.bind(host);
    (voice as any).capture = {
      start: async () => true,
      stop() {},
      replaceTrack() {},
    };

    expect(await voice.startCapture()).toBe(true);
    expect(releases).toEqual([]);
    expect((voice as any).micHandle).not.toBeNull();
    // A second call is the idempotent no-op, not a second acquisition.
    expect(await voice.startCapture()).toBe(true);
    expect(acquireCount()).toBe(1);
    expect(errors).not.toHaveBeenCalled();
  });

  /**
   * The mute gate reads the track the capture graph is pulling from, not the
   * acquire-time `micHandle.track`: a host that swaps its output (a device
   * change, or a mix built or torn) reports the new track through
   * `onTrackChanged` and the handle keeps its original value (Presence
   * `c80e76c`). Constrains: src/voice-carrier.ts (`encodingTrack`).
   */
  it('the mute gate follows the track the host swapped in, not the acquire-time one', async () => {
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const first = { enabled: true } as MediaStreamTrack;
    const second = { enabled: true } as MediaStreamTrack;
    let swap: (t: MediaStreamTrack) => void = () => {};
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      acquireMic: async onTrackChanged => {
        swap = onTrackChanged;
        return { track: first, release: () => {} };
      },
    };
    voice.bind(host);
    let onFrame: (pcm: Float32Array, ts: number) => void = () => {};
    (voice as any).capture = {
      start: async (_c: unknown, _t: unknown, cb: typeof onFrame) => {
        onFrame = cb;
        return true;
      },
      stop() {},
      replaceTrack() {},
    };
    expect(await voice.startCapture()).toBe(true);
    const encoder = StubAudioEncoder.instances[0];
    const encode = vi.spyOn(encoder, 'encode');
    const block = () => onFrame(new Float32Array(960), 0);

    swap(second);
    await Promise.resolve();
    // The acquire-time track is disabled (the microphone, muted) while the
    // swapped-in output stays enabled: audio is still encoded.
    (first as { enabled: boolean }).enabled = false;
    block();
    expect(encode).toHaveBeenCalledTimes(1);
    // The swapped-in track disabled: nothing is encoded.
    (second as { enabled: boolean }).enabled = false;
    block();
    expect(encode).toHaveBeenCalledTimes(1);

    // A stop forgets the track; a new session reads its own.
    await voice.stopCapture();
    expect((voice as any).encodingTrack).toBeNull();
  });

  /**
   * An ended track still feeds the capture graph silence at the full block
   * rate (observed in Chromium: 29 blocks in 600 ms after `track.stop()`).
   * Encoding it sends silent voice from a dead microphone and keeps the
   * listener's "audio is arriving" stamps fresh. The track-processor path
   * this replaced stopped at the end of the track's stream.
   */
  it('an ended track is not encoded', async () => {
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const track = { enabled: true, readyState: 'live' } as MediaStreamTrack;
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      acquireMic: async () => ({ track, release: () => {} }),
    };
    voice.bind(host);
    let onFrame: (pcm: Float32Array, ts: number) => void = () => {};
    (voice as any).capture = {
      start: async (_c: unknown, _t: unknown, cb: typeof onFrame) => {
        onFrame = cb;
        return true;
      },
      stop() {},
      replaceTrack() {},
    };
    expect(await voice.startCapture()).toBe(true);
    const encode = vi.spyOn(StubAudioEncoder.instances[0], 'encode');
    onFrame(new Float32Array(960), 0);
    expect(encode).toHaveBeenCalledTimes(1);
    (track as { readyState: string }).readyState = 'ended';
    onFrame(new Float32Array(960), 20_000);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it('a rebind that throws after the graph is built fails the start and releases the mic', async () => {
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const first = { enabled: true } as MediaStreamTrack;
    let swap: (t: MediaStreamTrack) => void = () => {};
    let released = 0;
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      acquireMic: async onTrackChanged => {
        swap = onTrackChanged;
        return { track: first, release: () => { released += 1; } };
      },
    };
    voice.bind(host);
    let built = false;
    (voice as any).capture = {
      start: async () => {
        swap({ enabled: true } as MediaStreamTrack);
        await Promise.resolve();
        built = true;
        return true;
      },
      stop() {},
      replaceTrack() {
        if (built) throw new Error('InvalidStateError');
      },
    };
    await expect(voice.startCapture()).resolves.toBe(false);
    expect(released).toBe(1);
    expect((voice as any).micHandle).toBeNull();
  });

  it('a swap that arrives while the capture graph is being built is applied once it exists', async () => {
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const first = { enabled: true } as MediaStreamTrack;
    const second = { enabled: true } as MediaStreamTrack;
    let swap: (t: MediaStreamTrack) => void = () => {};
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      acquireMic: async onTrackChanged => {
        swap = onTrackChanged;
        return { track: first, release: () => {} };
      },
    };
    voice.bind(host);
    let built = false;
    const rebound: MediaStreamTrack[] = [];
    (voice as any).capture = {
      start: async () => {
        // The host swaps its output while the worklet module loads.
        swap(second);
        await Promise.resolve();
        built = true;
        return true;
      },
      stop() {},
      // As `VoiceCapture.replaceTrack`: nothing to rebind before the graph exists.
      replaceTrack(_c: unknown, t: MediaStreamTrack) {
        if (built) rebound.push(t);
      },
    };
    expect(await voice.startCapture()).toBe(true);
    expect(rebound).toEqual([second]);
    expect((voice as any).encodingTrack).toBe(second);
  });
});

/**
 * `VoiceHost.codec` is host-supplied and SYNCHRONOUS (types.ts documents
 * both factories as throwing-allowed), so a third-party backend that throws
 * on probe must read as "no codec" — `openPeer`'s existing null arm (frame
 * dropped, one log per peer) and `startCapture`'s existing false arm — never
 * as a throw escaping `receiveFrame` or a rejected `startCapture`.
 * Constrains: src/voice-carrier.ts (`resolveCodec`).
 */
describe('VoiceCarrier codec-probe containment', () => {
  let errors: ReturnType<typeof silenceErrors>;

  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    g.AudioWorkletNode = class {
      constructor(..._args: unknown[]) {}
    };
    errors = silenceErrors();
    voice = new VoiceCarrier();
  });

  afterEach(() => {
    errors.mockRestore();
    delete (globalThis as Record<string, unknown>).AudioWorkletNode;
  });

  const throwingCodecHost = () => {
    let probes = 0;
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      codec: () => {
        probes += 1;
        throw new Error('backend unavailable');
      },
    };
    return { host, probeCount: () => probes };
  };

  it('receiveFrame does not throw and opens no peer when host.codec throws', () => {
    const { host, probeCount } = throwingCodecHost();
    voice.bind(host);

    expect(() => voice.receiveFrame(peer, framePayload(1, 1))).not.toThrow();
    expect(probeCount()).toBe(1);
    // No decoder, no per-peer record — the frame was dropped, not half-applied.
    expect((voice as any).peers.size).toBe(0);
    expect(errors).toHaveBeenCalledWith(
      'voice: host.codec() threw',
      expect.any(Error)
    );
  });

  it('startCapture resolves false when host.codec throws', async () => {
    const { host } = throwingCodecHost();
    voice.bind(host);

    await expect(voice.startCapture()).resolves.toBe(false);
    expect((voice as any).micHandle).toBeNull();
  });

  it('asks the host for a codec once per bind, not once per peer', () => {
    let probes = 0;
    const decoders: unknown[] = [];
    const codec = {
      name: 'wasm' as const,
      createEncoder: () => ({ encode() {}, flush: async () => {}, close() {} }),
      createDecoder: () => {
        const d = { decode() {}, close() {} };
        decoders.push(d);
        return d;
      },
    };
    const fake = makeFakeHost({ clock: new ManualClock(1_000) });
    const host: VoiceHost = {
      ...fake.host,
      audioContext: () => fakeAudioContext(),
      codec: () => {
        probes += 1;
        return codec;
      },
    };
    voice.bind(host);

    voice.receiveFrame(peer, framePayload(1, 1));
    voice.receiveFrame('uhCAk_second_peer', framePayload(1, 1));

    expect(decoders).toHaveLength(2);
    expect(probes).toBe(1);

    // The cache is per bind: a rebind asks again.
    voice.unbind();
    voice.bind(host);
    voice.receiveFrame(peer, framePayload(1, 1));
    expect(probes).toBe(2);
  });
});
