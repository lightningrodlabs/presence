/**
 * PCM16 at any rate and channel count to the 16 kHz mono that whisper takes
 * (`asr_transcribe`, `apps/standalone/src-tauri/src/asr.rs`). Pure.
 *
 * In Moss the host does this step. The stand-alone app does it in the page,
 * before the audio crosses the Tauri IPC, so a third of the bytes cross.
 *
 * Method: average the channels, then a windowed-sinc low-pass at the lower
 * of the two Nyquist rates, evaluated at each output position. Speech at
 * 48 kHz carries energy above 8 kHz (sibilants), and picking every third
 * sample without the filter folds it down onto the speech band.
 */

export const ASR_SAMPLE_RATE = 16_000;

/** Zero crossings of the sinc kernel on each side of its centre. */
const KERNEL_HALF_WIDTH = 8;

function toMonoFloat(pcm: Int16Array, channels: number): Float32Array {
  const frames = Math.floor(pcm.length / channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += pcm[i * channels + c];
    out[i] = sum / channels;
  }
  return out;
}

function toPcm16(v: number): number {
  const r = Math.round(v);
  return r > 32767 ? 32767 : r < -32768 ? -32768 : r;
}

/**
 * `pcm` (interleaved when `channels` is 2) as 16 kHz mono. A rate of 16 kHz
 * with one channel returns the input itself.
 */
export function toMono16k(pcm: Int16Array, sampleRate: number, channels: 1 | 2 = 1): Int16Array {
  if (sampleRate === ASR_SAMPLE_RATE && channels === 1) return pcm;
  const mono = toMonoFloat(pcm, channels);
  if (sampleRate === ASR_SAMPLE_RATE) return Int16Array.from(mono, toPcm16);

  const step = sampleRate / ASR_SAMPLE_RATE;
  // When going down, stretch the kernel so that it cuts at the output's
  // Nyquist rate; when going up, the input's own band is all there is.
  const stretch = Math.max(1, step);
  const reach = KERNEL_HALF_WIDTH * stretch;
  const outLength = Math.floor(mono.length / step);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const centre = i * step;
    const from = Math.max(0, Math.ceil(centre - reach));
    const to = Math.min(mono.length - 1, Math.floor(centre + reach));
    let sum = 0;
    let weightSum = 0;
    for (let j = from; j <= to; j++) {
      const x = (j - centre) / stretch;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      // Hann window over the kernel's reach.
      const w = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / KERNEL_HALF_WIDTH));
      sum += mono[j] * w;
      weightSum += w;
    }
    // Dividing by the weights that were in range keeps the level at the
    // two ends of the buffer, where part of the kernel has no samples.
    out[i] = weightSum === 0 ? 0 : toPcm16(sum / weightSum);
  }
  return out;
}
