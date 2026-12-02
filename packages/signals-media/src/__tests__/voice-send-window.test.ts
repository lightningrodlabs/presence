// Copied from presence ui/src/room/modules/__tests__/voice-send-window.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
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
  VOICE_PATH_SHIFT_AFTER_MS,
  VOICE_PATH_SHIFT_MAX_MS,
  VOICE_FLOOR_RISE_MS_PER_S,
  foldVoiceFloor,
  voiceLateVsFloor,
  type VoiceSendLedger,
  initialVoiceTransits,
  recordVoiceTransit,
  voiceFrameLateMs,
  VOICE_STALE_PLAY_MS,
} from '../voice-send-window.js';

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
    l = recordVoiceAck(l, 3, 5000, { lateMs: 2000, idleMs: 0 });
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
    const l = recordVoiceAck(recordVoiceAck(overLimit(), 1, OVER - 10, { lateMs: VOICE_QUEUE_BUDGET_MS + 1, idleMs: 0 }), 1, OVER - 10, { lateMs: VOICE_QUEUE_BUDGET_MS + 1, idleMs: 0 });
    expect(decideVoiceSend(l, OVER, 10)).toMatchObject({
      send: false, reason: 'told-late', oldestAgeMs: limitFor(300) + 1, limitMs: limitFor(300),
    });
  });

  test('told late, while holding: one probe every VOICE_PROBE_INTERVAL_MS', () => {
    let l = recordVoiceSent(measured(300), 2, 1000);
    const t = 1000 + Math.max(limitFor(300) + 1, VOICE_PROBE_INTERVAL_MS);
    l = recordVoiceAck(recordVoiceAck(l, 1, t - 10, { lateMs: 5000, idleMs: 0 }), 1, t - 10, { lateMs: 5000, idleMs: 0 });
    expect(decideVoiceSend(l, t, 10)).toMatchObject({ send: true, reason: 'probe' });
    const probed = recordVoiceSent(l, 3, t);
    expect(decideVoiceSend(probed, t + VOICE_PROBE_INTERVAL_MS - 1, 10).send).toBe(false);
    expect(decideVoiceSend(probed, t + VOICE_PROBE_INTERVAL_MS, 10).reason).toBe('probe');
  });

  test('the listener is heard and reports our audio on time: the acks are late, keep sending', () => {
    const l = recordVoiceAck(overLimit(), 1, OVER - 10, { lateMs: 40, idleMs: 0 });
    expect(decideVoiceSend(l, OVER, 10)).toMatchObject({ send: true, reason: 'acks-delayed' });
  });

  test('the listener is heard but its acks carry no lateness (an older build): keep sending', () => {
    const l = recordVoiceAck(overLimit(), 1, OVER - 10);
    expect(decideVoiceSend(l, OVER, 10)).toMatchObject({ send: true, reason: 'acks-delayed' });
  });

  test('a late report from before the oldest unacknowledged packet was sent says nothing about it', () => {
    // The report of a muted stretch ("nothing from you for 5 s"), then we speak again.
    let l = recordVoiceAck(measured(300), 1, 900, { lateMs: 5000, idleMs: 0 });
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
    let l = recordVoiceAck(overLimit(), 1, OVER - 20, { lateMs: 10, idleMs: 0 });
    l = recordVoiceAck(recordVoiceAck(l, 1, OVER - 10, { lateMs: 3000, idleMs: 0 }), 1, OVER - 10, { lateMs: 3000, idleMs: 0 });
    expect(decideVoiceSend(l, OVER, 10).reason).toBe('told-late');
  });

  test('within the limit, one late report and any silence change nothing', () => {
    const l = recordVoiceAck(recordVoiceSent(measured(300), 2, 1000), 1, 1001, { lateMs: 9000, idleMs: 0 });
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

/**
 * Third review 2026-11-26. "Late" was measured against the fastest of
 * the receiver's recent arrivals, and a slowly growing queue drags that
 * reference along with it: at 96% of the voice rate the audio was 12 s
 * behind after 5 minutes and nothing was ever held. The report is now
 * measured against a floor that does not follow a queue: the fastest
 * arrival of the capture session, allowed to rise only as fast as two
 * clocks can drift apart.
 */
describe('the lateness floor', () => {
  test('the first arrival is the floor', () => {
    const f = foldVoiceFloor(null, 300, 1000);
    expect(voiceLateVsFloor(f, 300, 1000)).toBe(0);
  });

  test('a faster arrival lowers it at once', () => {
    let f = foldVoiceFloor(null, 300, 1000);
    f = foldVoiceFloor(f, 250, 2000);
    expect(voiceLateVsFloor(f, 300, 2000)).toBe(50);
  });

  test('slower arrivals do not raise it: a queue that grows 40 ms a second is seen in full', () => {
    let f = foldVoiceFloor(null, 300, 0);
    for (let t = 1; t <= 30; t++) f = foldVoiceFloor(f, 300 + 40 * t, t * 1000);
    // 1200 ms of queue after 30 s, less the drift allowance.
    const late = voiceLateVsFloor(f, 300 + 40 * 30, 30_000);
    expect(late).toBeGreaterThan(1150);
    expect(late).toBeLessThanOrEqual(1200);
  });

  test('it rises by VOICE_FLOOR_RISE_MS_PER_S, so clocks that drift apart are not a queue', () => {
    let f = foldVoiceFloor(null, 300, 0);
    // An hour of 100 ppm drift: 360 ms.
    for (let t = 1; t <= 3600; t++) f = foldVoiceFloor(f, 300 + 0.1 * t, t * 1000);
    expect(voiceLateVsFloor(f, 300 + 360, 3_600_000)).toBeLessThan(5);
    expect(VOICE_FLOOR_RISE_MS_PER_S).toBeGreaterThanOrEqual(0.2);
  });
});

describe('the receiver\'s report has two parts', () => {
  const OVER = 1000 + limitFor(300) + 1;
  function overLimit(): VoiceSendLedger {
    let l = recordVoiceSent(measured(300), 2, 1000);
    l = recordVoiceSent(l, 3, OVER - 1);
    return l;
  }
  const report = (l: VoiceSendLedger, at: number, lateMs: number, idleMs: number) =>
    recordVoiceAck(l, 1, at, { lateMs, idleMs });

  test('nothing arriving (idle past the budget) holds', () => {
    const l = report(overLimit(), OVER - 10, 0, VOICE_QUEUE_BUDGET_MS + 1);
    expect(decideVoiceSend(l, OVER, 10).reason).toBe('told-late');
  });

  test('arriving late holds', () => {
    const l = report(report(overLimit(), OVER - 20, VOICE_QUEUE_BUDGET_MS + 1, 0), OVER - 10, VOICE_QUEUE_BUDGET_MS + 1, 0);
    expect(decideVoiceSend(l, OVER, 10).reason).toBe('told-late');
  });

  /**
   * Port divergence from Presence dfb7458 (signals-media 0.2.0): an ack for
   * a seq below the acknowledged one was reordered on the way, so its report
   * is older than the one already applied and must not end a hold.
   */
  function heldAtSeq2(): VoiceSendLedger {
    let l = recordVoiceSent(measured(300), 2, 400);
    l = recordVoiceAck(l, 2, 700); // ackedSeq 2
    l = recordVoiceSent(l, 3, 1000);
    l = recordVoiceAck(l, 2, 1001, { lateMs: 3000, idleMs: 0 });
    l = recordVoiceAck(l, 2, 1002, { lateMs: 3000, idleMs: 0 });
    l = recordVoiceSent(l, 4, 1003);
    return l;
  }

  test('an older ack carrying an on-time report ends no hold and restarts no path-shift watch', () => {
    const held = heldAtSeq2();
    expect(decideVoiceSend(held, 1010, 0)).toMatchObject({ send: false, reason: 'told-late' });
    const l = recordVoiceAck(held, 1, 1005, { lateMs: 0, idleMs: 0 });
    expect(l.lateStreak).toBe(held.lateStreak);
    expect(l.lateSinceMs).toBe(held.lateSinceMs);
    expect(l.lateSinceMs).not.toBeNull();
    expect(l).toEqual(held);
    expect(decideVoiceSend(l, 1010, 0)).toMatchObject({ send: false, reason: 'told-late' });
  });

  test('a same-seq ack (a heartbeat) still applies its report', () => {
    const l = recordVoiceAck(heldAtSeq2(), 2, 1005, { lateMs: 0, idleMs: 0 });
    expect(l.lateStreak).toBe(0);
    expect(l.lateSinceMs).toBeNull();
    expect(decideVoiceSend(l, 1010, 0).send).toBe(true);
  });

  test('one late report holds nothing: a single packet delayed on the path is not a queue', () => {
    const l = report(overLimit(), OVER - 10, 3000, 0);
    expect(decideVoiceSend(l, OVER, 10).send).toBe(true);
  });

  test('told late holds even while our own unacknowledged age is within its limit', () => {
    // The limit follows our recent acks, and a slowly growing queue
    // raises those too: the report is the evidence that does not drift.
    let l = recordVoiceSent(measured(300), 2, 1000);
    l = report(report(l, 1001, 3000, 0), 1002, 3000, 0);
    l = recordVoiceSent(l, 3, 1003);
    expect(decideVoiceSend(l, 1010, 0)).toMatchObject({ send: false, reason: 'told-late' });
  });

  /**
   * A held sender sends only probes, so a queue drains within seconds.
   * If the probes still arrive just as late after VOICE_PATH_SHIFT_AFTER_MS,
   * it was no queue: the path itself got slower. The sender takes the new
   * level as normal and resumes.
   */
  test('still told late after VOICE_PATH_SHIFT_AFTER_MS of arriving packets: the path got slower, resume', () => {
    let l = overLimit();
    const END = VOICE_PATH_SHIFT_AFTER_MS + 500;
    for (let t = 0; t <= END; t += 250) l = report(l, OVER + t, 900, 100);
    l = recordVoiceSent(l, 4, OVER + END + 1); // recent send: a hold would refuse, a probe is not due
    expect(decideVoiceSend(l, OVER + END + 2, 10).send).toBe(true);
    // And a queue ON TOP of the new level is still seen.
    l = report(l, OVER + END + 250, 900 + VOICE_QUEUE_BUDGET_MS + 1, 100);
    l = report(l, OVER + END + 500, 900 + VOICE_QUEUE_BUDGET_MS + 1, 100);
    l = recordVoiceSent(l, 5, OVER + END + 501);
    expect(decideVoiceSend(l, OVER + END + 502, 10).reason).toBe('told-late');
  });

  test('a level that is still FALLING is a queue draining, not a slower path: keep holding', () => {
    // 33 ms a second: other traffic leaves the stream almost full, so a
    // held sender's queue drains slowly (fourth review, 2026-11-30).
    let l = overLimit();
    const END = 3 * VOICE_PATH_SHIFT_AFTER_MS;
    for (let t = 0; t <= END; t += 250) l = report(l, OVER + t, 3000 - t * 0.033, 100);
    expect(l.lateOffsetMs).toBe(0);
    l = recordVoiceSent(l, 4, OVER + END + 1);
    expect(decideVoiceSend(l, OVER + END + 2, 10).send).toBe(false);
  });

  test('a level that is still RISING is not taken either', () => {
    let l = overLimit();
    const END = 3 * VOICE_PATH_SHIFT_AFTER_MS;
    for (let t = 0; t <= END; t += 250) l = report(l, OVER + t, 900 + t * 0.05, 100);
    expect(l.lateOffsetMs).toBe(0);
  });

  test('spikes on a steady level do not stop it being taken (the level is the smallest report)', () => {
    let l = overLimit();
    const END = VOICE_PATH_SHIFT_AFTER_MS + 500;
    for (let t = 0, i = 0; t <= END; t += 250, i++) l = report(l, OVER + t, 900 + (i % 4 === 0 ? 400 : 10), 100);
    expect(l.lateOffsetMs).toBeGreaterThanOrEqual(900);
    expect(l.lateOffsetMs).toBeLessThanOrEqual(910);
  });

  test('no more than VOICE_PATH_SHIFT_MAX_MS is ever taken as the path', () => {
    let l = overLimit();
    for (let t = 0; t <= 4 * VOICE_PATH_SHIFT_AFTER_MS; t += 250) l = report(l, OVER + t, 20_000, 100);
    expect(l.lateOffsetMs).toBe(VOICE_PATH_SHIFT_MAX_MS);
    l = recordVoiceSent(l, 4, OVER + 4 * VOICE_PATH_SHIFT_AFTER_MS + 1);
    expect(decideVoiceSend(l, OVER + 4 * VOICE_PATH_SHIFT_AFTER_MS + 2, 10).send).toBe(false);
  });

  test('one moment before that, it still holds', () => {
    let l = overLimit();
    for (let t = 0; t < VOICE_PATH_SHIFT_AFTER_MS - 250; t += 250) l = report(l, OVER + t, 900, 100);
    l = recordVoiceSent(l, 4, OVER + VOICE_PATH_SHIFT_AFTER_MS - 300);
    expect(decideVoiceSend(l, OVER + VOICE_PATH_SHIFT_AFTER_MS - 299, 10).send).toBe(false);
  });

  test('NOTHING arriving never counts as a slower path, however long', () => {
    let l = overLimit();
    for (let t = 0; t <= 4 * VOICE_PATH_SHIFT_AFTER_MS; t += 500) l = report(l, OVER + t, 0, 1000 + t);
    l = recordVoiceSent(l, 4, OVER + 4 * VOICE_PATH_SHIFT_AFTER_MS);
    expect(decideVoiceSend(l, OVER + 4 * VOICE_PATH_SHIFT_AFTER_MS + 1, 10).reason).toBe('told-late');
  });

  test('when the path gets fast again, the accepted level comes back down with it', () => {
    let l = overLimit();
    for (let t = 0; t <= VOICE_PATH_SHIFT_AFTER_MS + 500; t += 250) l = report(l, OVER + t, 900, 100);
    l = report(l, OVER + 10_000, 20, 100);
    l = report(l, OVER + 10_250, VOICE_QUEUE_BUDGET_MS + 21, 100);
    l = report(l, OVER + 10_500, VOICE_QUEUE_BUDGET_MS + 21, 100);
    l = recordVoiceSent(l, 4, OVER + 10_501);
    expect(decideVoiceSend(l, OVER + 10_502, 10).reason).toBe('told-late');
  });
});
