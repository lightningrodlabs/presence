import { describe, expect, test } from 'vitest';
import {
  decideVoiceSend,
  initialVoiceSendLedger,
  recordVoiceAck,
  recordVoiceSent,
  voiceBaseRttMs,
  VOICE_ACK_GRACE_MS,
  VOICE_ACK_INTERVAL_MS,
  VOICE_BASE_RTT_SAMPLES,
  VOICE_TRANSIT_SAMPLES,
  VOICE_PROBE_INTERVAL_MS,
  VOICE_QUEUE_BUDGET_MS,
  type VoiceSendLedger,
  initialVoiceTransits,
  recordVoiceTransit,
  voiceFrameLateMs,
  VOICE_STALE_PLAY_MS,
} from '../voice-send-window';

/** A ledger whose path has a measured base round trip of `rttMs`. */
function measured(rttMs: number): VoiceSendLedger {
  let l = recordVoiceSent(initialVoiceSendLedger(), 1, 0);
  l = recordVoiceAck(l, 1, rttMs);
  return l;
}

const limitFor = (rttMs: number) => rttMs + VOICE_ACK_INTERVAL_MS + VOICE_QUEUE_BUDGET_MS;

describe('the voice ack ledger', () => {
  test('an ack clears every packet up to its seq and samples the round trip of the newest', () => {
    let l = initialVoiceSendLedger();
    l = recordVoiceSent(l, 3, 0);
    l = recordVoiceSent(l, 6, 60);
    l = recordVoiceSent(l, 9, 120);
    l = recordVoiceAck(l, 6, 500);
    expect(l.sent.map(s => s.seq)).toEqual([9]);
    expect(l.acking).toBe(true);
    expect(voiceBaseRttMs(l)).toBe(440);
  });

  test('an older ack changes nothing', () => {
    let l = recordVoiceAck(recordVoiceSent(recordVoiceSent(initialVoiceSendLedger(), 3, 0), 6, 60), 6, 300);
    l = recordVoiceAck(l, 3, 400);
    expect(l.sent).toEqual([]);
    expect(voiceBaseRttMs(l)).toBe(240);
  });

  test('the base round trip is the smallest of the last VOICE_BASE_RTT_SAMPLES samples, however long ago they came', () => {
    let l = measured(300);
    let t = 100_000; // a long stall: no acks, so no samples
    l = recordVoiceSent(l, 2, t);
    l = recordVoiceAck(l, 2, t + 900); // 900 ms: the queue the stall left, not the path
    expect(voiceBaseRttMs(l)).toBe(300);
    for (let s = 3; s < 3 + VOICE_BASE_RTT_SAMPLES; s++) {
      t += 1000;
      l = recordVoiceAck(recordVoiceSent(l, s, t), s, t + 900);
    }
    expect(voiceBaseRttMs(l)).toBe(900); // a lasting path change is accepted
  });
});

describe('decideVoiceSend', () => {
  test('nothing outstanding sends', () => {
    expect(decideVoiceSend(measured(300), 1000).reason).toBe('nothing-outstanding');
  });

  test('before the first ack, a target is sent to (no base round trip yet)', () => {
    const l = recordVoiceSent(initialVoiceSendLedger(), 1, 0);
    expect(decideVoiceSend(l, 5000)).toMatchObject({ send: true, reason: 'awaiting-first-ack' });
  });

  test('a target that never acked within VOICE_ACK_GRACE_MS is not waited for (an older build)', () => {
    let l = recordVoiceSent(initialVoiceSendLedger(), 1, 0);
    expect(decideVoiceSend(l, VOICE_ACK_GRACE_MS).reason).toBe('no-acking-target');
    l = recordVoiceSent(l, 2, VOICE_ACK_GRACE_MS);
    expect(l.sent.map(s => s.seq)).toEqual([1]);
  });

  test('sends while the oldest unacknowledged packet is younger than base round trip + ack interval + budget', () => {
    const l = recordVoiceSent(measured(300), 2, 1000);
    expect(decideVoiceSend(l, 1000 + limitFor(300))).toMatchObject({ send: true, reason: 'within-budget' });
  });

  test('holds a packet once the oldest unacknowledged one waited longer than that: the audio would arrive old', () => {
    let l = recordVoiceSent(measured(300), 2, 1000);
    const t = 1000 + limitFor(300) + 1;
    l = recordVoiceSent(l, 3, t - 1); // the newest send is recent, so no probe yet
    expect(decideVoiceSend(l, t)).toMatchObject({
      send: false,
      reason: 'queue-over-budget',
      oldestAgeMs: limitFor(300) + 1,
      limitMs: limitFor(300),
    });
  });

  test('while holding, one probe goes out every VOICE_PROBE_INTERVAL_MS so a recovered link is acked again', () => {
    const l = recordVoiceSent(measured(300), 2, 1000);
    const t = 1000 + Math.max(limitFor(300) + 1, VOICE_PROBE_INTERVAL_MS);
    expect(decideVoiceSend(l, t)).toMatchObject({ send: true, reason: 'probe' });
    const probed = recordVoiceSent(l, 3, t);
    expect(decideVoiceSend(probed, t + VOICE_PROBE_INTERVAL_MS - 1).send).toBe(false);
    expect(decideVoiceSend(probed, t + VOICE_PROBE_INTERVAL_MS).reason).toBe('probe');
  });

  test('an ack that drains the queue resumes sending', () => {
    let l = recordVoiceSent(measured(300), 2, 1000);
    l = recordVoiceSent(l, 3, 1100);
    l = recordVoiceAck(l, 3, 5000);
    expect(decideVoiceSend(l, 5000).send).toBe(true);
  });
});

describe('receive side: frames that waited in a queue are not played', () => {
  test('a frame is stale by how much slower it came than the fastest one in the window', () => {
    let t = initialVoiceTransits();
    t = recordVoiceTransit(t, 700);
    t = recordVoiceTransit(t, 650);
    expect(voiceFrameLateMs(t, 650 + VOICE_STALE_PLAY_MS)).toBe(VOICE_STALE_PLAY_MS);
  });

  test('no history means nothing is late', () => {
    expect(voiceFrameLateMs(initialVoiceTransits(), 99_000)).toBe(0);
  });

  test('a gap in arrivals does not age the reference out (the stall that queued the audio)', () => {
    let t = recordVoiceTransit(initialVoiceTransits(), 600);
    t = recordVoiceTransit(t, 10_500);
    expect(voiceFrameLateMs(t, 10_400)).toBe(10_400 - 600);
  });

  test('after VOICE_TRANSIT_SAMPLES slower arrivals, the slower path is the reference', () => {
    let t = recordVoiceTransit(initialVoiceTransits(), 100);
    for (let i = 0; i < VOICE_TRANSIT_SAMPLES; i++) t = recordVoiceTransit(t, 3000);
    expect(voiceFrameLateMs(t, 3000)).toBe(0);
  });
});

describe('one threshold for old audio (2026-11-20 mobile run 2)', () => {
  test('the sender holds only audio the receiver would skip: budget + ack interval = VOICE_STALE_PLAY_MS', () => {
    expect(VOICE_QUEUE_BUDGET_MS + VOICE_ACK_INTERVAL_MS).toBe(VOICE_STALE_PLAY_MS);
  });

  test('the field holds no longer fire: base 120 ms, oldest unacknowledged 779 ms', () => {
    let l = recordVoiceSent(measured(120), 2, 1000);
    l = recordVoiceSent(l, 3, 1770); // recent: no probe due, so the limit decides
    expect(decideVoiceSend(l, 1779)).toMatchObject({ send: true, reason: 'within-budget' });
  });
});
