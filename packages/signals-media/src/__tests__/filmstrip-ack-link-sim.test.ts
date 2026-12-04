// Copied from presence ui/src/room/modules/__tests__/filmstrip-ack-link-sim.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
/**
 * Closed-loop replay of the 2026-11-19 mobile run (spec D7): the
 * laptop's upload carried a few tens of kbps, the sender started at
 * 6 fps / 192 px, and 11 s of clips queued two minutes of delay before
 * the cadence pause stopped them.
 *
 * Model, 10 ms steps: a FIFO link of `capacity` bytes per second for
 * video (voice's share already taken out). The sender captures at the
 * rate policy's fps and admits each clip through `decideClipAdmission`.
 * The receiver runs `recordClipArrival` and `closeIdleWindow` (its timer
 * fires 50 ms after the window's end); each report reaches the sender
 * 100 ms later and acknowledges its seq. Sends finish in 3 ms, as in the
 * field, so only reports show the queue.
 */
import { describe, expect, test } from 'vitest';
import { clipBytesModel, decideFilmstripRate, initialRateState } from '../filmstrip-rate-policy.js';
import {
  closeIdleWindow,
  combineFeedback,
  FILMSTRIP_FEEDBACK_WINDOW_MS,
  feedbackStaleMs,
  initialRxWindow,
  recordClipArrival,
  type RxReport,
} from '../filmstrip-feedback-policy.js';
import { decideClipAdmission, initialAckLedger, recordReport, recordSent } from '../filmstrip-ack-window.js';

function simulate(capacityBytesPerSec: number, seconds: number, ackWindow: boolean) {
  let rate = initialRateState(15, 384);
  let rx = initialRxWindow();
  let ledger = initialAckLedger();
  let seq = 0;
  let linkFreeAtMs = 0;
  const inFlight: Array<{ seq: number; bytes: number; sentAt: number; arriveAt: number }> = [];
  const reportsInTransit: Array<{ report: RxReport; at: number }> = [];
  const latest = new Map<string, { report: RxReport; atMs: number }>();
  let windowClips: Array<{ bytes: number; awaitMs: number }> = [];
  let heldBack = 0;
  let nextCaptureAt = 0;
  let maxQueueMs = 0;
  const settledQueue: number[] = [];
  let videoBytesDelivered = 0;

  for (let t = 0; t < seconds * 1000; t += 10) {
    // Receiver: arrivals.
    while (inFlight.length && inFlight[0].arriveAt <= t) {
      const c = inFlight.shift()!;
      videoBytesDelivered += c.bytes;
      const r = recordClipArrival(rx, { nowMs: t, bytes: c.bytes, transitMs: t - c.sentAt, seq: c.seq });
      rx = r.state;
      if (r.report) reportsInTransit.push({ report: r.report, at: t + 100 });
    }
    if (rx.windowStartMs !== null && t >= rx.windowStartMs + FILMSTRIP_FEEDBACK_WINDOW_MS + 50) {
      const r = closeIdleWindow(rx, t);
      rx = r.state;
      if (r.report) reportsInTransit.push({ report: r.report, at: t + 100 });
    }
    // Sender: reports.
    for (const r of reportsInTransit.filter(x => x.at <= t)) {
      latest.set('peer', { report: r.report, atMs: t });
      ledger = recordReport(ledger, r.report, 0);
    }
    reportsInTransit.splice(0, reportsInTransit.length, ...reportsInTransit.filter(x => x.at > t));
    // Sender: capture.
    if (t >= nextCaptureAt) {
      nextCaptureAt = t + 1000 / rate.fps;
      const bytes = clipBytesModel(rate.side, null);
      const admit =
        !ackWindow || decideClipAdmission({ ledgers: [ledger], clipBytes: bytes, nowMs: t }).admit;
      if (admit) {
        const start = Math.max(t, linkFreeAtMs);
        linkFreeAtMs = start + (bytes / capacityBytesPerSec) * 1000;
        inFlight.push({ seq, bytes, sentAt: t, arriveAt: linkFreeAtMs });
        ledger = recordSent(ledger, seq, bytes, t);
        seq++;
        windowClips.push({ bytes, awaitMs: 3 });
      } else {
        heldBack++;
      }
    }
    const queueMs = Math.max(0, linkFreeAtMs - t);
    maxQueueMs = Math.max(maxQueueMs, queueMs);
    if (t >= 20_000) settledQueue.push(queueMs);
    // Sender: stats window.
    if (t % 1000 === 990) {
      rate = decideFilmstripRate({
        window: {
          clips: windowClips,
          voice: Array.from({ length: 17 }, () => ({ bytes: 300, awaitMs: 8 })),
          dropped: 0,
          heldBack,
          windowMs: 1000,
          feedback: combineFeedback(['peer'], latest, t, feedbackStaleMs(rate.fps)),
        },
        state: rate,
        maxFps: 15,
        maxSide: 384,
      }).state;
      windowClips = [];
      heldBack = 0;
    }
  }
  return { maxQueueMs, settledMaxQueueMs: Math.max(...settledQueue), videoBytesDelivered };
}

describe.each([
  ['40 kbps (the 2026-11-19 mobile run, voice taken out)', 5_000],
  ['20 kbps', 2_500],
  ['200 kbps', 25_000],
])('the ack window over a %s video link', (_name, capacity) => {
  const withWindow = simulate(capacity, 120, true);
  const without = simulate(capacity, 120, false);

  // Measured 2026-11-19 (peak / settled): 20 kbps 5.6 s / 3.5 s, 40 kbps
  // 4.6 s / 1.0 s, 200 kbps 1.4 s / 0.5 s. At 20 kbps one 128 px clip
  // alone is 1.5 s of link time, so the floor is the clip, not the window.
  test('the queue never reaches the field run’s tens of seconds', () => {
    expect(withWindow.maxQueueMs).toBeLessThan(6000);
  });

  test('the settled queue stays within a few seconds', () => {
    expect(withWindow.settledMaxQueueMs).toBeLessThan(4000);
  });

  test('video still flows', () => {
    expect(withWindow.videoBytesDelivered).toBeGreaterThan(0.5 * capacity * 120);
  });

  test('negative control: without the window the same loop queues more', () => {
    expect(without.maxQueueMs).toBeGreaterThan(withWindow.maxQueueMs);
  });
});

describe('the ack window over a fast link', () => {
  test('does not stop the climb to the maximums', () => {
    // 5 Mbps; the rate policy alone reaches 15 fps / 384 px here.
    const run = simulate(625_000, 90, true);
    const free = simulate(625_000, 90, false);
    expect(run.maxQueueMs).toBeLessThan(500);
    // The window must not cost throughput where the link has room.
    expect(run.videoBytesDelivered).toBeGreaterThan(0.9 * free.videoBytesDelivered);
  });
});
