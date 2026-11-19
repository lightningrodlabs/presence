/**
 * Which fps and capture size the filmstrip sender uses in Auto mode.
 *
 * Design: `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`
 * (D2, D3). Replaces nothing: before this policy the sender used the
 * user's fps and size as a fixed rate. The signals cadence gate
 * (`ui/src/transport/signals-cadence-policy.ts`) stays in front of it as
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
 */

export const FILMSTRIP_FPS_STEPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15] as const;
export const FILMSTRIP_AUTO_SIDES = [128, 160, 192, 256, 320, 384] as const;
export const FILMSTRIP_START = { fps: 6, side: 192 } as const;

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

/** Wire bytes of one clip at 192 px, measured 2026-11-19. */
const MODEL_BYTES_AT_192 = 6400;
/** Bytes grow as side^1.32 (192 → 384 px gave 2.5 times the bytes). */
const MODEL_EXPONENT = 1.32;
/** A receiver-reported delay rise at or above this is congestion (D6). */
export const FILMSTRIP_DELAY_RISE_CONGESTED_MS = 400;
/** A step up needs the reported delay rise under this (D6). */
export const FILMSTRIP_DELAY_RISE_CLEAN_MS = 150;
/** A step up needs the received rate at least this share of the sent rate (D6). */
export const FILMSTRIP_FEEDBACK_RX_RATIO_MIN = 0.85;

/** Weight of the old value in the running averages. */
const AVERAGE_KEEP = 0.7;

export type SendSample = { bytes: number; awaitMs: number };

export type RateWindow = {
  /** Filmstrip sends that settled in the window. */
  clips: SendSample[];
  /** Voice sends that settled in the window. */
  voice: SendSample[];
  /** Clips dropped by the in-flight cap, plus abandoned stalls. */
  dropped: number;
  /** The worker's stats window length. */
  windowMs: number;
  /** What the receivers reported (spec D6), combined over the targets. */
  feedback: Feedback;
};

/**
 * Receiver feedback over the current signals targets. `fresh`: every
 * target reported recently, worst values kept. `stale`: a target that
 * reported before went silent. `none`: some target never reported.
 */
export type Feedback =
  | { status: 'fresh'; rxBps: number; delayRiseMs: number }
  | { status: 'stale' }
  | { status: 'none' };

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
  cleanWindows: number;
  /** 0..4; the probe wait is 3 × 2^probeBackoff clean windows. */
  probeBackoff: number;
  /** Windows since the last probe; null when the last move was not a probe. */
  windowsSinceProbe: number | null;
};

export type RateDecision = {
  action: 'down' | 'up' | 'hold';
  reason:
    | 'congested-drops'
    | 'congested-busy'
    | 'congested-voice'
    | 'congested-delay'
    | 'congested-silence'
    | 'unconfirmed'
    | 'estimate-limit'
    | 'max-lowered'
    | 'over-budget'
    | 'estimate-allows'
    | 'probe-size'
    | 'probe-fps'
    | 'no-sends'
    | 'clean-wait'
    | 'steady'
    | 'at-max';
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

export function initialRateState(maxFps: number, maxSide: number): RateState {
  return {
    fps: largestAtMost(FILMSTRIP_FPS_STEPS, Math.min(FILMSTRIP_START.fps, maxFps)),
    side: largestAtMost(FILMSTRIP_AUTO_SIDES, Math.min(FILMSTRIP_START.side, maxSide)),
    estimate: { recentAwaits: [], perSendMs: null, capacityBytesPerSec: null, clipBytes: null },
    cleanWindows: 0,
    probeBackoff: 0,
    windowsSinceProbe: null,
  };
}

export function clipBytesModel(
  side: number,
  ref: { side: number; bytes: number } | null,
): number {
  const base = ref ?? { side: 192, bytes: MODEL_BYTES_AT_192 };
  return base.bytes * Math.pow(side / base.side, MODEL_EXPONENT);
}

export function chooseByEstimate(
  estimate: LinkEstimate,
  voiceSending: boolean,
  maxFps: number,
  maxSide: number,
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
  const bytes = (s: number) => clipBytesModel(s, estimate.clipBytes);
  const sides = FILMSTRIP_AUTO_SIDES.filter(s => s <= maxSide);
  let side: number = FILMSTRIP_AUTO_SIDES[0];
  for (const s of sides) if ((bytes(s) / cap) * 1000 <= budgetMs) side = s;
  const fpsAt = (s: number) => {
    const awaitMs = perSend + (bytes(s) / videoCap) * 1000;
    let f: number = FILMSTRIP_FPS_STEPS[0];
    for (const step of FILMSTRIP_FPS_STEPS) {
      if (step <= maxFps && step * awaitMs <= FILMSTRIP_BUSY_TARGET * 1000) f = step;
    }
    return f;
  };
  while (fpsAt(side) < FILMSTRIP_PREFERRED_MIN_FPS && side > FILMSTRIP_AUTO_SIDES[0]) {
    side = stepDown(FILMSTRIP_AUTO_SIDES, side);
  }
  return { fps: fpsAt(side), side };
}

function updateEstimate(est: LinkEstimate, clips: SendSample[], side: number): LinkEstimate {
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
    clipBytes = {
      side,
      bytes:
        clipBytes === null
          ? c.bytes
          : AVERAGE_KEEP * clipBytes.bytes + (1 - AVERAGE_KEEP) * c.bytes,
    };
  }
  return { recentAwaits, perSendMs, capacityBytesPerSec: cap, clipBytes };
}

/** Summed clip await time over the window length. */
export function windowBusyFraction(w: RateWindow): number {
  return w.clips.reduce((sum, c) => sum + c.awaitMs, 0) / w.windowMs;
}

export function decideFilmstripRate(input: {
  window: RateWindow;
  state: RateState;
  maxFps: number;
  maxSide: number;
}): RateDecision {
  const { window: w, maxFps, maxSide } = input;
  const prev = input.state;

  if (prev.fps > maxFps || prev.side > maxSide) {
    return {
      action: 'down',
      reason: 'max-lowered',
      state: {
        ...prev,
        fps: largestAtMost(FILMSTRIP_FPS_STEPS, Math.min(prev.fps, maxFps)),
        side: largestAtMost(FILMSTRIP_AUTO_SIDES, Math.min(prev.side, maxSide)),
        cleanWindows: 0,
        windowsSinceProbe: null,
      },
    };
  }

  if (w.clips.length === 0 && w.dropped === 0) {
    return { action: 'hold', reason: 'no-sends', state: prev };
  }

  const fb = w.feedback;
  const delayCongested =
    fb.status === 'fresh' && fb.delayRiseMs >= FILMSTRIP_DELAY_RISE_CONGESTED_MS;
  const measured = updateEstimate(prev.estimate, w.clips, prev.side);
  // When the receiver's delay rises, the link is saturated, so what
  // arrived is the link's capacity (D6).
  const estimate =
    delayCongested && fb.status === 'fresh'
      ? { ...measured, capacityBytesPerSec: fb.rxBps / 8 }
      : measured;
  const voiceSending = w.voice.length > 0;
  const busy = windowBusyFraction(w);
  const slowVoice = w.voice.some(v => v.awaitMs > FILMSTRIP_VOICE_SLOW_MS);
  const sinceProbe = prev.windowsSinceProbe === null ? null : prev.windowsSinceProbe + 1;

  const congestedReason: RateDecision['reason'] | null =
    w.dropped > 0
      ? 'congested-drops'
      : slowVoice
        ? 'congested-voice'
        : delayCongested
          ? 'congested-delay'
          : fb.status === 'stale'
            ? 'congested-silence'
            : busy >= FILMSTRIP_BUSY_CONGESTED
              ? 'congested-busy'
              : null;

  if (congestedReason !== null) {
    const rate = (fps: number, side: number) => fps * clipBytesModel(side, estimate.clipBytes);
    const target =
      congestedReason === 'congested-silence'
        ? null
        : chooseByEstimate(estimate, voiceSending, maxFps, maxSide);
    const next =
      target !== null && rate(target.fps, target.side) < rate(prev.fps, prev.side)
        ? target
        : {
            fps: stepDown(FILMSTRIP_FPS_STEPS, prev.fps),
            side: stepDown(FILMSTRIP_AUTO_SIDES, prev.side),
          };
    const failedProbe =
      prev.windowsSinceProbe !== null &&
      prev.windowsSinceProbe < FILMSTRIP_CLEAN_WINDOWS_TO_PROBE;
    return {
      action: 'down',
      reason: congestedReason,
      state: {
        fps: next.fps,
        side: next.side,
        estimate,
        cleanWindows: 0,
        probeBackoff: failedProbe
          ? Math.min(FILMSTRIP_PROBE_BACKOFF_MAX, prev.probeBackoff + 1)
          : prev.probeBackoff,
        windowsSinceProbe: null,
      },
    };
  }

  // Voice first: a clip larger than the size budget allows is cut at
  // once, not only when the window congests (final review F1).
  const budgetTarget = chooseByEstimate(estimate, voiceSending, maxFps, maxSide);
  if (budgetTarget !== null && budgetTarget.side < prev.side) {
    const failedProbe =
      prev.windowsSinceProbe !== null &&
      prev.windowsSinceProbe < FILMSTRIP_CLEAN_WINDOWS_TO_PROBE;
    return {
      action: 'down',
      reason: 'over-budget',
      state: {
        fps: budgetTarget.fps,
        side: budgetTarget.side,
        estimate,
        cleanWindows: 0,
        probeBackoff: failedProbe
          ? Math.min(FILMSTRIP_PROBE_BACKOFF_MAX, prev.probeBackoff + 1)
          : prev.probeBackoff,
        windowsSinceProbe: null,
      },
    };
  }

  // A probe that survived its watch windows succeeded: clear the backoff
  // (final review F2), so one bad stretch does not slow every later ramp.
  const probeSucceeded =
    sinceProbe !== null && sinceProbe >= FILMSTRIP_CLEAN_WINDOWS_TO_PROBE;
  const probeBackoff = probeSucceeded ? 0 : prev.probeBackoff;
  const windowsSinceProbe = probeSucceeded ? null : sinceProbe;

  if (busy >= FILMSTRIP_BUSY_CLEAN) {
    return {
      action: 'hold',
      reason: 'steady',
      state: { ...prev, estimate, cleanWindows: 0, probeBackoff, windowsSinceProbe },
    };
  }

  const cleanWindows = prev.cleanWindows + 1;
  const held = { ...prev, estimate, cleanWindows, probeBackoff, windowsSinceProbe };
  if (prev.fps >= maxFps && prev.side >= maxSide) {
    return { action: 'hold', reason: 'at-max', state: held };
  }
  const wait = FILMSTRIP_CLEAN_WINDOWS_TO_PROBE * 2 ** probeBackoff;
  if (cleanWindows < wait) {
    return { action: 'hold', reason: 'clean-wait', state: held };
  }

  const rate = (fps: number, side: number) => fps * clipBytesModel(side, estimate.clipBytes);
  // A step up needs the receivers to show headroom (D6). With no
  // feedback at all, steps stop at the start level.
  const sentBps = (w.clips.reduce((sum, c) => sum + c.bytes, 0) * 8 * 1000) / w.windowMs;
  const confirmed =
    fb.status === 'fresh' &&
    fb.delayRiseMs < FILMSTRIP_DELAY_RISE_CLEAN_MS &&
    fb.rxBps >= FILMSTRIP_FEEDBACK_RX_RATIO_MIN * sentBps;
  const upTo = (fps: number, side: number, reason: RateDecision['reason']): RateDecision => {
    const withinStart = fps <= FILMSTRIP_START.fps && side <= FILMSTRIP_START.side;
    if (!confirmed && !(fb.status === 'none' && withinStart)) {
      return { action: 'hold', reason: 'unconfirmed', state: held };
    }
    return {
      action: 'up',
      reason,
      state: { ...held, fps, side, cleanWindows: 0, windowsSinceProbe: 0 },
    };
  };

  const target = budgetTarget;
  if (target !== null && rate(target.fps, target.side) > rate(prev.fps, prev.side)) {
    return upTo(target.fps, target.side, 'estimate-allows');
  }
  const nextSide = stepUp(FILMSTRIP_AUTO_SIDES, prev.side, maxSide);
  // A size the estimate already rules out is not probed: the hotspot run
  // showed probe-size then over-budget every 8 to 13 s at 128 px (D6).
  const sideRuledOut = target !== null && nextSide > target.side;
  if (nextSide > prev.side && !sideRuledOut) {
    return upTo(prev.fps, nextSide, 'probe-size');
  }
  const nextFps = stepUp(FILMSTRIP_FPS_STEPS, prev.fps, maxFps);
  if (nextFps > prev.fps) {
    return upTo(nextFps, prev.side, 'probe-fps');
  }
  return { action: 'hold', reason: 'estimate-limit', state: held };
}
