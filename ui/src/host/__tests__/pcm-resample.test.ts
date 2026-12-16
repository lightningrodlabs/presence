import { describe, expect, it } from 'vitest';
import { toMono16k } from '../pcm-resample';

function sine(freq: number, rate: number, seconds: number, amplitude = 16000): Int16Array {
  const out = new Int16Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / rate));
  return out;
}

/** RMS of the middle of a buffer (the ends lack part of the filter). */
function rms(pcm: Int16Array): number {
  const from = Math.floor(pcm.length * 0.1);
  const to = Math.floor(pcm.length * 0.9);
  let sum = 0;
  for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / (to - from));
}

describe('toMono16k', () => {
  it('returns 16 kHz mono input as it is', () => {
    const pcm = sine(440, 16_000, 0.1);
    expect(toMono16k(pcm, 16_000, 1)).toBe(pcm);
  });

  it('48 kHz becomes a third as many samples', () => {
    expect(toMono16k(sine(440, 48_000, 1), 48_000).length).toBe(16_000);
    expect(toMono16k(new Int16Array(0), 48_000).length).toBe(0);
  });

  it('keeps a speech-band tone at its level and its frequency', () => {
    const out = toMono16k(sine(1000, 48_000, 0.5), 48_000);
    const expected = sine(1000, 16_000, 0.5);
    expect(rms(out)).toBeGreaterThan(rms(expected) * 0.97);
    expect(rms(out)).toBeLessThan(rms(expected) * 1.03);
    // The same samples, not just the same level.
    let worst = 0;
    for (let i = 800; i < 7200; i++) worst = Math.max(worst, Math.abs(out[i] - expected[i]));
    expect(worst).toBeLessThan(400);
  });

  it('removes what is above the new Nyquist rate instead of folding it down', () => {
    // 11 kHz cannot exist at 16 kHz. Without the filter it lands at 5 kHz,
    // at full level; this is the negative control for the low-pass.
    const input = sine(11_000, 48_000, 0.5);
    const naive = Int16Array.from({ length: 8000 }, (_, i) => input[i * 3]);
    expect(rms(naive)).toBeGreaterThan(10_000);
    expect(rms(toMono16k(input, 48_000))).toBeLessThan(300);
  });

  it('averages two channels', () => {
    const left = sine(1000, 16_000, 0.1, 8000);
    const stereo = new Int16Array(left.length * 2);
    for (let i = 0; i < left.length; i++) {
      stereo[2 * i] = left[i];
      stereo[2 * i + 1] = -left[i];
    }
    const out = toMono16k(stereo, 16_000, 2);
    expect(out.length).toBe(left.length);
    expect(Math.max(...out.map(Math.abs))).toBe(0);
  });

  it('goes up from 8 kHz too, and never leaves the PCM16 range', () => {
    const loud = new Int16Array(800).fill(32767);
    const out = toMono16k(loud, 8000);
    expect(out.length).toBe(1600);
    expect(Math.max(...out)).toBeLessThanOrEqual(32767);
    expect(rms(out)).toBeGreaterThan(32000);
  });
});
