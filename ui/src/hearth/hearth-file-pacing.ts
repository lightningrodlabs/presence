// What shape a file request has and when the sender may send the next chunk.
// Pure: snapshot in, tagged union out. Template: `ui/src/transport/media-event-policy.ts`.
// Not a copy of Moss `groups/file-transfer/*` (3ae5522c): Moss fixes one chunk
// size and indexes chunks by number; here a request carries `offset` and `length`.

import { HEARTH_FILE_CHUNK_BYTES } from './hearth-attachment.js';

export { HEARTH_FILE_CHUNK_BYTES };

/** A request's length while our own call media is on signals. File transfer size, NOT liveness. */
export const HEARTH_FILE_SIGNALS_CHUNK_BYTES = 16_384;
/**
 * The least time between two chunk sends to a requester whose media is on
 * signals, so that voice and video get through between them. Send pacing, NOT liveness.
 */
export const HEARTH_FILE_SIGNALS_GAP_MS = 250;
/** Requests a downloader keeps open at once. File transfer pacing, NOT liveness. */
export const HEARTH_FILE_WINDOW = 4;
/** The same while our media is on signals. File transfer pacing, NOT liveness. */
export const HEARTH_FILE_SIGNALS_WINDOW = 1;
/**
 * How long a request waits for its chunk (Moss's value). Serves the download's
 * give-up decision; NOT liveness and not a presence clock.
 */
export const HEARTH_FILE_REQUEST_TIMEOUT_MS = 30_000;
/** How many times one request is sent before the download fails (Moss's value). Same predicate. */
export const HEARTH_FILE_REQUEST_ATTEMPTS = 2;
/**
 * The most requests the sender holds for one transfer of one requester,
 * queued and being served together. A request past it is dropped (the
 * downloader's timeout asks again). Twice the downloader's window, so a retry
 * overlapping its own earlier request is not refused. Memory bound, NOT liveness.
 */
export const HEARTH_FILE_QUEUE_MAX = 8;
/**
 * The most transfers of one requester that hold requests at the sender, and
 * the most downloads the downloader runs from one sender. With the queue
 * bound, requests queued plus sends not yet settled for one requester never
 * exceed `HEARTH_FILE_TRANSFERS_MAX * HEARTH_FILE_QUEUE_MAX`, so at most that
 * many chunks are read or built at once. A request past either bound is dropped.
 * Memory bound, NOT liveness.
 */
export const HEARTH_FILE_TRANSFERS_MAX = 4;

export type FileRequestShape = {
  chunkBytes: number;
  window: number;
  reason: 'my-media-on-signals' | 'default';
};

/** Decided again before each request. */
export function decideFileRequestShape(s: { myMediaOnSignals: boolean }): FileRequestShape {
  return s.myMediaOnSignals
    ? {
        chunkBytes: HEARTH_FILE_SIGNALS_CHUNK_BYTES,
        window: HEARTH_FILE_SIGNALS_WINDOW,
        reason: 'my-media-on-signals',
      }
    : { chunkBytes: HEARTH_FILE_CHUNK_BYTES, window: HEARTH_FILE_WINDOW, reason: 'default' };
}

export type FileChunkSendDecision =
  | { action: 'send' }
  | { action: 'wait'; ms: number; reason: 'send-in-flight' | 'signals-gap' };

export function decideFileChunkSend(s: {
  requesterOnSignalsMedia: boolean;
  sendInFlightToRequester: boolean;
  lastSendSettledAt: number | undefined;
  now: number;
}): FileChunkSendDecision {
  if (!s.requesterOnSignalsMedia) return { action: 'send' };
  if (s.sendInFlightToRequester) {
    return { action: 'wait', ms: HEARTH_FILE_SIGNALS_GAP_MS, reason: 'send-in-flight' };
  }
  if (s.lastSendSettledAt !== undefined) {
    const wait = s.lastSendSettledAt + HEARTH_FILE_SIGNALS_GAP_MS - s.now;
    if (wait > 0) return { action: 'wait', ms: wait, reason: 'signals-gap' };
  }
  return { action: 'send' };
}
