// Copied from presence ui/src/room/modules/__tests__/filmstrip-feedback-link-sim.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
/**
 * Closed-loop check of the filmstrip rate control over a simulated slow
 * link (second review, 2026-11-19). The reviewer found the delay path
 * cascading to 1 fps and fps probes oscillating above capacity; both
 * were invisible to the per-rule tables, which never ran the sender's
 * policy and the receiver's reports together.
 *
 * Model: one FIFO link of `capacity` bytes per second. Each window the
 * sender emits `fps` clips of `clipBytesModel(side)` wire bytes, evenly
 * spaced; the link delivers them in order. Sends finish in 3 ms (the
 * QUIC window hides the queue, as in the field), so only the receiver's
 * reports can show the queue. Reports reach the sender 100 ms after the
 * receiver sends them. Voice is on, as in a call.
 */
import { describe, expect, test } from 'vitest';
import {
  clipBytesModel,
  decideFilmstripRate,
  initialRateState,
  type RateState,
} from '../filmstrip-rate-policy.js';
import {
  combineFeedback,
  feedbackStaleMs,
  initialRxWindow,
  recordClipArrival,
  type RxReport,
} from '../filmstrip-feedback-policy.js';

type Sample = { fps: number; side: number; queueDelayMs: number };

function simulate(capacityBytesPerSec: number, windows: number): Sample[] {
  let state: RateState = initialRateState(15, 384);
  let rx = initialRxWindow();
  let linkFreeAtMs = 0;
  const reports: Array<{ report: RxReport; deliverAtMs: number }> = [];
  const latest = new Map<string, { report: RxReport; atMs: number }>();
  const out: Sample[] = [];
  for (let w = 0; w < windows; w++) {
    const t0 = w * 1000;
    const bytes = clipBytesModel(state.side, null);
    let lastDelay = 0;
    for (let i = 0; i < state.fps; i++) {
      const sendAt = t0 + (i * 1000) / state.fps;
      const start = Math.max(sendAt, linkFreeAtMs);
      linkFreeAtMs = start + (bytes / capacityBytesPerSec) * 1000;
      lastDelay = linkFreeAtMs - sendAt;
      const r = recordClipArrival(rx, { nowMs: linkFreeAtMs, bytes, transitMs: lastDelay });
      rx = r.state;
      if (r.report) reports.push({ report: r.report, deliverAtMs: linkFreeAtMs + 100 });
    }
    const windowEnd = t0 + 1000;
    for (const r of reports) {
      if (r.deliverAtMs <= windowEnd) latest.set('peer', { report: r.report, atMs: r.deliverAtMs });
    }
    const feedback = combineFeedback(['peer'], latest, windowEnd, feedbackStaleMs(state.fps));
    state = decideFilmstripRate({
      window: {
        clips: Array.from({ length: state.fps }, () => ({ bytes, awaitMs: 3 })),
        voice: Array.from({ length: 17 }, () => ({ bytes: 300, awaitMs: 8 })),
        dropped: 0,
        windowMs: 1000,
        feedback,
      },
      state,
      maxFps: 15,
      maxSide: 384,
    }).state;
    out.push({ fps: state.fps, side: state.side, queueDelayMs: lastDelay });
  }
  return out;
}

describe.each([
  ['264 kbps (the 2026-11-19 hotspot)', 264_000],
  ['600 kbps', 600_000],
  ['1.5 Mbps', 1_500_000],
])('closed loop over a %s link', (_name, linkBps) => {
  const run = simulate(linkBps / 8, 240);
  const settled = run.slice(60);

  test('the queue stays bounded once settled', () => {
    expect(Math.max(...settled.map(s => s.queueDelayMs))).toBeLessThan(700);
  });

  test('the rate never collapses to the floor', () => {
    expect(Math.min(...settled.map(s => s.fps))).toBeGreaterThanOrEqual(3);
  });

  test('the settled send rate uses a fair share of the link', () => {
    const avgBps =
      settled.reduce((sum, s) => sum + s.fps * clipBytesModel(s.side, null) * 8, 0) / settled.length;
    expect(avgBps).toBeGreaterThan(0.5 * linkBps);
    expect(avgBps).toBeLessThan(linkBps);
  });
});

describe('closed loop over a fast link', () => {
  test('climbs to the maximums and stays there', () => {
    const run = simulate(5_000_000 / 8, 90);
    expect(run[run.length - 1]).toMatchObject({ fps: 15, side: 384 });
  });
});
