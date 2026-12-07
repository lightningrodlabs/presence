import { describe, expect, test } from 'vitest';
import {
  FILMSTRIP_MIN_TARGET_BPS,
  FILMSTRIP_START_BPS,
  decideTargetLink,
  initialTargetLink,
  type TargetLinkEvent,
  type TargetLinkReason,
  type TargetLinkState,
} from '../filmstrip-target-link.js';

/**
 * Table for the target link policy (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * D1 and section 8.3). Every row gives the COMPLETE state the decision
 * returns, so a rule that writes a field no row names fails the table.
 * Every number is computed from the rules in the policy's header.
 */

const MAX = 1_920_000;
const MIN = FILMSTRIP_MIN_TARGET_BPS;
const S = initialTargetLink();

const rep = (r: { rx: number; sent: number; rise?: number; queued?: boolean }): TargetLinkEvent => ({
  type: 'report',
  nowMs: 100_000,
  rxBps: r.rx,
  delayRiseMs: r.rise ?? 20,
  sentBps: r.sent,
  queued: r.queued ?? false,
});
const silence: TargetLinkEvent = { type: 'silence', nowMs: 100_000 };
const firstAck = (clipBytes: number, transitMs: number): TargetLinkEvent => ({
  type: 'first-ack',
  nowMs: 100_000,
  clipBytes,
  transitMs,
});

const search = (allowedBps: number, congestedRxBps: number | null = null): TargetLinkState => ({
  phase: 'search',
  allowedBps,
  ceilingBps: null,
  congestedRxBps,
});
const track = (
  allowedBps: number,
  ceilingBps: number,
  congestedRxBps: number | null = null,
): TargetLinkState => ({ phase: 'track', allowedBps, ceilingBps, congestedRxBps });

type Row = [name: string, state: TargetLinkState, event: TargetLinkEvent, reason: TargetLinkReason, expected: TargetLinkState];

const ROWS: Row[] = [
  // D1: the search.
  ['search doubles on a clean report', S, rep({ rx: 310_000, sent: 310_000 }), 'search-up', search(2 * FILMSTRIP_START_BPS)],
  ['search stops at maxBps', search(1_500_000), rep({ rx: 1_500_000, sent: 1_500_000 }), 'search-up', search(MAX)],
  ['a raise is capped at 2 x rx', search(800_000), rep({ rx: 700_000, sent: 700_000 }), 'search-up', search(1_400_000)],
  [
    'a raise capped under the current rate leaves the rate (a level that sends far less than allowed)',
    search(800_000),
    rep({ rx: 300_000, sent: 300_000 }),
    'search-up',
    search(800_000),
  ],
  // The report classes.
  ['rx at exactly 90% of sent with no rise is clean', search(400_000), rep({ rx: 360_000, sent: 400_000 }), 'search-up', search(720_000)],
  ['rx under 90% of sent with no rise is draining: no change', search(400_000), rep({ rx: 200_000, sent: 400_000 }), 'draining', search(400_000)],
  ['a queue on the ledger with no rise is draining', search(400_000), rep({ rx: 400_000, sent: 400_000, queued: true }), 'draining', search(400_000)],
  ['rise 149 is no rise', search(400_000), rep({ rx: 400_000, sent: 400_000, rise: 149 }), 'search-up', search(800_000)],
  ['rise 150 with no shortfall eases by 3%', search(400_000), rep({ rx: 390_000, sent: 400_000, rise: 150 }), 'ease', search(388_000)],
  ['an ease floors at minBps', search(MIN), rep({ rx: MIN, sent: MIN, rise: 200 }), 'ease', search(MIN)],
  [
    'rise 150 with a shortfall is congested',
    search(400_000),
    rep({ rx: 300_000, sent: 400_000, rise: 150 }),
    'congested-once',
    search(388_000, 300_000),
  ],
  [
    'rise 400 is congested whatever arrived',
    search(400_000),
    rep({ rx: 400_000, sent: 400_000, rise: 400 }),
    'congested-once',
    search(388_000, 400_000),
  ],
  // The cut: two congested reports in a row.
  [
    'the first congested report eases, remembers its rx and takes it as the ceiling',
    track(1_000_000, 900_000),
    rep({ rx: 800_000, sent: 1_000_000, rise: 450 }),
    'congested-once',
    track(970_000, 800_000, 800_000),
  ],
  [
    'that ceiling is not above the rate before the report, nor under minBps',
    track(200_000, 150_000),
    rep({ rx: 900_000, sent: 200_000, rise: 450 }),
    'congested-once',
    track(194_000, 200_000, 900_000),
  ],
  [
    'in search one congested report sets no ceiling',
    { ...search(100_000), ceilingBps: 60_000 },
    rep({ rx: 80_000, sent: 100_000, rise: 450 }),
    'congested-once',
    { ...search(97_000, 80_000), ceilingBps: 60_000 },
  ],
  [
    'the second in a row cuts to 0.85 x the mean rx of the two, and that mean is the ceiling',
    search(600_000, 500_000),
    rep({ rx: 400_000, sent: 600_000, rise: 450 }),
    'cut',
    track(0.85 * 450_000, 450_000, 400_000),
  ],
  [
    'a third in a row cuts again, from the mean of the last two',
    track(382_500, 450_000, 400_000),
    rep({ rx: 300_000, sent: 380_000, rise: 450 }),
    'cut',
    track(0.85 * 350_000, 350_000, 300_000),
  ],
  [
    'a cut never raises the rate, and the ceiling is not above it (a catch-up burst after a receiver stall)',
    track(300_000, 400_000, 900_000),
    rep({ rx: 900_000, sent: 300_000, rise: 450 }),
    'cut',
    track(300_000, 300_000, 900_000),
  ],
  [
    'rx 0 twice gives minBps for the rate and the ceiling, never 0 or NaN',
    track(200_000, 400_000, 0),
    rep({ rx: 0, sent: 200_000, rise: 450 }),
    'cut',
    track(MIN, MIN, 0),
  ],
  // A larger clip takes longer to cross, and the receiver reads that as a
  // delay rise with no shortfall. Before this floor the 3% ease walked a
  // healthy 540 kbps target down to 165 kbps in 50 s (2026-12-07).
  [
    'in track an ease stops at 0.9 x the rate the target is known to take',
    track(910_000, 1_000_000),
    rep({ rx: 900_000, sent: 910_000, rise: 200 }),
    'ease',
    track(900_000, 1_000_000),
  ],
  [
    'in track an ease under that floor changes nothing',
    track(500_000, 1_000_000),
    rep({ rx: 500_000, sent: 500_000, rise: 200 }),
    'ease',
    track(500_000, 1_000_000),
  ],
  // Any other report between two congested ones: no cut.
  [
    'a clean report forgets the congested one',
    track(500_000, 450_000, 400_000),
    rep({ rx: 500_000, sent: 500_000 }),
    'raise-near',
    track(507_500, 450_000),
  ],
  [
    'an uneasy report forgets the congested one',
    track(500_000, 450_000, 400_000),
    rep({ rx: 500_000, sent: 500_000, rise: 200 }),
    'ease',
    track(485_000, 450_000),
  ],
  [
    'a draining report forgets the congested one',
    track(500_000, 450_000, 400_000),
    rep({ rx: 300_000, sent: 500_000 }),
    'draining',
    track(500_000, 450_000),
  ],
  // The raise in track.
  ['far under the ceiling a clean report raises by 8%', track(300_000, 1_000_000), rep({ rx: 300_000, sent: 300_000 }), 'raise-far', track(324_000, 1_000_000)],
  ['far over the ceiling a clean report raises by 8%', track(1_300_000, 1_000_000), rep({ rx: 1_300_000, sent: 1_300_000 }), 'raise-far', track(1_404_000, 1_000_000)],
  ['at 0.9 x the ceiling the raise is 1.5%', track(900_000, 1_000_000), rep({ rx: 900_000, sent: 900_000 }), 'raise-near', track(913_500, 1_000_000)],
  ['at 1.2 x the ceiling the raise is 1.5%', track(1_200_000, 1_000_000), rep({ rx: 1_200_000, sent: 1_200_000 }), 'raise-near', track(1_218_000, 1_000_000)],
  ['a raise in track stops at maxBps', track(1_900_000, 1_000_000), rep({ rx: 1_900_000, sent: 1_900_000 }), 'raise-far', track(MAX, 1_000_000)],
  [
    'a raise in track is capped at 2 x rx',
    track(800_000, 2_000_000),
    rep({ rx: 300_000, sent: 300_000 }),
    'raise-far',
    track(800_000, 2_000_000),
  ],
  // Silence.
  ['silence halves the rate and keeps the rest', track(900_000, 1_000_000, 700_000), silence, 'silence-cut', track(450_000, 1_000_000, 700_000)],
  ['silence in search keeps the search', search(600_000), silence, 'silence-cut', search(300_000)],
  ['silence floors at minBps', search(40_000), silence, 'silence-cut', search(MIN)],
  // The first acknowledgement: one clip's crossing time bounds the start rate.
  // A lowered start rate is also what the target is known to take
  // (`ceilingBps`), so the clip-block rule counts the target at once.
  // The phase stays `search`.
  [
    'a first clip that took 2.66 s lowers the rate to twice what it shows, and that is the ceiling',
    S,
    firstAck(6400, 2660),
    'first-ack',
    { ...search((2 * 6400 * 8000) / 2660), ceilingBps: (2 * 6400 * 8000) / 2660 },
  ],
  ['a first clip that crossed fast leaves the start rate and sets no ceiling', S, firstAck(6400, 126), 'first-ack', search(FILMSTRIP_START_BPS)],
  ['a very slow first clip floors at minBps', S, firstAck(6400, 10_000), 'first-ack', { ...search(MIN), ceilingBps: MIN }],
  [
    'a search with a ceiling from the first clip still doubles',
    { ...search(40_000), ceilingBps: 40_000 },
    rep({ rx: 40_000, sent: 40_000 }),
    'search-up',
    { ...search(80_000), ceilingBps: 40_000 },
  ],
  ['a first-ack event with no crossing time changes nothing', S, firstAck(6400, 0), 'first-ack', search(FILMSTRIP_START_BPS)],
  ['a first-ack event never raises the rate', search(100_000), firstAck(6400, 126), 'first-ack', search(100_000)],
];

describe('decideTargetLink', () => {
  test('a new target searches from the start rate', () => {
    expect(S).toEqual({ phase: 'search', allowedBps: FILMSTRIP_START_BPS, ceilingBps: null, congestedRxBps: null });
    expect(FILMSTRIP_START_BPS).toBe(307_200);
  });

  test.each(ROWS)('%s', (_name, state, event, reason, expected) => {
    const d = decideTargetLink({ state, event, maxBps: MAX });
    expect(d.reason).toBe(reason);
    expect(Object.keys(d.state).sort()).toEqual(Object.keys(expected).sort());
    expect(d.state.phase).toBe(expected.phase);
    expect(d.state.allowedBps).toBeCloseTo(expected.allowedBps, 3);
    if (expected.ceilingBps === null) expect(d.state.ceilingBps).toBeNull();
    else expect(d.state.ceilingBps).toBeCloseTo(expected.ceilingBps, 3);
    expect(d.state.congestedRxBps).toBe(expected.congestedRxBps);
  });

  test.each(ROWS)('%s: the allowed rate stays finite and within the bounds', (_n, state, event) => {
    const d = decideTargetLink({ state, event, maxBps: MAX });
    expect(Number.isFinite(d.state.allowedBps)).toBe(true);
    expect(d.state.allowedBps).toBeGreaterThanOrEqual(MIN);
    expect(d.state.allowedBps).toBeLessThanOrEqual(Math.max(MAX, state.allowedBps));
    if (d.state.ceilingBps !== null) expect(d.state.ceilingBps).toBeGreaterThanOrEqual(MIN);
  });

  test('the input state is not changed', () => {
    const before = track(900_000, 1_000_000, 700_000);
    const copy = JSON.parse(JSON.stringify(before));
    decideTargetLink({ state: before, event: rep({ rx: 800_000, sent: 900_000, rise: 400, queued: true }), maxBps: MAX });
    expect(before).toEqual(copy);
  });
});
