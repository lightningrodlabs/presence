/**
 * The binary message that carries one video frame or one audio block between
 * the page and the live media bridge. `crates/weave-live-bridge/fixtures/wire.json`
 * pins the format for this file and for the bridge's `src/wire.rs`.
 *
 * Twelve header bytes, little endian: kind, zero, width (2), height (2),
 * zero (2), subscription (4). The payload follows. The page sends
 * subscription 0. The bridge sends the number of the subscription that the
 * media belongs to.
 */
import type { RawVideoFrame } from './live-media';

export const HEADER_BYTES = 12;
export const KIND_VIDEO = 1;
export const KIND_AUDIO = 2;
/** Samples in one audio block: 20 ms at 48 kHz. */
export const AUDIO_SAMPLES = 960;

export type DecodedMedia =
  | { kind: 'video'; sub: number; frame: RawVideoFrame }
  | { kind: 'audio'; sub: number; samples: Float32Array }
  | { kind: 'bad'; reason: string };

/** Throws if the data is not one I420 frame of the stated size, or a side is odd. */
export function encodeVideo(frame: RawVideoFrame): ArrayBuffer {
  const { width, height, data } = frame;
  if (!isI420Side(width) || !isI420Side(height) || data.length !== (width * height * 3) / 2) {
    throw new Error(`not an I420 frame: ${width}x${height} with ${data.length} bytes`);
  }
  const out = new Uint8Array(HEADER_BYTES + data.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, KIND_VIDEO);
  view.setUint16(2, width, true);
  view.setUint16(4, height, true);
  out.set(data, HEADER_BYTES);
  return out.buffer;
}

/** Throws if the block is not `AUDIO_SAMPLES` long. */
export function encodeAudio(samples: Float32Array): ArrayBuffer {
  if (samples.length !== AUDIO_SAMPLES) {
    throw new Error(`not an audio block: ${samples.length} samples`);
  }
  const out = new Uint8Array(HEADER_BYTES + samples.byteLength);
  out[0] = KIND_AUDIO;
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), HEADER_BYTES);
  return out.buffer;
}

/** The result views `buf` and copies nothing. */
export function decodeMedia(buf: ArrayBuffer): DecodedMedia {
  if (buf.byteLength < HEADER_BYTES) return { kind: 'bad', reason: 'the header is cut' };
  const view = new DataView(buf);
  const sub = view.getUint32(8, true);
  const payloadBytes = buf.byteLength - HEADER_BYTES;
  switch (view.getUint8(0)) {
    case KIND_VIDEO: {
      const width = view.getUint16(2, true);
      const height = view.getUint16(4, true);
      if (!isI420Side(width) || !isI420Side(height) || payloadBytes !== (width * height * 3) / 2) {
        return { kind: 'bad', reason: `not an I420 frame: ${width}x${height} with ${payloadBytes} bytes` };
      }
      return { kind: 'video', sub, frame: { width, height, data: new Uint8Array(buf, HEADER_BYTES) } };
    }
    case KIND_AUDIO:
      if (payloadBytes !== AUDIO_SAMPLES * 4) {
        return { kind: 'bad', reason: `not an audio block: ${payloadBytes} bytes` };
      }
      // The header is 12 bytes, so the samples start on a 4-byte boundary.
      return { kind: 'audio', sub, samples: new Float32Array(buf, HEADER_BYTES, AUDIO_SAMPLES) };
    default:
      return { kind: 'bad', reason: `an unknown kind: ${view.getUint8(0)}` };
  }
}

/** One rule for both codecs (`wire.rs` holds the same): a side is even and fits 16 bits. */
function isI420Side(n: number): boolean {
  return Number.isInteger(n) && n > 0 && n <= 0xffff && n % 2 === 0;
}
