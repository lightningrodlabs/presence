/**
 * Closed-loop check of the voice send window against the 2026-11-20
 * mobile run, where the laptop's uplink stalled for seconds and the
 * desktop played its voice 10 to 24 s late.
 *
 * Model, 10 ms steps: one 60 ms voice batch of `PACKET_BYTES` every 60 ms
 * into a FIFO uplink of `capacity` bytes/s with a 600 ms one-way delay,
 * which carries nothing during `stall`. The receiver checks each arrival
 * with `voiceFrameLateMs` and plays it unless it is stale, and acks the
 * highest seq every 250 ms; an ack reaches the sender 100 ms later.
 */
import { describe, expect, test } from 'vitest';
import {
  decideVoiceSend,
  initialVoiceSendLedger,
  initialVoiceTransits,
  recordVoiceAck,
  recordVoiceSent,
  recordVoiceTransit,
  voiceFrameLateMs,
  VOICE_ACK_INTERVAL_MS,
  VOICE_STALE_PLAY_MS,
} from '../voice-send-window';

const PACKET_BYTES = 300; // about 40 kbps
const UP_DELAY_MS = 600;
const ACK_DELAY_MS = 100;

function simulate(opts: { capacity: number; stall?: [number, number]; seconds: number; window: boolean }) {
  const { capacity, stall, seconds, window } = opts;
  let ledger = initialVoiceSendLedger();
  let transits = initialVoiceTransits();
  let linkFreeAt = 0;
  let seq = 0;
  const inFlight: Array<{ seq: number; sentAt: number; arriveAt: number }> = [];
  const acksInFlight: Array<{ seq: number; at: number }> = [];
  let highest = 0;
  let ackedUpTo = 0;
  let lastAckAt = -Infinity;
  let maxPlayedDelay = 0;
  let produced = 0;
  let played = 0;

  for (let t = 0; t < seconds * 1000; t += 10) {
    while (inFlight.length && inFlight[0].arriveAt <= t) {
      const p = inFlight.shift()!;
      const transit = t - p.sentAt;
      // `window: false` is the build before this change: no hold, no skip.
      const stale = window && voiceFrameLateMs(transits, transit) > VOICE_STALE_PLAY_MS;
      transits = recordVoiceTransit(transits, transit);
      if (!stale) {
        if (p.sentAt < (seconds - 1) * 1000) played++;
        maxPlayedDelay = Math.max(maxPlayedDelay, transit);
      }
      highest = Math.max(highest, p.seq);
    }
    if (highest > ackedUpTo && t - lastAckAt >= VOICE_ACK_INTERVAL_MS) {
      acksInFlight.push({ seq: highest, at: t + ACK_DELAY_MS });
      ackedUpTo = highest;
      lastAckAt = t;
    }
    for (const a of acksInFlight.filter(x => x.at <= t)) ledger = recordVoiceAck(ledger, a.seq, t);
    acksInFlight.splice(0, acksInFlight.length, ...acksInFlight.filter(x => x.at > t));

    if (t % 60 === 0) {
      // The last second is still in flight when the run ends.
      if (t < (seconds - 1) * 1000) produced++;
      seq++;
      if (!window || decideVoiceSend(ledger, t).send) {
        let start = Math.max(t, linkFreeAt);
        if (stall && start >= stall[0] && start < stall[1]) start = stall[1];
        linkFreeAt = start + (PACKET_BYTES / capacity) * 1000;
        inFlight.push({ seq, sentAt: t, arriveAt: linkFreeAt + UP_DELAY_MS });
        ledger = recordVoiceSent(ledger, seq, t);
      }
    }
  }
  return { maxPlayedDelay, playedFraction: played / produced };
}

describe('a 10 s uplink stall (the 2026-11-20 mobile run)', () => {
  const run = simulate({ capacity: 12_500, stall: [20_000, 30_000], seconds: 60, window: true });
  const without = simulate({ capacity: 12_500, stall: [20_000, 30_000], seconds: 60, window: false });

  test('no audio is played more than about a second and a half late', () => {
    expect(run.maxPlayedDelay).toBeLessThan(UP_DELAY_MS + VOICE_STALE_PLAY_MS + 100);
  });

  test('outside the stall, the audio still plays', () => {
    // 10 of 60 s are stalled; the rest should nearly all play.
    expect(run.playedFraction).toBeGreaterThan(0.75);
  });

  test('negative control: without the window, the stall is played seconds late', () => {
    expect(without.maxPlayedDelay).toBeGreaterThan(5000);
  });
});

describe('an uplink slower than the voice rate', () => {
  // 3000 B/s = 24 kbps against about 40 kbps of voice.
  const run = simulate({ capacity: 3000, seconds: 60, window: true });
  const without = simulate({ capacity: 3000, seconds: 60, window: false });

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
    const run = simulate({ capacity: 125_000, seconds: 30, window: true });
    expect(run.playedFraction).toBeGreaterThan(0.99);
  });
});
