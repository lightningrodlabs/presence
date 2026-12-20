import type { AgentPubKeyB64 } from '@holochain/client';

/**
 * The speaker decision: who holds the floor in the speaker view.
 *
 * Pure: a previous state and one sample in, the next state and the answer
 * out. Time enters only as `sample.now`. Every constant here serves the
 * speaker view's display, and none is a liveness predicate (NOT liveness).
 */

/**
 * Peak level (linear amplitude, 0.0 to 1.0, the scale `audioLevelFor`
 * returns on both carriers) at or above which a sample counts as sound.
 * 0.05 is about -26 dBFS: speech peaks sit well above it (usually 0.1 to
 * 0.5), steady room noise and fan hum sit below it (about 0.01 to 0.03).
 * Declared NOT liveness; tune from the `SpeakerSwitch` log.
 */
export const SPEAKER_LEVEL_THRESHOLD = 0.05;
/**
 * Steady sound needed before a peer counts as talking. Serves the speaker
 * view's display; NOT liveness.
 */
export const SPEAKER_START_MS = 1000;
/**
 * Quiet needed before the floor holder loses the floor. Serves the speaker
 * view's display; NOT liveness.
 */
export const SPEAKER_QUIET_MS = 3000;
/**
 * Silence shorter than this does not end a run (gaps between words). Serves
 * the speaker view's display; NOT liveness.
 */
export const SPEAKER_GAP_MS = 300;
/**
 * The sampler's nominal cadence. It is the sound a run's first sample stands
 * for, and twice it caps the sound credited for the gap between two sound
 * samples. Silence and quiet are measured from `sample.now`, never from a
 * count of samples, so a throttled sampler does not stretch them. Serves
 * the speaker view's display; NOT liveness.
 */
export const SPEAKER_SAMPLE_INTERVAL_MS = 100;

export type SpeakerSample = {
  now: number;
  peers: Record<AgentPubKeyB64, { level: number; muted: boolean }>;
};

export type SpeakerState = {
  /**
   * `confidence` is the value at `lastSound`; the reported confidence
   * decays from it (see `decideSpeaker`).
   */
  runs: Record<
    AgentPubKeyB64,
    {
      runStart: number;
      lastSound: number;
      /** Sound credited to the run so far (see `decideSpeaker`). */
      soundMs: number;
      /**
       * A silent sample was observed at least SPEAKER_GAP_MS after the last
       * sound. Only an observed silent sample ends a run: the sampler cannot
       * tell silence from "not sampled".
       */
      ended: boolean;
      confidence: number;
    }
  >;
  holder: AgentPubKeyB64 | undefined;
  heldSince: number | undefined;
};

export type SpeakerReason =
  | 'no-one-yet'
  | 'held'
  | 'held-no-talker'
  | 'first-talker'
  | 'handover'
  | 'speaker-left';

export type SpeakerDecision = {
  state: SpeakerState;
  /** The floor holder; may be a peer whose confidence has decayed. */
  speaker: AgentPubKeyB64 | undefined;
  confidence: Record<AgentPubKeyB64, number>;
  reason: SpeakerReason;
  /** The holder changed in this step. */
  switched: boolean;
};

export const initialSpeakerState: SpeakerState = {
  runs: {},
  holder: undefined,
  heldSince: undefined,
};

type Run = SpeakerState['runs'][AgentPubKeyB64];

/** Sound time of a run. */
function span(run: Run): number {
  return run.soundMs;
}

/** Talking: a run not ended, with at least `SPEAKER_START_MS` of sound (hard minimum). */
function isTalking(run: Run): boolean {
  return !run.ended && span(run) >= SPEAKER_START_MS;
}

function earliestTalker(
  runs: SpeakerState['runs']
): AgentPubKeyB64 | undefined {
  let best: AgentPubKeyB64 | undefined;
  for (const peer of Object.keys(runs)) {
    const run = runs[peer];
    if (!isTalking(run)) continue;
    if (best === undefined || run.runStart < runs[best].runStart) best = peer;
  }
  return best;
}

export function decideSpeaker(
  prev: SpeakerState,
  sample: SpeakerSample
): SpeakerDecision {
  const { now } = sample;
  const runs: SpeakerState['runs'] = {};

  // Runs: absent peers drop out; a peer with sound extends or starts a run.
  for (const peer of Object.keys(sample.peers)) {
    const { level, muted } = sample.peers[peer];
    const old = prev.runs[peer];
    const sounding = !muted && level >= SPEAKER_LEVEL_THRESHOLD;
    if (sounding) {
      const run: Run =
        old && !old.ended
          ? {
              ...old,
              lastSound: now,
              // The real gap since the last sound sample, capped so one
              // sample after a stall cannot jump a run past SPEAKER_START_MS.
              soundMs:
                old.soundMs +
                Math.min(now - old.lastSound, 2 * SPEAKER_SAMPLE_INTERVAL_MS),
            }
          : {
              runStart: now,
              lastSound: now,
              soundMs: SPEAKER_SAMPLE_INTERVAL_MS,
              ended: false,
              confidence: 0,
            };
      const elapsed = span(run);
      let raw = 1;
      if (elapsed < SPEAKER_START_MS) {
        // Loudness scales the rise (factor 0.5 at the threshold, 1 at twice
        // it) but cannot reach 1 before SPEAKER_START_MS.
        const factor =
          0.5 + 0.5 * Math.min(1, level / (2 * SPEAKER_LEVEL_THRESHOLD));
        raw = Math.min(0.99, (elapsed / SPEAKER_START_MS) * factor);
      }
      run.confidence = Math.max(run.confidence, raw);
      runs[peer] = run;
    } else if (old) {
      runs[peer] =
        !old.ended && now - old.lastSound >= SPEAKER_GAP_MS
          ? { ...old, ended: true }
          : old;
    }
  }

  // The holder's entry survives while present: its quiet time is read from it.
  let holder = prev.holder;
  let heldSince = prev.heldSince;
  let reason: SpeakerReason;
  let switched = false;

  const take = (peer: AgentPubKeyB64 | undefined) => {
    holder = peer;
    heldSince = peer === undefined ? undefined : now;
    switched = true;
  };

  if (holder !== undefined && !(holder in sample.peers)) {
    const next = earliestTalker(runs);
    take(next);
    reason = 'speaker-left';
  } else if (holder === undefined) {
    const next = earliestTalker(runs);
    if (next !== undefined) {
      take(next);
      reason = 'first-talker';
    } else {
      reason = 'no-one-yet';
    }
  } else {
    const holderRun = runs[holder];
    const quiet = holderRun === undefined ? Infinity : now - holderRun.lastSound;
    if (quiet >= SPEAKER_QUIET_MS) {
      const next = earliestTalker(runs);
      if (next !== undefined && next !== holder) {
        take(next);
        reason = 'handover';
      } else {
        reason = 'held-no-talker';
      }
    } else {
      reason = 'held';
    }
  }

  // Prune entries that have decayed to nothing, except the holder's.
  const confidence: Record<AgentPubKeyB64, number> = {};
  for (const peer of Object.keys(runs)) {
    const run = runs[peer];
    const quiet = now - run.lastSound;
    if (quiet >= SPEAKER_QUIET_MS && peer !== holder) {
      delete runs[peer];
      continue;
    }
    const decay = Math.max(0, 1 - quiet / SPEAKER_QUIET_MS);
    confidence[peer] = run.confidence * decay;
  }

  return {
    state: { runs, holder, heldSince },
    speaker: holder,
    confidence,
    reason,
    switched,
  };
}
