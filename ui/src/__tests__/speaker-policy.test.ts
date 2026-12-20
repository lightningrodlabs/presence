import { describe, it, expect } from 'vitest';
import {
  decideSpeaker,
  initialSpeakerState,
  SPEAKER_GAP_MS,
  SPEAKER_LEVEL_THRESHOLD,
  SPEAKER_QUIET_MS,
  SPEAKER_SAMPLE_INTERVAL_MS,
  type SpeakerDecision,
  type SpeakerSample,
} from '../speaker-policy';

const L = SPEAKER_LEVEL_THRESHOLD * 2;
const STEP = SPEAKER_SAMPLE_INTERVAL_MS;

type Peers = Record<string, [level: number, muted?: boolean]>;

/** A script: for each 100 ms step from `from` to `to` (inclusive of `from`, exclusive of `to`), the peers. */
type Seg = [from: number, to: number, peers: (t: number) => Peers];

function feed(
  segs: Seg[],
  opts: { until?: number; log?: SpeakerDecision[] } = {}
): SpeakerDecision {
  let state = initialSpeakerState;
  let last: SpeakerDecision | undefined;
  const end = opts.until ?? Math.max(...segs.map((s) => s[1]));
  for (let t = 0; t < end; t += STEP) {
    const seg = segs.find((s) => t >= s[0] && t < s[1]);
    const raw = seg ? seg[2](t) : {};
    const peers: SpeakerSample['peers'] = {};
    for (const [k, [level, muted]] of Object.entries(raw)) {
      peers[k] = { level, muted: muted ?? false };
    }
    last = decideSpeaker(state, { now: t, peers });
    opts.log?.push(last);
    state = last.state;
  }
  return last!;
}

const only = (p: string, level: number, muted = false) => () =>
  ({ [p]: [level, muted] }) as Peers;
const quiet = (ps: string[]) => () =>
  Object.fromEntries(ps.map((p) => [p, [0]])) as Peers;

describe('decideSpeaker', () => {
  it('a cough does not take an empty floor', () => {
    const d = feed([
      [0, 300, only('A', L)],
      [300, 2000, quiet(['A'])],
    ]);
    expect(d.speaker).toBeUndefined();
    expect(d.reason).toBe('no-one-yet');
  });

  it('a loud 900 ms cough does not take an empty floor (1 s is a hard minimum)', () => {
    const d = feed([
      [0, 900, only('A', 1.0)],
      [900, 1500, quiet(['A'])],
    ]);
    expect(d.speaker).toBeUndefined();
    expect(d.reason).toBe('no-one-yet');
  });

  it('the first talker takes the floor after 1 s', () => {
    const d = feed([[0, 1000, only('A', L)]]);
    expect(d.speaker).toBe('A');
    expect(d.reason).toBe('first-talker');
    expect(d.confidence.A).toBe(1);
    expect(d.switched).toBe(true);
  });

  it('word gaps shorter than the gap keep the run', () => {
    // 200 ms sound, 200 ms silence, repeating, for 1500 ms.
    const d = feed([
      [0, 1500, (t) => ({ A: [t % 400 < 200 ? L : 0] })],
    ]);
    expect(d.speaker).toBe('A');
  });

  it('a gap of 300 ms or more ends the run', () => {
    const d = feed([
      [0, 700, only('A', L)],
      [700, 1100, quiet(['A'])], // 400 ms of silence
      [1100, 1700, only('A', L)], // second run is only 600 ms
    ]);
    expect(d.speaker).toBeUndefined();
  });

  describe('with A holding the floor', () => {
    const hold: Seg = [0, 2000, only('A', L)];

    it('a backchannel from B during A\'s 2 s pause does not take it', () => {
      const d = feed([
        hold,
        [2000, 4000, (t) => ({ A: [0], B: [t < 2500 ? L : 0] })],
      ]);
      expect(d.speaker).toBe('A');
      expect(d.reason).toBe('held');
    });

    it('B talking over A for 10 s does not take it', () => {
      const d = feed([[0, 12000, (t) => ({ A: [L], B: [t >= 2000 ? L : 0] })]]);
      expect(d.speaker).toBe('A');
      expect(d.reason).toBe('held');
    });

    it('A quiet for 3 s with B talking hands over, on that step only', () => {
      const log: SpeakerDecision[] = [];
      const d = feed(
        [hold, [2000, 6000, (t) => ({ A: [0], B: [t >= 2500 ? L : 0] })]],
        { log, until: 5000 }
      );
      expect(d.speaker).toBe('B');
      expect(d.reason).toBe('handover');
      expect(d.switched).toBe(true);
      expect(log.filter((x) => x.switched).map((x) => x.speaker)).toEqual([
        'A',
        'B',
      ]);
      // The step after the handover is a hold, not a switch.
      const next = decideSpeaker(d.state, {
        now: 6000,
        peers: { A: { level: 0, muted: false }, B: { level: L, muted: false } },
      });
      expect(next.reason).toBe('held');
      expect(next.switched).toBe(false);
    });

    it('nobody talking keeps A, reported as held-no-talker', () => {
      const d = feed([hold, [2000, 12000, quiet(['A', 'B'])]]);
      expect(d.speaker).toBe('A');
      expect(d.reason).toBe('held-no-talker');
    });

    it('the earliest run wins among several talkers', () => {
      const d = feed([
        hold,
        [
          2000,
          6000,
          (t) => ({
            A: [0],
            B: [t >= 2500 ? L : 0],
            C: [t >= 2700 ? L : 0],
            D: [0],
          }),
        ],
      ], { until: 5000 });
      expect(d.speaker).toBe('B');
      expect(d.reason).toBe('handover');
    });

    it('a muted, loud holder loses the floor after 3 s', () => {
      const d = feed([
        hold,
        [2000, 6000, (t) => ({ A: [1.0, true], B: [t >= 2500 ? L : 0] })],
      ], { until: 5000 });
      expect(d.speaker).toBe('B');
      expect(d.reason).toBe('handover');
    });

    it('the holder leaving hands the floor to a talker', () => {
      const left = feed([
        [0, 2000, (t) => ({ A: [L], B: [t >= 500 ? L : 0] })],
        [2000, 2100, only('B', L)],
      ]);
      expect(left.speaker).toBe('B');
      expect(left.reason).toBe('speaker-left');
      expect(left.switched).toBe(true);
    });

    it('the holder leaving with nobody talking leaves no speaker', () => {
      const d = feed([hold, [2000, 2100, quiet(['B'])]]);
      expect(d.speaker).toBeUndefined();
      expect(d.reason).toBe('speaker-left');
    });
  });

  it('a muted, loud peer is never the speaker', () => {
    const d = feed([[0, 5000, only('A', 1.0, true)]]);
    expect(d.speaker).toBeUndefined();
    expect(d.reason).toBe('no-one-yet');
  });

  describe('time comes from sample.now, not the sample count', () => {
    const run = (runStart: number, lastSound: number, soundMs: number) => ({
      runStart,
      lastSound,
      soundMs,
      ended: false,
      confidence: 1,
    });
    const at = (now: number, a: number, b: number) =>
      ({
        now,
        peers: { A: { level: a, muted: false }, B: { level: b, muted: false } },
      }) satisfies SpeakerSample;

    it('samples 1 s apart: B becomes talking and A\'s 3 s of quiet hands over at 3 s', () => {
      let state = initialSpeakerState;
      const steps: Record<number, SpeakerDecision> = {};
      for (let t = 0; t <= 8000; t += 1000) {
        const d = decideSpeaker(
          state,
          at(t, t <= 5000 ? L : 0, t >= 2000 ? L : 0)
        );
        steps[t] = d;
        state = d.state;
      }
      expect(steps[4000].speaker).toBeUndefined();
      expect(steps[5000].speaker).toBe('A');
      expect(steps[5000].reason).toBe('first-talker');
      // A's last sound was at 5000; B has credited 1100 ms by 7000.
      expect(steps[7000].reason).toBe('held');
      expect(steps[7000].speaker).toBe('A');
      expect(steps[8000].speaker).toBe('B');
      expect(steps[8000].reason).toBe('handover');
    });

    it('two sound samples 5 s apart do not make a peer talking', () => {
      let d = decideSpeaker(initialSpeakerState, at(0, L, 0));
      d = decideSpeaker(d.state, at(5000, L, 0));
      expect(d.speaker).toBeUndefined();
      expect(d.reason).toBe('no-one-yet');
    });

    it('credits at most twice the interval for one gap', () => {
      const s0 = { holder: undefined, heldSince: undefined, runs: { A: run(0, 0, 100) } };
      expect(decideSpeaker(s0, at(300, L, 0)).state.runs.A.soundMs).toBe(300);
      expect(decideSpeaker(s0, at(390, L, 0)).state.runs.A.soundMs).toBe(300);
      expect(decideSpeaker(s0, at(9000, L, 0)).state.runs.A.soundMs).toBe(300);
    });

    it('a silent sample exactly SPEAKER_GAP_MS after the last sound ends the run; 100 ms sooner does not', () => {
      const s0 = { holder: undefined, heldSince: undefined, runs: { A: run(0, 900, 1000) } };
      const keeps = decideSpeaker(s0, at(900 + SPEAKER_GAP_MS - 100, 0, 0));
      expect(keeps.state.runs.A.ended).toBe(false);
      const ends = decideSpeaker(s0, at(900 + SPEAKER_GAP_MS, 0, 0));
      expect(ends.state.runs.A.ended).toBe(true);
      // A sound sample after an ended run starts a new one.
      const again = decideSpeaker(ends.state, at(2000, L, 0));
      expect(again.state.runs.A.runStart).toBe(2000);
      expect(again.state.runs.A.soundMs).toBe(SPEAKER_SAMPLE_INTERVAL_MS);
    });

    it('quiet of SPEAKER_QUIET_MS - 100 does not hand over; SPEAKER_QUIET_MS does', () => {
      const s0 = {
        holder: 'A',
        heldSince: 0,
        runs: { A: run(0, 0, 1500), B: run(1900, 2950, 1100) },
      };
      expect(decideSpeaker(s0, at(SPEAKER_QUIET_MS - 100, 0, 0)).reason).toBe('held');
      expect(decideSpeaker(s0, at(SPEAKER_QUIET_MS, 0, 0)).reason).toBe('handover');
    });
  });

  describe('confidence', () => {
    it('is in [0,1] and never falls when a louder sample arrives in a run', () => {
      let state = initialSpeakerState;
      let prev = 0;
      for (let t = 0; t < 1500; t += STEP) {
        // Level steps up halfway.
        const level = t < 700 ? SPEAKER_LEVEL_THRESHOLD : 1.0;
        const d = decideSpeaker(state, {
          now: t,
          peers: { A: { level, muted: false } },
        });
        const c = d.confidence.A;
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
        expect(c).toBeGreaterThanOrEqual(prev);
        prev = c;
        state = d.state;
      }
    });

    it('falls to 0 within SPEAKER_QUIET_MS after sound stops', () => {
      let state = initialSpeakerState;
      let t = 0;
      for (; t < 1500; t += STEP) {
        state = decideSpeaker(state, {
          now: t,
          peers: { A: { level: L, muted: false } },
        }).state;
      }
      const stopped = t - STEP;
      let d!: SpeakerDecision;
      let prev = 1;
      for (; t <= stopped + SPEAKER_QUIET_MS; t += STEP) {
        d = decideSpeaker(state, {
          now: t,
          peers: { A: { level: 0, muted: false } },
        });
        expect(d.confidence.A).toBeLessThanOrEqual(prev);
        prev = d.confidence.A;
        state = d.state;
      }
      expect(d.confidence.A).toBe(0);
    });
  });
});
