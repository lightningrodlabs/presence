/**
 * Fakes for the dictation tests: a `LocalModelsApi` whose sessions record
 * what happens to them, a track, and a `MediaStreamTrackProcessor` whose
 * frames the test pushes. No real ASR session runs anywhere in the suite.
 */
import type { PresenceHost } from '../../host/host';

type LocalModelsApi = NonNullable<PresenceHost['localModels']>;

export class FakeTrack extends EventTarget {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  stopped = 0;
  constructor(private sampleRate = 48_000) {
    super();
  }
  getSettings() {
    return { sampleRate: this.sampleRate };
  }
  stop() {
    this.stopped += 1;
    this.readyState = 'ended';
  }
  /** The device went away: the track ends and says so. */
  end() {
    this.readyState = 'ended';
    this.dispatchEvent(new Event('ended'));
  }
}

export class FakeSession {
  pushed: Array<{ length: number; end: boolean | undefined }> = [];
  closed = 0;
  closeGate: Promise<void> | undefined;
  finalCbs = new Set<(e: any) => void>();
  partialCbs = new Set<(e: any) => void>();
  errorCbs = new Set<(e: Error) => void>();
  /** Finals the host delivers while `close()` is in flight. */
  finalsOnClose: string[] = [];
  /** When set, `pushAudio` never resolves. */
  wedgePush = false;
  readonly sessionId = 's1';
  async pushAudio(pcm: Int16Array, end?: boolean) {
    this.pushed.push({ length: pcm.length, end });
    if (this.wedgePush) await new Promise<never>(() => {});
  }
  onFinal(cb: (e: any) => void) {
    this.finalCbs.add(cb);
    return () => this.finalCbs.delete(cb);
  }
  onPartial(cb: (e: any) => void) {
    this.partialCbs.add(cb);
    return () => this.partialCbs.delete(cb);
  }
  onError(cb: (e: Error) => void) {
    this.errorCbs.add(cb);
    return () => this.errorCbs.delete(cb);
  }
  async close() {
    this.closed += 1;
    for (const text of this.finalsOnClose) this.final(text);
    await this.closeGate;
  }
  final(text: string) {
    for (const cb of [...this.finalCbs]) cb({ text, tStart: 0, tEnd: 1 });
  }
  partial(text: string) {
    for (const cb of [...this.partialCbs]) cb({ text, tStart: 0, tEnd: 1 });
  }
  fail(message: string) {
    for (const cb of [...this.errorCbs]) cb(new Error(message));
  }
}

export function fakeLocalModels(
  opts: {
    available?: boolean;
    openFails?: boolean;
    /** `capabilities()` and `openSession()` wait on these. */
    capabilitiesGate?: Promise<void>;
    openGate?: Promise<void>;
  } = {},
) {
  const sessions: FakeSession[] = [];
  const openOptions: unknown[] = [];
  const api = {
    capabilities: async () => {
      await opts.capabilitiesGate;
      return { asr: { available: opts.available ?? true } };
    },
    asr: {
      openSession: async (o: unknown) => {
        openOptions.push(o);
        await opts.openGate;
        if (opts.openFails) throw new Error('refused');
        const s = new FakeSession();
        sessions.push(s);
        return s;
      },
      warmUp: async () => {},
      status: async () => ({}),
    },
  } as unknown as LocalModelsApi;
  return { api, sessions, openOptions };
}

/** One audio frame as `MediaStreamTrackProcessor` yields it. */
export function audioFrame(samples: number[], sampleRate?: number) {
  return {
    sampleRate,
    numberOfFrames: samples.length,
    closed: false,
    copyTo(dest: Float32Array) {
      dest.set(samples);
    },
    close() {
      this.closed = true;
    },
  };
}

/** Installs a `MediaStreamTrackProcessor` on globalThis; returns the controls. */
export function installFakeProcessor() {
  const readers: Array<{
    track: unknown;
    push(frame: unknown): void;
    end(): void;
    fail(e: Error): void;
    cancelled: number;
  }> = [];
  class FakeProcessor {
    readable: { getReader(): unknown };
    constructor({ track }: { track: unknown }) {
      const queue: unknown[] = [];
      let wake: (() => void) | undefined;
      let done = false;
      let error: Error | undefined;
      const ctl = {
        track,
        cancelled: 0,
        push(frame: unknown) {
          queue.push(frame);
          wake?.();
        },
        end() {
          done = true;
          wake?.();
        },
        fail(e: Error) {
          error = e;
          wake?.();
        },
      };
      readers.push(ctl);
      this.readable = {
        getReader: () => ({
          async read() {
            while (queue.length === 0 && !done && !error) await new Promise<void>(r => (wake = r));
            if (error) throw error;
            if (queue.length > 0) return { done: false, value: queue.shift() };
            return { done: true, value: undefined };
          },
          async cancel() {
            ctl.cancelled += 1;
            done = true;
            wake?.();
          },
        }),
      };
    }
  }
  (globalThis as any).MediaStreamTrackProcessor = FakeProcessor;
  return {
    readers,
    uninstall() {
      delete (globalThis as any).MediaStreamTrackProcessor;
    },
  };
}
