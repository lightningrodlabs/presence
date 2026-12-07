/**
 * The rate one filmstrip target may receive, and the memory of the rate
 * at which that target congested.
 *
 * Design: `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`
 * (D1 fast start, D2 ceiling memory, D3 congestion episode).
 *
 * Replaced the receiver-feedback half of `decideFilmstripRate`
 * (`filmstrip-rate-policy.ts`): a probe ladder over the combined reports
 * of all targets, with one rate that the weakest target set for every
 * target (deleted 2026-12-03). The
 * 2026-12-03 field call showed that policy climb, congest and drop every
 * 60 to 100 s, because it kept no record of where a receiver congested.
 *
 * One state per target. A report (or a silence event) goes in, the new
 * state and a reason come out. The phases:
 *
 * - `search`: no ceiling known. The allowed rate doubles on each clean
 *   report.
 * - `episode`: the target is congested. The rate is cut to a fraction of
 *   what arrived and holds until the queue is gone. The highest received
 *   rate seen while a queue existed is the ceiling sample.
 * - `hold`: a ceiling is known. The rate stays under it. After a wait
 *   with no congested report the policy tries a rate above the ceiling.
 *
 * Noise (2026-12-07, spec section 8.2). Holochain direct signals deliver
 * clips and reports late by a random time, and that makes reports that
 * look congested or neutral on a link with no queue. Two rules keep one
 * such report from costing minutes. A neutral report changes nothing: it
 * restarted the wait before a try and the watch of a try until
 * 2026-12-07, and under jitter the wait then never ended. And an episode
 * gives a ceiling sample only if `ceilingSampleMinReports` of its reports
 * showed a queue: one late report or one stalled window is not a limit
 * of the link.
 *
 * Every constant here is a send-pacing control for the filmstrip, on the
 * report clock, declared NOT liveness (working agreement 2). They decide
 * how much video one target gets, never whether a peer is present. This
 * file reads no clock: every time is an argument.
 */

import {
  FILMSTRIP_DELAY_RISE_CLEAN_MS,
  FILMSTRIP_DELAY_RISE_CONGESTED_MS,
  FILMSTRIP_START,
  clipBytesModel,
} from './filmstrip-rate-policy.js';

/** A congested target is cut to this share of the rate it received. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CUT_FRACTION = 0.85;
/** The allowed rate is never raised above this multiple of the last received rate. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_RX_CAP_FACTOR = 2;
/** A clean report shows at least this share of the sent rate received. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_RX_CLEAN_RATIO = 0.9;
/** A window in which we sent under this share of the allowed rate teaches nothing. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_SENDER_LIMITED_FRACTION = 0.8;
/** Weight of a new episode's sample in an existing ceiling. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_SAMPLE_WEIGHT = 0.3;
/** With a ceiling, the allowed rate is this share of it. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_HOLD_FRACTION = 0.9;
/** A try runs at the ceiling times this. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_PROBE_STEP = 1.15;
/** Reports with a queue that an episode needs before its sample counts for the ceiling. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_SAMPLE_MIN_REPORTS = 2;
/** Time with no congested report before a try above the ceiling, on the report clock. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_PROBE_WAIT_MS = 30_000;
/** The longest wait before a try, after repeated failed tries. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_PROBE_WAIT_MAX_MS = 480_000;
/** Clean reports, with no congested report among them, after which a try survived. Serves filmstrip send pacing; NOT liveness. */
export const FILMSTRIP_CEILING_PROBE_WATCH_WINDOWS = 8;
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
  senderLimitedFraction: number;
  delayCleanMs: number;
  delayCongestedMs: number;
  /** False only in negative controls: an episode then stores no ceiling. */
  ceilingMemory: boolean;
  ceilingSampleWeight: number;
  ceilingSampleMinReports: number;
  ceilingHoldFraction: number;
  ceilingProbeStep: number;
  ceilingProbeWaitMs: number;
  ceilingProbeWaitMaxMs: number;
  ceilingProbeWatchWindows: number;
};

export const DEFAULT_TARGET_LINK_PARAMS: TargetLinkParams = {
  startBps: FILMSTRIP_START_BPS,
  minBps: FILMSTRIP_MIN_TARGET_BPS,
  cutFraction: FILMSTRIP_CUT_FRACTION,
  rxCapFactor: FILMSTRIP_RX_CAP_FACTOR,
  rxCleanRatio: FILMSTRIP_RX_CLEAN_RATIO,
  senderLimitedFraction: FILMSTRIP_SENDER_LIMITED_FRACTION,
  delayCleanMs: FILMSTRIP_DELAY_RISE_CLEAN_MS,
  delayCongestedMs: FILMSTRIP_DELAY_RISE_CONGESTED_MS,
  ceilingMemory: true,
  ceilingSampleWeight: FILMSTRIP_CEILING_SAMPLE_WEIGHT,
  ceilingSampleMinReports: FILMSTRIP_CEILING_SAMPLE_MIN_REPORTS,
  ceilingHoldFraction: FILMSTRIP_CEILING_HOLD_FRACTION,
  ceilingProbeStep: FILMSTRIP_CEILING_PROBE_STEP,
  ceilingProbeWaitMs: FILMSTRIP_CEILING_PROBE_WAIT_MS,
  ceilingProbeWaitMaxMs: FILMSTRIP_CEILING_PROBE_WAIT_MAX_MS,
  ceilingProbeWatchWindows: FILMSTRIP_CEILING_PROBE_WATCH_WINDOWS,
};

export type TargetLinkPhase = 'search' | 'hold' | 'episode';

export type TargetLinkState = {
  phase: TargetLinkPhase;
  /** Bits per second this target may receive. */
  allowedBps: number;
  /** The remembered rate at which this target congested, or null. */
  ceilingBps: number | null;
  /**
   * The running episode: the rate before it, the highest received rate
   * seen while a queue existed, and how many reports showed a queue.
   */
  episode: { preAllowedBps: number; sampleBps: number | null; queuedReports: number } | null;
  /** A try above the ceiling that is still watched. */
  attempt: { triedBps: number; preCeilingBps: number; cleanReports: number } | null;
  /** The last try that survived, until an episode judges it or passes it by. */
  survived: { atMs: number; preCeilingBps: number } | null;
  /** Tries that survived with no episode between them. */
  survivedInRow: number;
  /** The current clean time needed before a try. */
  probeWaitMs: number;
  /** Start of the current time with no congested report in `hold`. */
  cleanSinceMs: number | null;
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
  | 'sender-limited'
  | 'neutral'
  | 'episode-start'
  | 'try-failed'
  | 'episode-cut'
  | 'episode-hold'
  | 'episode-end'
  | 'silence-cut'
  | 'first-ack'
  | 'hold'
  | 'try-start'
  | 'try-watch'
  | 'try-survived'
  | 'link-improved';

export type TargetLinkDecision = { state: TargetLinkState; reason: TargetLinkReason };

export function initialTargetLink(
  params: TargetLinkParams = DEFAULT_TARGET_LINK_PARAMS,
): TargetLinkState {
  return {
    phase: 'search',
    allowedBps: params.startBps,
    ceilingBps: null,
    episode: null,
    attempt: null,
    survived: null,
    survivedInRow: 0,
    probeWaitMs: params.ceilingProbeWaitMs,
    cleanSinceMs: null,
  };
}

type ReportEvent = Extract<TargetLinkEvent, { type: 'report' }>;
type ReportClass = 'congested' | 'sender-limited' | 'clean' | 'neutral';

function classify(state: TargetLinkState, e: ReportEvent, p: TargetLinkParams): ReportClass {
  const rxShort = e.rxBps < p.rxCleanRatio * e.sentBps;
  if (e.delayRiseMs >= p.delayCongestedMs || (e.delayRiseMs >= p.delayCleanMs && rxShort)) {
    return 'congested';
  }
  if (e.sentBps < p.senderLimitedFraction * state.allowedBps) return 'sender-limited';
  if (e.delayRiseMs < p.delayCleanMs && !rxShort) return 'clean';
  return 'neutral';
}

/**
 * The start of an episode, from `search` or `hold`. A try that is still
 * watched fails. So does a try that survived less than one base wait
 * ago: the ceiling then returns to its value from before that try, and
 * the wait before the next try doubles.
 */
function startEpisode(
  state: TargetLinkState,
  nowMs: number,
  sampleBps: number | null,
  p: TargetLinkParams,
): { state: TargetLinkState; tryFailed: boolean } {
  const failed =
    state.attempt !== null
      ? state.attempt
      : state.survived !== null && nowMs - state.survived.atMs < p.ceilingProbeWaitMs
        ? state.survived
        : null;
  return {
    tryFailed: failed !== null,
    state: {
      ...state,
      phase: 'episode',
      episode: { preAllowedBps: state.allowedBps, sampleBps, queuedReports: sampleBps === null ? 0 : 1 },
      ceilingBps: failed !== null ? failed.preCeilingBps : state.ceilingBps,
      probeWaitMs:
        failed !== null
          ? Math.min(p.ceilingProbeWaitMaxMs, state.probeWaitMs * 2)
          : state.probeWaitMs,
      attempt: null,
      survived: null,
      survivedInRow: 0,
      cleanSinceMs: null,
    },
  };
}

function endEpisode(
  state: TargetLinkState,
  ep: NonNullable<TargetLinkState['episode']>,
  nowMs: number,
  p: TargetLinkParams,
): TargetLinkState {
  let ceilingBps = state.ceilingBps;
  // A sample at or above the rate we sent before the episode shows no
  // limit of the link: it is the catch-up burst after the receiver
  // stalled (G4). It teaches nothing about the ceiling.
  const limited = ep.sampleBps !== null && ep.sampleBps < ep.preAllowedBps;
  // One report with a queue is not enough: a report that came late, or a
  // window in which delivery stalled, shows a queue once and a low rate.
  const seen = ep.queuedReports >= p.ceilingSampleMinReports;
  if (ep.sampleBps !== null && limited && seen && p.ceilingMemory) {
    // Never under the minimum rate: a stall window with one clip reports
    // a tiny rate, and the clip-block rule reads the ceiling.
    const sample = Math.max(p.minBps, ep.sampleBps);
    ceilingBps =
      ceilingBps === null ? sample : ceilingBps + p.ceilingSampleWeight * (sample - ceilingBps);
  }
  if (ceilingBps !== null) {
    return {
      ...state,
      phase: 'hold',
      ceilingBps,
      allowedBps: Math.max(p.minBps, Math.min(ep.preAllowedBps, p.ceilingHoldFraction * ceilingBps)),
      episode: null,
      cleanSinceMs: nowMs,
    };
  }
  return {
    ...state,
    phase: 'search',
    allowedBps: Math.max(p.minBps, p.cutFraction * ep.preAllowedBps),
    episode: null,
    cleanSinceMs: null,
  };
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
    const base =
      state.phase === 'episode' ? state : startEpisode(state, event.nowMs, null, p).state;
    return {
      reason: 'silence-cut',
      state: { ...base, allowedBps: Math.max(p.minBps, state.allowedBps / 2) },
    };
  }

  if (event.type === 'first-ack') {
    // One clip's crossing time is a rate sample of the link, read low
    // (the time includes the report's way back). The start rate drops to
    // `rxCapFactor` times it, so a slow link is found from its first
    // clip. A fast link's sample is above the start rate and changes
    // nothing. The phase stays: the search rule takes over from here.
    if (event.transitMs <= 0) return { reason: 'first-ack', state };
    const sampleBps = (event.clipBytes * 8 * 1000) / event.transitMs;
    return {
      reason: 'first-ack',
      state: {
        ...state,
        allowedBps: Math.max(p.minBps, Math.min(state.allowedBps, p.rxCapFactor * sampleBps)),
      },
    };
  }

  /** Every raise: not above the maximum, and not above a multiple of what arrived. */
  const raiseTo = (wantedBps: number): number =>
    Math.max(
      p.minBps,
      Math.min(wantedBps, Math.min(maxBps, Math.max(state.allowedBps, p.rxCapFactor * event.rxBps))),
    );
  /** Every cut: a share of what arrived, and never above the current rate. */
  const cutTo = (): number =>
    Math.max(p.minBps, Math.min(state.allowedBps, p.cutFraction * event.rxBps));

  const phase = state.phase;
  switch (phase) {
    case 'episode': {
      const before = state.episode ?? { preAllowedBps: state.allowedBps, sampleBps: null, queuedReports: 0 };
      const ep = event.queued
        ? {
            ...before,
            sampleBps: Math.max(before.sampleBps ?? 0, event.rxBps),
            queuedReports: before.queuedReports + 1,
          }
        : before;
      if (event.delayRiseMs < p.delayCleanMs && !event.queued) {
        return { reason: 'episode-end', state: endEpisode(state, ep, event.nowMs, p) };
      }
      if (event.rxBps < state.allowedBps / 2) {
        return { reason: 'episode-cut', state: { ...state, episode: ep, allowedBps: cutTo() } };
      }
      return { reason: 'episode-hold', state: { ...state, episode: ep } };
    }
    case 'search':
    case 'hold': {
      const kind = classify(state, event, p);
      if (kind === 'congested') {
        const started = startEpisode(state, event.nowMs, event.queued ? event.rxBps : null, p);
        return {
          reason: started.tryFailed ? 'try-failed' : 'episode-start',
          state: { ...started.state, allowedBps: cutTo() },
        };
      }
      if (kind === 'sender-limited') return { reason: 'sender-limited', state };
      // No raise, and nothing else: the wait before a try and the watch
      // of a try end on a congested report only (header, "Noise").
      if (kind === 'neutral') return { reason: 'neutral', state };
      if (phase === 'search') {
        return { reason: 'search-up', state: { ...state, allowedBps: raiseTo(state.allowedBps * 2) } };
      }
      return holdClean(state, event, maxBps, raiseTo, p);
    }
    default: {
      const unhandled: never = phase;
      throw new Error(`decideTargetLink: unhandled phase ${String(unhandled)}`);
    }
  }
}

/** A clean report in `hold`: the wait, the try and its watch (D2). */
function holdClean(
  state: TargetLinkState,
  event: ReportEvent,
  maxBps: number,
  raiseTo: (wantedBps: number) => number,
  p: TargetLinkParams,
): TargetLinkDecision {
  const ceilingBps = state.ceilingBps ?? state.allowedBps;
  if (state.attempt === null) {
    const cleanSinceMs = state.cleanSinceMs ?? event.nowMs;
    if (event.nowMs - cleanSinceMs >= state.probeWaitMs && state.allowedBps < maxBps) {
      const triedBps = raiseTo(ceilingBps * p.ceilingProbeStep);
      return {
        reason: 'try-start',
        state: {
          ...state,
          cleanSinceMs,
          allowedBps: triedBps,
          attempt: { triedBps, preCeilingBps: ceilingBps, cleanReports: 0 },
        },
      };
    }
    return { reason: 'hold', state: { ...state, cleanSinceMs } };
  }

  const cleanReports = state.attempt.cleanReports + 1;
  if (cleanReports < p.ceilingProbeWatchWindows) {
    return { reason: 'try-watch', state: { ...state, attempt: { ...state.attempt, cleanReports } } };
  }
  const survivedInRow = state.survivedInRow + 1;
  if (survivedInRow >= 2) {
    // Two tries in a row survived: the link improved. Forget the ceiling
    // and search again from the current rate.
    return {
      reason: 'link-improved',
      state: {
        ...state,
        phase: 'search',
        ceilingBps: null,
        attempt: null,
        survived: null,
        survivedInRow: 0,
        probeWaitMs: p.ceilingProbeWaitMs,
        cleanSinceMs: null,
      },
    };
  }
  return {
    reason: 'try-survived',
    state: {
      ...state,
      ceilingBps: state.attempt.triedBps,
      attempt: null,
      survived: { atMs: event.nowMs, preCeilingBps: state.attempt.preCeilingBps },
      survivedInRow,
      probeWaitMs: p.ceilingProbeWaitMs,
      cleanSinceMs: event.nowMs,
    },
  };
}
