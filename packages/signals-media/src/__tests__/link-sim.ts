/**
 * A simulated link model for the filmstrip rate control (spec
 * `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`,
 * section 9). It runs the functions that ship: the target set
 * composition (`filmstrip-targets.ts`), the encode level choice
 * (`chooseEncodeLevel`) and the receiver's report window
 * (`filmstrip-feedback-policy.ts`).
 *
 * Model, after `filmstrip-feedback-link-sim.test.ts` (deleted with the
 * policy it tested): one FIFO link per target. A clip of
 * `clipBytesModel(side)` wire bytes takes `bytes / capacity` to cross
 * and is delivered in order. A cross load takes its share of the
 * capacity first. Sends finish at once (the transport's own window hides
 * the queue, as in the field), so only the receiver's reports show a
 * queue. A report reaches the sender `reverseDelayMs` after the receiver
 * sends it. The receiver closes a window no arrival closed 1050 ms after
 * it opened, as `FilmstripCarrier._armRxIdleTimer` does.
 *
 * Optional noise, per target (`SimTarget.noise`), from a seeded
 * generator so that a run repeats: each clip and each report is late by
 * an exponentially distributed time (which also reorders them, as
 * Holochain direct signals are reordered in the field), and a report is
 * lost with a given probability. A mean of 115 ms gives a median of
 * 80 ms, the field figure of 2026-11-24. `clumpGapMeanMs` models
 * delivery in clumps instead: what is ready waits for the next release
 * instant and arrives together.
 *
 * A profile (`filmstrip-profile.ts`) sets the start level, the bytes
 * model, the ladders, the maximums and the target link parameters
 * (`targetLinkParamsFor`); with none the run is the camera's. A profile
 * with `chunkBytes` sends each clip as parts of at most `budgetUnitBytes`
 * characters (`filmstrip-chunking.ts`): each part arrives when its own
 * bytes have crossed the link, carries those bytes into the receiver's
 * window, and the clip's `seq` is reported only by the part that
 * completes it, as the carrier's receiver does.
 *
 * Not modelled: the sender's own upload limit (`decideFilmstripRate`'s
 * send-await half), voice.
 */
import { feedbackStaleMs, closeIdleWindow, initialRxWindow, recordClipArrival, type RxReport, type RxWindowState } from '../filmstrip-feedback-policy.js';
import { budgetUnitBytes, CAMERA_FILMSTRIP_PROFILE, type FilmstripProfile } from '../filmstrip-profile.js';
import { chooseEncodeLevel, clipBytesModel, maxLevelBps } from '../filmstrip-rate-policy.js';
import { targetLinkParamsFor, type TargetLinkParams, type TargetLinkPhase } from '../filmstrip-target-link.js';
import {
  admitClip,
  applyReport,
  emptyTargets,
  recordClipSent,
  syncTargets,
  targetDemand,
  tickTargets,
  type TargetChange,
  type TargetsState,
} from '../filmstrip-targets.js';

export type SimTarget = {
  /** The receiver's downlink. */
  capacityBps: (tMs: number) => number;
  /** Another sender into the same downlink. */
  crossLoadBps?: (tMs: number) => number;
  /** The receiver processes nothing while true, then catches up. */
  stalled?: (tMs: number) => boolean;
  /** Default 100. */
  reverseDelayMs?: number;
  noise?: SimNoise;
};

export type SimNoise = {
  /** Mean of the exponential extra delay of each clip, after the link. */
  clipJitterMeanMs?: number;
  /** Mean of the exponential extra delay of each report. */
  reportJitterMeanMs?: number;
  /** Probability that a report never arrives. */
  reportLossRate?: number;
  /**
   * Clumped delivery: a clip or a report that is ready waits for the next
   * release instant, and everything that waits is delivered together.
   * The gaps between release instants are exponential with this mean.
   */
  clumpGapMeanMs?: number;
};

/** mulberry32: a small seeded generator, so that a noisy run repeats. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type SimSample = {
  tMs: number;
  fps: number;
  side: number;
  perTarget: Record<
    string,
    {
      allowedBps: number;
      phase: TargetLinkPhase;
      ceilingBps: number | null;
      /** The longest delivery delay of a clip sent in this second: its wait plus its own transmit time. */
      queueMs: number;
      /** The longest wait of a clip sent in this second before the link was free for it. */
      waitMs: number;
      sentBps: number;
    }
  >;
};

type Event =
  | { atMs: number; n: number; type: 'encode' }
  | { atMs: number; n: number; type: 'arrive'; peer: string; seq: number; bytes: number; sentAtMs: number; parts: number }
  | { atMs: number; n: number; type: 'idle'; peer: string; windowStartMs: number }
  | { atMs: number; n: number; type: 'report'; peer: string; report: RxReport }
  | { atMs: number; n: number; type: 'second' };

/** A small binary heap ordered by time, then by insertion. */
class Queue {
  private items: Event[] = [];
  private n = 0;
  push(e: Event extends infer E ? (E extends Event ? Omit<E, 'n'> : never) : never): void {
    const item = { ...e, n: this.n++ } as Event;
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(a[i], a[parent])) break;
      [a[i], a[parent]] = [a[parent], a[i]];
      i = parent;
    }
  }
  pop(): Event | undefined {
    const a = this.items;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.before(a[l], a[m])) m = l;
        if (r < a.length && this.before(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
  private before(x: Event, y: Event): boolean {
    return x.atMs < y.atMs || (x.atMs === y.atMs && x.n < y.n);
  }
}

const IDLE_CLOSE_MS = 1050;

export function simulateFilmstrip(input: {
  targets: Record<string, SimTarget>;
  durationMs: number;
  params?: TargetLinkParams;
  maxFps?: number;
  maxSide?: number;
  /** The carrier's profile. Default the camera. */
  profile?: FilmstripProfile;
  /** Seed of the noise generator. Default 1. */
  seed?: number;
  /** Called for each change of a target's rate or phase, for reading a run. */
  onChange?: (change: TargetChange, nowMs: number) => void;
}): SimSample[] {
  const random = seededRandom(input.seed ?? 1);
  const late = (meanMs: number | undefined): number => (meanMs ? -Math.log(1 - random()) * meanMs : 0);
  const releases = new Map<string, number>();
  /** The next release instant of one direction of one target at or after `tMs`. */
  const released = (key: string, tMs: number, gapMeanMs: number | undefined): number => {
    if (!gapMeanMs) return tMs;
    let r = releases.get(key) ?? 0;
    while (r < tMs) r += late(gapMeanMs);
    releases.set(key, r);
    return r;
  };
  const profile = input.profile ?? CAMERA_FILMSTRIP_PROFILE;
  const params = input.params ?? targetLinkParamsFor(profile);
  const maxFps = input.maxFps ?? profile.maxFps;
  const maxSide = input.maxSide ?? profile.maxSide;
  const maxBps = maxLevelBps(maxFps, maxSide, null, profile);
  const peers = Object.keys(input.targets);

  let targets: TargetsState = syncTargets(emptyTargets(), peers, params);
  let level: { fps: number; side: number } = { fps: profile.start.fps, side: profile.start.side };
  let lastSizeChangeAtMs: number | null = null;
  let seq = 0;

  /** Parts of a clip still to arrive, by `${peer}:${seq}`. */
  const partsLeft = new Map<string, number>();
  const link = new Map<string, { freeAtMs: number; rx: RxWindowState; sentBytes: number; queueMs: number; waitMs: number }>();
  for (const p of peers) link.set(p, { freeAtMs: 0, rx: initialRxWindow(), sentBytes: 0, queueMs: 0, waitMs: 0 });

  const queue = new Queue();
  queue.push({ atMs: 0, type: 'encode' });
  queue.push({ atMs: 1000, type: 'second' });
  const out: SimSample[] = [];

  const stalledUntil = (peer: string, tMs: number): number => {
    const stalled = input.targets[peer].stalled;
    let t = tMs;
    while (stalled?.(t)) t += 10;
    return t;
  };

  const follow = (nowMs: number): void => {
    const demand = targetDemand(targets);
    if (!demand) return;
    const next = chooseEncodeLevel({
      demand,
      current: level,
      lastSizeChangeAtMs,
      nowMs,
      maxFps,
      maxSide,
      clipBytes: null,
      profile,
    });
    if (next.side !== level.side) lastSizeChangeAtMs = nowMs;
    level = { fps: next.fps, side: next.side };
  };

  const sendReport = (peer: string, report: RxReport, atMs: number): void => {
    const noise = input.targets[peer].noise;
    if (noise?.reportLossRate && random() < noise.reportLossRate) return;
    const delay = (input.targets[peer].reverseDelayMs ?? 100) + late(noise?.reportJitterMeanMs);
    queue.push({
      atMs: released(`report:${peer}`, atMs + delay, noise?.clumpGapMeanMs),
      type: 'report',
      peer,
      report,
    });
  };

  for (;;) {
    const e = queue.pop();
    if (!e || e.atMs > input.durationMs) break;
    const now = e.atMs;
    switch (e.type) {
      case 'encode': {
        const bytes = clipBytesModel(level.side, null, profile.bytesModel);
        const unit = budgetUnitBytes(profile, bytes);
        const parts = Math.ceil(bytes / unit);
        const admission = admitClip(targets, bytes, now);
        targets = admission.state;
        if (admission.admitted.length > 0) {
          targets = recordClipSent(targets, admission.admitted, seq, bytes, now);
          for (const peer of admission.admitted) {
            const model = input.targets[peer];
            const l = link.get(peer)!;
            const start = Math.max(now, l.freeAtMs);
            l.waitMs = Math.max(l.waitMs, start - now);
            const free = Math.max(1000, model.capacityBps(start) - (model.crossLoadBps?.(start) ?? 0));
            if (parts > 1) partsLeft.set(`${peer}:${seq}`, parts);
            let partStart = start;
            for (let i = 0; i < parts; i++) {
              const partBytes = i < parts - 1 ? unit : bytes - unit * (parts - 1);
              const partEnd = partStart + ((partBytes * 8) / free) * 1000;
              queue.push({
                atMs: released(
                  `clip:${peer}`,
                  stalledUntil(peer, partEnd) + late(model.noise?.clipJitterMeanMs),
                  model.noise?.clumpGapMeanMs,
                ),
                type: 'arrive',
                peer,
                seq,
                bytes: partBytes,
                sentAtMs: now,
                parts,
              });
              partStart = partEnd;
            }
            l.freeAtMs = partStart;
            l.sentBytes += bytes;
            l.queueMs = Math.max(l.queueMs, l.freeAtMs - now);
          }
          seq++;
        }
        queue.push({ atMs: now + 1000 / level.fps, type: 'encode' });
        break;
      }
      case 'arrive': {
        const l = link.get(e.peer)!;
        // A part that does not complete its clip records its bytes and no
        // seq (the carrier's receiver rule for chunked clips).
        let complete = true;
        if (e.parts > 1) {
          const key = `${e.peer}:${e.seq}`;
          const left = (partsLeft.get(key) ?? 1) - 1;
          complete = left === 0;
          if (complete) partsLeft.delete(key);
          else partsLeft.set(key, left);
        }
        const r = recordClipArrival(l.rx, {
          nowMs: now,
          bytes: e.bytes,
          transitMs: now - e.sentAtMs,
          ...(complete ? { seq: e.seq } : {}),
        });
        l.rx = r.state;
        if (r.report) sendReport(e.peer, r.report, now);
        if (l.rx.windowStartMs !== null) {
          queue.push({
            atMs: l.rx.windowStartMs + IDLE_CLOSE_MS,
            type: 'idle',
            peer: e.peer,
            windowStartMs: l.rx.windowStartMs,
          });
        }
        break;
      }
      case 'idle': {
        const l = link.get(e.peer)!;
        if (l.rx.windowStartMs !== e.windowStartMs) break;
        const until = stalledUntil(e.peer, now);
        if (until > now) {
          queue.push({ ...e, atMs: until });
          break;
        }
        const r = closeIdleWindow(l.rx, now);
        l.rx = r.state;
        if (r.report) sendReport(e.peer, r.report, now);
        break;
      }
      case 'report': {
        const applied = applyReport(targets, e.peer, e.report, now, maxBps, params);
        targets = applied.state;
        if (applied.change) {
          input.onChange?.(applied.change, now);
          follow(now);
        }
        break;
      }
      case 'second': {
        const ticked = tickTargets(targets, now, feedbackStaleMs(level.fps, profile.fpsSteps[0]), maxBps, params);
        targets = ticked.state;
        for (const c of ticked.changes) input.onChange?.(c, now);
        follow(now);
        const perTarget: SimSample['perTarget'] = {};
        for (const peer of peers) {
          const t = targets.get(peer)!;
          const l = link.get(peer)!;
          perTarget[peer] = {
            allowedBps: t.link.allowedBps,
            phase: t.link.phase,
            ceilingBps: t.link.ceilingBps,
            queueMs: Math.max(l.queueMs, l.freeAtMs - now, 0),
            waitMs: l.waitMs,
            sentBps: l.sentBytes * 8,
          };
          l.sentBytes = 0;
          l.queueMs = 0;
          l.waitMs = 0;
        }
        out.push({ tMs: now, fps: level.fps, side: level.side, perTarget });
        queue.push({ atMs: now + 1000, type: 'second' });
        break;
      }
    }
  }
  return out;
}

/** One line per second, for reading a run while tuning. */
export function describeRun(run: SimSample[], peer: string): string {
  return run
    .map(s => {
      const t = s.perTarget[peer];
      return `${String(s.tMs / 1000).padStart(4)}s ${s.fps}fps/${s.side} ${t.phase.padEnd(7)} allow=${Math.round(t.allowedBps / 1000)}k ceil=${t.ceilingBps === null ? '-' : Math.round(t.ceilingBps / 1000) + 'k'} sent=${Math.round(t.sentBps / 1000)}k q=${Math.round(t.queueMs)}ms wait=${Math.round(t.waitMs)}ms`;
    })
    .join('\n');
}
