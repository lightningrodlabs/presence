// Copied from presence ui/src/room/modules/filmstrip-rate-policy.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
/**
 * Which fps and capture size the filmstrip sender uses in Auto mode.
 *
 * Design: `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`
 * (D2, D3). Replaces nothing: before this policy the sender used the
 * user's fps and size as a fixed rate. The signals cadence gate
 * (`signals-cadence-policy.ts`) stays in front of it as
 * the last resort when the carrier is down.
 *
 * Inputs are the send awaits of one stats window. With one clip in
 * flight (the controller's cap), a clip's await is the time it takes to
 * leave, so the policy models one send as
 * `awaitMs = perSendMs + bytes / capacity`. Every frame on a connection
 * goes onto one ordered QUIC stream (kitsune2 `transport_iroh`), so a
 * clip's transmit time is added to our outgoing voice delay. Voice comes
 * first: while we send voice, a clip may take at most one voice batch
 * (60 ms) to transmit, and voice gets a bandwidth reserve.
 *
 * Every constant here is a send-pacing control on the filmstrip
 * send-await clock, declared NOT liveness (working agreement 2). They
 * decide what to send, never whether a peer is present. The policy takes
 * no time input: the window carries durations already measured.
 *
 * The ladders, the start level and the clip bytes model come from a
 * `FilmstripProfile` (`filmstrip-profile.ts`, spec
 * `docs/superpowers/specs/2026-12-14-screen-share-over-signals-design.md`
 * D1). Every function takes it as a trailing optional argument that
 * defaults to the camera profile, which holds the 0.3.0 values. A profile
 * with `prefer: 'size'` keeps the picture large and gives way in frame
 * rate (`chooseEncodeLevel`); a profile whose clips go out in parts has
 * its transmit-time budgets measured per part (`budgetUnitBytes`).
 */

import {
  CAMERA_FILMSTRIP_PROFILE,
  budgetUnitBytes,
  type FilmstripBytesModel,
  type FilmstripProfile,
} from './filmstrip-profile.js';

/** The camera's frame-rate ladder (`CAMERA_FILMSTRIP_PROFILE.fpsSteps`). */
export const FILMSTRIP_FPS_STEPS = CAMERA_FILMSTRIP_PROFILE.fpsSteps;
/** The camera's side ladder (`CAMERA_FILMSTRIP_PROFILE.sides`). */
export const FILMSTRIP_AUTO_SIDES = CAMERA_FILMSTRIP_PROFILE.sides;
/** The camera's start level (`CAMERA_FILMSTRIP_PROFILE.start`). */
export const FILMSTRIP_START = CAMERA_FILMSTRIP_PROFILE.start;

/** Clip awaits kept for the per-send cost estimate (their minimum). */
export const FILMSTRIP_AWAIT_HISTORY = 20;
/** A send updates capacity only if its transmit part is at least this. */
export const FILMSTRIP_CAPACITY_SAMPLE_MIN_MS = 50;
/** Most transmit time per clip while we send voice: one voice batch. */
export const FILMSTRIP_CLIP_DELAY_BUDGET_MS = 60;
/** Most transmit time per clip while we send no voice. */
export const FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS = 150;
/** Bandwidth kept for voice while we send it, in bits per second. */
export const FILMSTRIP_VOICE_RESERVE_BPS = 64_000;
/**
 * Upper bound on the per-send cost estimate. Healthy awaits were 3 to 13
 * ms on both machines (2026-11-19). Without the bound, a steady link
 * whose every await is one clip's transmit time reads that whole time
 * as per-send cost, and capacity never forms (final review F1).
 */
export const FILMSTRIP_PER_SEND_MAX_MS = 15;
/**
 * A voice send slower than this marks the window congested. A voice
 * send behind one in-budget clip waits up to one budget plus its own
 * send, so the threshold is two budgets (final review F4).
 */
export const FILMSTRIP_VOICE_SLOW_MS = 2 * FILMSTRIP_CLIP_DELAY_BUDGET_MS;
/** Most fraction of each second the sender may spend sending clips. */
export const FILMSTRIP_BUSY_TARGET = 0.8;
/** A window with summed clip awaits at or above this is congested. */
export const FILMSTRIP_BUSY_CONGESTED = 0.9;
/** A window with summed clip awaits below this is clean. */
export const FILMSTRIP_BUSY_CLEAN = 0.5;
/** Size gives way before fps falls below this. */
export const FILMSTRIP_PREFERRED_MIN_FPS = 6;
/** Clean windows before a step up, doubled per failed probe. */
export const FILMSTRIP_CLEAN_WINDOWS_TO_PROBE = 3;
/** Most doublings of the probe wait (16 times the base). */
export const FILMSTRIP_PROBE_BACKOFF_MAX = 4;

/** A receiver-reported delay rise at or above this is congestion (D6). */
export const FILMSTRIP_DELAY_RISE_CONGESTED_MS = 400;
/** A step up needs the reported delay rise under this (D6). */
export const FILMSTRIP_DELAY_RISE_CLEAN_MS = 150;

/**
 * Windows a capacity estimate lives without a new sample. A stale low
 * estimate otherwise rules out every larger step for the session
 * (second review F3, F4).
 */
export const FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS = 30;

/** Weight of the old value in the running averages. */
const AVERAGE_KEEP = 0.7;

export type SendSample = {
  bytes: number;
  awaitMs: number;
  /**
   * Set on each part of a chunked clip: the whole clip's size and whether
   * this is its last part. Absent on a clip sent whole. Each part is one
   * send for the per-send cost and the capacity sample, and the clip is
   * one clip for the clip size, read from its last part. Until 2026-12-17
   * every part counted as a clip, the clip size came out near one part,
   * and the targets' maximum rate (`FilmstripCarrier._maxBps`) held a
   * 1280 px screen at about one frame per second.
   */
  part?: { clipBytes: number; last: boolean };
};

export type RateWindow = {
  /** Filmstrip sends that settled in the window. */
  clips: SendSample[];
  /** Voice sends that settled in the window. */
  voice: SendSample[];
  /** Clips dropped by the in-flight cap, plus abandoned stalls. */
  dropped: number;
  /** The worker's stats window length. */
  windowMs: number;
};

export type LinkEstimate = {
  recentAwaits: number[];
  perSendMs: number | null;
  capacityBytesPerSec: number | null;
  clipBytes: { side: number; bytes: number } | null;
};

export type RateState = {
  fps: number;
  side: number;
  estimate: LinkEstimate;
  /** Windows since the capacity estimate last took a sample. */
  capacityAgeWindows: number;
  /**
   * The level our own upload last forced (`congested-drops`,
   * `congested-busy`, `congested-voice`, `over-budget`). The demand
   * cannot raise the level above it. Null when the upload sets no limit.
   */
  uploadCap: { fps: number; side: number } | null;
  /** Clean windows since the cap last moved. */
  cleanWindows: number;
  /** 0..4. The cap rises after 3 x 2^uploadBackoff clean windows. */
  uploadBackoff: number;
  /** When the size last changed, for `chooseEncodeLevel`'s hold. */
  lastSizeChangeAtMs: number | null;
};

export type RateDecision = {
  action: 'down' | 'up' | 'hold';
  reason:
    | 'congested-drops'
    | 'congested-busy'
    | 'congested-voice'
    | 'max-lowered'
    | 'over-budget'
    | 'upload-release'
    | 'no-sends'
    | EncodeLevelReason;
  state: RateState;
};

function largestAtMost<T extends number>(steps: readonly T[], limit: number): T {
  let best = steps[0];
  for (const s of steps) if (s <= limit) best = s;
  return best;
}

function stepDown<T extends number>(steps: readonly T[], value: number): T {
  const i = steps.findIndex(s => s >= value);
  return steps[Math.max(0, (i < 0 ? steps.length : i) - 1)];
}

function stepUp<T extends number>(steps: readonly T[], value: number, max: number): number {
  const next = steps.find(s => s > value);
  return next !== undefined && next <= max ? next : value;
}

export function initialRateState(
  maxFps: number,
  maxSide: number,
  profile: FilmstripProfile = CAMERA_FILMSTRIP_PROFILE,
): RateState {
  return {
    fps: largestAtMost(profile.fpsSteps, Math.min(profile.start.fps, maxFps)),
    side: largestAtMost(profile.sides, Math.min(profile.start.side, maxSide)),
    estimate: { recentAwaits: [], perSendMs: null, capacityBytesPerSec: null, clipBytes: null },
    capacityAgeWindows: 0,
    uploadCap: null,
    cleanWindows: 0,
    uploadBackoff: 0,
    lastSizeChangeAtMs: null,
  };
}

/**
 * Wire bytes of one clip at `side`: from the measured `ref` when there is
 * one, else from the model's reference. The growth exponent is the
 * model's either way.
 */
export function clipBytesModel(
  side: number,
  ref: { side: number; bytes: number } | null,
  model: FilmstripBytesModel = CAMERA_FILMSTRIP_PROFILE.bytesModel,
): number {
  const base = ref ?? { side: model.side, bytes: model.bytes };
  return base.bytes * Math.pow(side / base.side, model.exponent);
}

export function chooseByEstimate(
  estimate: LinkEstimate,
  voiceSending: boolean,
  maxFps: number,
  maxSide: number,
  profile: FilmstripProfile = CAMERA_FILMSTRIP_PROFILE,
): { fps: number; side: number } | null {
  const cap = estimate.capacityBytesPerSec;
  if (cap === null) return null;
  const perSend = estimate.perSendMs ?? 0;
  const budgetMs = voiceSending
    ? FILMSTRIP_CLIP_DELAY_BUDGET_MS
    : FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS;
  const videoCap = Math.max(
    1,
    voiceSending ? cap - FILMSTRIP_VOICE_RESERVE_BPS / 8 : cap,
  );
  const bytes = (s: number) => clipBytesModel(s, estimate.clipBytes, profile.bytesModel);
  // A clip of several parts pays the per-send cost once per part.
  const partsOf = (b: number) => Math.ceil(b / budgetUnitBytes(profile, b));
  const sides = profile.sides.filter(s => s <= maxSide);
  let side: number = profile.sides[0];
  for (const s of sides) if ((budgetUnitBytes(profile, bytes(s)) / cap) * 1000 <= budgetMs) side = s;
  const fpsAt = (s: number) => {
    const awaitMs = perSend * partsOf(bytes(s)) + (bytes(s) / videoCap) * 1000;
    let f: number = profile.fpsSteps[0];
    for (const step of profile.fpsSteps) {
      if (step <= maxFps && step * awaitMs <= FILMSTRIP_BUSY_TARGET * 1000) f = step;
    }
    return f;
  };
  if (profile.prefer === 'fps') {
    while (fpsAt(side) < FILMSTRIP_PREFERRED_MIN_FPS && side > profile.sides[0]) {
      side = stepDown(profile.sides, side);
    }
  }
  return { fps: fpsAt(side), side };
}

/**
 * Folds one window's clip sends into the estimate. `decideFilmstripRate`
 * runs it in Auto mode. In Fixed mode the carrier runs it for the
 * measured clip size alone, which the link policy's highest rate reads
 * (`FilmstripCarrier._maxBps`).
 */
export function updateEstimate(est: LinkEstimate, clips: SendSample[], side: number): LinkEstimate {
  const recentAwaits = [...est.recentAwaits, ...clips.map(c => c.awaitMs)].slice(
    -FILMSTRIP_AWAIT_HISTORY,
  );
  const perSendMs =
    recentAwaits.length > 0
      ? Math.min(FILMSTRIP_PER_SEND_MAX_MS, ...recentAwaits)
      : est.perSendMs;
  let cap = est.capacityBytesPerSec;
  let clipBytes = est.clipBytes && est.clipBytes.side === side ? est.clipBytes : null;
  for (const c of clips) {
    const transmitMs = c.awaitMs - (perSendMs ?? 0);
    if (transmitMs >= FILMSTRIP_CAPACITY_SAMPLE_MIN_MS) {
      const sample = c.bytes / (transmitMs / 1000);
      cap = cap === null ? sample : AVERAGE_KEEP * cap + (1 - AVERAGE_KEEP) * sample;
    }
    if (c.part && !c.part.last) continue;
    const bytes = c.part ? c.part.clipBytes : c.bytes;
    clipBytes = {
      side,
      bytes:
        clipBytes === null
          ? bytes
          : AVERAGE_KEEP * clipBytes.bytes + (1 - AVERAGE_KEEP) * bytes,
    };
  }
  return { recentAwaits, perSendMs, capacityBytesPerSec: cap, clipBytes };
}

/** Summed clip await time over the window length. */
export function windowBusyFraction(w: RateWindow): number {
  return w.clips.reduce((sum, c) => sum + c.awaitMs, 0) / w.windowMs;
}

/**
 * The level for the demand: `chooseEncodeLevel`, under the upload cap
 * and the user's maximums. A null demand (no targets) keeps the level.
 */
function levelForDemand(
  state: RateState,
  demand: TargetDemand | null,
  nowMs: number,
  maxFps: number,
  maxSide: number,
  profile: FilmstripProfile,
): { state: RateState; reason: EncodeLevelReason } {
  const capFps = Math.min(maxFps, state.uploadCap?.fps ?? maxFps);
  const capSide = Math.min(maxSide, state.uploadCap?.side ?? maxSide);
  if (demand === null) {
    const fps = largestAtMost(profile.fpsSteps, Math.min(state.fps, capFps));
    const side = largestAtMost(profile.sides, Math.min(state.side, capSide));
    return {
      reason: 'steady',
      state: {
        ...state,
        fps,
        side,
        lastSizeChangeAtMs: side !== state.side ? nowMs : state.lastSizeChangeAtMs,
      },
    };
  }
  const next = chooseEncodeLevel({
    demand,
    current: { fps: state.fps, side: state.side },
    lastSizeChangeAtMs: state.lastSizeChangeAtMs,
    nowMs,
    maxFps: capFps,
    maxSide: capSide,
    clipBytes: state.estimate.clipBytes,
    profile,
  });
  return {
    reason: next.reason,
    state: {
      ...state,
      fps: next.fps,
      side: next.side,
      lastSizeChangeAtMs: next.side !== state.side ? nowMs : state.lastSizeChangeAtMs,
    },
  };
}

function actionOf(prev: RateState, next: RateState, profile: FilmstripProfile): RateDecision['action'] {
  const rate = (s: RateState) => s.fps * clipBytesModel(s.side, null, profile.bytesModel);
  return rate(next) > rate(prev) ? 'up' : rate(next) < rate(prev) ? 'down' : 'hold';
}

/** The level for a new demand between two stats windows. Same clamps, no window. */
export function followDemand(input: {
  state: RateState;
  demand: TargetDemand | null;
  nowMs: number;
  maxFps: number;
  maxSide: number;
  profile?: FilmstripProfile;
}): RateDecision {
  const profile = input.profile ?? CAMERA_FILMSTRIP_PROFILE;
  const d = levelForDemand(input.state, input.demand, input.nowMs, input.maxFps, input.maxSide, profile);
  return { action: actionOf(input.state, d.state, profile), reason: d.reason, state: d.state };
}

/**
 * One stats window. Two halves:
 *
 * - The sender's own upload (send awaits, the in-flight cap, voice
 *   sends) can force the level down and holds it there with `uploadCap`.
 *   The cap rises one step after a run of clean windows.
 * - Under that cap, the level follows the demand of the targets
 *   (`chooseEncodeLevel`). What each receiver reports is the business of
 *   `filmstrip-target-link.ts`, not of this function.
 */
export function decideFilmstripRate(input: {
  window: RateWindow;
  state: RateState;
  demand: TargetDemand | null;
  nowMs: number;
  maxFps: number;
  maxSide: number;
  profile?: FilmstripProfile;
}): RateDecision {
  const { window: w, demand, nowMs, maxFps, maxSide } = input;
  const profile = input.profile ?? CAMERA_FILMSTRIP_PROFILE;
  const prev = input.state;

  if (prev.fps > maxFps || prev.side > maxSide) {
    return {
      action: 'down',
      reason: 'max-lowered',
      state: {
        ...prev,
        fps: largestAtMost(profile.fpsSteps, Math.min(prev.fps, maxFps)),
        side: largestAtMost(profile.sides, Math.min(prev.side, maxSide)),
        cleanWindows: 0,
      },
    };
  }

  if (w.clips.length === 0 && w.dropped === 0) {
    return { action: 'hold', reason: 'no-sends', state: prev };
  }

  const measured = updateEstimate(prev.estimate, w.clips, prev.side);
  let capacity = measured.capacityBytesPerSec;
  let capacityAgeWindows =
    capacity !== prev.estimate.capacityBytesPerSec ? 0 : prev.capacityAgeWindows + 1;
  if (capacityAgeWindows >= FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS) {
    capacity = null;
    capacityAgeWindows = 0;
  }
  const estimate = { ...measured, capacityBytesPerSec: capacity };
  const voiceSending = w.voice.length > 0;
  const busy = windowBusyFraction(w);
  const slowVoice = w.voice.some(v => v.awaitMs > FILMSTRIP_VOICE_SLOW_MS);
  const rate = (fps: number, side: number) =>
    fps * clipBytesModel(side, estimate.clipBytes, profile.bytesModel);
  const budgetTarget = chooseByEstimate(estimate, voiceSending, maxFps, maxSide, profile);

  const congestedReason: RateDecision['reason'] | null =
    w.dropped > 0
      ? 'congested-drops'
      : slowVoice
        ? 'congested-voice'
        : busy >= FILMSTRIP_BUSY_CONGESTED
          ? 'congested-busy'
          : null;

  if (congestedReason !== null) {
    const cap =
      budgetTarget !== null && rate(budgetTarget.fps, budgetTarget.side) < rate(prev.fps, prev.side)
        ? budgetTarget
        : {
            fps: stepDown(profile.fpsSteps, prev.fps),
            side: stepDown(profile.sides, prev.side),
          };
    const capped: RateState = {
      ...prev,
      estimate,
      capacityAgeWindows,
      uploadCap: { fps: cap.fps, side: cap.side },
      cleanWindows: 0,
      uploadBackoff: Math.min(FILMSTRIP_PROBE_BACKOFF_MAX, prev.uploadBackoff + 1),
    };
    return {
      action: 'down',
      reason: congestedReason,
      state: levelForDemand(capped, demand, nowMs, maxFps, maxSide, profile).state,
    };
  }

  // Voice first: a clip larger than the size budget allows is cut at
  // once, not only when the window congests.
  if (budgetTarget !== null && budgetTarget.side < prev.side) {
    const capped: RateState = {
      ...prev,
      estimate,
      capacityAgeWindows,
      uploadCap: {
        fps: Math.min(budgetTarget.fps, prev.uploadCap?.fps ?? budgetTarget.fps),
        side: Math.min(budgetTarget.side, prev.uploadCap?.side ?? budgetTarget.side),
      },
      cleanWindows: 0,
    };
    return {
      action: 'down',
      reason: 'over-budget',
      state: levelForDemand(capped, demand, nowMs, maxFps, maxSide, profile).state,
    };
  }

  let next: RateState = {
    ...prev,
    estimate,
    capacityAgeWindows,
    cleanWindows: busy < FILMSTRIP_BUSY_CLEAN ? prev.cleanWindows + 1 : 0,
  };
  let released = false;
  if (
    next.uploadCap !== null &&
    next.cleanWindows >= FILMSTRIP_CLEAN_WINDOWS_TO_PROBE * 2 ** next.uploadBackoff
  ) {
    const cap = next.uploadCap;
    // A step the estimate already rules out is not made: it would come
    // straight back as `over-budget`.
    const sideLimit = Math.min(maxSide, budgetTarget?.side ?? maxSide);
    const side = stepUp(profile.sides, cap.side, sideLimit);
    const fpsLimit = budgetTarget !== null && side >= budgetTarget.side ? Math.min(maxFps, budgetTarget.fps) : maxFps;
    const fps = side > cap.side ? cap.fps : stepUp(profile.fpsSteps, cap.fps, fpsLimit);
    if (side > cap.side || fps > cap.fps) {
      released = true;
      const atMax =
        fps >= largestAtMost(profile.fpsSteps, maxFps) &&
        side >= largestAtMost(profile.sides, maxSide);
      next = {
        ...next,
        cleanWindows: 0,
        uploadCap: atMax ? null : { fps, side },
        uploadBackoff: atMax ? 0 : next.uploadBackoff,
      };
    }
  }

  const leveled = levelForDemand(next, demand, nowMs, maxFps, maxSide, profile);
  return {
    action: actionOf(prev, leveled.state, profile),
    reason: released ? 'upload-release' : leveled.reason,
    state: leveled.state,
  };
}

// ---------------------------------------------------------------------
// The encode level from the demand (spec
// `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`, D6).
// One encode feeds every target, so the level follows the strongest
// target's allowed rate (`filmstrip-target-link.ts`), and the per-target
// pacer (`filmstrip-ack-window.ts`) trims every other target.
// ---------------------------------------------------------------------

/** Under this frame rate at the current size, the size steps down. Serves the encode level choice; NOT liveness. */
export const FILMSTRIP_SIZE_DOWN_FPS = 4;
/** At or over this frame rate at the next size, the size steps up. Serves the encode level choice; NOT liveness. */
export const FILMSTRIP_SIZE_UP_FPS = 8;
/** The least time between a size change and a size step up, so that the frame rate absorbs rate changes. Serves the encode level choice; NOT liveness. */
export const FILMSTRIP_SIZE_CHANGE_MIN_MS = 10_000;
/**
 * The most time one clip may take to transmit at a target's ceiling. A
 * clip blocks that target's voice on the shared ordered stream for that
 * long. Serves filmstrip send pacing (the voice delay budget); NOT liveness.
 */
export const FILMSTRIP_CLIP_BLOCK_MAX_MS = 250;

/** What the targets ask of the one encode. */
export type TargetDemand = {
  /** The highest allowed rate over the targets. */
  bps: number;
  /** The target with that rate is in `search`: the level follows at once. */
  searching: boolean;
  /** For the clip-block rule: the rate each target is known to take
   *  (`targetDemand`). A target in `search` at or above the start rate
   *  has none. */
  ceilingsBps: number[];
};

export type EncodeLevelReason =
  | 'demand-fps'
  | 'demand-size-down'
  | 'demand-size-up'
  | 'clip-block'
  | 'size-hold'
  | 'at-max'
  | 'steady';

/** Bits per second of a level, from the clip model or a measured clip size. */
export function levelBps(
  fps: number,
  side: number,
  ref: { side: number; bytes: number } | null,
  profile: FilmstripProfile = CAMERA_FILMSTRIP_PROFILE,
): number {
  return fps * clipBytesModel(side, ref, profile.bytesModel) * 8;
}

/** The rate of the highest level under the maximums. */
export function maxLevelBps(
  maxFps: number,
  maxSide: number,
  ref: { side: number; bytes: number } | null,
  profile: FilmstripProfile = CAMERA_FILMSTRIP_PROFILE,
): number {
  return levelBps(
    largestAtMost(profile.fpsSteps, maxFps),
    largestAtMost(profile.sides, maxSide),
    ref,
    profile,
  );
}

/**
 * The share of `FILMSTRIP_CLIP_BLOCK_MAX_MS` a clip of a LARGER size may
 * take at each known rate before the size steps up to it: a known rate
 * must be 25% over a size's limit to gain the size, and falls under the
 * limit itself to lose it. Serves the encode level choice; NOT liveness.
 */
export const FILMSTRIP_CLIP_BLOCK_UP_FRACTION = 0.8;

/**
 * The (fps, side) for a demand. Frame rate absorbs rate changes and
 * rounds UP to the next step: the pacer trims each target to its
 * allowance, and with a round down the strongest target would send
 * under its allowance and never see a clean report. Size changes are
 * rare, except in `search` and under the clip-block rule.
 */
export function chooseEncodeLevel(input: {
  demand: TargetDemand;
  current: { fps: number; side: number };
  lastSizeChangeAtMs: number | null;
  nowMs: number;
  maxFps: number;
  maxSide: number;
  /** Measured reference for `clipBytesModel`. */
  clipBytes: { side: number; bytes: number } | null;
  /** The ladders, the bytes model and the preference. Defaults to the camera. */
  profile?: FilmstripProfile;
}): { fps: number; side: number; reason: EncodeLevelReason } {
  const { demand, current, maxFps, maxSide } = input;
  const profile = input.profile ?? CAMERA_FILMSTRIP_PROFILE;
  const sides = profile.sides;
  const fpsSteps = profile.fpsSteps;
  const bytes = (side: number) => clipBytesModel(side, input.clipBytes, profile.bytesModel);
  const need = (side: number) => demand.bps / (bytes(side) * 8);
  const topFps = largestAtMost(fpsSteps, maxFps);
  const topSide = largestAtMost(sides, maxSide);

  // Rule 1, clip block: no clip may take FILMSTRIP_CLIP_BLOCK_MAX_MS or
  // more at any target's ceiling. For a clip sent in parts, what blocks
  // voice is one part (`budgetUnitBytes`).
  // A size above the current one must fit with a margin
  // (`FILMSTRIP_CLIP_BLOCK_UP_FRACTION`): a slow target's known rate
  // moves by a few percent from report to report, and without the
  // margin a rate near a size's limit moved the size for the whole room
  // every 10 to 20 s (review of 2026-12-07).
  let blockSide: number = sides[0];
  for (const s of sides) {
    const limitMs =
      s > current.side ? FILMSTRIP_CLIP_BLOCK_MAX_MS * FILMSTRIP_CLIP_BLOCK_UP_FRACTION : FILMSTRIP_CLIP_BLOCK_MAX_MS;
    const unitBits = budgetUnitBytes(profile, bytes(s)) * 8;
    const fits = demand.ceilingsBps.every(c => (unitBits / c) * 1000 < limitMs);
    if (s <= topSide && fits) blockSide = s;
    else if (!fits) break;
  }

  let side: number = largestAtMost(sides, Math.min(current.side, topSide));
  let reason: EncodeLevelReason | null = null;
  if (side > blockSide) {
    side = blockSide;
    reason = 'clip-block';
  }

  // A top target at the maximum is not searching for a rate any more
  // (a target faster than the maximum never leaves `search`).
  // Nor is the size free to follow it while the clip-block rule holds
  // the size under the maximum: the top target then cannot reach the
  // maximum rate and never leaves `search`, and the size would step up
  // with no hold each time the rule relaxed.
  const searching =
    demand.searching && blockSide >= topSide && demand.bps < levelBps(topFps, topSide, input.clipBytes, profile);
  const holdOver =
    input.lastSizeChangeAtMs === null ||
    input.nowMs - input.lastSizeChangeAtMs >= FILMSTRIP_SIZE_CHANGE_MIN_MS;

  let fps: number;
  if (profile.prefer === 'size') {
    // Size first (spec D1): the largest side whose lowest frame-rate step
    // the demand covers, then the highest step at that side. A step up in
    // side waits for the size hold unless a target searches.
    let wantedSide: number = sides[0];
    for (const s of sides) {
      if (s <= blockSide && s <= topSide && fpsSteps[0] * bytes(s) * 8 <= demand.bps) wantedSide = s;
    }
    if (wantedSide > side && !searching && !holdOver) {
      reason = reason ?? 'size-hold';
    } else if (wantedSide !== side) {
      reason = reason ?? (wantedSide > side ? 'demand-size-up' : 'demand-size-down');
      side = wantedSide;
    }
    fps = fpsSteps[0];
    for (const step of fpsSteps) {
      if (step <= topFps && step * bytes(side) * 8 <= demand.bps) fps = step;
    }
  } else {
    // Rules 2 and 3: one size step per decision, or as many as apply in search.
    for (let i = 0; i < sides.length; i++) {
      const down = stepDown(sides, side);
      const up = stepUp(sides, side, blockSide);
      if (need(side) < FILMSTRIP_SIZE_DOWN_FPS && down < side) {
        side = down;
        reason = reason ?? 'demand-size-down';
      } else if (up > side && need(up) >= FILMSTRIP_SIZE_UP_FPS) {
        if (!searching && !holdOver) {
          reason = reason ?? 'size-hold';
          break;
        }
        side = up;
        reason = reason ?? 'demand-size-up';
      } else {
        break;
      }
      if (!searching) break;
    }

    // Rule 4: the lowest frame-rate step that covers the demand.
    const wanted = need(side);
    fps = topFps;
    for (const step of fpsSteps) {
      if (step <= topFps && step >= wanted) {
        fps = step;
        break;
      }
    }
  }

  if (reason === null) {
    if (fps !== current.fps) reason = 'demand-fps';
    else if (fps >= topFps && side >= topSide) reason = 'at-max';
    else reason = 'steady';
  }
  return { fps, side, reason };
}
