import { describe, expect, it } from 'vitest';
import {
  decideFileChunkSend,
  decideFileRequestShape,
  HEARTH_FILE_CHUNK_BYTES,
  HEARTH_FILE_SIGNALS_CHUNK_BYTES,
  HEARTH_FILE_TRANSFERS_MAX,
} from '../hearth-file-pacing.js';

it('names the transfer cap', () => {
  expect(HEARTH_FILE_TRANSFERS_MAX).toBe(4);
});

describe('decideFileRequestShape', () => {
  it('asks small and one at a time while our media is on signals', () => {
    expect(decideFileRequestShape({ myMediaOnSignals: true })).toEqual({
      chunkBytes: 16_384,
      window: 1,
      reason: 'my-media-on-signals',
    });
  });
  it('asks large and four at a time otherwise', () => {
    expect(decideFileRequestShape({ myMediaOnSignals: false })).toEqual({
      chunkBytes: 131_072,
      window: 4,
      reason: 'default',
    });
  });
  it('uses the constants the parser bounds a request by', () => {
    expect(HEARTH_FILE_CHUNK_BYTES).toBe(131_072);
    expect(HEARTH_FILE_SIGNALS_CHUNK_BYTES).toBe(16_384);
  });
});

describe('decideFileChunkSend', () => {
  const base = { requesterOnSignalsMedia: true, sendInFlightToRequester: false, now: 10_000 };
  it('sends at once when the requester is not on signals, even with a send open', () => {
    expect(
      decideFileChunkSend({
        requesterOnSignalsMedia: false,
        sendInFlightToRequester: true,
        lastSendSettledAt: 9_999,
        now: 10_000,
      }),
    ).toEqual({ action: 'send' });
  });
  it('waits while a send to a signals requester is open', () => {
    expect(
      decideFileChunkSend({ ...base, sendInFlightToRequester: true, lastSendSettledAt: undefined }),
    ).toMatchObject({ action: 'wait', reason: 'send-in-flight' });
  });
  it('waits out the rest of the gap', () => {
    expect(decideFileChunkSend({ ...base, lastSendSettledAt: 9_900 })).toEqual({
      action: 'wait',
      ms: 150,
      reason: 'signals-gap',
    });
  });
  it('sends once the gap has passed, and when nothing was sent before', () => {
    expect(decideFileChunkSend({ ...base, lastSendSettledAt: 9_750 })).toEqual({ action: 'send' });
    expect(decideFileChunkSend({ ...base, lastSendSettledAt: undefined })).toEqual({
      action: 'send',
    });
  });
});
