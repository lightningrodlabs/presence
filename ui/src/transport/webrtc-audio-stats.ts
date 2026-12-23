/**
 * Whether WebRTC audio was audible (2026-12-22). In the 2026-12-20
 * five-seat call users heard audio drop while video was fine and audio
 * packets arrived at full rate with low loss, so the fault was the
 * sender's microphone or the receiver's playout, and the stats record
 * (`CarrierStats`, carrier-stats-log.ts) could not say which. This reads
 * the measures that can, from the same per-peer `getStats()` poll as
 * the receive stats (`TrackHealthMonitor.checkTrackHealth`,
 * `ui/src/track-health.ts`):
 *
 *   - inbound-rtp audio: concealed samples (the receiver played
 *     something it did not get), silent concealment (concealment of
 *     silence, as against loss), jitter-buffer delay, and the received
 *     level from `totalAudioEnergy` / `totalSamplesDuration`;
 *   - media-source audio: our sent level, so a sender delivering
 *     silence while packets flow shows.
 *
 * Levels come from the energy counters, not `audioLevel`, which is an
 * instantaneous sample. A field the browser does not report stays null
 * (logged `-`), never 0.
 *
 * Pure. Reporting only: nothing here is a liveness predicate or feeds a
 * decision.
 */

/** The subset of an RTCStats report read here; every field optional. */
export type WebrtcAudioStatsReportLike = {
  type?: string;
  kind?: string;
  mediaType?: string;
  /** inbound-rtp */
  totalSamplesReceived?: number;
  concealedSamples?: number;
  silentConcealedSamples?: number;
  /** Seconds, summed over every emitted sample. */
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  /** inbound-rtp and media-source: sum of audioLevel² × sample seconds. */
  totalAudioEnergy?: number;
  totalSamplesDuration?: number;
};

/** One poll's cumulative counters. Null = the browser did not report it. */
export type WebrtcAudioSample = {
  rx: {
    samples: number | null;
    concealed: number | null;
    silentConcealed: number | null;
    jbDelayS: number | null;
    jbEmitted: number | null;
    energy: number | null;
    durationS: number | null;
  } | null;
  tx: { energy: number | null; durationS: number | null } | null;
};

/** Figures over a window between two samples. */
export type WebrtcAudioWindow = {
  /** Concealed / received samples, percent, 0.1 precision. */
  concealPct: number | null;
  /** Silent-concealed / received samples, percent, 0.1 precision. */
  silentPct: number | null;
  /** Average jitter-buffer delay of the emitted samples, whole ms. */
  jbMs: number | null;
  /** Mean received level, whole dBFS; -Infinity = digital silence. */
  rxLevelDb: number | null;
  /** Mean level of our microphone source, whole dBFS. */
  txLevelDb: number | null;
};

/** What one `CarrierStats` record carries. */
export type WebrtcAudioRecord = WebrtcAudioWindow & {
  /** The worst 2 s poll in the record's window: the highest
   *  concealment, the lowest sent level. */
  concealMaxPct: number | null;
  txLevelMinDb: number | null;
  /** Cumulative for the current RTCPeerConnection: they restart when the
   *  transport rebuilds its peer connection, which an FSM can do under the
   *  same connectionId. */
  samples: number | null;
  concealed: number | null;
};

/** Per peer, in `PeerRecord.webrtcAudio`: the last poll, the poll the
 *  last record was taken at, and the window's peaks. */
export type WebrtcAudioState = {
  /** The FSM connection the counters came from: a poll of another one
   *  starts a new state. An FSM can rebuild its RTCPeerConnection under the
   *  same id; the new counters then start below the old ones, and
   *  `deltas` treats that as a new window. A rebuild whose counters pass
   *  the old values within one poll is not detected. */
  connectionId: string;
  last: WebrtcAudioSample;
  atRecord: WebrtcAudioSample | null;
  concealMaxPct: number | null;
  txLevelMinDb: number | null;
};

const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const kindOf = (r: WebrtcAudioStatsReportLike) => r.kind || r.mediaType;

export function summarizeWebrtcAudio(reports: WebrtcAudioStatsReportLike[]): WebrtcAudioSample | null {
  let rx: WebrtcAudioSample['rx'] = null;
  let tx: WebrtcAudioSample['tx'] = null;
  for (const r of reports) {
    if (kindOf(r) !== 'audio') continue;
    if (r.type === 'inbound-rtp') {
      rx = {
        samples: num(r.totalSamplesReceived),
        concealed: num(r.concealedSamples),
        silentConcealed: num(r.silentConcealedSamples),
        jbDelayS: num(r.jitterBufferDelay),
        jbEmitted: num(r.jitterBufferEmittedCount),
        energy: num(r.totalAudioEnergy),
        durationS: num(r.totalSamplesDuration),
      };
    } else if (r.type === 'media-source') {
      tx = { energy: num(r.totalAudioEnergy), durationS: num(r.totalSamplesDuration) };
    }
  }
  return rx || tx ? { rx, tx } : null;
}

/**
 * Deltas of a group of counters over a window. With no previous base, or
 * a base below its previous value (a new peer connection, or a replaced
 * track that reset its counters), the window is the current totals. When
 * the base went forward but a counter of the group went back, the window
 * cannot be known (the counter reset at some point inside it), so every
 * value of the group is null rather than a guess. Returns null when the
 * base is absent.
 */
function deltas(
  prevBase: number | null | undefined,
  curBase: number | null,
  pairs: Array<[number | null | undefined, number | null]>,
): { base: number; values: Array<number | null> } | null {
  if (curBase === null) return null;
  const fresh = prevBase === null || prevBase === undefined || curBase < prevBase;
  const unknown =
    !fresh && pairs.some(([p, c]) => p !== null && p !== undefined && c !== null && c < p);
  return {
    base: fresh ? curBase : curBase - prevBase,
    values: pairs.map(([p, c]) => {
      if (c === null || unknown) return null;
      if (fresh) return c;
      if (p === null || p === undefined) return null;
      return c - p;
    }),
  };
}

const round1 = (x: number) => Math.round(x * 10) / 10;

function levelDb(prev: { energy: number | null; durationS: number | null } | null | undefined, cur: { energy: number | null; durationS: number | null } | null): number | null {
  if (!cur) return null;
  const d = deltas(prev?.durationS, cur.durationS, [[prev?.energy, cur.energy]]);
  if (!d || d.base <= 0) return null;
  const energy = d.values[0];
  if (energy === null) return null;
  const meanSquare = energy / d.base;
  return meanSquare <= 0 ? -Infinity : Math.round(10 * Math.log10(meanSquare));
}

export function windowWebrtcAudio(prev: WebrtcAudioSample | null, cur: WebrtcAudioSample): WebrtcAudioWindow {
  let concealPct: number | null = null;
  let silentPct: number | null = null;
  let jbMs: number | null = null;
  const rx = cur.rx;
  const prx = prev?.rx;
  if (rx) {
    const s = deltas(prx?.samples, rx.samples, [
      [prx?.concealed, rx.concealed],
      [prx?.silentConcealed, rx.silentConcealed],
    ]);
    if (s && s.base > 0) {
      const [concealed, silent] = s.values;
      if (concealed !== null) concealPct = round1(Math.min(100, (concealed / s.base) * 100));
      if (silent !== null) silentPct = round1(Math.min(100, (silent / s.base) * 100));
    }
    const jb = deltas(prx?.jbEmitted, rx.jbEmitted, [[prx?.jbDelayS, rx.jbDelayS]]);
    if (jb && jb.base > 0 && jb.values[0] !== null) jbMs = Math.round((jb.values[0] / jb.base) * 1000);
  }
  return {
    concealPct,
    silentPct,
    jbMs,
    rxLevelDb: levelDb(prx, rx),
    txLevelDb: levelDb(prev?.tx, cur.tx),
  };
}

const maxOf = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
const minOf = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));

/** One poll: keeps the sample and folds the poll's window into the peaks. */
export function foldWebrtcAudioPoll(
  prior: WebrtcAudioState | undefined,
  sample: WebrtcAudioSample,
  connectionId: string,
): WebrtcAudioState {
  const state = prior?.connectionId === connectionId ? prior : undefined;
  const w = windowWebrtcAudio(state?.last ?? null, sample);
  return {
    connectionId,
    last: sample,
    atRecord: state?.atRecord ?? null,
    concealMaxPct: maxOf(state?.concealMaxPct ?? null, w.concealPct),
    txLevelMinDb: minOf(state?.txLevelMinDb ?? null, w.txLevelDb),
  };
}

/** One record: the window since the last record, its peaks, and the
 *  state that starts the next window. */
export function takeWebrtcAudioRecord(state: WebrtcAudioState): { record: WebrtcAudioRecord; next: WebrtcAudioState } {
  return {
    record: {
      ...windowWebrtcAudio(state.atRecord, state.last),
      concealMaxPct: state.concealMaxPct,
      txLevelMinDb: state.txLevelMinDb,
      samples: state.last.rx?.samples ?? null,
      concealed: state.last.rx?.concealed ?? null,
    },
    next: { connectionId: state.connectionId, last: state.last, atRecord: state.last, concealMaxPct: null, txLevelMinDb: null },
  };
}

/** `-` absent, `-inf` digital silence, else whole dBFS. */
export function formatLevelDb(db: number | null): string {
  if (db === null) return '-';
  if (db === -Infinity) return '-inf';
  return String(db);
}
