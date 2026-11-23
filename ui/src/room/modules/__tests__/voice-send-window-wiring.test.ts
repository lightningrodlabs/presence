import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { writable } from 'svelte/store';
import { voiceController, VOICE_ACK_MODULE_ID } from '../voice';
import { ManualClock } from '../../../clock.testing';
import {
  VOICE_STALE_PLAY_MS,
  VOICE_ACK_INTERVAL_MS,
  VOICE_PROBE_INTERVAL_MS,
  VOICE_QUEUE_BUDGET_MS,
} from '../voice-send-window';
import type { StreamsStore } from '../../../streams-store';

/**
 * The voice send window over the real controller (2026-11-20): receivers
 * acknowledge what they played; senders drop audio that would arrive old.
 */

const A = 'uhCAk_voice_window_peer_A';
const B = 'uhCAk_voice_window_peer_B';
const EP = 77;

class StubAudioDecoder {
  static decoded: number[] = [];
  state = 'configured';
  constructor(_opts: unknown) {}
  configure(_c: unknown): void {}
  decode(c: { opts: { timestamp: number } }): void { StubAudioDecoder.decoded.push(c.opts.timestamp / 20_000); }
  close(): void { this.state = 'closed'; }
}
class StubEncodedAudioChunk {
  constructor(public opts: unknown) {}
}

let clock: ManualClock;
let sent: Array<{ moduleId: string; body: string; targets: string[] }>;
let targets: ReturnType<typeof writable<Set<string>>>;
const ctl = voiceController as any;

beforeEach(() => {
  (globalThis as Record<string, unknown>).AudioDecoder = StubAudioDecoder;
  (globalThis as Record<string, unknown>).EncodedAudioChunk = StubEncodedAudioChunk;
  clock = new ManualClock(1_000_000);
  StubAudioDecoder.decoded = [];
  sent = [];
  targets = writable(new Set([A]));
  voiceController.bind({
    clock,
    micSource: { ensureAudioContext: () => ({}) as AudioContext },
    signalsStats: new Map(),
    logger: { logCustomMessage: () => {} },
    _signalsTargets: { subscribe: targets.subscribe },
    signalsCadence: () => ({ mode: 'full' }),
    voiceBatchEligible: () => false,
    sendModuleData: async (moduleId: string, body: string, t?: Iterable<string>) => {
      sent.push({ moduleId, body, targets: [...(t ?? [])] });
    },
  } as unknown as StreamsStore);
  ctl.epoch = EP;
});

afterEach(() => {
  voiceController.unbind();
  delete (globalThis as Record<string, unknown>).AudioDecoder;
  delete (globalThis as Record<string, unknown>).EncodedAudioChunk;
});

const frame = (seq: number) =>
  JSON.stringify({ seq, ts: seq * 20_000, type: 'key', data: 'AA==', wts: 1, ep: 5 });
const acks = () => sent.filter(s => s.moduleId === VOICE_ACK_MODULE_ID).map(s => ({ ...JSON.parse(s.body), to: s.targets }));
const voiceSends = () => sent.filter(s => s.moduleId === 'voice');
const encode = (n: number) =>
  ctl.handleEncodedChunk({ byteLength: 4, copyTo: () => {}, timestamp: n * 20_000, type: 'key' });
const ack = (from: string, seq: number, ep = EP) =>
  voiceController.receiveAck(from, JSON.stringify({ v: 1, ep, seq }));

describe('receiver acknowledgements', () => {
  test('the first frame is acknowledged at once to its sender, naming epoch and seq', () => {
    voiceController.receiveFrame(A, frame(1));
    expect(acks()).toEqual([{ v: 1, ep: 5, seq: 1, to: [A] }]);
  });

  test('frames within an ack interval are acknowledged once, when it ends, by the highest seq', () => {
    voiceController.receiveFrame(A, frame(1));
    clock.advance(60);
    voiceController.receiveFrame(A, frame(2));
    clock.advance(60);
    voiceController.receiveFrame(A, frame(3));
    expect(acks().map(a => a.seq)).toEqual([1]);
    clock.advance(VOICE_ACK_INTERVAL_MS);
    expect(acks().map(a => a.seq)).toEqual([1, 3]);
  });

  test('unbind cancels a pending ack', () => {
    voiceController.receiveFrame(A, frame(1));
    voiceController.receiveFrame(A, frame(2));
    voiceController.unbind();
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe('sender window', () => {
  /** Sends seq 1, acks it after `rttMs` so the path has a base round trip. */
  function measure(rttMs: number) {
    encode(1);
    clock.advance(rttMs);
    ack(A, 1);
  }

  test('a packet is dropped, not queued, once the oldest unacked one waited past the limit', () => {
    measure(300);
    encode(2);
    // Send every 20 ms with no ack: the oldest (seq 2) ages past the limit.
    const limit = 300 + VOICE_ACK_INTERVAL_MS + VOICE_QUEUE_BUDGET_MS;
    for (let n = 3; clock.now() - 1_000_000 - 300 <= limit + 20; n++) {
      clock.advance(20);
      encode(n);
    }
    const before = voiceSends().length;
    clock.advance(20);
    encode(999);
    expect(voiceSends().length).toBe(before);
    expect(ctl._voiceTx.dropped).toBeGreaterThan(0);
  });

  test('while dropping, a probe still goes out every VOICE_PROBE_INTERVAL_MS', () => {
    measure(300);
    encode(2);
    clock.advance(2000);
    encode(3); // probe: nothing sent for 2 s
    clock.advance(20);
    encode(4); // dropped
    clock.advance(VOICE_PROBE_INTERVAL_MS);
    encode(5); // probe
    expect(voiceSends().map(s => JSON.parse(s.body).seq)).toEqual([1, 2, 3, 5]);
  });

  test('an ack that drains the queue resumes sending', () => {
    measure(300);
    encode(2);
    clock.advance(2000);
    encode(3);
    ack(A, 3);
    clock.advance(20);
    encode(4);
    expect(voiceSends().map(s => JSON.parse(s.body).seq)).toEqual([1, 2, 3, 4]);
  });

  test('an ack for another capture epoch is ignored', () => {
    measure(300);
    encode(2);
    clock.advance(2000);
    encode(3); // probe
    ack(A, 3, EP + 1);
    clock.advance(20);
    encode(4);
    expect(voiceSends().map(s => JSON.parse(s.body).seq)).toEqual([1, 2, 3]);
  });

  test('a target that is behind is dropped while a target that keeps up still gets the packet', () => {
    targets.set(new Set([A, B]));
    encode(1);
    clock.advance(300);
    ack(A, 1);
    ack(B, 1);
    encode(2);
    clock.advance(2000);
    ack(B, 2);
    encode(3); // A: probe (nothing sent for 2 s)
    clock.advance(20);
    encode(4);
    const last = voiceSends()[voiceSends().length - 1];
    expect(JSON.parse(last.body).seq).toBe(4);
    expect(last.targets).toEqual([B]);
  });

  test('stopCapture starts the next session with fresh ledgers', async () => {
    measure(300);
    encode(2);
    clock.advance(2000);
    encode(3);
    await voiceController.stopCapture();
    ctl.epoch = EP + 1;
    clock.advance(20);
    encode(4);
    expect(voiceSends().length).toBe(4);
  });
});

describe('receiver: audio that waited in a queue', () => {
  const timed = (seq: number, transitMs: number) =>
    JSON.stringify({ seq, ts: seq * 20_000, type: 'key', data: 'AA==', wts: Date.now() - transitMs, ep: 5 });

  test('a frame much slower than the fastest recent one is acknowledged but not played', () => {
    voiceController.receiveFrame(A, timed(1, 500));
    clock.advance(VOICE_ACK_INTERVAL_MS);
    voiceController.receiveFrame(A, timed(2, 500 + VOICE_STALE_PLAY_MS + 200));
    clock.advance(VOICE_ACK_INTERVAL_MS);
    voiceController.receiveFrame(A, timed(3, 520));
    expect(StubAudioDecoder.decoded).toEqual([1, 3]);
    expect(acks().map(a => a.seq)).toEqual([1, 2, 3]);
  });
});

describe('receive quality for display', () => {
  const timed = (seq: number, transitMs: number) =>
    JSON.stringify({ seq, ts: seq * 20_000, type: 'key', data: 'AA==', wts: Date.now() - transitMs, ep: 5 });

  test('reports how late the newest audio came and counts a run of late frames as one gap', () => {
    voiceController.receiveFrame(A, timed(1, 500));
    expect(voiceController.getReceiveQuality(A)).toEqual({ lateMs: 0, bufMs: 0, gaps: 0 });
    voiceController.receiveFrame(A, timed(2, 2000));
    voiceController.receiveFrame(A, timed(3, 2000));
    const q = voiceController.getReceiveQuality(A)!;
    expect(q.gaps).toBe(1);
    expect(q.lateMs).toBeGreaterThanOrEqual(1490);
    voiceController.receiveFrame(A, timed(4, 500));
    voiceController.receiveFrame(A, timed(5, 2000));
    expect(voiceController.getReceiveQuality(A)!.gaps).toBe(2);
  });

  test('a playout reset counts as a gap only from VOICE_GAP_MIN_MS', () => {
    voiceController.receiveFrame(A, timed(1, 500));
    ctl._logPlayoutReset(A, 'behind', 0.007);
    expect(voiceController.getReceiveQuality(A)!.gaps).toBe(0);
    ctl._logPlayoutReset(A, 'behind', 0.3);
    ctl._logPlayoutReset(A, 'overcap-drop', 0.01);
    expect(voiceController.getReceiveQuality(A)!.gaps).toBe(2);
  });

  test('a peer we have no voice from has no quality', () => {
    expect(voiceController.getReceiveQuality(B)).toBeNull();
  });
});

describe('send stats for display', () => {
  test('the last full one-second window: kbps and dropped packets', () => {
    encode(1);
    clock.advance(300);
    ack(A, 1);
    encode(2);
    clock.advance(2000);
    encode(3); // probe
    clock.advance(20);
    encode(4); // dropped
    clock.advance(1000);
    encode(5); // closes the window
    const s = voiceController.getSendStats();
    expect(s.dropped).toBe(1);
    expect(s.kbps).toBeGreaterThan(0);
  });
});

describe('per-person send quality for display', () => {
  test('queue is how long our oldest unacknowledged packet to them waited past the base round trip; held counts withheld packets', () => {
    encode(1);
    clock.advance(300);
    ack(A, 1); // base round trip 300 ms
    encode(2);
    clock.advance(2000);
    encode(3); // probe
    clock.advance(20);
    encode(4); // held from A
    expect(voiceController.getSendQuality(A)).toEqual({ queueMs: 2020 - 300, held: 1 });
  });

  test('held counts only the last minute', () => {
    encode(1);
    clock.advance(300);
    ack(A, 1);
    encode(2);
    clock.advance(2000);
    encode(3);
    clock.advance(20);
    encode(4);
    ack(A, 4);
    clock.advance(61_000);
    expect(voiceController.getSendQuality(A)!.held).toBe(0);
  });

  test('nobody we have sent voice to has no send quality', () => {
    expect(voiceController.getSendQuality(B)).toBeNull();
  });
});
