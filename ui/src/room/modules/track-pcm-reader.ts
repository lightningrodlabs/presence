/**
 * The microphone as PCM frames for transcription, where the browser has no
 * `MediaStreamTrackProcessor` for audio. That is WebKit: the stand-alone app
 * on Linux, macOS and iOS (`transcription.ts`, `buildTrackReader`).
 *
 * It runs signals-media's `VoiceCapture`, the AudioWorklet path signals voice
 * already uses on every platform, and gives its 20 ms blocks the shape of
 * the reader `transcription.ts` pumps: `read()` resolves with a frame that
 * has `numberOfFrames`, `copyTo` and `close`, and `cancel()` ends it.
 *
 * DECLARED PARALLEL PATH (working agreement 1): where
 * `MediaStreamTrackProcessor` exists (Moss, Android, Windows), transcription
 * still reads through it. What retires that path: a Moss run of
 * transcription on this reader, after which it can be the only one.
 */
import { VoiceCapture, voiceCaptureWorkletUrl } from '@lightningrodlabs/signals-media';

/** The part of `AudioData` that `transcription.ts` reads. */
export interface PcmFrame {
  numberOfFrames: number;
  copyTo(dst: Float32Array, opts?: unknown): void;
  close(): void;
}

export interface TrackPcmReader {
  read(): Promise<{ done: boolean; value?: PcmFrame }>;
  cancel(): Promise<void>;
}

/** The part of `VoiceCapture` this reader uses; tests pass a fake. */
export interface PcmCapture {
  start(
    ctx: AudioContext,
    track: MediaStreamTrack,
    onFrame: (pcm: Float32Array, timestampUs: number) => void,
    moduleUrl: string
  ): Promise<boolean>;
  stop(): void;
}

/**
 * Frames kept while the pump is busy: 5 s of 20 ms blocks. The pump's push
 * returns at once, so the queue is normally empty; past the bound the oldest
 * frame is dropped. A buffer bound, NOT a liveness predicate.
 */
export const TRACK_READER_MAX_QUEUED_FRAMES = 250;

function frameOf(pcm: Float32Array): PcmFrame {
  return {
    numberOfFrames: pcm.length,
    copyTo: dst => dst.set(pcm.subarray(0, dst.length)),
    close: () => undefined,
  };
}

export function workletTrackReader(args: {
  ctx: AudioContext;
  track: MediaStreamTrack;
  capture?: PcmCapture;
  moduleUrl?: string;
  /** Called once when the capture cannot start (a context not at 48 kHz,
   *  a worklet that does not load). The reader then reads `done`, which a
   *  pump cannot tell from a track that ended, so this says why. */
  onStartFailed?: () => void;
}): TrackPcmReader {
  const capture = args.capture ?? new VoiceCapture();
  const queue: Float32Array[] = [];
  const waiting: Array<(r: { done: boolean; value?: PcmFrame }) => void> = [];
  let done = false;

  const end = () => {
    if (done) return;
    done = true;
    capture.stop();
    queue.length = 0;
    for (const resolve of waiting.splice(0)) resolve({ done: true });
  };

  capture
    .start(
      args.ctx,
      args.track,
      pcm => {
        if (done) return;
        const resolve = waiting.shift();
        if (resolve) {
          resolve({ done: false, value: frameOf(pcm) });
          return;
        }
        if (queue.length >= TRACK_READER_MAX_QUEUED_FRAMES) queue.shift();
        queue.push(pcm);
      },
      args.moduleUrl ?? voiceCaptureWorkletUrl()
    )
    .then(
      started => {
        // A capture that started after cancel() must not keep its graph.
        if (!started || done) {
          if (!started && !done) args.onStartFailed?.();
          if (done) capture.stop();
          end();
        }
      },
      () => {
        if (!done) args.onStartFailed?.();
        end();
      }
    );

  return {
    read() {
      const pcm = queue.shift();
      if (pcm) return Promise.resolve({ done: false, value: frameOf(pcm) });
      if (done) return Promise.resolve({ done: true });
      return new Promise(resolve => waiting.push(resolve));
    },
    async cancel() {
      end();
    },
  };
}
