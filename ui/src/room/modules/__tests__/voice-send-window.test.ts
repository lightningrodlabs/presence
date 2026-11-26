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
  VOICE_SILENCE_MS,
  VOICE_SILENT_GRACE_MS,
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
    expect(decideVoiceSend(measured(300), 1000, 0).reason).toBe('nothing-outstanding');
  });

  test('before the first ack, a target is sent to (no base round trip yet)', () => {
    const l = recordVoiceSent(initialVoiceSendLedger(), 1, 0);
    expect(decideVoiceSend(l, 5000, 0)).toMatchObject({ send: true, reason: 'awaiting-first-ack' });
  });

  test('a target that never acked within VOICE_ACK_GRACE_MS is not waited for (an older build)', () => {
    let l = recordVoiceSent(initialVoiceSendLedger(), 1, 0);
    expect(decideVoiceSend(l, VOICE_ACK_GRACE_MS, 0).reason).toBe('no-acking-target');
    l = recordVoiceSent(l, 2, VOICE_ACK_GRACE_MS);
    expect(l.sent.map(s => s.seq)).toEqual([1]);
  });

  test('sends while the oldest unacknowledged packet is younger than base round trip + ack interval + budget', () => {
    const l = recordVoiceSent(measured(300), 2, 1000);
    expect(decideVoiceSend(l, 1000 + limitFor(300), 0)).toMatchObject({ send: true, reason: 'within-budget' });
  });

  test('an ack that drains the queue resumes sending', () => {
    let l = recordVoiceSent(measured(300), 2, 1000);
    l = recordVoiceSent(l, 3, 1100);
    l = recordVoiceAck(l, 3, 5000, 2000);
    expect(decideVoiceSend(l, 5000, 0).send).toBe(true);
  });
});

/**
 * Review wave 2026-11-26, Critical: the acks travel on the LISTENER's
 * upload, so "my packets are unacknowledged" cannot tell "my audio is
 * queued" from "their acks are queued". The first build held on that
 * alone, and a listener with a stalled upload stopped hearing a speaker
 * whose path to them was fine. Past the limit, the decision now needs
 * evidence about the forward path:
 *   - told late: an ack that arrived after the oldest unacknowledged
 *     packet was sent reports our audio arriving late (or not at all);
 *   - silent: nothing at all heard from the listener. Unknown cause, so
 *     send in full for VOICE_SILENT_GRACE_MS, then only probes;
 *   - otherwise (the listener is heard, and does not say we are late):
 *     the acks are what is delayed. Keep sending.
 */
describe('past the limit, the sender holds on evidence about the forward path', () => {
  const OVER = 1000 + limitFor(300) + 1;
  /** Oldest unacknowledged packet is past the limit at `OVER`; the newest
   *  send is recent, so no probe is due. */
  function overLimit(): VoiceSendLedger {
    let l = recordVoiceSent(measured(300), 2, 1000);
    l = recordVoiceSent(l, 3, OVER - 1);
    return l;
  }

  test('told late: holds, and names the age and the limit', () => {
    const l = recordVoiceAck(overLimit(), 1, OVER - 10, VOICE_QUEUE_BUDGET_MS + 1);
    expect(decideVoiceSend(l, OVER, 10)).toMatchObject({
      send: false, reason: 'told-late', oldestAgeMs: limitFor(300) + 1, limitMs: limitFor(300),
    });
  });

  test('told late, while holding: one probe every VOICE_PROBE_INTERVAL_MS', () => {
    let l = recordVoiceSent(measured(300), 2, 1000);
    const t = 1000 + Math.max(limitFor(300) + 1, VOICE_PROBE_INTERVAL_MS);
    l = recordVoiceAck(l, 1, t - 10, 5000);
    expect(decideVoiceSend(l, t, 10)).toMatchObject({ send: true, reason: 'probe' });
    const probed = recordVoiceSent(l, 3, t);
    expect(decideVoiceSend(probed, t + VOICE_PROBE_INTERVAL_MS - 1, 10).send).toBe(false);
    expect(decideVoiceSend(probed, t + VOICE_PROBE_INTERVAL_MS, 10).reason).toBe('probe');
  });

  test('the listener is heard and reports our audio on time: the acks are late, keep sending', () => {
    const l = recordVoiceAck(overLimit(), 1, OVER - 10, 40);
    expect(decideVoiceSend(l, OVER, 10)).toMatchObject({ send: true, reason: 'acks-delayed' });
  });

  test('the listener is heard but its acks carry no lateness (an older build): keep sending', () => {
    const l = recordVoiceAck(overLimit(), 1, OVER - 10);
    expect(decideVoiceSend(l, OVER, 10)).toMatchObject({ send: true, reason: 'acks-delayed' });
  });

  test('a late report from before the oldest unacknowledged packet was sent says nothing about it', () => {
    // The report of a muted stretch ("nothing from you for 5 s"), then we speak again.
    let l = recordVoiceAck(measured(300), 1, 900, 5000);
    l = recordVoiceSent(l, 2, 1000);
    l = recordVoiceSent(l, 3, OVER - 1);
    expect(decideVoiceSend(l, OVER, 10).send).toBe(true);
  });

  test('silent: full audio through the grace, because the listener may recover', () => {
    expect(decideVoiceSend(overLimit(), OVER, VOICE_SILENCE_MS)).toMatchObject({ send: true, reason: 'silent-grace' });
    expect(decideVoiceSend(overLimit(), OVER, VOICE_SILENT_GRACE_MS - 1)).toMatchObject({ send: true, reason: 'silent-grace' });
  });

  test('silent past the grace: scale back to probes', () => {
    expect(decideVoiceSend(overLimit(), OVER, VOICE_SILENT_GRACE_MS)).toMatchObject({ send: false, reason: 'silent' });
    const due = recordVoiceSent(measured(300), 2, 1000);
    expect(decideVoiceSend(due, 1000 + 20_000, 20_000)).toMatchObject({ send: true, reason: 'probe' });
  });

  test('never heard from at all counts as silent for as long as we have been waiting', () => {
    expect(decideVoiceSend(overLimit(), OVER, null).reason).toBe('silent-grace');
    const l = recordVoiceSent(recordVoiceSent(measured(300), 2, 1000), 3, 9_999);
    expect(decideVoiceSend(l, 10_000, null)).toMatchObject({ send: false, reason: 'silent' });
  });

  test('a repeated ack for the same seq still delivers its report', () => {
    let l = recordVoiceAck(overLimit(), 1, OVER - 20, 10);
    l = recordVoiceAck(l, 1, OVER - 10, 3000);
    expect(decideVoiceSend(l, OVER, 10).reason).toBe('told-late');
  });

  test('within the limit nothing else matters', () => {
    const l = recordVoiceAck(recordVoiceSent(measured(300), 2, 1000), 1, 1001, 9000);
    expect(decideVoiceSend(l, 1000 + limitFor(300), 60_000)).toMatchObject({ send: true, reason: 'within-budget' });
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
    expect(decideVoiceSend(l, 1779, 0)).toMatchObject({ send: true, reason: 'within-budget' });
  });
});
