/**
 * The rate one filmstrip target may receive.
 *
 * Design: `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * section 8.3 (the plain controller, 2026-12-07). It kept D1 (fast
 * start) and replaced D2 and D3.
 *
 * Replaced, on 2026-12-07, the ceiling state machine that this file held
 * from 2026-12-03: three phases (`search`, `hold`, `episode`), a ceiling
 * moved by weighted samples, tries above the ceiling after a wait that
 * doubled on failure, and a rule for when an episode's sample counted.
 * Its review found that each rule was sound alone and that pairs of
 * rules failed together: an episode that never ended after a large drop,
 * a ceiling that moved 30% per episode after a halving, a wait of 8
 * minutes carried into a dip, a slow target that never got a ceiling.
 * A mistake of that policy cost minutes, so every threshold had to be
 * right.
 *
 * This policy has no memory that a mistake can poison. One state per
 * target. A report (or a silence event) goes in, the new state and a
 * reason come out:
 *
 * - Two congested reports in a row cut the rate to a share of what
 *   arrived (the mean of the two received rates), and a further one in
 *   the row cuts again. A cut never raises the rate. The first congested
 *   report alone lowers the rate by a small share and, after the first
 *   cut, moves `ceilingBps` to what arrived: one received rate read
 *   under delivery jitter is too noisy to size a cut from, and a cut
 *   sized from it outran the raises in the simulation.
 * - A clean report raises the rate by a share of itself. The share is
 *   small near the rate at which the target last congested (`ceilingBps`)
 *   and larger away from it, so the rate approaches a known limit slowly
 *   and leaves a wrong one fast.
 * - A report with some delay rise and no shortfall (`uneasy`) lowers the
 *   rate by a small share. That holds the queue near the clean threshold
 *   and lets it drain.
 * - Before the first cut the phase is `search` and a clean report doubles
 *   the rate.
 *
 * A false congestion signal (delivery jitter, a stalled window) costs one
 * ease or one cut, and the raise takes it back in seconds.
 *
 * Every constant here is a send-pacing control for the filmstrip, on the
 * report clock, declared NOT liveness (working agreement 2). They decide
 * how much video one target gets, never whether a peer is present. This
 * file reads no clock: every time is an argument.
 */

import { CAMERA_FILMSTRIP_PROFILE, type FilmstripProfile } from './filmstrip-profile.js';
import {
  FILMSTRIP_DELAY_RISE_CLEAN_MS,
  FILMSTRIP_DELAY_RISE_CONGESTED_MS,
  FILMSTRIP_START,
  clipBytesModel,
} from './filmstrip-rate-policy.js';

/** Two congested reports in a row cut the target to this share of the mean rate it received in them. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CUT_FRACTION = 0.85;
/** The allowed rate is never raised above this multiple of the last received rate. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_RX_CAP_FACTOR = 2;
/** A clean report shows at least this share of the sent rate received. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_RX_CLEAN_RATIO = 0.9;
/** The share by which a clean report raises the rate, away from the rate of the last congestion. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_RAISE_FAR_FRACTION = 0.08;
/** The share by which a clean report raises the rate, near the rate of the last congestion. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_RAISE_NEAR_FRACTION = 0.015;
/** "Near" starts at this share of the rate of the last congestion. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_NEAR_LOW_FRACTION = 0.9;
/** "Near" ends at this multiple of the rate of the last congestion. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_NEAR_HIGH_FRACTION = 1.2;
/** The share by which an uneasy report lowers the rate. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_EASE_FRACTION = 0.03;
/** The lowest allowed rate: about one 128 px clip per second. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_MIN_TARGET_BPS = 30_000;
/** The rate of the start level (`FILMSTRIP_START`), where every target begins. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_START_BPS =
  FILMSTRIP_START.fps * clipBytesModel(FILMSTRIP_START.side, null) * 8;

export type TargetLinkParams = {
  startBps: number;
  minBps: number;
  cutFraction: number;
  rxCapFactor: number;
  rxCleanRatio: number;
  delayCleanMs: number;
  delayCongestedMs: number;
  raiseFarFraction: number;
  raiseNearFraction: number;
  nearLowFraction: number;
  nearHighFraction: number;
  easeFraction: number;
};

export const DEFAULT_TARGET_LINK_PARAMS: TargetLinkParams = {
  startBps: FILMSTRIP_START_BPS,
  minBps: FILMSTRIP_MIN_TARGET_BPS,
  cutFraction: FILMSTRIP_CUT_FRACTION,
  rxCapFactor: FILMSTRIP_RX_CAP_FACTOR,
  rxCleanRatio: FILMSTRIP_RX_CLEAN_RATIO,
  delayCleanMs: FILMSTRIP_DELAY_RISE_CLEAN_MS,
  delayCongestedMs: FILMSTRIP_DELAY_RISE_CONGESTED_MS,
  raiseFarFraction: FILMSTRIP_RAISE_FAR_FRACTION,
  raiseNearFraction: FILMSTRIP_RAISE_NEAR_FRACTION,
  nearLowFraction: FILMSTRIP_NEAR_LOW_FRACTION,
  nearHighFraction: FILMSTRIP_NEAR_HIGH_FRACTION,
  easeFraction: FILMSTRIP_EASE_FRACTION,
};

/**
 * The link parameters of a profile. The camera's are
 * `DEFAULT_TARGET_LINK_PARAMS`, unchanged. Any other profile starts at
 * the rate of its start level and floors at its lowest level (lowest
 * frame-rate step at the smallest side), from its own bytes model; the
 * rest is the default. Serves filmstrip send pacing; NOT liveness.
 */
export function targetLinkParamsFor(profile: FilmstripProfile): TargetLinkParams {
  if (profile === CAMERA_FILMSTRIP_PROFILE) return DEFAULT_TARGET_LINK_PARAMS;
  const model = profile.bytesModel;
  return {
    ...DEFAULT_TARGET_LINK_PARAMS,
    startBps: profile.start.fps * clipBytesModel(profile.start.side, null, model) * 8,
    minBps: profile.fpsSteps[0] * clipBytesModel(profile.sides[0], null, model) * 8,
  };
}

/** `search`: no cut yet, a clean report doubles the rate. `track`: after the first cut. */
export type TargetLinkPhase = 'search' | 'track';

export type TargetLinkState = {
  phase: TargetLinkPhase;
  /** Bits per second this target may receive. */
  allowedBps: number;
  /**
   * The rate this target is known to take: what it received in its last
   * congested report or cut, or before any cut the rate its first clip
   * showed if that lowered the start rate. Null when nothing is known
   * yet. It only sets where the raise is slow, and it is
   * replaced at each congested report, so a wrong value costs a slow
   * raise across its neighbourhood and no more.
   */
  ceilingBps: number | null;
  /**
   * The received rate of the previous report, if that report was
   * congested, else null. A congested report that finds it set is the
   * second in a row and cuts.
   */
  congestedRxBps: number | null;
};

export type TargetLinkEvent =
  | {
      type: 'report';
      nowMs: number;
      rxBps: number;
      delayRiseMs: number;
      /** What we sent to this target in the report's window. */
      sentBps: number;
      /** The ledger's queue test after the report was applied (`queueExists`). */
      queued: boolean;
    }
  /** The target reported before and is now silent past the stale bound. */
  | { type: 'silence'; nowMs: number }
  /**
   * The target's first report, acknowledging the one clip sent to it
   * before any acknowledgement. `transitMs` is the time from that clip's
   * send to the report, less the receiver's own report window: an upper
   * bound on the clip's crossing time.
   */
  | { type: 'first-ack'; nowMs: number; clipBytes: number; transitMs: number };

export type TargetLinkReason =
  | 'search-up'
  | 'raise-far'
  | 'raise-near'
  | 'draining'
  | 'ease'
  | 'congested-once'
  | 'cut'
  | 'silence-cut'
  | 'first-ack';

export type TargetLinkDecision = { state: TargetLinkState; reason: TargetLinkReason };

export function initialTargetLink(
  params: TargetLinkParams = DEFAULT_TARGET_LINK_PARAMS,
): TargetLinkState {
  return { phase: 'search', allowedBps: params.startBps, ceilingBps: null, congestedRxBps: null };
}

type ReportEvent = Extract<TargetLinkEvent, { type: 'report' }>;
/**
 * - `congested`: a large delay rise, or a rise with less received than sent.
 * - `uneasy`: a delay rise with no shortfall.
 * - `draining`: no rise, but a shortfall or a queue on the ledger.
 * - `clean`: no rise, no shortfall, no queue on the ledger.
 */
type ReportClass = 'congested' | 'uneasy' | 'draining' | 'clean';

function classify(e: ReportEvent, p: TargetLinkParams): ReportClass {
  const rxShort = e.rxBps < p.rxCleanRatio * e.sentBps;
  const rise = e.delayRiseMs >= p.delayCleanMs;
  if (e.delayRiseMs >= p.delayCongestedMs || (rise && rxShort)) return 'congested';
  if (rise) return 'uneasy';
  if (rxShort || e.queued) return 'draining';
  return 'clean';
}

export function decideTargetLink(input: {
  state: TargetLinkState;
  event: TargetLinkEvent;
  /** The rate of the highest level the sender may encode. */
  maxBps: number;
  params?: TargetLinkParams;
}): TargetLinkDecision {
  const { state, event, maxBps } = input;
  const p = input.params ?? DEFAULT_TARGET_LINK_PARAMS;

  if (event.type === 'silence') {
    // No report says what arrived, so half of the rate stands in for it.
    // The phase, the ceiling and a remembered congested report stay.
    return {
      reason: 'silence-cut',
      state: { ...state, allowedBps: Math.max(p.minBps, state.allowedBps / 2) },
    };
  }

  if (event.type === 'first-ack') {
    // One clip's crossing time is a rate sample of the link, read low
    // (the time includes the report's way back). The start rate drops to
    // `rxCapFactor` times it, so a slow link is found from its first
    // clip. A fast link's sample is above the start rate and changes
    // nothing. The phase stays: the search rule takes over from here.
    //
    // A lowered rate is also the first thing known about what the target
    // takes, so it becomes `ceilingBps`: the clip-block rule then counts
    // this target from its first report. Without it a 20 kbps target
    // beside fast ones got 384 px clips that took 6.4 s each to cross.
    if (event.transitMs <= 0) return { reason: 'first-ack', state };
    const sampleBps = (event.clipBytes * 8 * 1000) / event.transitMs;
    const boundBps = Math.max(p.minBps, p.rxCapFactor * sampleBps);
    if (boundBps >= state.allowedBps) return { reason: 'first-ack', state };
    return { reason: 'first-ack', state: { ...state, allowedBps: boundBps, ceilingBps: boundBps } };
  }

  /**
   * Every raise: not above the maximum, and not above a multiple of what
   * arrived. The second bound is what keeps the rate honest while we send
   * under it (a fixed level, our own upload limit, one clip per second at
   * the lowest rate). Until 2026-12-07 a `sender-limited` report class
   * did that by refusing the raise, and a level that could not send 80%
   * of the allowed rate then never moved again.
   */
  const raiseTo = (wantedBps: number): number =>
    Math.max(
      p.minBps,
      Math.min(wantedBps, Math.min(maxBps, Math.max(state.allowedBps, p.rxCapFactor * event.rxBps))),
    );

  const eased = Math.max(p.minBps, state.allowedBps * (1 - p.easeFraction));
  const kind = classify(event, p);
  switch (kind) {
    case 'congested': {
      if (state.congestedRxBps === null) {
        // In `track` the report also moves the ceiling to what arrived.
        // A ceiling moved only by cuts went stale under a rate that the
        // eases alone held: the rate then left the slow zone, jumped by
        // the far share and moved the clip size for every target (14 size
        // changes in 210 s with a 264 kbps target beside fast ones, 1
        // with this rule). In `search` the ceiling only feeds the
        // clip-block rule, and one report is not enough to lower the
        // clip size for everyone.
        const ceilingBps =
          state.phase === 'track'
            ? Math.max(p.minBps, Math.min(event.rxBps, state.allowedBps))
            : state.ceilingBps;
        return {
          reason: 'congested-once',
          state: { ...state, allowedBps: eased, ceilingBps, congestedRxBps: event.rxBps },
        };
      }
      const rxBps = (state.congestedRxBps + event.rxBps) / 2;
      return {
        reason: 'cut',
        state: {
          phase: 'track',
          allowedBps: Math.max(p.minBps, Math.min(state.allowedBps, p.cutFraction * rxBps)),
          ceilingBps: Math.max(p.minBps, Math.min(rxBps, state.allowedBps)),
          congestedRxBps: event.rxBps,
        },
      };
    }
    case 'uneasy':
      // In `track` the ease stops at the low edge of the near zone. A
      // rise with no shortfall is a queue that does not grow, and a rate
      // under what the target is known to take drains it. A larger clip
      // also reads as such a rise (its own crossing time), and with no
      // floor the ease lowered a healthy target's rate report after
      // report. A known rate that is too high shows as a shortfall, and
      // the congested rules replace it.
      if (state.phase === 'track' && state.ceilingBps !== null) {
        const floor = state.ceilingBps * p.nearLowFraction;
        return {
          reason: 'ease',
          state: { ...state, allowedBps: Math.min(state.allowedBps, Math.max(eased, floor)), congestedRxBps: null },
        };
      }
      return { reason: 'ease', state: { ...state, allowedBps: eased, congestedRxBps: null } };
    case 'draining':
      return { reason: 'draining', state: { ...state, congestedRxBps: null } };
    case 'clean': {
      if (state.phase === 'search' || state.ceilingBps === null) {
        // The ceiling a slow first clip set does not slow the search.
        return {
          reason: 'search-up',
          state: { ...state, allowedBps: raiseTo(state.allowedBps * 2), congestedRxBps: null },
        };
      }
      const near =
        state.allowedBps >= p.nearLowFraction * state.ceilingBps &&
        state.allowedBps <= p.nearHighFraction * state.ceilingBps;
      const share = near ? p.raiseNearFraction : p.raiseFarFraction;
      return {
        reason: near ? 'raise-near' : 'raise-far',
        state: { ...state, allowedBps: raiseTo(state.allowedBps * (1 + share)), congestedRxBps: null },
      };
    }
    default: {
      const unhandled: never = kind;
      throw new Error(`decideTargetLink: unhandled report class ${String(unhandled)}`);
    }
  }
}
