import { describe, expect, test } from 'vitest';
import {
  DEFAULT_TARGET_LINK_PARAMS,
  FILMSTRIP_MIN_TARGET_BPS,
  FILMSTRIP_START_BPS,
  decideTargetLink,
  initialTargetLink,
  type TargetLinkEvent,
  type TargetLinkParams,
  type TargetLinkReason,
  type TargetLinkState,
} from '../filmstrip-target-link.js';

/**
 * Table for the target link policy (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * D1 to D3). Every number is computed from the rules in the policy's header.
 */

const MAX = 1_920_000;
const S = initialTargetLink();

const rep = (r: {
  rx: number;
  sent: number;
  rise?: number;
  queued?: boolean;
  now?: number;
}): TargetLinkEvent => ({
  type: 'report',
  nowMs: r.now ?? 100_000,
  rxBps: r.rx,
  delayRiseMs: r.rise ?? 20,
  sentBps: r.sent,
  queued: r.queued ?? false,
});
const silence = (now = 100_000): TargetLinkEvent => ({ type: 'silence', nowMs: now });
const firstAck = (clipBytes: number, transitMs: number): TargetLinkEvent => ({
  type: 'first-ack',
  nowMs: 100_000,
  clipBytes,
  transitMs,
});

/** A hold-phase state at 0.9 x the ceiling. */
const hold = (ceilingBps: number, more: Partial<TargetLinkState> = {}): TargetLinkState => ({
  ...S,
  phase: 'hold',
  ceilingBps,
  allowedBps: 0.9 * ceilingBps,
  ...more,
});
const episode = (
  allowedBps: number,
  ep: { preAllowedBps: number; sampleBps: number | null; queuedReports?: number },
  ceilingBps: number | null,
  more: Partial<TargetLinkState> = {},
): TargetLinkState => ({
  ...S,
  phase: 'episode',
  allowedBps,
  // A sample in these rows stands for two queued reports, unless the row says otherwise.
  episode: { queuedReports: ep.sampleBps === null ? 0 : 2, ...ep },
  ceilingBps,
  ...more,
});

const near = (n: number) => expect.closeTo(n, 3);
const NO_MEMORY: TargetLinkParams = { ...DEFAULT_TARGET_LINK_PARAMS, ceilingMemory: false };

type Row = [
  name: string,
  state: TargetLinkState,
  event: TargetLinkEvent,
  expected: Record<string, unknown> & { reason: TargetLinkReason },
  params?: TargetLinkParams,
];

const ROWS: Row[] = [
  // D1
  [
    'search doubles on a clean report',
    S,
    rep({ rx: 310_000, sent: 310_000 }),
    { phase: 'search', allowedBps: 2 * FILMSTRIP_START_BPS, reason: 'search-up' },
  ],
  [
    'search stops at maxBps',
    { ...S, allowedBps: 1_500_000 },
    rep({ rx: 1_500_000, sent: 1_500_000 }),
    { allowedBps: MAX, reason: 'search-up' },
  ],
  [
    'the raise is capped at 2 x rx',
    { ...S, allowedBps: 800_000 },
    rep({ rx: 700_000, sent: 700_000 }),
    { allowedBps: 1_400_000, reason: 'search-up' },
  ],
  [
    'a sender-limited window changes nothing',
    { ...S, allowedBps: 800_000 },
    rep({ rx: 300_000, sent: 300_000 }),
    { phase: 'search', allowedBps: 800_000, cleanSinceMs: null, reason: 'sender-limited' },
  ],
  [
    'a sender-limited window changes nothing in hold',
    hold(1_000_000, { cleanSinceMs: 10_000 }),
    rep({ rx: 300_000, sent: 300_000, now: 90_000 }),
    { phase: 'hold', allowedBps: 900_000, attempt: null, cleanSinceMs: 10_000, reason: 'sender-limited' },
  ],
  [
    'a first report before any clip was sent leaves the start rate',
    S,
    rep({ rx: 0, sent: 0, rise: 0 }),
    { phase: 'search', allowedBps: FILMSTRIP_START_BPS, reason: 'sender-limited' },
  ],
  [
    'a sender-limited window that is congested still starts an episode',
    { ...S, allowedBps: 800_000 },
    rep({ rx: 300_000, sent: 300_000, rise: 450 }),
    { phase: 'episode', allowedBps: 255_000, reason: 'episode-start' },
  ],
  // The first acknowledgement: one clip's crossing time bounds the start rate.
  [
    'a first clip that took 2.66 s lowers the rate to twice what it shows',
    S,
    firstAck(6400, 2660),
    { phase: 'search', allowedBps: near((2 * 6400 * 8000) / 2660), reason: 'first-ack' },
  ],
  [
    'a first clip that crossed fast leaves the start rate',
    S,
    firstAck(6400, 126),
    { phase: 'search', allowedBps: FILMSTRIP_START_BPS, reason: 'first-ack' },
  ],
  [
    'a very slow first clip floors at minBps',
    S,
    firstAck(6400, 10_000),
    { allowedBps: FILMSTRIP_MIN_TARGET_BPS, reason: 'first-ack' },
  ],
  [
    'a first-ack event with no crossing time changes nothing',
    S,
    firstAck(6400, 0),
    { allowedBps: FILMSTRIP_START_BPS, reason: 'first-ack' },
  ],
  [
    'a first-ack event never raises the rate',
    { ...S, allowedBps: 100_000 },
    firstAck(6400, 126),
    { allowedBps: 100_000, reason: 'first-ack' },
  ],
  // D3
  [
    'rise 400 starts an episode at 0.85 x rx',
    hold(1_000_000),
    rep({ rx: 800_000, sent: 900_000, rise: 400, queued: true }),
    {
      phase: 'episode',
      allowedBps: 680_000,
      ceilingBps: 1_000_000,
      episode: { preAllowedBps: 900_000, sampleBps: 800_000 },
      reason: 'episode-start',
    },
  ],
  [
    'rise 150 with rx under 90% is congested',
    hold(1_000_000),
    rep({ rx: 800_000, sent: 900_000, rise: 150 }),
    {
      phase: 'episode',
      allowedBps: 680_000,
      episode: { preAllowedBps: 900_000, sampleBps: null },
      reason: 'episode-start',
    },
  ],
  [
    'rise 150 with rx at 95% is neutral',
    hold(1_000_000, { cleanSinceMs: 1000 }),
    rep({ rx: 855_000, sent: 900_000, rise: 150, now: 5000 }),
    { phase: 'hold', allowedBps: 900_000, episode: null, cleanSinceMs: 1000, reason: 'neutral' },
  ],
  [
    'rise 20 with rx under 90% is neutral',
    { ...S, allowedBps: 800_000 },
    rep({ rx: 600_000, sent: 800_000, rise: 20, now: 5000 }),
    { phase: 'search', allowedBps: 800_000, cleanSinceMs: null, reason: 'neutral' },
  ],
  [
    'a congested report in search starts an episode',
    { ...S, allowedBps: 1_228_800 },
    rep({ rx: 1_000_000, sent: 1_200_000, rise: 600, queued: true }),
    {
      phase: 'episode',
      allowedBps: 850_000,
      ceilingBps: null,
      episode: { preAllowedBps: 1_228_800, sampleBps: 1_000_000, queuedReports: 1 },
      reason: 'episode-start',
    },
  ],
  [
    'a second queued report is counted',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 500_000, queuedReports: 1 }, null),
    rep({ rx: 600_000, sent: 680_000, rise: 300, queued: true }),
    { episode: { preAllowedBps: 900_000, sampleBps: 600_000, queuedReports: 2 }, reason: 'episode-hold' },
  ],
  [
    'a sample from one queued report sets no ceiling: one late report or one stalled window is not a limit of the link',
    episode(425_000, { preAllowedBps: 600_000, sampleBps: 500_000, queuedReports: 1 }, null),
    rep({ rx: 425_000, sent: 425_000 }),
    { phase: 'search', ceilingBps: null, allowedBps: 510_000, reason: 'episode-end' },
  ],
  [
    'a sample from one queued report does not move a ceiling',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 800_000, queuedReports: 1 }, 1_000_000),
    rep({ rx: 680_000, sent: 680_000 }),
    { phase: 'hold', ceilingBps: 1_000_000, allowedBps: 900_000, reason: 'episode-end' },
  ],
  [
    'a further report under half the allowed rate cuts again',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 800_000 }, 1_000_000),
    rep({ rx: 300_000, sent: 680_000, rise: 500, queued: true }),
    {
      phase: 'episode',
      allowedBps: 255_000,
      episode: { preAllowedBps: 900_000, sampleBps: 800_000 },
      reason: 'episode-cut',
    },
  ],
  [
    'a further report at half the allowed rate or more holds',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 800_000 }, 1_000_000),
    rep({ rx: 340_000, sent: 680_000, rise: 500, queued: true }),
    { phase: 'episode', allowedBps: 680_000, reason: 'episode-hold' },
  ],
  [
    'the sample is the highest queued rxBps',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 500_000 }, null),
    rep({ rx: 600_000, sent: 680_000, rise: 300, queued: true }),
    { episode: { preAllowedBps: 900_000, sampleBps: 600_000 }, allowedBps: 680_000, reason: 'episode-hold' },
  ],
  [
    'a lower queued rxBps does not lower the sample',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 500_000 }, null),
    rep({ rx: 400_000, sent: 680_000, rise: 300, queued: true }),
    { episode: { preAllowedBps: 900_000, sampleBps: 500_000 }, reason: 'episode-hold' },
  ],
  [
    'a report with no queue gives no sample',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 500_000 }, null),
    rep({ rx: 900_000, sent: 680_000, rise: 300, queued: false }),
    { episode: { preAllowedBps: 900_000, sampleBps: 500_000 }, reason: 'episode-hold' },
  ],
  [
    'a low delay rise with a queue does not end the episode',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 500_000 }, null),
    rep({ rx: 650_000, sent: 680_000, rise: 20, queued: true }),
    { phase: 'episode', episode: { preAllowedBps: 900_000, sampleBps: 650_000 }, reason: 'episode-hold' },
  ],
  [
    'the episode ends on a clean, queue-free report at 0.9 x the updated ceiling',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 800_000 }, 1_000_000),
    rep({ rx: 680_000, sent: 680_000, rise: 20, now: 7000 }),
    {
      phase: 'hold',
      ceilingBps: near(940_000),
      allowedBps: near(846_000),
      episode: null,
      cleanSinceMs: 7000,
      reason: 'episode-end',
    },
  ],
  [
    'the episode ends even when the sender sent little in the window',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 800_000 }, 1_000_000),
    rep({ rx: 100_000, sent: 100_000, rise: 20, now: 7000 }),
    { phase: 'hold', reason: 'episode-end' },
  ],
  [
    'the first sample sets the ceiling',
    episode(425_000, { preAllowedBps: 600_000, sampleBps: 500_000 }, null),
    rep({ rx: 425_000, sent: 425_000 }),
    { phase: 'hold', ceilingBps: 500_000, allowedBps: 450_000, reason: 'episode-end' },
  ],
  [
    'the rate after an episode is not above the rate before it',
    episode(425_000, { preAllowedBps: 500_000, sampleBps: 450_000 }, 1_000_000),
    rep({ rx: 425_000, sent: 425_000 }),
    { phase: 'hold', ceilingBps: near(835_000), allowedBps: 500_000, reason: 'episode-end' },
  ],
  [
    'an episode with no sample keeps the ceiling it had',
    episode(425_000, { preAllowedBps: 900_000, sampleBps: null }, 1_000_000),
    rep({ rx: 425_000, sent: 425_000 }),
    { phase: 'hold', ceilingBps: 1_000_000, allowedBps: 900_000, reason: 'episode-end' },
  ],
  [
    'no sample and no ceiling resumes search at 0.85 x the rate before',
    episode(200_000, { preAllowedBps: 600_000, sampleBps: null }, null),
    rep({ rx: 200_000, sent: 200_000 }),
    { phase: 'search', ceilingBps: null, allowedBps: 510_000, episode: null, reason: 'episode-end' },
  ],
  [
    'a cut never raises the rate (a catch-up burst after a receiver stall)',
    hold(1_000_000),
    rep({ rx: 2_700_000, sent: 900_000, rise: 900, queued: true }),
    { phase: 'episode', allowedBps: 900_000, episode: { preAllowedBps: 900_000, sampleBps: 2_700_000 }, reason: 'episode-start' },
  ],
  [
    'a sample at or above the rate before the episode is no sample: the link was not the limit',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 2_700_000 }, 1_000_000),
    rep({ rx: 680_000, sent: 680_000 }),
    { phase: 'hold', ceilingBps: 1_000_000, allowedBps: 900_000, reason: 'episode-end' },
  ],
  [
    'a sample at the rate before the episode sets no first ceiling',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: 900_000 }, null),
    rep({ rx: 680_000, sent: 680_000 }),
    { phase: 'search', ceilingBps: null, allowedBps: 765_000, reason: 'episode-end' },
  ],
  [
    'silence outside an episode starts one and halves the rate',
    hold(1_000_000),
    silence(),
    {
      phase: 'episode',
      allowedBps: 450_000,
      episode: { preAllowedBps: 900_000, sampleBps: null },
      reason: 'silence-cut',
    },
  ],
  [
    'silence halves once per event',
    episode(450_000, { preAllowedBps: 900_000, sampleBps: null }, 1_000_000),
    silence(),
    { phase: 'episode', allowedBps: 225_000, episode: { preAllowedBps: 900_000, sampleBps: null }, reason: 'silence-cut' },
  ],
  [
    'silence floors at minBps',
    episode(40_000, { preAllowedBps: 900_000, sampleBps: null }, 1_000_000),
    silence(),
    { allowedBps: FILMSTRIP_MIN_TARGET_BPS, reason: 'silence-cut' },
  ],
  [
    'rxBps 0 gives minBps, never 0 or NaN',
    S,
    rep({ rx: 0, sent: 300_000, rise: 500 }),
    { phase: 'episode', allowedBps: FILMSTRIP_MIN_TARGET_BPS, reason: 'episode-start' },
  ],
  [
    'rxBps 0 in an episode gives minBps',
    episode(680_000, { preAllowedBps: 900_000, sampleBps: null }, null),
    rep({ rx: 0, sent: 300_000, rise: 500 }),
    { allowedBps: FILMSTRIP_MIN_TARGET_BPS, reason: 'episode-cut' },
  ],
  // D2
  [
    'the first clean report in hold starts the wait',
    hold(1_000_000),
    rep({ rx: 900_000, sent: 900_000, now: 10_000 }),
    { phase: 'hold', allowedBps: 900_000, cleanSinceMs: 10_000, attempt: null, reason: 'hold' },
  ],
  [
    'no try before 30 s clean',
    hold(1_000_000, { cleanSinceMs: 10_000 }),
    rep({ rx: 900_000, sent: 900_000, now: 39_999 }),
    { allowedBps: 900_000, attempt: null, cleanSinceMs: 10_000, reason: 'hold' },
  ],
  [
    'a try starts after 30 s clean',
    hold(1_000_000, { cleanSinceMs: 10_000 }),
    rep({ rx: 900_000, sent: 900_000, now: 40_000 }),
    {
      phase: 'hold',
      allowedBps: near(1_150_000),
      ceilingBps: 1_000_000,
      attempt: { triedBps: near(1_150_000), preCeilingBps: 1_000_000, cleanReports: 0 },
      reason: 'try-start',
    },
  ],
  [
    'no try at the maximum rate',
    hold(2_000_000, { allowedBps: MAX, cleanSinceMs: 10_000 }),
    rep({ rx: MAX, sent: MAX, now: 90_000 }),
    { allowedBps: MAX, attempt: null, reason: 'hold' },
  ],
  [
    'a try does not go above maxBps',
    hold(2_000_000, { cleanSinceMs: 10_000 }),
    rep({ rx: 1_800_000, sent: 1_800_000, now: 40_000 }),
    { allowedBps: MAX, attempt: { triedBps: MAX, preCeilingBps: 2_000_000, cleanReports: 0 }, reason: 'try-start' },
  ],
  [
    'a neutral report does not restart the wait (jitter makes neutral reports, and the wait then never ended)',
    hold(1_000_000, { cleanSinceMs: 10_000 }),
    rep({ rx: 855_000, sent: 900_000, rise: 150, now: 39_000 }),
    { cleanSinceMs: 10_000, attempt: null, reason: 'neutral' },
  ],
  [
    'a clean report during a try counts toward the watch',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 3 },
    }),
    rep({ rx: 1_150_000, sent: 1_150_000 }),
    {
      ceilingBps: 1_000_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 4 },
      reason: 'try-watch',
    },
  ],
  [
    'a neutral report during a try leaves the watch count',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 5 },
    }),
    rep({ rx: 1_090_000, sent: 1_150_000, rise: 200 }),
    { attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 5 }, reason: 'neutral' },
  ],
  [
    'a try survives at 8 clean reports and raises the ceiling',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      probeWaitMs: 120_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 7 },
    }),
    rep({ rx: 1_150_000, sent: 1_150_000, now: 50_000 }),
    {
      phase: 'hold',
      ceilingBps: 1_150_000,
      allowedBps: 1_150_000,
      attempt: null,
      survived: { atMs: 50_000, preCeilingBps: 1_000_000 },
      survivedInRow: 1,
      probeWaitMs: 30_000,
      cleanSinceMs: 50_000,
      reason: 'try-survived',
    },
  ],
  [
    'an episode during a try fails it: ceiling back, wait doubled',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 3 },
    }),
    rep({ rx: 1_000_000, sent: 1_150_000, rise: 450, queued: true }),
    {
      phase: 'episode',
      ceilingBps: 1_000_000,
      allowedBps: 850_000,
      attempt: null,
      probeWaitMs: 60_000,
      episode: { preAllowedBps: 1_150_000, sampleBps: 1_000_000 },
      reason: 'try-failed',
    },
  ],
  [
    'an episode within 30 s after a survival fails that try',
    hold(1_150_000, {
      allowedBps: 1_150_000,
      survived: { atMs: 50_000, preCeilingBps: 1_000_000 },
      survivedInRow: 1,
    }),
    rep({ rx: 1_000_000, sent: 1_150_000, rise: 450, queued: true, now: 79_000 }),
    {
      phase: 'episode',
      ceilingBps: 1_000_000,
      probeWaitMs: 60_000,
      survived: null,
      survivedInRow: 0,
      reason: 'try-failed',
    },
  ],
  [
    'an episode 31 s after a survival is a plain episode',
    hold(1_150_000, {
      allowedBps: 1_150_000,
      survived: { atMs: 50_000, preCeilingBps: 1_000_000 },
      survivedInRow: 1,
    }),
    rep({ rx: 1_000_000, sent: 1_150_000, rise: 450, queued: true, now: 81_000 }),
    { phase: 'episode', ceilingBps: 1_150_000, probeWaitMs: 30_000, survivedInRow: 0, reason: 'episode-start' },
  ],
  [
    'silence during a try fails it',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 3 },
    }),
    silence(),
    { phase: 'episode', ceilingBps: 1_000_000, allowedBps: 575_000, attempt: null, probeWaitMs: 60_000, reason: 'silence-cut' },
  ],
  [
    'a failed try doubles a wait of 4 min to 8 min',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      probeWaitMs: 240_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 3 },
    }),
    rep({ rx: 1_000_000, sent: 1_150_000, rise: 450 }),
    { probeWaitMs: 480_000, reason: 'try-failed' },
  ],
  [
    'the wait stops doubling at 8 min',
    hold(1_000_000, {
      allowedBps: 1_150_000,
      probeWaitMs: 480_000,
      attempt: { triedBps: 1_150_000, preCeilingBps: 1_000_000, cleanReports: 3 },
    }),
    rep({ rx: 1_000_000, sent: 1_150_000, rise: 450 }),
    { probeWaitMs: 480_000, reason: 'try-failed' },
  ],
  [
    'two survivals in a row drop the ceiling and search',
    hold(1_150_000, {
      allowedBps: 1_322_500,
      survived: { atMs: 50_000, preCeilingBps: 1_000_000 },
      survivedInRow: 1,
      attempt: { triedBps: 1_322_500, preCeilingBps: 1_150_000, cleanReports: 7 },
    }),
    rep({ rx: 1_322_500, sent: 1_322_500, now: 95_000 }),
    {
      phase: 'search',
      ceilingBps: null,
      allowedBps: 1_322_500,
      attempt: null,
      survived: null,
      survivedInRow: 0,
      reason: 'link-improved',
    },
  ],
  [
    'with ceilingMemory false an episode never stores a ceiling',
    episode(425_000, { preAllowedBps: 600_000, sampleBps: 500_000 }, null),
    rep({ rx: 425_000, sent: 425_000 }),
    { phase: 'search', ceilingBps: null, allowedBps: 510_000, reason: 'episode-end' },
    NO_MEMORY,
  ],
  [
    'the ceiling sample is the highest rate seen while queued',
    episode(850_000, { preAllowedBps: 1_000_000, sampleBps: 900_000 }, null),
    rep({ rx: 500_000, sent: 850_000, rise: 300, queued: true }),
    { phase: 'episode', episode: { preAllowedBps: 1_000_000, sampleBps: 900_000 }, reason: 'episode-hold' },
  ],
];

describe('decideTargetLink', () => {
  test('a new target searches from the start rate', () => {
    expect(S).toMatchObject({
      phase: 'search',
      allowedBps: FILMSTRIP_START_BPS,
      ceilingBps: null,
      episode: null,
      attempt: null,
      survived: null,
      survivedInRow: 0,
      probeWaitMs: 30_000,
      cleanSinceMs: null,
    });
    expect(FILMSTRIP_START_BPS).toBe(307_200);
  });

  test.each(ROWS)('%s', (_name, state, event, expected, params) => {
    const { reason, ...partial } = expected;
    const d = decideTargetLink({ state, event, maxBps: MAX, params });
    expect(d.reason).toBe(reason);
    expect(d.state).toMatchObject(partial);
  });

  test.each(ROWS)('%s: the allowed rate stays finite and within the bounds', (_n, state, event, _e, params) => {
    const d = decideTargetLink({ state, event, maxBps: MAX, params });
    expect(Number.isFinite(d.state.allowedBps)).toBe(true);
    expect(d.state.allowedBps).toBeGreaterThanOrEqual(FILMSTRIP_MIN_TARGET_BPS);
    expect(d.state.allowedBps).toBeLessThanOrEqual(Math.max(MAX, state.allowedBps));
  });

  // Final review: a queued report with a tiny received rate (a stall
  // window with one clip, or 0) must not store a ceiling under the
  // minimum rate. The clip-block rule would read it and drop the size
  // for every target.
  test.each([0, 500])('an episode sample of %i bps is floored at the minimum rate', rx => {
    const ended = decideTargetLink({
      state: episode(FILMSTRIP_MIN_TARGET_BPS, { preAllowedBps: 400_000, sampleBps: rx }, null),
      event: rep({ rx: 30_000, sent: 30_000, rise: 0, queued: false }),
      maxBps: MAX,
    }).state;
    expect(ended.phase).toBe('hold');
    expect(ended.ceilingBps).toBe(FILMSTRIP_MIN_TARGET_BPS);
    // And with an older ceiling: the sample that moves it is floored too.
    const moved = decideTargetLink({
      state: episode(FILMSTRIP_MIN_TARGET_BPS, { preAllowedBps: 400_000, sampleBps: rx }, 100_000),
      event: rep({ rx: 30_000, sent: 30_000, rise: 0, queued: false }),
      maxBps: MAX,
    }).state;
    expect(moved.ceilingBps).toBeCloseTo(100_000 + 0.3 * (FILMSTRIP_MIN_TARGET_BPS - 100_000), 3);
  });

  test('the input state is not changed', () => {
    const before = hold(1_000_000, { cleanSinceMs: 10_000 });
    const copy = JSON.parse(JSON.stringify(before));
    decideTargetLink({ state: before, event: rep({ rx: 800_000, sent: 900_000, rise: 400, queued: true }), maxBps: MAX });
    expect(before).toEqual(copy);
  });
});
