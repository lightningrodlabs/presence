import type { VoiceHost, FilmstripHost, PeerId, MediaKind, TrackHandle } from '../types.js';
import type { SendTimings } from '../send-timing.js';
import { ManualClock } from './manual-clock.js';

/**
 * The inbound entry points `deliver` calls, as a structural type so the fake
 * compiles before `receiveAck`/`receiveFeedback` exist on the carriers
 * (Tasks 4 and 5 add them); `deliver` throws on a missing one.
 */
export interface DeliverTargets {
  voice?: {
    receiveFrame(peer: PeerId, payload: string): unknown;
    receiveAck?(peer: PeerId, payload: string): unknown;
  };
  filmstrip?: {
    receiveFrame(peer: PeerId, payload: string): unknown;
    receiveFeedback?(peer: PeerId, payload: string): unknown;
  };
}

export interface SentPayload {
  kind: MediaKind;
  payload: string;
  targets: PeerId[];
}

/**
 * A `VoiceHost & FilmstripHost` that records everything the library asks of
 * it. Every host answer is settable, so a test drives target-set changes,
 * cadence changes and batch eligibility without touching the library.
 */
export function makeFakeHost(
  opts: {
    targets?: PeerId[];
    cadence?: 'full' | 'voice-only' | 'paused';
    batchEligible?: boolean;
    clock?: ManualClock;
  } = {}
) {
  const clock = opts.clock ?? new ManualClock(1_000_000);
  const sent: SentPayload[] = [];
  const logs: string[] = [];
  let targets = new Set<PeerId>(opts.targets ?? []);
  let cadence = opts.cadence ?? 'full';
  let batchEligible = opts.batchEligible ?? false;
  let heardFromAgo: ((peer: PeerId) => number | null) | undefined;
  let carriers: DeliverTargets = {};
  const track = {
    readyState: 'live',
    enabled: true,
    kind: 'audio',
    stop() {},
  } as unknown as MediaStreamTrack;
  const host: VoiceHost & FilmstripHost = {
    targets: () => targets,
    cadence: () => cadence,
    send: async (kind, payload, t) => {
      sent.push({ kind, payload, targets: [...t] });
    },
    clock,
    log: line => {
      logs.push(line);
    },
    acquireMic: async () => ({ track, release: () => {} } satisfies TrackHandle),
    acquireCamera: async () => ({ track, release: () => {} } satisfies TrackHandle),
    audioContext: () => ({ currentTime: 0, sampleRate: 48000 } as unknown as AudioContext),
    batchEligible: () => batchEligible,
    heardFromAgoMs: peer => (heardFromAgo ? heardFromAgo(peer) : null),
  };
  return {
    host,
    sent,
    logs,
    clock,
    setTargets: (t: PeerId[]) => {
      targets = new Set(t);
    },
    setCadence: (c: typeof cadence) => {
      cadence = c;
    },
    setBatchEligible: (b: boolean) => {
      batchEligible = b;
    },
    setHeardFromAgo: (f: ((peer: PeerId) => number | null) | undefined) => {
      heardFromAgo = f;
    },
    /** Absent until set, so a test can exercise a host with no shared timings. */
    setSendTimings: (t: SendTimings | undefined) => {
      if (t) host.sendTimings = () => t;
      else delete host.sendTimings;
    },
    /** Tell `deliver` which carriers to route to. */
    attach: (c: DeliverTargets) => {
      carriers = c;
    },
    /**
     * Hand an inbound payload to the carrier entry point for `kind`. Throws
     * when no carrier is attached for that kind, or the attached one lacks
     * the entry point, so a test that forgets `attach` fails instead of
     * passing on a dropped message.
     */
    deliver: (kind: MediaKind, from: PeerId, payload: string) => {
      const missing = (what: string): never => {
        throw new Error(`fake-host deliver('${kind}'): ${what} (call attach first)`);
      };
      const voice = carriers.voice;
      const filmstrip = carriers.filmstrip;
      switch (kind) {
        case 'voice':
          if (!voice) return missing('no voice carrier attached');
          voice.receiveFrame(from, payload);
          break;
        case 'filmstrip':
          if (!filmstrip) return missing('no filmstrip carrier attached');
          filmstrip.receiveFrame(from, payload);
          break;
        case 'voice-ack':
          if (!voice?.receiveAck) return missing('no voice carrier with receiveAck attached');
          voice.receiveAck(from, payload);
          break;
        case 'filmstrip-feedback':
          if (!filmstrip?.receiveFeedback) {
            return missing('no filmstrip carrier with receiveFeedback attached');
          }
          filmstrip.receiveFeedback(from, payload);
          break;
      }
    },
  };
}
