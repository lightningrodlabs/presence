// Copied from presence ui/src/room/modules/__tests__/voice-counters-wiring.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
// Re-targeted: the fake StreamsStore becomes makeFakeHost, inbound messages go through host.deliver, and the WebCodecs stubs become a host codec.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { VoiceCarrier } from '../voice-carrier.js';
import { VOICE_FRAME_MS } from '../voice-quality.js';
import { VOICE_REORDER_HOLD_MS } from '../voice-reorder.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';
import type { OpusCodec, OpusPacket, VoiceHost } from '../types.js';

/**
 * The voice counters behind the stats log (2026-11-23), over the real
 * carrier: frames sent and withheld per target, frames arrived,
 * recovered and missing per sender, audio lost by cause, and the playout
 * buffer depth. All cumulative per capture session, so two log records
 * subtract.
 */

const A = 'uhCAk_voice_counters_peer_A';
const EP = 77;

/** Seqs handed to any decoder, in order (`timed` stamps ts = seq x 20 ms). */
let decoded: number[] = [];
const codec: OpusCodec = {
  name: 'test',
  createEncoder: () => ({ encode() {}, flush: async () => {}, close() {} }),
  createDecoder: () => ({
    decode: (p: OpusPacket) => {
      decoded.push(p.timestampUs / 20_000);
    },
    close() {},
  }),
};

/** An AudioContext with a settable clock, enough for playPcm. */
function fakeAudioContext() {
  return {
    currentTime: 0,
    destination: {},
    createBuffer: (_c: number, length: number) => ({
      getChannelData: () => new Float32Array(length),
    }),
    createBufferSource: () => ({ connect: () => {}, start: () => {}, buffer: null }),
  };
}

let clock: ManualClock;
/** What a send resolves with; a test can make it slow. */
let sendResult: () => Promise<void>;
let audio: ReturnType<typeof fakeAudioContext>;
let fake: ReturnType<typeof makeFakeHost>;
let voice: VoiceCarrier;
let ctl: any;

beforeEach(() => {
  clock = new ManualClock(1_000_000);
  decoded = [];
  sendResult = async () => {};
  audio = fakeAudioContext();
  fake = makeFakeHost({ targets: [A], clock, cadence: 'full', batchEligible: false });
  const host: VoiceHost = {
    ...fake.host,
    audioContext: () => audio as unknown as AudioContext,
    codec: () => codec,
    send: (kind, payload, t) => {
      fake.sent.push({ kind, payload, targets: [...t] });
      return sendResult();
    },
  };
  voice = new VoiceCarrier();
  ctl = voice;
  voice.bind(host);
  fake.attach({ voice });
  ctl.epoch = EP;
});

afterEach(() => {
  voice.unbind();
});

const timed = (seq: number, transitMs = 0, red?: number[], ep = 5) =>
  JSON.stringify({
    seq, ts: seq * 20_000, type: 'key', data: 'AA==', wts: Date.now() - transitMs, ep,
    ...(red ? { red: red.map(s => ({ seq: s, ts: s * 20_000, type: 'key', data: 'AA==', wts: Date.now(), ep })) } : {}),
  });
const receive = (chunk: string) => fake.deliver('voice', A, chunk);
const encode = (n: number) =>
  ctl.handleEncodedPacket({ type: 'key', timestampUs: n * 20_000, data: new Uint8Array(4) });
const ack = (seq: number) => fake.deliver('voice-ack', A, JSON.stringify({ v: 1, ep: EP, seq }));

describe('receive counters', () => {
  test('frames that arrive in their own packet are primaries', () => {
    for (const s of [1, 2, 3]) receive(timed(s));
    expect(voice.getReceiveCounters(A)).toMatchObject({
      ep: 5, framesPrimary: 3, framesRecovered: 0, framesMissing: 0, lostMissingMs: 0,
    });
  });

  test('a frame played from a redundant copy is recovered; one carried by no packet is missing', () => {
    receive(timed(1));
    // Seqs 2, 3 and 4 never arrived in their own packets; 3 and 4 ride seq 5.
    receive(timed(5, 0, [3, 4]));
    // Seq 2 may still be on its way: nothing is missing until the wait ends.
    expect(voice.getReceiveCounters(A)).toMatchObject({ framesPrimary: 1, framesMissing: 0 });
    clock.advance(VOICE_REORDER_HOLD_MS);
    expect(voice.getReceiveCounters(A)).toMatchObject({
      framesPrimary: 2, framesRecovered: 2, framesMissing: 1, lostMissingMs: VOICE_FRAME_MS,
    });
  });

  test('a frame skipped as old audio arrived (a primary) and its time is lost to lateness', () => {
    receive(timed(1, 500));
    receive(timed(2, 2500));
    expect(voice.getReceiveCounters(A)).toMatchObject({
      framesPrimary: 2, lostLateMs: VOICE_FRAME_MS,
    });
  });

  test('a new capture session from the sender restarts the counters and names its epoch', () => {
    receive(timed(1));
    receive(timed(2));
    receive(timed(1, 0, undefined, 6));
    expect(voice.getReceiveCounters(A)).toMatchObject({ ep: 6, framesPrimary: 1 });
  });

  test('a peer we have no voice from has no counters', () => {
    expect(voice.getReceiveCounters(A)).toBeNull();
    expect(voice.takeReceivePeaks(A)).toBeNull();
  });

  test('peaks are the worst since they were last taken', () => {
    receive(timed(1, 500));
    receive(timed(2, 1300));
    receive(timed(3, 600));
    const first = voice.takeReceivePeaks(A)!;
    expect(first.lateMaxMs).toBeGreaterThanOrEqual(790);
    expect(first.lateMaxMs).toBeLessThan(900);
    expect(voice.takeReceivePeaks(A)!.lateMaxMs).toBe(0);
  });
});

describe('lateness distribution, for sizing the playout buffer', () => {
  test('the window\'s percentiles are reported once per take', () => {
    receive(timed(1, 500));
    receive(timed(2, 520));
    receive(timed(3, 800));
    // Lateness against the fastest recent transit: 0, 20, 300.
    const first = voice.takeReceivePeaks(A)!.late!;
    expect(first.p50).toBeGreaterThanOrEqual(15);
    expect(first.p50).toBeLessThan(40);
    expect(first.p99).toBeGreaterThanOrEqual(290);
    expect(voice.takeReceivePeaks(A)!.late).toBeNull();
  });
});

describe('the lateness memory holds one sample per packet', () => {
  // The sender's hold decision and the link simulation both assume it
  // (second review 2026-11-26): three per batch made the memory 5 s.
  test('a batch of three frames is one arrival', () => {
    const f = (seq: number) => JSON.parse(timed(seq, 100));
    receive(JSON.stringify({ v: 2, frames: [f(1), f(2), f(3)] }));
    clock.advance(60);
    receive(JSON.stringify({ v: 2, frames: [f(4), f(5), f(6)] }));
    expect(ctl.peers.get(A).transits).toHaveLength(2);
  });

  test('every frame of a packet that waited in a queue is skipped, not only its last', () => {
    receive(timed(1, 100));
    const late = (seq: number) => JSON.parse(timed(seq, 2500));
    receive(JSON.stringify({ v: 2, frames: [late(2), late(3), late(4)] }));
    expect(decoded).toEqual([1]);
    expect(voice.getReceiveCounters(A)).toMatchObject({ lostLateMs: 3 * VOICE_FRAME_MS });
  });
});

describe('reorder window: the conductor does not keep the order of direct signals', () => {
  test('a packet overtaken by its successor is played in order, and nothing is missing', () => {
    receive(timed(1));
    receive(timed(3));
    expect(decoded).toEqual([1]);
    receive(timed(2));
    expect(decoded).toEqual([1, 2, 3]);
    expect(voice.getReceiveCounters(A)).toMatchObject({
      framesPrimary: 3, framesRecovered: 0, framesMissing: 0, framesReordered: 1, framesStale: 0,
    });
    expect(ctl.peers.get(A).holdTimer).toBeUndefined();
  });

  test('a late primary replaces the redundant copy: the frame is a primary, not recovered', () => {
    receive(timed(1));
    // 5 carries copies of 3 and 4; 2 is the gap it waits for.
    receive(timed(5, 0, [3, 4]));
    receive(timed(3));
    expect(decoded).toEqual([1]);
    receive(timed(2));
    expect(decoded).toEqual([1, 2, 3, 4, 5]);
    expect(voice.getReceiveCounters(A)).toMatchObject({
      framesPrimary: 4, framesRecovered: 1, framesMissing: 0, framesReordered: 2,
    });
  });

  test('redundant copies that fill the whole gap play at once, with no wait', () => {
    receive(timed(1));
    receive(timed(4, 0, [2, 3]));
    expect(decoded).toEqual([1, 2, 3, 4]);
    expect(ctl.peers.get(A).holdTimer).toBeUndefined();
  });

  test('a gap that never fills is declared when the wait ends, with no further packet', () => {
    receive(timed(1));
    receive(timed(4));
    clock.advance(VOICE_REORDER_HOLD_MS - 1);
    expect(decoded).toEqual([1]);
    clock.advance(1);
    expect(decoded).toEqual([1, 4]);
    expect(voice.getReceiveCounters(A)).toMatchObject({
      framesPrimary: 2, framesMissing: 2, lostMissingMs: 2 * VOICE_FRAME_MS,
    });
  });

  test('a primary that arrives after its gap was declared is counted stale', () => {
    receive(timed(1));
    receive(timed(3));
    clock.advance(VOICE_REORDER_HOLD_MS);
    receive(timed(2));
    expect(decoded).toEqual([1, 3]);
    expect(voice.getReceiveCounters(A)).toMatchObject({ framesMissing: 1, framesStale: 1 });
  });

  test('the worst wait is reported once per take', () => {
    receive(timed(1));
    receive(timed(3));
    clock.advance(40);
    receive(timed(2));
    expect(voice.takeReceivePeaks(A)!.holdMaxMs).toBe(40);
    expect(voice.takeReceivePeaks(A)!.holdMaxMs).toBe(0);
  });

  test('a new capture session discards frames still waiting from the old one', () => {
    receive(timed(1));
    receive(timed(5));
    receive(timed(1, 0, undefined, 6));
    clock.advance(VOICE_REORDER_HOLD_MS);
    expect(decoded).toEqual([1, 1]);
    expect(voice.getReceiveCounters(A)).toMatchObject({ ep: 6, framesPrimary: 1, framesMissing: 0 });
  });

  test('unbind disarms the wait', () => {
    receive(timed(1));
    receive(timed(3));
    expect(ctl.peers.get(A).holdTimer).toBeDefined();
    voice.unbind();
    expect(clock.pendingTimers).toBe(0);
    clock.advance(VOICE_REORDER_HOLD_MS);
    expect(decoded).toEqual([1]);
    expect(clock.pendingTimers).toBe(0);
  });
});

describe('playout: buffer depth, silence inserted, burst drops', () => {
  /** Plays seq as if decoded now; `wtsMs` is the sender's stamp for it. */
  function play(seq: number, wtsMs: number) {
    const state = ctl.peers.get(A);
    state.wtsByTs.set(seq * 20_000, wtsMs);
    ctl.playPcm(state, A, new Float32Array(960), seq * 20_000);
  }
  beforeEach(() => {
    // A real context's clock is past zero by the first frame; at exactly
    // zero the first frame takes the steady branch.
    audio.currentTime = 0.5;
    receive(timed(1));
  });

  test('the buffer depth is how far ahead of the audio clock a frame is scheduled', () => {
    play(1, 1000); // first frame: scheduled 80 ms ahead
    expect(voice.getReceiveQuality(A)!.bufMs).toBe(80);
    play(2, 1020); // steady: head is at 100 ms
    expect(voice.getReceiveQuality(A)!.bufMs).toBe(100);
    expect(voice.takeReceivePeaks(A)!.bufMaxMs).toBe(100);
  });

  test('when the buffer runs dry, the silence beyond the sender\'s own pause is counted', () => {
    play(1, 1000);
    play(2, 1020); // head at 0.62 s
    audio.currentTime = 1.5; // nothing arrived for 880 ms past the head
    play(3, 1040); // the sender produced it on schedule
    // Re-anchored at 1.58 s: 960 ms of silence where audio should have been.
    expect(voice.getReceiveCounters(A)!.silenceMs).toBe(960);
  });

  test('a pause the sender made itself (mute, withheld frames) is not counted as silence inserted', () => {
    play(1, 1000);
    play(2, 1020);
    audio.currentTime = 1.5;
    play(3, 1040 + 900); // the sender produced it 900 ms late
    expect(voice.getReceiveCounters(A)!.silenceMs).toBe(60);
  });

  test('frames dropped because the buffer is too deep are lost to bursts', () => {
    // 30 frames at once: the head passes now + 80 + 400 ms, the rest drop.
    for (let s = 1; s <= 30; s++) play(s, 1000 + s * 20);
    const c = voice.getReceiveCounters(A)!;
    expect(c.lostBurstMs).toBeGreaterThan(0);
    expect(c.lostBurstMs % VOICE_FRAME_MS).toBe(0);
  });
});

describe('send spread: when our sends left the page, and how long the conductor took to accept them', () => {
  test('the gaps between sends and the awaits are reported once per take', async () => {
    const resolvers: Array<() => void> = [];
    sendResult = () => new Promise<void>(r => resolvers.push(r));
    encode(1);
    clock.advance(60);
    ack(1);
    encode(2);
    clock.advance(200);
    ack(2);
    encode(3);
    // The conductor accepts each send 5 ms after the last one left.
    clock.advance(5);
    resolvers.forEach(r => r());
    await Promise.resolve();
    await Promise.resolve();
    const spread = voice.takeSendSpread()!;
    expect(spread.gap).toEqual({ p50: 60, p90: 200, p99: 200 });
    expect(spread.await).toEqual({ p50: 205, p90: 265, p99: 265 });
    expect(voice.takeSendSpread()).toBeNull();
  });

  test('the first send after a capture start has no gap before it', () => {
    encode(1);
    expect(voice.takeSendSpread()).toEqual({ gap: null, await: null, pktMs: '10' });
  });
});

/**
 * Review wave 2026-11-26: frames discarded at a mute or a cadence pause
 * had already taken sequence numbers, so the first packet afterwards
 * arrived ahead of a gap that could never fill, and the receiver's
 * reorder window held it for the full wait. Discarded frames give their
 * numbers back.
 */
describe('frames discarded before sending leave no gap in the numbering', () => {
  beforeEach(() => {
    fake.setBatchEligible(true);
  });
  const bodies = () => fake.sent.filter(s => s.kind === 'voice').map(s => s.payload);
  const seqs = () => bodies().flatMap(b => JSON.parse(b).frames.map((f: { seq: number }) => f.seq));

  test('a cadence pause', () => {
    for (const n of [1, 2, 3, 4, 5]) encode(n); // 1-3 sent, 4-5 buffered
    fake.setCadence('paused');
    encode(6); // discarded with the two buffered
    fake.setCadence('full');
    for (const n of [7, 8, 9]) encode(n);
    expect(seqs()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('a mute: the pcm gate gives the buffered frames\' numbers back too', () => {
    // The package's mute gate is `encodePcm` reading the mic handle's
    // track (Presence: the pump loop reading `encodingTrack`).
    const track = { enabled: true } as MediaStreamTrack;
    ctl.micHandle = { track, release() {} };
    for (const n of [1, 2, 3, 4, 5]) encode(n); // 1-3 sent, 4-5 buffered
    track.enabled = false;
    ctl.encodePcm(new Float32Array(960), 0); // discards the two buffered
    track.enabled = true;
    for (const n of [6, 7, 8]) encode(n);
    expect(seqs()).toEqual([1, 2, 3, 4, 5, 6]);
    ctl.micHandle = null;
  });

  test('negative control: the receiver plays the packet after the pause at once', () => {
    for (const n of [1, 2, 3, 4, 5]) encode(n);
    fake.setCadence('paused');
    encode(6);
    fake.setCadence('full');
    for (const n of [7, 8, 9]) encode(n);
    const before = decoded.length;
    for (const b of bodies()) receive(b);
    expect(decoded.length - before).toBe(6);
    expect(ctl.peers.get(A).holdTimer).toBeUndefined();
  });
});

describe('send counters', () => {
  test('frames sent to a target are counted per target', () => {
    for (const n of [1, 2, 3]) { encode(n); clock.advance(20); ack(n); }
    expect(voice.getSendCounters(A)).toEqual({ ep: EP, framesSent: 3, framesHeld: 0 });
  });

  test('a batch counts every frame it carries', () => {
    fake.setBatchEligible(true);
    for (const n of [1, 2, 3, 4, 5, 6]) encode(n);
    expect(voice.getSendCounters(A)).toMatchObject({ framesSent: 6 });
  });

  test('frames the send window withheld are counted as held, not sent', () => {
    encode(1);
    clock.advance(300);
    ack(1);
    encode(2);
    clock.advance(5000);
    encode(3); // probe
    clock.advance(20);
    encode(4); // withheld
    clock.advance(20);
    encode(5); // withheld
    expect(voice.getSendCounters(A)).toMatchObject({ framesSent: 3, framesHeld: 2 });
  });

  test('frames the cadence pause discarded are counted for the whole seat', () => {
    encode(1);
    fake.setCadence('paused');
    encode(2);
    encode(3);
    expect(voice.getFramesPaused()).toBe(2);
    expect(voice.getSendCounters(A)).toMatchObject({ framesSent: 1, framesHeld: 0 });
  });

  test('the queue peak is the worst since it was last taken', () => {
    encode(1);
    clock.advance(300);
    ack(1);
    encode(2);
    clock.advance(1500);
    encode(3);
    expect(voice.takeSendPeakQueueMs(A)).toBe(1200);
    ack(3);
    expect(voice.takeSendPeakQueueMs(A)).toBe(0);
  });

  test('a target we never sent to has none; a new capture session restarts them', async () => {
    expect(voice.getSendCounters(A)).toBeNull();
    encode(1);
    await voice.stopCapture();
    expect(voice.getSendCounters(A)).toBeNull();
    expect(voice.getFramesPaused()).toBe(0);
  });
});

describe('packet and decoded-block shape in the stats window (2026-12-19)', () => {
  // 0xF8: CELT fullband, 20 ms, one frame. 0xF9: the same, two frames (40 ms).
  const withToc = (seq: number, data: string) =>
    JSON.stringify({ seq, ts: seq * 20_000, type: 'key', data, wts: Date.now(), ep: 5 });

  test('the receive window names the distinct packet lengths that arrived, then empties', () => {
    receive(withToc(1, '+A=='));
    receive(withToc(2, '+A=='));
    receive(withToc(3, '+Q=='));
    expect(voice.takeReceivePeaks(A)!.pktMs).toBe('20,40');
    expect(voice.takeReceivePeaks(A)!.pktMs).toBeNull();
  });

  test('the receive window names the decoded blocks as frames@rate x channels', () => {
    receive(withToc(1, '+A=='));
    const state = ctl.peers.get(A);
    ctl.playPcm(state, A, new Float32Array(960), 20_000, { sampleRate: 48000, numberOfChannels: 1 });
    ctl.playPcm(state, A, new Float32Array(1920), 40_000, { sampleRate: 48000, numberOfChannels: 2 });
    ctl.playPcm(state, A, new Float32Array(960), 60_000);
    expect(voice.takeReceivePeaks(A)!.decoded).toBe('960@48000x1,1920@48000x2,960@-x-');
  });

  test('the send spread names the lengths of the packets our encoder made', async () => {
    ctl.handleEncodedPacket({ type: 'key', timestampUs: 0, data: new Uint8Array([0xf8, 0]) });
    ctl.handleEncodedPacket({ type: 'key', timestampUs: 20_000, data: new Uint8Array([0xf9, 0]) });
    await Promise.resolve();
    await Promise.resolve();
    expect(voice.takeSendSpread()!.pktMs).toBe('20,40');
  });

  test('a first voice packet logs the playout open with the codec and the context rate', () => {
    (audio as unknown as { sampleRate: number }).sampleRate = 48000;
    receive(withToc(1, '+A=='));
    expect(fake.logs.some(l => /^VoicePlayoutOpen \[uhCAk_vo\] codec=test ctxRate=48000$/.test(l))).toBe(true);
  });
});
