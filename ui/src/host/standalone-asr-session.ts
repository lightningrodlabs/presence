/**
 * One speech-to-text session of the stand-alone app: the caller pushes PCM16
 * chunks and hears a `final` for each utterance. It decides when an utterance
 * ends and hands that audio to an `AsrEngine` (`standalone-asr.ts`, which
 * calls the Rust `asr_transcribe`).
 *
 * DECLARED PARALLEL COPY (working agreement 1) of Moss's
 * `src/main/asr/session.ts`, so that a Tool's session behaves the same in
 * both hosts: the same three commit rules, the same pre-speech trimming, the
 * same session clock, the same ordering of finals. Moss keeps that file in
 * its Electron main process and publishes it in no package. What retires the
 * copy: Moss publishing its session in a package the page can import.
 * Differences from the Moss file: the debug dumps are left out, and the
 * audio is resampled to 16 kHz mono here (`toMono16k`) before the engine
 * gets it.
 *
 * When an utterance is committed:
 *   1. the caller says so (`endOfUtterance`);
 *   2. `vadSilenceMs` of continuous silence follows speech (an RMS gate, on
 *      by default);
 *   3. `maxBufferMs` of audio is buffered.
 *
 * `pushAudio` never waits for a decode: callers pump live audio, and a push
 * that blocked for a whole decode would drop what was said meanwhile.
 */
import type { AsrFinalEvent, AsrSession, AsrSessionOptions } from '@theweave/api';
import { toMono16k } from './pcm-resample';

/** What one decode gives back; times are ms from the start of its audio. */
export interface AsrEngineResult {
  segments: Array<{ text: string; tStart: number; tEnd: number }>;
  lang?: string;
}

/** The decode a session runs on. */
export interface AsrEngine {
  /** `pcm` is 16 kHz mono. */
  transcribe(pcm: Int16Array, opts: { language?: string }): Promise<AsrEngineResult>;
}

type PartialListener = Parameters<AsrSession['onPartial']>[0];
type Listener<T> = (ev: T) => void;

const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_MAX_BUFFER_MS = 30_000;
/** Audio kept ahead of the first speech chunk while the gate is on: enough
 *  for a soft onset the gate missed, and an open mic in a quiet room never
 *  accumulates silence. */
const PRE_SPEECH_RETAIN_MS = 2_000;
const VAD_DEFAULT_SILENCE_RMS = 0.01;
const VAD_DEFAULT_SILENCE_MS = 500;

interface FlushBatch {
  chunks: Int16Array[];
  samples: number;
  /** Where the batch's first sample is on the session clock, in ms. */
  baseMs: number;
}

/** RMS of a PCM16 buffer, in [0, 1]. */
export function pcm16Rms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 32768;
    sumSquares += v * v;
  }
  return Math.sqrt(sumSquares / pcm.length);
}

export class StandaloneAsrSession implements AsrSession {
  private chunks: Int16Array[] = [];
  private bufferedSamples = 0;
  /** Ms of audio accounted for so far, transcribed or dropped as
   *  pre-speech silence. Advanced at push time, so timestamps never depend
   *  on when a decode finishes. */
  private clockMs = 0;
  private closed = false;
  private failed = false;
  private failureValue: Error | null = null;
  /** Decodes run strictly in audio order, so finals never arrive out of
   *  sequence. */
  private inflight: Promise<void> = Promise.resolve();

  private finalListeners = new Set<Listener<AsrFinalEvent>>();
  private errorListeners = new Set<Listener<Error>>();

  private readonly sampleRate: number;
  private readonly channels: 1 | 2;
  private readonly language: string | undefined;
  private readonly maxBufferSamples: number;
  private readonly preSpeechRetainSamples: number;
  private readonly vadEnabled: boolean;
  private readonly vadSilenceRms: number;
  private readonly vadSilenceSamples: number;
  private vadHasSpoken = false;
  private vadSilentSamples = 0;

  constructor(
    readonly sessionId: string,
    private readonly engine: AsrEngine,
    private readonly onClose: () => void,
    opts: AsrSessionOptions = {}
  ) {
    this.sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.channels = opts.channels ?? 1;
    this.language = opts.language;
    this.maxBufferSamples = this.msToSamples(opts.maxBufferMs ?? DEFAULT_MAX_BUFFER_MS);
    this.preSpeechRetainSamples = this.msToSamples(PRE_SPEECH_RETAIN_MS);
    this.vadEnabled = opts.vad ?? true;
    this.vadSilenceRms = opts.vadSilenceRms ?? VAD_DEFAULT_SILENCE_RMS;
    this.vadSilenceSamples = this.msToSamples(opts.vadSilenceMs ?? VAD_DEFAULT_SILENCE_MS);
  }

  async pushAudio(pcm: Int16Array, endOfUtterance = false): Promise<void> {
    if (this.closed) throw new Error('pushAudio() called on a closed session');
    if (pcm.length === 0 && !endOfUtterance) return;

    // Trimming applies only while no speech has been seen. A commit resets
    // the gate, so the state before this chunk decides whether the buffer
    // is pre-roll.
    const wasPreSpeech = this.vadEnabled && !this.vadHasSpoken;
    let vadFired = false;
    if (pcm.length > 0) {
      this.chunks.push(pcm);
      this.bufferedSamples += pcm.length;
      if (this.vadEnabled) vadFired = this.updateVad(pcm);
    }
    if (wasPreSpeech && !this.vadHasSpoken && !vadFired && !endOfUtterance) this.trimPreSpeech();
    const overCap = this.bufferedSamples >= this.maxBufferSamples;
    if (endOfUtterance || vadFired || overCap) this.scheduleFlush();
  }

  onFinal(cb: Listener<AsrFinalEvent>): () => void {
    this.finalListeners.add(cb);
    return () => this.finalListeners.delete(cb);
  }

  /** Never called: whisper decodes whole utterances. */
  onPartial(_cb: PartialListener): () => void {
    return () => undefined;
  }

  /** A listener added after the session failed still hears the error, once. */
  onError(cb: Listener<Error>): () => void {
    const prior = this.failureValue;
    if (prior) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) this.notifyError(cb, prior);
      });
      return () => {
        cancelled = true;
      };
    }
    this.errorListeners.add(cb);
    return () => this.errorListeners.delete(cb);
  }

  /** Commits what is buffered, delivers its finals, then releases the
   *  engine. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.bufferedSamples > 0 && !this.failed) this.scheduleFlush();
      await this.inflight;
    } finally {
      this.onClose();
    }
  }

  /** End the session from the host side (the user changed the speech
   *  model). Buffered audio is dropped. */
  abort(reason: Error): void {
    this.fail(reason);
  }

  private msToSamples(ms: number): number {
    return Math.round((ms / 1000) * this.sampleRate * this.channels);
  }

  private samplesToMs(samples: number): number {
    return Math.round((samples / this.channels / this.sampleRate) * 1000);
  }

  /** True when this chunk completes speech followed by enough silence. */
  private updateVad(pcm: Int16Array): boolean {
    if (pcm16Rms(pcm) >= this.vadSilenceRms) {
      this.vadHasSpoken = true;
      this.vadSilentSamples = 0;
      return false;
    }
    if (!this.vadHasSpoken) return false;
    this.vadSilentSamples += pcm.length;
    if (this.vadSilentSamples >= this.vadSilenceSamples) {
      this.resetVad();
      return true;
    }
    return false;
  }

  private resetVad(): void {
    this.vadHasSpoken = false;
    this.vadSilentSamples = 0;
  }

  /** Drop the oldest pre-speech chunks beyond the retention window. Dropped
   *  audio still advances the session clock. */
  private trimPreSpeech(): void {
    while (
      this.chunks.length > 1 &&
      this.bufferedSamples - this.chunks[0].length >= this.preSpeechRetainSamples
    ) {
      const dropped = this.chunks.shift()!;
      this.bufferedSamples -= dropped.length;
      this.clockMs += this.samplesToMs(dropped.length);
    }
  }

  private scheduleFlush(): void {
    this.resetVad();
    if (this.bufferedSamples === 0) return;
    const batch: FlushBatch = { chunks: this.chunks, samples: this.bufferedSamples, baseMs: this.clockMs };
    this.chunks = [];
    this.bufferedSamples = 0;
    this.clockMs += this.samplesToMs(batch.samples);
    this.inflight = this.inflight.then(() => this.flushBatch(batch)).catch(() => undefined);
  }

  private async flushBatch(batch: FlushBatch): Promise<void> {
    if (this.failed) return;
    const merged = new Int16Array(batch.samples);
    let off = 0;
    for (const chunk of batch.chunks) {
      merged.set(chunk, off);
      off += chunk.length;
    }
    let result: AsrEngineResult;
    try {
      result = await this.engine.transcribe(toMono16k(merged, this.sampleRate, this.channels), {
        language: this.language,
      });
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    if (this.failed) return;
    for (const seg of result.segments) {
      this.emitFinal({
        text: seg.text,
        tStart: batch.baseMs + seg.tStart,
        tEnd: batch.baseMs + seg.tEnd,
        lang: result.lang,
      });
    }
  }

  /** Terminal: report once, drop what is buffered, release the engine once. */
  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = true;
    this.failureValue = err;
    this.chunks = [];
    this.bufferedSamples = 0;
    for (const cb of this.errorListeners) this.notifyError(cb, err);
    if (!this.closed) {
      this.closed = true;
      this.onClose();
    }
  }

  private emitFinal(ev: AsrFinalEvent): void {
    for (const cb of this.finalListeners) {
      try {
        cb(ev);
      } catch {
        // A listener's failure must not end the session.
      }
    }
  }

  private notifyError(cb: Listener<Error>, err: Error): void {
    try {
      cb(err);
    } catch {
      // As above.
    }
  }
}
