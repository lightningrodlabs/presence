// Dictation into the Hearth input: local speech-to-text through the host's
// `localModels`, from the microphone track. Behavior follows Moss
// `src/renderer/src/asr/dictation.ts` at 3ae5522c (a session opened on the
// host, audio pushed as PCM16, each final cleaned of whisper's non-speech
// markers; `cleanTranscript` is copied from it). Changed from that file: the
// microphone and the session are reached through `LocalModelsApi` and an
// injected `openMic`, audio is pulled from a `MediaStreamTrack` as
// `transcription.ts` does, and a call's open microphone track is read, never
// opened a second time or stopped.
//
// Dictation text is user speech. It never reaches a log or the console, and
// it reaches no peer until the user sends the message.
//
// This file reads no clock and sets no timer.

import type { AsrSession, LocalModelsApi } from '@theweave/api';

export interface HearthDictation {
  /** Why it cannot start now, or undefined. */
  blocked(): 'transcription-running' | undefined;
  start(on: {
    interim(text: string): void;
    final(text: string): void;
    error(e: unknown): void;
  }): Promise<{ stop(): Promise<void> }>;
}

/** The bundled model is English only (as in Moss). */
const DICTATION_LANGUAGE = 'en';
/** Declared to the host when the track does not say; the host resamples. */
const DEFAULT_SAMPLE_RATE = 48_000;

type AudioFrame = {
  numberOfFrames: number;
  copyTo(dest: Float32Array, opts?: { planeIndex: number; format?: string }): void;
  close?(): void;
};

type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => {
  readable: { getReader(): ReadableStreamDefaultReader<AudioFrame> };
};

export function hearthDictationFor(input: {
  localModels: LocalModelsApi | undefined;
  /** The call's device track, if any. */
  micDeviceTrack: () => MediaStreamTrack | undefined;
  openMic: () => Promise<{ track: MediaStreamTrack; release(): void }>;
  transcriptionRunning: () => boolean;
}): HearthDictation | undefined {
  const models = input.localModels;
  if (!models) return undefined;

  /** True from `start` until the running session's stop begins. */
  let active = false;
  /** The previous session's close, still in flight. */
  let closing: Promise<void> = Promise.resolve();

  const blocked = (): 'transcription-running' | undefined =>
    input.transcriptionRunning() ? 'transcription-running' : undefined;

  return {
    blocked,
    async start(on) {
      if (blocked()) throw new Error('Stop the live transcript to dictate');
      if (active) throw new Error('Dictation is already running');
      const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorCtor })
        .MediaStreamTrackProcessor;
      if (!Processor) throw new Error('This app cannot capture audio for dictation');
      active = true;
      let release: (() => void) | undefined;
      let session: AsrSession | undefined;
      try {
        // The host allows a limited number of sessions: not before ours closed.
        await closing;
        const caps = await models.capabilities().catch(() => {
          throw new Error('The speech service cannot be reached');
        });
        if (!caps.asr?.available) throw new Error('No speech model is available');

        let track = input.micDeviceTrack();
        if (!track || track.readyState !== 'live') {
          const mic = await input.openMic();
          track = mic.track;
          release = () => mic.release();
        }
        const reader = new Processor({ track }).readable.getReader();
        try {
          session = await models.asr.openSession({
            language: DICTATION_LANGUAGE,
            sampleRate: track.getSettings().sampleRate ?? DEFAULT_SAMPLE_RATE,
            channels: 1,
          });
        } catch {
          void reader.cancel().catch(() => undefined);
          throw new Error('The speech service refused to start');
        }
        return run({ track, release, reader, session, on, onStopBegun: () => (active = false), onClosed: p => (closing = p) });
      } catch (e) {
        active = false;
        try {
          release?.();
        } catch {
          // The mic is gone either way.
        }
        throw e;
      }
    },
  };
}

function run(r: {
  track: MediaStreamTrack;
  release: (() => void) | undefined;
  reader: ReadableStreamDefaultReader<AudioFrame>;
  session: AsrSession;
  on: Parameters<HearthDictation['start']>[0];
  onStopBegun(): void;
  onClosed(closed: Promise<void>): void;
}): { stop(): Promise<void> } {
  const { track, reader, session, on } = r;
  let stopping: Promise<void> | undefined;

  const say = (f: () => void) => {
    try {
      f();
    } catch {
      // A listener's failure must not keep the mic open.
    }
  };

  // Finals stay subscribed through `close()`, which delivers the last ones.
  const offFinal = session.onFinal(ev => {
    const text = cleanTranscript(ev.text);
    if (text) say(() => on.final(text));
  });
  const offPartial = session.onPartial(ev => {
    const text = cleanTranscript(ev.text);
    if (text) say(() => on.interim(text));
  });
  const offError = session.onError(e => fail(e));
  const onEnded = () => fail(new Error('The microphone stopped'));
  track.addEventListener('ended', onEnded);

  const pump = (async () => {
    try {
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        const frame = read.value;
        if (!frame) continue;
        try {
          if (!stopping) await session.pushAudio(audioToPcm16(frame));
        } finally {
          try {
            frame.close?.();
          } catch {
            // Already closed.
          }
        }
      }
    } catch (e) {
      fail(e);
      return;
    }
    // The track ended under the reader, with no stop asked for.
    fail(new Error('The microphone stopped'));
  })();

  function stop(): Promise<void> {
    if (stopping) return stopping;
    r.onStopBegun();
    track.removeEventListener('ended', onEnded);
    stopping = (async () => {
      try {
        await reader.cancel().catch(() => undefined);
        await pump;
        // Closing commits buffered audio; its finals arrive before it resolves.
        await session.close().catch(() => undefined);
      } finally {
        offFinal();
        offPartial();
        offError();
        try {
          r.release?.();
        } catch {
          // The mic is gone either way.
        }
      }
    })();
    r.onClosed(stopping);
    return stopping;
  }

  /** A failure nobody asked for; one that follows a stop belongs to the stop. */
  function fail(e: unknown): void {
    if (stopping) return;
    say(() => on.error(e));
    void stop();
  }

  return { stop };
}

/**
 * Remove whisper's non-speech markers, such as `[BLANK_AUDIO]` or
 * `(upbeat music)`, so only spoken words reach the input. Returns an empty
 * string when nothing spoken is left. Copied from Moss `asr/dictation.ts`.
 */
export function cleanTranscript(text: string): string {
  return text
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+$/, '')
    .trim();
}

/** Mono f32 samples to PCM16, as `transcription.ts` pushes them. */
function audioToPcm16(frame: AudioFrame): Int16Array {
  const samples = frame.numberOfFrames;
  const fp = new Float32Array(samples);
  try {
    frame.copyTo(fp, { planeIndex: 0, format: 'f32-planar' });
  } catch {
    // Some runtimes only expose interleaved 'f32'; for mono the layout is the same.
    frame.copyTo(fp, { planeIndex: 0 });
  }
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    const s = Math.max(-1, Math.min(1, fp[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/**
 * `text` put over the selection `[start, end)`, with one space between it
 * and a word on either side. `caret` is where the cursor goes: after the
 * text, and after the space that follows it.
 */
export function insertAtCaret(
  value: string,
  start: number,
  end: number,
  text: string,
): { text: string; caret: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before !== '' && !/\s$/.test(before) ? ' ' : '';
  const trail = after !== '' && !/^\s/.test(after) ? ' ' : '';
  const inserted = before + lead + text;
  return { text: inserted + trail + after, caret: inserted.length + trail.length };
}
