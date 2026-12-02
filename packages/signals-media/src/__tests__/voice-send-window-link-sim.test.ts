// Copied from presence ui/src/room/modules/__tests__/voice-send-window-link-sim.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
/**
 * Closed-loop check of the voice send window against the 2026-11-20
 * mobile run, where the laptop's uplink stalled for seconds and the
 * desktop played its voice 10 to 24 s late.
 *
 * Model, 10 ms steps: one 60 ms voice batch of `PACKET_BYTES` every 60 ms
 * into a FIFO uplink of `capacity` bytes/s with a 600 ms one-way delay,
 * which carries nothing during `stall`. The receiver checks each arrival
 * with `voiceFrameLateMs` and plays it unless it is stale, and acks the
 * highest seq every 250 ms.
 *
 * The REVERSE path is modelled too (review wave 2026-11-26): acks, the
 * receiver's heartbeat reports and a pong every 2 s all travel on it,
 * with its own delay and its own stall. The first version delivered
 * every ack after a fixed 100 ms, so it could not fail on a listener
 * whose upload is the broken one.
 */
import { describe, expect, test } from 'vitest';
import {
  decideVoiceSend,
  initialVoiceSendLedger,
  initialVoiceTransits,
  recordVoiceAck,
  recordVoiceSent,
  recordVoiceTransit,
  foldVoiceFloor,
  voiceLateVsFloor,
  type VoiceFloor,
  voiceFrameLateMs,
  VOICE_ACK_HEARTBEAT_FOR_MS,
  VOICE_ACK_HEARTBEAT_INTERVAL_MS,
  VOICE_ACK_INTERVAL_MS,
  VOICE_STALE_PLAY_MS,
  VOICE_TRANSIT_SAMPLE_MIN_MS,
} from '../voice-send-window.js';

const PACKET_BYTES = 300; // about 40 kbps
const UP_DELAY_MS = 600;
const ACK_DELAY_MS = 100;

type Rule = 'evidence' | 'acks-only' | 'none';

function simulate(opts: {
  capacity: number;
  stall?: [number, number];
  seconds: number;
  /** `evidence` is this build; `acks-only` is the first build (hold on
   *  unacknowledged age alone); `none` is before the window existed. */
  rule?: Rule;
  /** One-way delay of the reverse path, from `reverseDelayFromMs` on
   *  (before that it is `ACK_DELAY_MS`, so the base round trip is that
   *  of a healthy path, as in a call that degrades). */
  reverseDelayMs?: number;
  reverseDelayFromMs?: number;
  /** The reverse path carries nothing during this window. */
  reverseStall?: [number, number];
  /** Packet period; 60 is a batch of three frames, 20 one frame. */
  packetMs?: number;
  /** From `atMs` on, the forward path takes `addMs` longer. */
  pathShift?: { atMs: number; addMs: number };
  /** Other traffic on the same ordered stream, at a fixed rate that does
   *  not adapt (fourth review, 2026-11-30: the path-shift rule took the
   *  standing queue it leaves as a slower path and sent into it). */
  competing?: { fromMs: number; bytesPerS: number };
}) {
  const packetMs = opts.packetMs ?? 60;
  const packetBytes = (PACKET_BYTES * packetMs) / 60;
  const { capacity, stall, seconds } = opts;
  const rule: Rule = opts.rule ?? 'evidence';
  const reverseArrival = (t: number) => {
    const rs = opts.reverseStall;
    const start = rs && t >= rs[0] && t < rs[1] ? rs[1] : t;
    const slow = opts.reverseDelayMs !== undefined && t >= (opts.reverseDelayFromMs ?? 0);
    return start + (slow ? opts.reverseDelayMs! : ACK_DELAY_MS);
  };
  let ledger = initialVoiceSendLedger();
  let transits = initialVoiceTransits();
  let linkFreeAt = 0;
  let seq = 0;
  const inFlight: Array<{ seq: number; sentAt: number; arriveAt: number }> = [];
  /** Everything on the reverse path; `ack` is absent on a pong. */
  const reverse: Array<{ at: number; ack?: { seq: number; lateMs: number; idleMs: number } }> = [];
  let lastSampleAt = -Infinity;
  let floor: VoiceFloor | null = null;
  let floorLate = 0;
  let highest = 0;
  let ackedUpTo = 0;
  let lastAckAt = -Infinity;
  let lastArrivalAt = -Infinity;
  let lastLate = 0;
  let heardAt: number | null = null;
  let maxPlayedDelay = 0;
  let produced = 0;
  let played = 0;
  let sent = 0;
  let maxQueueMs = 0;

  for (let t = 0; t < seconds * 1000; t += 10) {
    if (opts.competing && t >= opts.competing.fromMs) {
      linkFreeAt = Math.max(t, linkFreeAt) + (opts.competing.bytesPerS * 0.01 / capacity) * 1000;
    }
    maxQueueMs = Math.max(maxQueueMs, linkFreeAt - t);
    while (inFlight.length && inFlight[0].arriveAt <= t) {
      const p = inFlight.shift()!;
      const transit = t - p.sentAt;
      lastLate = voiceFrameLateMs(transits, transit);
      // The report's lateness, against the session floor (as `receiveFrame`).
      floor = foldVoiceFloor(floor, transit, t);
      floorLate = voiceLateVsFloor(floor, transit, t);
      const stale = rule !== 'none' && lastLate > VOICE_STALE_PLAY_MS;
      if (t - lastSampleAt >= VOICE_TRANSIT_SAMPLE_MIN_MS) {
        transits = recordVoiceTransit(transits, transit);
        lastSampleAt = t;
      }
      if (!stale) {
        if (p.sentAt < (seconds - 1) * 1000) played++;
        maxPlayedDelay = Math.max(maxPlayedDelay, transit);
      }
      highest = Math.max(highest, p.seq);
      lastArrivalAt = t;
    }
    // The receiver: an ack when something new arrived, a heartbeat report
    // while nothing does, and a pong every 2 s whatever happens.
    const idle = t - lastArrivalAt;
    const report = { seq: highest, lateMs: floorLate, idleMs: Number.isFinite(idle) ? idle : 0 };
    if (highest > ackedUpTo && t - lastAckAt >= VOICE_ACK_INTERVAL_MS) {
      reverse.push({ at: reverseArrival(t), ack: report });
      ackedUpTo = highest;
      lastAckAt = t;
    } else if (
      highest > 0 && idle < VOICE_ACK_HEARTBEAT_FOR_MS && t - lastAckAt >= VOICE_ACK_HEARTBEAT_INTERVAL_MS
    ) {
      reverse.push({ at: reverseArrival(t), ack: report });
      lastAckAt = t;
    }
    if (t % 2000 === 0) reverse.push({ at: reverseArrival(t) });

    for (const m of reverse.filter(x => x.at <= t)) {
      heardAt = t;
      if (m.ack) {
        // The first build's acks carried no report.
        ledger = recordVoiceAck(
          ledger, m.ack.seq, t,
          rule === 'evidence' ? { lateMs: m.ack.lateMs, idleMs: m.ack.idleMs } : undefined,
        );
      }
    }
    reverse.splice(0, reverse.length, ...reverse.filter(x => x.at > t));

    if (t % packetMs === 0) {
      // The last second is still in flight when the run ends.
      if (t < (seconds - 1) * 1000) produced++;
      seq++;
      let send = true;
      if (rule === 'evidence') send = decideVoiceSend(ledger, t, heardAt === null ? null : t - heardAt).send;
      if (rule === 'acks-only') {
        // The first build: past the limit it held, whatever the cause.
        const d = decideVoiceSend(ledger, t, 0);
        send = d.reason === 'acks-delayed' ? ledger.lastSentAtMs === null || t - ledger.lastSentAtMs >= 500 : d.send;
      }
      if (send) {
        sent++;
        let start = Math.max(t, linkFreeAt);
        if (stall && start >= stall[0] && start < stall[1]) start = stall[1];
        linkFreeAt = start + (packetBytes / capacity) * 1000;
        const extra = opts.pathShift && t >= opts.pathShift.atMs ? opts.pathShift.addMs : 0;
        inFlight.push({ seq, sentAt: t, arriveAt: linkFreeAt + UP_DELAY_MS + extra });
        ledger = recordVoiceSent(ledger, seq, t);
      }
    }
  }
  return { maxQueueMs, maxPlayedDelay, playedFraction: played / produced, sentFraction: sent / (seconds * 1000 / packetMs) };
}

describe('a 10 s uplink stall (the 2026-11-20 mobile run)', () => {
  const run = simulate({ capacity: 12_500, stall: [20_000, 30_000], seconds: 60 });
  const without = simulate({ capacity: 12_500, stall: [20_000, 30_000], seconds: 60, rule: 'none' });

  test('no audio is played more than about a second and a half late', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 100);
  });

  test('outside the stall, the audio still plays', () => {
    // 10 of 60 s are stalled; the rest should nearly all play.
    expect(run.playedFraction).toBeGreaterThan(0.75);
  });

  test('the sender is told and scales back: it does not send the whole stall into the queue', () => {
    // 10 s of 60 at two probes a second instead of 17 packets.
    expect(run.sentFraction).toBeLessThan(0.9);
  });

  test('negative control: without the window, the stall is played seconds late', () => {
    expect(without.maxPlayedDelay).toBeGreaterThan(5000);
  });
});

describe('an uplink slower than the voice rate', () => {
  // 3000 B/s = 24 kbps against about 40 kbps of voice.
  const run = simulate({ capacity: 3000, seconds: 60 });
  const without = simulate({ capacity: 3000, seconds: 60, rule: 'none' });

  test('the delay stays bounded instead of growing for the whole call', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 200);
    expect(without.maxPlayedDelay).toBeGreaterThan(20_000);
  });

  // Measured 2026-11-20 by sender budget: 400 ms 37%, 600 ms 32%, 750 ms
  // 27%. The sender sees the oldest unacked packet, but a new packet waits
  // behind the whole backlog, so a larger budget sends audio the receiver
  // then skips. 750 ms was chosen so the two sides agree on "old" and short
  // jitter spikes do not cut audio (second mobile run); this link cannot
  // carry the voice anyway.
  test('some audio still gets through', () => {
    expect(run.playedFraction).toBeGreaterThan(0.25);
  });
});

describe('a healthy uplink', () => {
  test('the window drops nothing', () => {
    const run = simulate({ capacity: 125_000, seconds: 30 });
    expect(run.playedFraction).toBeGreaterThan(0.99);
  });
});

/**
 * The review's Critical: the speaker's path is fine and the LISTENER's
 * upload is the broken one. The listener must keep hearing the speaker.
 */
describe('the listener\'s upload is the slow one (review wave 2026-11-26)', () => {
  test('acks 2.5 s late on a healthy forward path: nothing is held back', () => {
    const run = simulate({ capacity: 125_000, seconds: 40, reverseDelayMs: 2500, reverseDelayFromMs: 10_000 });
    expect(run.playedFraction).toBeGreaterThan(0.99);
  });

  test('negative control: the first build sent about half of that call', () => {
    const first = simulate({ capacity: 125_000, seconds: 40, reverseDelayMs: 2500, reverseDelayFromMs: 10_000, rule: 'acks-only' });
    expect(first.playedFraction).toBeLessThan(0.7);
  });

  test('the listener\'s upload stalls for 4 s: inside the grace, nothing is held back', () => {
    const run = simulate({ capacity: 125_000, seconds: 40, reverseStall: [15_000, 19_000] });
    expect(run.playedFraction).toBeGreaterThan(0.99);
  });

  test('it stalls for 20 s: full audio for the grace, then probes, then full again', () => {
    const run = simulate({ capacity: 125_000, seconds: 60, reverseStall: [15_000, 35_000] });
    // About 14 of 60 s at two probes a second.
    expect(run.playedFraction).toBeGreaterThan(0.7);
    expect(run.playedFraction).toBeLessThan(0.85);
  });
});

describe('both directions stall for 10 s', () => {
  const run = simulate({
    capacity: 12_500, seconds: 60, stall: [20_000, 30_000], reverseStall: [20_000, 30_000],
  });
  test('no old audio is played, and the rest of the call is heard', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 100);
    expect(run.playedFraction).toBeGreaterThan(0.7);
  });
});

/**
 * Second review, 2026-11-26. The receiver's "late" is measured against
 * the fastest of its last VOICE_TRANSIT_SAMPLES arrivals, and the new
 * sender rule depends on it. Production recorded one sample per FRAME
 * (three per packet), so that memory was 5 s where this model's was
 * 15 s: a slowly growing queue never read as late, and 5 s of grace
 * audio filled the whole memory. Production now records one sample per
 * packet (`voice-counters-wiring.test.ts` pins that), which is what this
 * model has always done.
 */
describe('a link slightly below the voice rate', () => {
  // 4500 B/s against 5000 B/s of voice: the queue grows 100 ms a second.
  const run = simulate({ capacity: 4500, seconds: 120 });
  test('the queue is noticed and the delay stays bounded', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 700);
  });
  test('negative control: with no window the delay grows for the whole call', () => {
    expect(simulate({ capacity: 4500, seconds: 120, rule: 'none' }).maxPlayedDelay).toBeGreaterThan(8000);
  });
});

describe('both directions stall for 20 s', () => {
  const run = simulate({
    capacity: 12_500, seconds: 80, stall: [20_000, 40_000], reverseStall: [20_000, 40_000],
  });
  test('the audio sent in the grace does not make the later probes look fresh', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 100);
  });
});

/**
 * Third review 2026-11-26: the band the 15 s memory still could not see.
 * Each of these grew without bound (96%: 12.6 s behind after 5 minutes).
 */
describe.each([
  ['94%', 4700], ['96%', 4800], ['98%', 4900], ['99%', 4950],
])('a link at %s of the voice rate, for five minutes', (_name, capacity) => {
  const run = simulate({ capacity, seconds: 300 });
  test('the delay stays bounded', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 700);
  });
  test('and most of the audio is still heard', () => {
    expect(run.playedFraction).toBeGreaterThan(0.6);
  });
});

describe('without batching (one 20 ms frame per packet)', () => {
  // The count-based memory spans 5 s here, where the first fix assumed 15.
  test('a link at 90% of the voice rate stays bounded', () => {
    const run = simulate({ capacity: 4500, seconds: 300, packetMs: 20 });
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 700);
  });
  test('a 20 s stall of both directions plays no old audio', () => {
    const run = simulate({
      capacity: 12_500, seconds: 80, packetMs: 20, stall: [20_000, 40_000], reverseStall: [20_000, 40_000],
    });
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 100);
  });
});

describe('the path itself gets 800 ms slower (a route change, not a queue)', () => {
  const run = simulate({ capacity: 125_000, seconds: 120, pathShift: { atMs: 30_000, addMs: 800 } });
  test('the sender holds for about VOICE_PATH_SHIFT_AFTER_MS, then takes the new level and resumes', () => {
    // 120 s, of which a few seconds are held.
    expect(run.playedFraction).toBeGreaterThan(0.9);
  });
});

describe.each([4500, 5200, 5350])('other traffic at a fixed %i B/s shares a 6000 B/s stream (fourth review)', bytesPerS => {
  // Voice is 5000 B/s, so the stream is over capacity whenever voice
  // sends in full, and a held sender's queue drains slowly or not at all.
  const run = simulate({ capacity: 6000, seconds: 300, competing: { fromMs: 60_000, bytesPerS } });
  test('the sender never takes the standing queue as the path and sends into it', () => {
    // Before the bound: 36 s and 56 s of queue at 4500 and 5200 B/s.
    expect(run.maxQueueMs).toBeLessThan(6000);
  });
});
