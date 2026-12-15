import { describe, expect, test } from 'vitest';
import {
  admitClip,
  applyReport,
  emptyTargets,
  recordClipSent,
  shouldLogTargetChange,
  syncTargets,
  targetDemand,
  tickTargets,
  type TargetChange,
  type TargetState,
  type TargetsState,
} from '../filmstrip-targets.js';
import {
  FILMSTRIP_MIN_TARGET_BPS,
  FILMSTRIP_START_BPS,
  initialTargetLink,
  targetLinkParamsFor,
  type TargetLinkState,
} from '../filmstrip-target-link.js';
import { SCREEN_TEST } from './profiles.js';
import type { RxReport } from '../filmstrip-feedback-policy.js';

/**
 * The composition of the target link policy, the ledger and the pacer
 * for a set of targets (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`, D1 to D5).
 */

const MAX = 1_920_000;
const CLIP = 6400;
const STALE = 3000;

const R = (seq: number, rxBps: number, rise = 0): RxReport =>
  ({ v: 1, rxBps, delayRiseMs: rise, windowMs: 1000, seq });

const withTarget = (s: TargetsState, peer: string, patch: Partial<TargetState>): TargetsState =>
  new Map(s).set(peer, { ...s.get(peer)!, ...patch });
const withLink = (s: TargetsState, peer: string, patch: Partial<TargetLinkState>): TargetsState =>
  withTarget(s, peer, { link: { ...s.get(peer)!.link, ...patch } });

/** Sends `count` clips to `peer`, one per `everyMs` from `fromMs`, with seq from `seq0`. */
function sendClips(s: TargetsState, peer: string, seq0: number, count: number, fromMs: number, everyMs = 100) {
  let state = s;
  for (let i = 0; i < count; i++) state = recordClipSent(state, [peer], seq0 + i, CLIP, fromMs + i * everyMs);
  return state;
}

describe('syncTargets', () => {
  test('adds new peers in search at the start rate and drops the others', () => {
    let s = syncTargets(emptyTargets(), ['a', 'b']);
    expect([...s.keys()]).toEqual(['a', 'b']);
    expect(s.get('a')!.link).toEqual(initialTargetLink());
    s = syncTargets(s, ['b', 'c']);
    expect([...s.keys()].sort()).toEqual(['b', 'c']);
  });

  test('an unchanged set returns the same state', () => {
    const s = syncTargets(emptyTargets(), ['a', 'b']);
    expect(syncTargets(s, ['b', 'a'])).toBe(s);
  });

  // Review Focus 3.
  test('a target that leaves and returns starts again in search at the start rate', () => {
    let s = syncTargets(emptyTargets(), ['a', 'b']);
    s = withLink(s, 'a', { phase: 'track', ceilingBps: 900_000, allowedBps: 810_000 });
    s = sendClips(s, 'a', 0, 3, 1000);
    s = syncTargets(s, ['b']);
    s = syncTargets(s, ['a', 'b']);
    expect(s.get('a')!.link).toEqual(initialTargetLink());
    expect(s.get('a')!.ledger.sent).toEqual([]);
    expect(s.get('a')!.ledger.highestSentSeq).toBeNull();
  });
});

describe('admitClip and recordClipSent', () => {
  test('a clip goes to the targets whose allowance and window admit it', () => {
    let s = syncTargets(emptyTargets(), ['a', 'b']);
    s = recordClipSent(s, ['b'], 0, CLIP, 900);
    s = withTarget(s, 'b', { pacer: { tokens: 0, atMs: 1000 } });
    const { admitted } = admitClip(s, CLIP, 1000);
    expect(admitted).toEqual(['a']);
  });

  test('admitClip refills the pacers and changes no ledger', () => {
    const s = syncTargets(emptyTargets(), ['a']);
    const { state } = admitClip(s, CLIP, 1000);
    // 307200 bps = 38400 bytes/s: 300 ms of it plus one clip.
    expect(state.get('a')!.pacer).toEqual({ tokens: 11_520 + CLIP, atMs: 1000 });
    expect(state.get('a')!.ledger).toBe(s.get('a')!.ledger);
  });

  test('recordClipSent charges only the admitted targets', () => {
    let s = syncTargets(emptyTargets(), ['a', 'b']);
    s = admitClip(s, CLIP, 0).state;
    s = recordClipSent(s, ['a'], 0, CLIP, 0);
    expect(s.get('a')!.pacer.tokens).toBe(11_520);
    expect(s.get('a')!.ledger.sent).toHaveLength(1);
    expect(s.get('b')!.pacer.tokens).toBe(11_520 + CLIP);
    expect(s.get('b')!.ledger.sent).toHaveLength(0);
  });

  // Review Focus 1.
  test('a target that never reports gets one clip per FILMSTRIP_ACK_STALL_MS while another climbs', () => {
    let s = syncTargets(emptyTargets(), ['a', 'silent']);
    let seq = 0;
    const got = { a: 0, silent: [] as number[] };
    let ackedBytes = 0;
    let lastSeqToA = -1;
    for (let t = 0; t < 35_000; t += 100) {
      const { state, admitted } = admitClip(s, CLIP, t);
      s = state;
      if (admitted.length > 0) {
        s = recordClipSent(s, admitted, seq, CLIP, t);
        if (admitted.includes('a')) {
          got.a++;
          ackedBytes += CLIP;
          lastSeqToA = seq;
        }
        if (admitted.includes('silent')) got.silent.push(t);
        seq++;
      }
      if (t % 1000 === 900) {
        // Everything sent to `a` in this second arrived.
        s = applyReport(s, 'a', R(lastSeqToA, ackedBytes * 8), t + 50, MAX).state;
        ackedBytes = 0;
      }
    }
    expect(s.get('a')!.link.allowedBps).toBeGreaterThan(2 * FILMSTRIP_START_BPS);
    expect(s.get('silent')!.link).toEqual(initialTargetLink());
    // Before any acknowledgement, one clip in flight
    // (`decideTargetAdmission`), given up after FILMSTRIP_ACK_STALL_MS.
    expect(got.silent).toEqual([0, 10_000, 20_000, 30_000]);
    expect(got.a).toBeGreaterThan(got.silent.length);
  });
});

describe('applyReport', () => {
  const started = () => sendClips(syncTargets(emptyTargets(), ['a']), 'a', 0, 12, 1000);

  test('the sent rate comes from the send times of the acknowledged clips', () => {
    // 11 clips over 1.1 s after the first: 512 kbps sent.
    const clean = applyReport(started(), 'a', R(11, 500_000), 2200, MAX);
    expect(clean.change).toMatchObject({ peer: 'a', reason: 'search-up', fromPhase: 'search', phase: 'search' });
    expect(clean.state.get('a')!.link.allowedBps).toBe(2 * FILMSTRIP_START_BPS);

    const short = applyReport(started(), 'a', R(11, 300_000, 200), 2200, MAX);
    expect(short.change).toMatchObject({
      peer: 'a',
      reason: 'congested-once',
      fromPhase: 'search',
      phase: 'search',
      fromBps: FILMSTRIP_START_BPS,
      toBps: 0.97 * FILMSTRIP_START_BPS,
      ceilingBps: null,
    });
    // The same rise with everything received is no shortfall.
    const whole = applyReport(started(), 'a', R(11, 500_000, 200), 2200, MAX);
    expect(whole.change?.reason).toBe('ease');
  });

  test('a later report measures from the clip the last one acknowledged', () => {
    let s = applyReport(started(), 'a', R(11, 500_000), 2200, MAX).state;
    // 10 more clips, one per 50 ms: 1024 kbps sent, 500 kbps received, rise 200.
    s = sendClips(s, 'a', 12, 10, 2150, 50);
    const d = applyReport(s, 'a', R(21, 500_000, 200), 3000, MAX);
    // Measured from clip 0 the sent rate reads about 530 kbps and the
    // report an `ease`.
    expect(d.change?.reason).toBe('congested-once');
  });

  test('a report records its arrival and acknowledges clips', () => {
    const s = applyReport(started(), 'a', R(11, 500_000), 2200, MAX).state;
    expect(s.get('a')!.lastReportAtMs).toBe(2200);
    expect(s.get('a')!.ledger.sent).toEqual([]);
    expect(s.get('a')!.ledger.acking).toBe(true);
  });

  test('a report for an unknown peer changes nothing', () => {
    const s = started();
    expect(applyReport(s, 'zzz', R(11, 500_000), 2200, MAX)).toEqual({ state: s, change: null });
  });

  // Review of 2026-12-07: a report that arrived before the capture's
  // first clip (the receiver still closing a window of the last capture)
  // marked the target as acknowledging, and the start with one clip in
  // flight and the first-ack reading were skipped.
  test('a report before any clip was sent to the target changes nothing', () => {
    const s = syncTargets(emptyTargets(), ['a']);
    const d = applyReport(s, 'a', R(7, 500_000), 500, MAX);
    expect(d.state).toBe(s);
    expect(d.change).toBeNull();
    // The first clip and its report are then read as the first.
    const sent = recordClipSent(d.state, ['a'], 0, CLIP, 1000);
    const first = applyReport(sent, 'a', { ...R(0, 48_762), windowMs: 1050 }, 4710, MAX);
    expect(first.change).toMatchObject({ reason: 'first-ack' });
  });

  // Review of 2026-12-07, second round: `seq` continues across captures,
  // so a late report of the LAST capture can arrive after this capture's
  // first clip. It opened the full window (seven clips in 3 s on a link
  // that took 2.66 s for one) and the first-ack reading was skipped.
  test('a report for a clip from before this capture changes nothing', () => {
    const sent = recordClipSent(syncTargets(emptyTargets(), ['a']), ['a'], 100, CLIP, 0);
    const d = applyReport(sent, 'a', R(99, 500_000), 200, MAX);
    expect(d.state).toBe(sent);
    expect(d.change).toBeNull();
    expect(admitClip(d.state, CLIP, 1000).admitted).toEqual([]);
    const first = applyReport(d.state, 'a', { ...R(100, 48_762), windowMs: 1050 }, 3710, MAX);
    expect(first.change).toMatchObject({ reason: 'first-ack' });
  });

  test('an older report changes nothing', () => {
    const s = applyReport(started(), 'a', R(11, 500_000), 2200, MAX).state;
    const d = applyReport(s, 'a', R(5, 100_000, 900), 2300, MAX);
    expect(d.state).toBe(s);
    expect(d.change).toBeNull();
  });

  // Review Focus 5.
  test('a report that acknowledges nothing new leaves the link state unchanged', () => {
    const s = applyReport(started(), 'a', R(11, 500_000), 2200, MAX).state;
    const d = applyReport(s, 'a', R(11, 0, 900), 3300, MAX);
    expect(d.change).toBeNull();
    expect(d.state.get('a')!.link).toBe(s.get('a')!.link);
    expect(d.state.get('a')!.lastReportAtMs).toBe(3300);
  });

  test('a report above the highest seq sent leaves the link state unchanged', () => {
    const s = started();
    const d = applyReport(s, 'a', R(500, 100_000, 900), 2200, MAX);
    expect(d.change).toBeNull();
    expect(d.state.get('a')!.link).toBe(s.get('a')!.link);
  });

  test('the queue test reaches the link policy', () => {
    // Clips 0..11 sent from 1000 to 2100. A first report acknowledges clip 0
    // at once. The next acknowledges clip 5 with no rise and no shortfall.
    // At 3600 clip 6 (sent at 1600) is older than lag + 300 ms: a queue,
    // so no raise. At 1700 it is not, and the rate doubles.
    const s = applyReport(started(), 'a', R(0, 50_000), 1100, MAX).state;
    const queued = applyReport(s, 'a', R(5, 2_000_000), 3600, MAX);
    expect(queued.change).toBeNull();
    expect(queued.state.get('a')!.link.allowedBps).toBe(FILMSTRIP_START_BPS);
    const free = applyReport(s, 'a', R(5, 2_000_000), 1700, MAX);
    expect(free.change).toMatchObject({ reason: 'search-up', toBps: 2 * FILMSTRIP_START_BPS });
  });

  test('the first report of a slow link lowers the rate before more is sent', () => {
    // One 6400-byte clip, acknowledged 3.71 s later by a report whose
    // window ran 1050 ms: the clip took 2.66 s to cross and come back.
    const s = recordClipSent(syncTargets(emptyTargets(), ['a']), ['a'], 0, CLIP, 0);
    const d = applyReport(s, 'a', { ...R(0, 48_762), windowMs: 1050 }, 3710, MAX);
    expect(d.change).toMatchObject({ peer: 'a', reason: 'first-ack', fromBps: FILMSTRIP_START_BPS });
    expect(d.state.get('a')!.link.allowedBps).toBeCloseTo((2 * CLIP * 8000) / 2660, 3);
  });

  test('the first report of a fast link keeps the start rate', () => {
    const s = recordClipSent(syncTargets(emptyTargets(), ['a']), ['a'], 0, CLIP, 0);
    const d = applyReport(s, 'a', { ...R(0, 48_762), windowMs: 1050 }, 1180, MAX);
    expect(d.change).toBeNull();
    expect(d.state.get('a')!.link.allowedBps).toBe(FILMSTRIP_START_BPS);
  });

  test('the wait for the first report is no part of the sent rate', () => {
    // Clip 0 at 0, first report at 1150. Six clips from 1200 to 2200 at
    // the start rate, all arrived: clean at the full rate, so the rate
    // doubles. Measured from clip 0 the same clips read 163 kbps:
    // capped at twice what arrived, and no raise.
    let s = recordClipSent(syncTargets(emptyTargets(), ['a']), ['a'], 0, CLIP, 0);
    s = applyReport(s, 'a', { ...R(0, 48_762), windowMs: 1050 }, 1150, MAX).state;
    for (let i = 1; i <= 6; i++) s = recordClipSent(s, ['a'], i, CLIP, 1000 + i * 200);
    const d = applyReport(s, 'a', R(6, 310_000), 2400, MAX);
    expect(d.change).toMatchObject({ reason: 'search-up', toBps: 2 * FILMSTRIP_START_BPS });
  });

  test('only the first report is read that way', () => {
    let s = recordClipSent(syncTargets(emptyTargets(), ['a']), ['a'], 0, CLIP, 0);
    s = applyReport(s, 'a', { ...R(0, 48_762), windowMs: 1050 }, 1180, MAX).state;
    s = recordClipSent(s, ['a'], 1, CLIP, 10_000);
    const d = applyReport(s, 'a', { ...R(1, 48_762), windowMs: 1050 }, 13_710, MAX);
    expect(d.state.get('a')!.link.allowedBps).toBe(FILMSTRIP_START_BPS);
  });

  test('a target at one clip per second is still measured', () => {
    // Each report acknowledges one clip. The sent rate is that clip over
    // the second since the clip before it: 51.2 kbps.
    let s = syncTargets(emptyTargets(), ['a']);
    s = recordClipSent(s, ['a'], 0, CLIP, 0);
    s = applyReport(s, 'a', R(0, 40_000), 300, MAX).state;
    s = recordClipSent(s, ['a'], 1, CLIP, 1000);
    // 20 kbps received with a rise of 200 ms is a shortfall against 51.2
    // kbps. With no measure of the sent rate the report reads `ease`.
    const d = applyReport(s, 'a', R(1, 20_000, 200), 2300, MAX);
    expect(d.change).toMatchObject({ reason: 'congested-once' });
  });
});

describe('tickTargets', () => {
  const reported = () =>
    applyReport(sendClips(syncTargets(emptyTargets(), ['a']), 'a', 0, 12, 0), 'a', R(11, 500_000), 1200, MAX).state;

  // Review Focus 5.
  test('no silence event for a target we sent nothing to for 20 s', () => {
    const s = reported();
    const d = tickTargets(s, 21_200, STALE, MAX);
    expect(d.changes).toEqual([]);
    expect(d.state).toBe(s);
  });

  test('no silence event for a clip sent a moment ago after a long pause', () => {
    const s = recordClipSent(reported(), ['a'], 12, CLIP, 21_000);
    expect(tickTargets(s, 21_500, STALE, MAX).changes).toEqual([]);
  });

  test('a target that never reported gets no silence event', () => {
    const s = sendClips(syncTargets(emptyTargets(), ['a']), 'a', 0, 3, 0);
    expect(tickTargets(s, 9000, STALE, MAX).changes).toEqual([]);
  });

  // One silence is weak evidence: a lost report looks the same, and the
  // receiver sends no further report while no clip arrives. With a
  // halving at the first silence, 10% of reports lost took a 300 kbps
  // link to 12% of its rate in the worst of 20 runs (2026-12-07).
  test('the first silence after a report gives up the unacknowledged clips and keeps the rate', () => {
    const s = recordClipSent(reported(), ['a'], 12, CLIP, 1500);
    expect(tickTargets(s, 4400, STALE, MAX).state).toBe(s);
    const first = tickTargets(s, 4600, STALE, MAX);
    expect(first.changes).toEqual([]);
    expect(first.state.get('a')!.link).toBe(s.get('a')!.link);
    expect(first.state.get('a')!.ledger.sent).toEqual([]);
    expect(first.state.get('a')!.lastSilenceAtMs).toBe(4600);
    // Nothing is in flight after it, so nothing follows.
    expect(tickTargets(first.state, 9000, STALE, MAX).state).toBe(first.state);
  });

  test('a second silence with no report between halves the rate, and each further one again', () => {
    const before = reported().get('a')!.link.allowedBps;
    let s = tickTargets(recordClipSent(reported(), ['a'], 12, CLIP, 1500), 4600, STALE, MAX).state;
    // A further unacknowledged clip is measured from its own send.
    s = recordClipSent(s, ['a'], 13, CLIP, 4700);
    expect(tickTargets(s, 7700, STALE, MAX).changes).toEqual([]);
    const second = tickTargets(s, 7800, STALE, MAX);
    expect(second.changes).toHaveLength(1);
    expect(second.changes[0]).toMatchObject({ peer: 'a', reason: 'silence-cut', phase: 'search', fromBps: before, toBps: before / 2 });
    expect(second.state.get('a')!.ledger.sent).toEqual([]);
    s = recordClipSent(second.state, ['a'], 14, CLIP, 7900);
    const third = tickTargets(s, 11_000, STALE, MAX);
    expect(third.state.get('a')!.link.allowedBps).toBe(before / 4);
  });

  test('a report between two silences makes the second one a first again', () => {
    let s = tickTargets(recordClipSent(reported(), ['a'], 12, CLIP, 1500), 4600, STALE, MAX).state;
    s = recordClipSent(s, ['a'], 13, CLIP, 4700);
    s = recordClipSent(s, ['a'], 14, CLIP, 4800);
    s = applyReport(s, 'a', R(13, 500_000), 5000, MAX).state;
    const rate = s.get('a')!.link.allowedBps;
    const d = tickTargets(s, 8100, STALE, MAX);
    expect(d.changes).toEqual([]);
    expect(d.state.get('a')!.link.allowedBps).toBe(rate);
    expect(d.state.get('a')!.ledger.sent).toEqual([]);
  });

  // A sender stopped by a full window, whose one unblocking report was
  // lost, stayed stopped for `FILMSTRIP_ACK_STALL_MS`. A silence lets one
  // clip through; it does not reopen the window (review 2026-12-10: a
  // target that had reported and then went dark was sent a full window
  // at each silence, 400 KB in 10 s at 1 Mbps).
  test('after a silence the target has one clip in flight until it reports again', () => {
    let s = reported();
    let seq = 12;
    for (let t = 1300; t < 2300; t += 10) {
      const a = admitClip(s, CLIP, t);
      s = a.state;
      if (a.admitted.length > 0) s = recordClipSent(s, a.admitted, seq++, CLIP, t);
    }
    expect(s.get('a')!.ledger.sent.length).toBeGreaterThan(5);
    const blocked = admitClip(s, CLIP, 5400);
    expect(blocked.admitted).toEqual([]);
    s = tickTargets(blocked.state, 5400, STALE, MAX).state;
    const one = admitClip(s, CLIP, 5400);
    expect(one.admitted).toEqual(['a']);
    s = recordClipSent(one.state, one.admitted, seq, CLIP, 5400);
    expect(admitClip(s, CLIP, 6400).admitted).toEqual([]);
    // Its report reopens the window.
    s = applyReport(s, 'a', R(seq, 500_000), 6500, MAX).state;
    seq++;
    const a1 = admitClip(s, CLIP, 6600);
    expect(a1.admitted).toEqual(['a']);
    s = recordClipSent(a1.state, a1.admitted, seq++, CLIP, 6600);
    expect(admitClip(s, CLIP, 6700).admitted).toEqual(['a']);
  });

  // Re-review 2026-12-10: reports for the clips given up at the silence
  // (a deep queue draining) each reopened the full window and reset the
  // silence count, so the rate was never halved.
  test('after a silence a report for a given-up clip changes nothing', () => {
    let s = reported();
    let seq = 12;
    for (let t = 1300; t < 2300; t += 10) {
      const a = admitClip(s, CLIP, t);
      s = a.state;
      if (a.admitted.length > 0) s = recordClipSent(s, a.admitted, seq++, CLIP, t);
    }
    const givenUp = seq - 1;
    s = tickTargets(s, 5400, STALE, MAX).state;
    const one = admitClip(s, CLIP, 5400);
    s = recordClipSent(one.state, one.admitted, seq, CLIP, 5400);
    const late = applyReport(s, 'a', R(givenUp, 20_000, 5000), 6000, MAX);
    expect(late.change).toBeNull();
    expect(late.state).toBe(s);
    expect(admitClip(late.state, CLIP, 6100).admitted).toEqual([]);
    // The next silence is the second with no report between: it halves.
    const rate = s.get('a')!.link.allowedBps;
    const d = tickTargets(late.state, 8500, STALE, MAX);
    expect(d.state.get('a')!.link.allowedBps).toBeLessThan(rate);
  });

  test('a target that reported and then goes dark gets one clip per silence', () => {
    let s = reported();
    let seq = 12;
    let sent = 0;
    for (let t = 1300; t <= 31_300; t += 50) {
      s = tickTargets(s, t, STALE, MAX).state;
      const a = admitClip(s, CLIP, t);
      s = a.state;
      if (a.admitted.length > 0) {
        s = recordClipSent(s, a.admitted, seq++, CLIP, t);
        sent++;
      }
    }
    // One window before the first silence, then one clip per STALE.
    const firstWindow = 500_000 / 8 * 1.5 / CLIP;
    expect(sent).toBeLessThanOrEqual(Math.ceil(firstWindow) + 30_000 / STALE + 2);
  });
});

describe('a first report for a clip already given up', () => {
  // Review 2026-12-10: the report set `acking` with no first-ack bound,
  // so a link whose acknowledgements take over FILMSTRIP_ACK_STALL_MS
  // was given the start rate and its full window.
  test('changes nothing; the first report for a held clip is the first ack', () => {
    let s = syncTargets(emptyTargets(), ['a']);
    s = recordClipSent(s, ['a'], 0, CLIP, 0);
    s = recordClipSent(s, ['a'], 1, CLIP, 10_100);
    const late = applyReport(s, 'a', R(0, 5000), 11_000, MAX);
    expect(late.change).toBeNull();
    expect(late.state).toBe(s);
    expect(admitClip(late.state, CLIP, 11_100).admitted).toEqual([]);
    const first = applyReport(late.state, 'a', R(1, 5000), 13_100, MAX);
    expect(first.change).toMatchObject({ peer: 'a', reason: 'first-ack' });
    expect(first.state.get('a')!.link.allowedBps).toBeLessThan(FILMSTRIP_START_BPS);
  });
});

describe('targetDemand', () => {
  test('null with no targets', () => {
    expect(targetDemand(emptyTargets())).toBeNull();
  });

  test('demand is the highest allowed rate, with what every cut target is known to take', () => {
    let s = syncTargets(emptyTargets(), ['a', 'b', 'c']);
    s = withLink(s, 'a', { phase: 'track', ceilingBps: 900_000, allowedBps: 810_000 });
    s = withLink(s, 'b', { phase: 'track', ceilingBps: 400_000, allowedBps: 360_000 });
    expect(targetDemand(s)).toEqual({ bps: 810_000, searching: false, ceilingsBps: [900_000, 400_000] });
    s = withLink(s, 'c', { allowedBps: 1_200_000 });
    expect(targetDemand(s)).toEqual({ bps: 1_200_000, searching: true, ceilingsBps: [900_000, 400_000] });
  });

  // A stale-low ceiling fed the clip-block rule, the level could not send
  // the allowed rate, and the rate then never moved (2026-12-07).
  test('a target whose rate rose above its last cut counts with its rate', () => {
    let s = syncTargets(emptyTargets(), ['a']);
    s = withLink(s, 'a', { phase: 'track', ceilingBps: 90_000, allowedBps: 400_000 });
    expect(targetDemand(s)!.ceilingsBps).toEqual([400_000]);
  });

  // A 20 kbps target beside fast ones got 384 px clips, 6.4 s each on its
  // link, and never reached a cut (2026-12-07).
  test('a target whose first clip crossed slowly counts from its first report', () => {
    let s = recordClipSent(syncTargets(emptyTargets(), ['a', 'slow']), ['slow'], 0, CLIP, 0);
    s = withLink(s, 'a', { allowedBps: 1_200_000 });
    s = applyReport(s, 'slow', { ...R(0, 19_000), windowMs: 1050 }, 3710, MAX).state;
    const demand = targetDemand(s)!;
    expect(demand.ceilingsBps).toHaveLength(1);
    expect(demand.ceilingsBps[0]).toBeCloseTo((2 * CLIP * 8000) / 2660, 3);
  });

  test('a target in search counts in no clip-block rule', () => {
    let s = syncTargets(emptyTargets(), ['a', 'b']);
    s = withLink(s, 'a', { allowedBps: 1_200_000 });
    s = withLink(s, 'b', { allowedBps: 40_000 });
    expect(targetDemand(s)).toEqual({ bps: 1_200_000, searching: true, ceilingsBps: [] });
  });
});

describe('shouldLogTargetChange', () => {
  const change = (more: Partial<TargetChange>): TargetChange => ({
    peer: 'a',
    fromBps: 1_000_000,
    toBps: 1_000_000,
    phase: 'track',
    fromPhase: 'track',
    reason: 'raise-far',
    ceilingBps: 1_100_000,
    ...more,
  });

  test('phase change, or 15% from the last logged rate', () => {
    expect(shouldLogTargetChange(1_000_000, change({ fromPhase: 'search' }))).toBe(true);
    expect(shouldLogTargetChange(1_000_000, change({ toBps: 1_150_000 }))).toBe(true);
    expect(shouldLogTargetChange(1_000_000, change({ toBps: 850_000 }))).toBe(true);
    expect(shouldLogTargetChange(1_000_000, change({ toBps: 1_140_000 }))).toBe(false);
    // Small steps add up against the last LOGGED rate, not the last rate.
    expect(shouldLogTargetChange(1_000_000, change({ fromBps: 1_100_000, toBps: 1_160_000 }))).toBe(true);
    // Nothing logged yet: the rate before the change is the reference.
    expect(shouldLogTargetChange(null, change({ fromBps: 500_000, toBps: 1_000_000 }))).toBe(true);
    expect(shouldLogTargetChange(null, change({}))).toBe(false);
  });
});

/**
 * The screen profile's link parameters (`targetLinkParamsFor`, which the
 * carrier holds as `_linkParams`) reach the link policy through
 * `tickTargets` and `applyReport`: its floor, not the camera's, bounds a
 * cut. Spec `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`, D1.
 */
describe('the screen link parameters reach tickTargets and applyReport', () => {
  const SCREEN = targetLinkParamsFor(SCREEN_TEST);

  test('the screen floor is above the camera floor (the premise)', () => {
    expect(SCREEN.minBps).toBeGreaterThan(2 * FILMSTRIP_MIN_TARGET_BPS);
  });

  test('tickTargets: a silence cut stops at the screen floor', () => {
    const run = (params?: typeof SCREEN) => {
      let s = syncTargets(emptyTargets(), ['a'], params);
      s = sendClips(s, 'a', 0, 2, 0);
      s = applyReport(s, 'a', R(1, 500_000), 1200, MAX, params).state;
      s = withLink(s, 'a', { allowedBps: SCREEN.minBps * 1.2 });
      s = recordClipSent(s, ['a'], 2, CLIP, 1500);
      s = tickTargets(s, 4600, STALE, MAX, params).state;
      s = recordClipSent(s, ['a'], 3, CLIP, 4700);
      return tickTargets(s, 7800, STALE, MAX, params).state.get('a')!.link.allowedBps;
    };
    expect(run(SCREEN)).toBe(SCREEN.minBps);
    expect(run()).toBe(SCREEN.minBps * 0.6);
  });

  test('applyReport: a very slow first acknowledgement floors at the screen floor', () => {
    const run = (params?: typeof SCREEN) => {
      const s = recordClipSent(syncTargets(emptyTargets(), ['a'], params), ['a'], 0, CLIP, 0);
      return applyReport(s, 'a', { ...R(0, 1000), windowMs: 1000 }, 60_000, MAX, params).state.get('a')!.link
        .allowedBps;
    };
    expect(run(SCREEN)).toBe(SCREEN.minBps);
    expect(run()).toBe(FILMSTRIP_MIN_TARGET_BPS);
  });
});
