// The files we are downloading from a sender. Not a copy of Moss
// `groups/file-transfer/download.ts` or `chunked-download.ts` (3ae5522c); it
// keeps their rules (a request times out after 30 s and is tried twice, the
// first request that fails ends the download, the result counts only when its
// sha256 equals the offer's) and changes the carrier: requests carry
// `offset` and `length`, the shape is decided again before each request, and
// a download ends in a state a view reads instead of a thrown error.

import type { AgentPubKeyB64 } from '@holochain/client';
import { get, writable, type Readable } from '@holochain-open-dev/stores';
import type { Clock } from '../clock.js';
import type { FileOffer } from './hearth-attachment.js';
import {
  HEARTH_FILE_REQUEST_ATTEMPTS,
  HEARTH_FILE_REQUEST_TIMEOUT_MS,
  HEARTH_FILE_TRANSFERS_MAX,
  type FileRequestShape,
} from './hearth-file-pacing.js';
import { base64ToBytes, sha256Hex } from './hearth-file-shares.js';
import type { HearthChunk } from './hearth-payload.js';

export type DownloadState =
  | { state: 'offered' }
  | { state: 'downloading'; done: number; total: number; slow: boolean }
  | { state: 'done'; bytes: Uint8Array }
  /** The host saved the file; the bytes are released. */
  | { state: 'saved' }
  | { state: 'error'; reason: 'timeout' | 'gone' | 'hash-mismatch' | 'cancelled' };

type Open = { length: number; attempt: number; timer: number };
type Range = { offset: number; length: number };

type Transfer = {
  created: number;
  transferId: string;
  sender: AgentPubKeyB64;
  offer: FileOffer;
  bytes: Uint8Array;
  received: number;
  /** What no request covers (or covers any more), the front first. */
  todo: Range[];
  open: Map<number, Open>;
  /** Sends so far, by the offset the request began at. */
  attempts: Map<number, number>;
  verifying: boolean;
  /** Past the per-sender cap: no request sent, no timer. */
  waiting: boolean;
};

export type FileDownloadsBindings = {
  clock: Clock;
  /** Not awaited by the downloader; a failed send is the request's timeout. */
  send(to: AgentPubKeyB64, chunk: HearthChunk): void;
  shape(): FileRequestShape;
  /** Ids, sizes and reasons only: never file names or hashes. */
  log(line: string): void;
};

export class FileDownloads {
  private _states = writable<Record<number, DownloadState>>({});
  /** Keyed by the offer message's `created`; an offer never downloaded is absent: read it as `offered`. */
  readonly states: Readable<Record<number, DownloadState>> = {
    subscribe: this._states.subscribe,
  };
  private byCreated = new Map<number, Transfer>();
  private byId = new Map<string, Transfer>();
  private stopped = false;

  constructor(private b: FileDownloadsBindings) {}

  /** Starts, or restarts after an error. Does nothing while a download of that offer runs or after it is done. */
  start(created: number, sender: AgentPubKeyB64, offer: FileOffer): void {
    if (this.stopped || this.byCreated.has(created)) return;
    if (get(this._states)[created]?.state === 'done') return;
    const transfer: Transfer = {
      created,
      transferId: crypto.randomUUID(),
      sender,
      offer,
      bytes: new Uint8Array(offer.size),
      received: 0,
      todo: offer.size > 0 ? [{ offset: 0, length: offer.size }] : [],
      open: new Map(),
      attempts: new Map(),
      verifying: false,
      waiting: false,
    };
    this.byCreated.set(created, transfer);
    this.byId.set(transfer.transferId, transfer);
    this.b.log(`HearthFile download started id=${transfer.transferId} size=${offer.size}`);
    this.progress(transfer);
    if (offer.size === 0) {
      void this.verify(transfer);
      return;
    }
    transfer.waiting = true;
    this.promote(sender);
  }

  /** Starts the first waiting download of a sender while it runs fewer than the cap. */
  private promote(sender: AgentPubKeyB64): void {
    const mine = [...this.byCreated.values()].filter(t => t.sender === sender);
    const running = mine.filter(t => !t.waiting && !t.verifying).length;
    const next = mine.find(t => t.waiting);
    if (!next || running >= HEARTH_FILE_TRANSFERS_MAX) return;
    next.waiting = false;
    this.pump(next);
    this.promote(sender);
  }

  /** After the host saved a `done` file: drops its bytes (up to 100 MB) from the store. Any other state is left alone. */
  markSaved(created: number): void {
    if (get(this._states)[created]?.state !== 'done') return;
    this._states.update(s => ({ ...s, [created]: { state: 'saved' } }));
  }

  cancel(created: number): void {
    const transfer = this.byCreated.get(created);
    if (transfer) this.finish(transfer, { state: 'error', reason: 'cancelled' });
  }

  onChunk(from: AgentPubKeyB64, chunk: Extract<HearthChunk, { t: 'FileChunk' }>): void {
    const transfer = this.byId.get(chunk.transferId);
    if (!transfer || transfer.verifying || from !== transfer.sender) return;
    const request = transfer.open.get(chunk.offset);
    if (!request) return;
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(chunk.bytes);
    } catch {
      return;
    }
    // Also drops a chunk of zero bytes, which the parser lets pass.
    if (bytes.length !== request.length) return;
    this.b.clock.clearTimeout(request.timer);
    transfer.open.delete(chunk.offset);
    transfer.bytes.set(bytes, chunk.offset);
    transfer.received += bytes.length;
    this.progress(transfer);
    if (transfer.received === transfer.offer.size) void this.verify(transfer);
    else this.pump(transfer);
  }

  onGone(from: AgentPubKeyB64, transferId: string): void {
    const transfer = this.byId.get(transferId);
    if (!transfer || transfer.verifying || from !== transfer.sender) return;
    this.finish(transfer, { state: 'error', reason: 'gone' });
  }

  /** Ends every download in a final state, so that none acts or holds a timer. */
  stop(): void {
    this.stopped = true;
    for (const transfer of [...this.byCreated.values()]) {
      this.finish(transfer, { state: 'error', reason: 'cancelled' });
    }
  }

  private pump(transfer: Transfer): void {
    while (transfer.todo.length > 0) {
      const shape = this.b.shape();
      if (transfer.open.size >= shape.window) return;
      const range = transfer.todo[0];
      const length = Math.min(range.length, shape.chunkBytes);
      const offset = range.offset;
      if (length === range.length) transfer.todo.shift();
      else {
        range.offset += length;
        range.length -= length;
      }
      const attempt = transfer.attempts.get(offset) ?? 0;
      transfer.attempts.set(offset, attempt + 1);
      const timer = this.b.clock.setTimeout(
        () => this.timeout(transfer, offset),
        HEARTH_FILE_REQUEST_TIMEOUT_MS,
      );
      transfer.open.set(offset, { length, attempt, timer });
      this.b.send(transfer.sender, {
        t: 'FileReq',
        fileId: transfer.offer.fileId,
        transferId: transfer.transferId,
        offset,
        length,
      });
    }
  }

  private timeout(transfer: Transfer, offset: number): void {
    const request = transfer.open.get(offset);
    if (!request || this.stopped) return;
    transfer.open.delete(offset);
    if ((transfer.attempts.get(offset) ?? 0) >= HEARTH_FILE_REQUEST_ATTEMPTS) {
      this.finish(transfer, { state: 'error', reason: 'timeout' });
      return;
    }
    transfer.todo.unshift({ offset, length: request.length });
    this.progress(transfer);
    this.pump(transfer);
  }

  private async verify(transfer: Transfer): Promise<void> {
    transfer.verifying = true;
    this.byId.delete(transfer.transferId);
    this.promote(transfer.sender);
    const hash = await sha256Hex(transfer.bytes);
    // A cancel or stop during the hash has already ended it.
    if (this.byCreated.get(transfer.created) !== transfer) return;
    this.finish(
      transfer,
      hash === transfer.offer.sha256
        ? { state: 'done', bytes: transfer.bytes }
        : { state: 'error', reason: 'hash-mismatch' },
    );
  }

  private progress(transfer: Transfer): void {
    // "Slower during this call": our own media is on signals, so requests are small and one at a time.
    const slow = this.b.shape().reason === 'my-media-on-signals';
    this._states.update(s => ({
      ...s,
      [transfer.created]: {
        state: 'downloading',
        done: transfer.received,
        total: transfer.offer.size,
        slow,
      },
    }));
  }

  private finish(transfer: Transfer, state: DownloadState): void {
    for (const request of transfer.open.values()) this.b.clock.clearTimeout(request.timer);
    transfer.open.clear();
    this.byCreated.delete(transfer.created);
    this.byId.delete(transfer.transferId);
    if (!this.stopped) this.promote(transfer.sender);
    this._states.update(s => ({ ...s, [transfer.created]: state }));
    this.b.log(
      `HearthFile download ended id=${transfer.transferId} size=${transfer.offer.size} ` +
        `result=${state.state === 'error' ? state.reason : state.state}`,
    );
  }
}
