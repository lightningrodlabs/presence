import { describe, expect, it } from 'vitest';
import {
  foldWebrtcAudioPoll,
  formatLevelDb,
  summarizeWebrtcAudio,
  takeWebrtcAudioRecord,
  windowWebrtcAudio,
  type WebrtcAudioSample,
  type WebrtcAudioStatsReportLike,
} from '../webrtc-audio-stats';

const inbound = (o: Partial<WebrtcAudioStatsReportLike> = {}): WebrtcAudioStatsReportLike => ({
  type: 'inbound-rtp',
  kind: 'audio',
  totalSamplesReceived: 480_000,
  concealedSamples: 4_800,
  silentConcealedSamples: 960,
  jitterBufferDelay: 600, // seconds, summed over emitted samples
  jitterBufferEmittedCount: 48_000,
  totalAudioEnergy: 0.01,
  totalSamplesDuration: 10,
  ...o,
});

const source = (o: Partial<WebrtcAudioStatsReportLike> = {}): WebrtcAudioStatsReportLike => ({
  type: 'media-source',
  kind: 'audio',
  totalAudioEnergy: 0.1,
  totalSamplesDuration: 10,
  ...o,
});

const sample = (rx: Partial<NonNullable<WebrtcAudioSample['rx']>> | null, tx: Partial<NonNullable<WebrtcAudioSample['tx']>> | null): WebrtcAudioSample => ({
  rx: rx === null ? null : {
    samples: null, concealed: null, silentConcealed: null,
    jbDelayS: null, jbEmitted: null, energy: null, durationS: null, ...rx,
  },
  tx: tx === null ? null : { energy: null, durationS: null, ...tx },
});

describe('summarizeWebrtcAudio', () => {
  it('reads the inbound-rtp audio report and the audio media-source report', () => {
    const s = summarizeWebrtcAudio([
      inbound(),
      source(),
      { type: 'inbound-rtp', kind: 'video', totalSamplesReceived: 1 },
      { type: 'media-source', kind: 'video', totalAudioEnergy: 5 },
    ]);
    expect(s).toEqual({
      rx: {
        samples: 480_000, concealed: 4_800, silentConcealed: 960,
        jbDelayS: 600, jbEmitted: 48_000, energy: 0.01, durationS: 10,
      },
      tx: { energy: 0.1, durationS: 10 },
    });
  });

  it('older browsers report mediaType, not kind', () => {
    const s = summarizeWebrtcAudio([{ type: 'inbound-rtp', mediaType: 'audio', concealedSamples: 3 }]);
    expect(s?.rx?.concealed).toBe(3);
  });

  it('a field the browser does not report stays absent (null), never 0', () => {
    const s = summarizeWebrtcAudio([{ type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: 100 }]);
    expect(s).toEqual(sample({ samples: 100 }, null));
  });

  it('no audio report at all: no sample', () => {
    expect(summarizeWebrtcAudio([{ type: 'candidate-pair' }])).toBeNull();
  });
});

describe('formatLevelDb', () => {
  it.each([
    [null, '-'],
    [-Infinity, '-inf'],
    [-42, '-42'],
    [0, '0'],
  ])('%s -> %s', (db, text) => {
    expect(formatLevelDb(db as number | null)).toBe(text);
  });
});

describe('windowWebrtcAudio', () => {
  const prev = sample(
    { samples: 100_000, concealed: 1_000, silentConcealed: 500, jbDelayS: 1_000, jbEmitted: 100_000, energy: 0.5, durationS: 50 },
    { energy: 1, durationS: 50 },
  );

  it.each([
    // [what, cur, expected]
    [
      'concealment, silent concealment, buffer delay and both levels over the window',
      sample(
        { samples: 200_000, concealed: 6_000, silentConcealed: 1_500, jbDelayS: 7_000, jbEmitted: 200_000, energy: 0.5 + 10 * 1e-4, durationS: 60 },
        { energy: 1 + 10 * 1e-2, durationS: 60 },
      ),
      // 5000/100000 = 5%, 1000/100000 = 1%, 6000 s / 100000 = 60 ms,
      // mean square 1e-4 = -40 dBFS, 1e-2 = -20 dBFS
      { concealPct: 5, silentPct: 1, jbMs: 60, rxLevelDb: -40, txLevelDb: -20 },
    ],
    [
      'digital silence reads -inf, not a number',
      sample({ samples: 200_000, energy: 0.5, durationS: 60 }, { energy: 1, durationS: 60 }),
      { concealPct: null, silentPct: null, jbMs: null, rxLevelDb: -Infinity, txLevelDb: -Infinity },
    ],
    [
      'no samples in the window: every ratio absent',
      prev,
      { concealPct: null, silentPct: null, jbMs: null, rxLevelDb: null, txLevelDb: null },
    ],
    [
      'counters that went back (a new peer connection) count from zero',
      sample(
        { samples: 10_000, concealed: 100, silentConcealed: 0, jbDelayS: 500, jbEmitted: 10_000, energy: 1e-3, durationS: 10 },
        { energy: 1e-1, durationS: 10 },
      ),
      { concealPct: 1, silentPct: 0, jbMs: 50, rxLevelDb: -40, txLevelDb: -20 },
    ],
    [
      'a browser without the fields: absent, not 0',
      sample({ samples: 200_000 }, null),
      { concealPct: null, silentPct: null, jbMs: null, rxLevelDb: null, txLevelDb: null },
    ],
    [
      // A counter that reset while its base went forward (re-review,
      // 2026-12-22): the window is unknown, so the group reads absent. A
      // clamp would read -inf, and counting from zero would under-read
      // the level by the connection's age.
      'a counter that went back while its base went forward: that group is absent',
      sample(
        { samples: 200_000, concealed: 6_000, silentConcealed: 1_500, jbDelayS: 7_000, jbEmitted: 200_000, energy: 0.5 + 10 * 1e-4, durationS: 60 },
        { energy: 60 * 1e-2, durationS: 60 },
      ),
      { concealPct: 5, silentPct: 1, jbMs: 60, rxLevelDb: -40, txLevelDb: null },
    ],
  ])('%s', (_what, cur, expected) => {
    expect(windowWebrtcAudio(prev, cur)).toEqual(expected);
  });

  it('with no previous sample the window is the whole connection', () => {
    expect(
      windowWebrtcAudio(null, sample({ samples: 1_000, concealed: 10, jbDelayS: 20, jbEmitted: 1_000 }, null)),
    ).toEqual({ concealPct: 1, silentPct: null, jbMs: 20, rxLevelDb: null, txLevelDb: null });
  });
});

describe('the record window and its peaks (foldWebrtcAudioPoll, takeWebrtcAudioRecord)', () => {
  // Three polls 2 s apart at 48 kHz: clean, a burst of concealment in
  // the middle one, clean again. Our sent level drops to digital silence
  // in the third.
  const poll = (n: number, concealed: number, txEnergy: number): WebrtcAudioSample =>
    sample(
      { samples: n * 96_000, concealed, silentConcealed: 0, jbDelayS: n * 96_000 * 0.05, jbEmitted: n * 96_000, energy: n * 2 * 1e-4, durationS: n * 2 },
      { energy: txEnergy, durationS: n * 2 },
    );

  it('the window figure dilutes a burst; the max per poll keeps it', () => {
    let state = foldWebrtcAudioPoll(undefined, poll(1, 0, 2e-2), 'c1');
    state = foldWebrtcAudioPoll(state, poll(2, 48_000, 4e-2), 'c1');
    state = foldWebrtcAudioPoll(state, poll(3, 48_000, 4e-2), 'c1');
    const { record } = takeWebrtcAudioRecord(state);
    expect(record).toEqual({
      concealPct: 16.7, // 48000 / 288000
      concealMaxPct: 50, // the middle poll alone
      silentPct: 0,
      jbMs: 50,
      rxLevelDb: -40,
      txLevelDb: -22, // 4e-2 over 6 s
      txLevelMinDb: -Infinity, // the third poll sent nothing
      samples: 288_000,
      concealed: 48_000,
    });
  });

  it('a record starts the next window and clears the peaks', () => {
    let state = foldWebrtcAudioPoll(undefined, poll(1, 0, 2e-2), 'c1');
    state = foldWebrtcAudioPoll(state, poll(2, 48_000, 4e-2), 'c1');
    state = takeWebrtcAudioRecord(state).next;
    state = foldWebrtcAudioPoll(state, poll(3, 48_000, 6e-2), 'c1');
    expect(takeWebrtcAudioRecord(state).record).toEqual({
      concealPct: 0,
      concealMaxPct: 0,
      silentPct: 0,
      jbMs: 50,
      rxLevelDb: -40,
      txLevelDb: -20,
      txLevelMinDb: -20,
      samples: 288_000,
      concealed: 48_000,
    });
  });

  it('a poll of another connection starts over: no window or peak spans two connections', () => {
    let state = foldWebrtcAudioPoll(undefined, poll(1, 0, 2e-2), 'c1');
    state = foldWebrtcAudioPoll(state, poll(2, 48_000, 0), 'c1');
    state = takeWebrtcAudioRecord(state).next;
    state = foldWebrtcAudioPoll(state, poll(3, 48_000, 6e-2), 'c1');
    // The new connection's counters are already past the old ones.
    state = foldWebrtcAudioPoll(state, poll(4, 0, 8e-2), 'c2');
    expect(state.connectionId).toBe('c2');
    expect(takeWebrtcAudioRecord(state).record).toEqual({
      concealPct: 0,
      concealMaxPct: 0,
      silentPct: 0,
      jbMs: 50,
      rxLevelDb: -40,
      txLevelDb: -20,
      txLevelMinDb: -20,
      samples: 384_000,
      concealed: 0,
    });
  });

  it('no poll since the last record: the window figures are absent, not 0', () => {
    const state = takeWebrtcAudioRecord(foldWebrtcAudioPoll(undefined, poll(1, 0, 2e-2), 'c1')).next;
    const { record } = takeWebrtcAudioRecord(state);
    expect(record.concealPct).toBeNull();
    expect(record.concealMaxPct).toBeNull();
    expect(record.txLevelDb).toBeNull();
    expect(record.samples).toBe(96_000);
  });
});
