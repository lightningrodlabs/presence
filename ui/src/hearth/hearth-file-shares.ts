// The files we offered, held in memory, and the queue that serves requests
// for them. Not a copy of Moss `groups/file-transfer/file-shares.ts`
// (3ae5522c), whose logic it follows: sha256 over the bytes, a random file
// id, chunks read on request. Changes: a request has `offset`/`length`, the
// sender keeps one paced queue per requester, and the clock is injected.

import type { AgentPubKeyB64 } from '@holochain/client';
import type { Clock } from '../clock.js';
import { cleanFileName, MAX_FILE_BYTES, type FileOffer } from './hearth-attachment.js';
import {
  decideFileChunkSend,
  HEARTH_FILE_CHUNK_BYTES,
  HEARTH_FILE_QUEUE_MAX,
  HEARTH_FILE_SIGNALS_GAP_MS,
  HEARTH_FILE_TRANSFERS_MAX,
} from './hearth-file-pacing.js';
import type { HearthChunk } from './hearth-payload.js';

export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** The files we offered, held in memory until the window closes. */
export class FileShares {
  private files = new Map<string, Blob>();

  async offer(file: Blob & { name: string }): Promise<FileOffer> {
    if (file.size === 0) throw new Error('The file is empty');
    if (file.size > MAX_FILE_BYTES) throw new Error('The file is too large');
    const sha256 = await sha256Hex(await file.arrayBuffer());
    const fileId = crypto.randomUUID();
    this.files.set(fileId, file);
    return { kind: 'file', fileId, name: cleanFileName(file.name), size: file.size, sha256 };
  }

  has(fileId: string): boolean {
    return this.files.has(fileId);
  }

  /** Undefined for an unknown file. */
  size(fileId: string): number | undefined {
    return this.files.get(fileId)?.size;
  }

  /** Undefined when the file is unknown, the range is not inside it, or it cannot be read. */
  async read(fileId: string, offset: number, length: number): Promise<Uint8Array | undefined> {
    const file = this.files.get(fileId);
    if (!file) return undefined;
    if (!Number.isInteger(offset) || !Number.isInteger(length)) return undefined;
    if (offset < 0 || length < 1 || length > HEARTH_FILE_CHUNK_BYTES || offset >= file.size) {
      return undefined;
    }
    try {
      return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    } catch {
      // The browser refuses to read a file that changed since it was chosen.
      this.files.delete(fileId);
      return undefined;
    }
  }
}

type FileReq = Extract<HearthChunk, { t: 'FileReq' }>;

type Queue = {
  requests: FileReq[];
  inFlight: number;
  /** Requests being served, by transfer. */
  serving: Map<string, number>;
  /** `transferId#offset` of requests whose send has not settled. */
  active: Set<string>;
  lastSettledAt: number | undefined;
  timer: number | undefined;
  /** Requests dropped while this queue lived; logged once, when it goes. */
  dropped: number;
};

export type FileSenderBindings = {
  clock: Clock;
  shares: FileShares;
  /** Rejects when the send failed; the answer is not repeated, the requester's timeout asks again. */
  send(to: AgentPubKeyB64, chunk: HearthChunk): Promise<void>;
  onSignalsMedia(agent: AgentPubKeyB64): boolean;
  log(line: string): void;
};

/** Answers file requests: one queue per requester, drained through `decideFileChunkSend`. */
export class FileSender {
  private queues = new Map<AgentPubKeyB64, Queue>();
  private stopped = false;

  constructor(private b: FileSenderBindings) {}

  /** `request` has passed the parser; the caller has dropped blocked agents. */
  request(from: AgentPubKeyB64, request: FileReq): void {
    if (this.stopped) return;
    if (!this.b.shares.has(request.fileId)) {
      this.quiet(from, { t: 'FileGone', transferId: request.transferId });
      return;
    }
    let queue = this.queues.get(from);
    if (!queue) {
      queue = {
        requests: [],
        inFlight: 0,
        serving: new Map(),
        active: new Set(),
        lastSettledAt: undefined,
        timer: undefined,
        dropped: 0,
      };
      this.queues.set(from, queue);
    }
    const held =
      queue.requests.filter(r => r.transferId === request.transferId).length +
      (queue.serving.get(request.transferId) ?? 0);
    const transfers = new Set([...queue.requests.map(r => r.transferId), ...queue.serving.keys()]);
    const overTransfers =
      !transfers.has(request.transferId) && transfers.size >= HEARTH_FILE_TRANSFERS_MAX;
    const repeat =
      queue.active.has(`${request.transferId}#${request.offset}`) ||
      queue.requests.some(
        r => r.transferId === request.transferId && r.offset === request.offset,
      );
    // Queued plus sends not yet settled, whatever transfer they belong to.
    const total = queue.requests.length + queue.inFlight;
    if (
      held >= HEARTH_FILE_QUEUE_MAX ||
      overTransfers ||
      repeat ||
      total >= HEARTH_FILE_TRANSFERS_MAX * HEARTH_FILE_QUEUE_MAX
    ) {
      // Counted, not logged one by one: a flooding peer must not grow the log.
      queue.dropped++;
    } else {
      queue.requests.push(request);
    }
    this.drain(from);
  }

  stop(): void {
    this.stopped = true;
    for (const queue of this.queues.values()) {
      this.b.clock.clearTimeout(queue.timer);
      this.logDropped(queue);
    }
    this.queues.clear();
  }

  private drain(from: AgentPubKeyB64): void {
    const queue = this.queues.get(from);
    if (!queue || this.stopped) return;
    while (queue.requests.length > 0) {
      const now = this.b.clock.now();
      const decision = decideFileChunkSend({
        requesterOnSignalsMedia: this.b.onSignalsMedia(from),
        sendInFlightToRequester: queue.inFlight > 0,
        lastSendSettledAt: queue.lastSettledAt,
        now,
      });
      if (decision.action === 'wait') {
        // 'send-in-flight' is ended by the settle of that send, which drains again.
        if (decision.reason === 'signals-gap' && queue.timer === undefined) {
          queue.timer = this.b.clock.setTimeout(() => {
            queue.timer = undefined;
            this.drain(from);
          }, decision.ms);
        }
        return;
      }
      const request = queue.requests.shift()!;
      queue.inFlight++;
      queue.active.add(`${request.transferId}#${request.offset}`);
      queue.serving.set(request.transferId, (queue.serving.get(request.transferId) ?? 0) + 1);
      void this.serve(from, queue, request);
    }
    if (queue.inFlight > 0 || queue.timer !== undefined) return;
    // The queue holds `lastSettledAt`: while the signals gap runs, it stays, so
    // the requester's next request (one round trip after our send settled)
    // still waits out the gap. The timer drains again, which then deletes it.
    const gapLeft =
      queue.lastSettledAt !== undefined && this.b.onSignalsMedia(from)
        ? queue.lastSettledAt + HEARTH_FILE_SIGNALS_GAP_MS - this.b.clock.now()
        : 0;
    if (gapLeft > 0) {
      queue.timer = this.b.clock.setTimeout(() => {
        queue.timer = undefined;
        this.drain(from);
      }, gapLeft);
      return;
    }
    this.logDropped(queue);
    this.queues.delete(from);
  }

  private logDropped(queue: Queue): void {
    if (queue.dropped > 0) this.b.log(`HearthFile requests dropped count=${queue.dropped}`);
  }

  private async serve(from: AgentPubKeyB64, queue: Queue, request: FileReq): Promise<void> {
    // The request stops counting against its transfer when its chunk is built,
    // before the send: the reply can reach the requester, which then starts
    // another transfer, before the send's promise settles.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (queue.serving.get(request.transferId) ?? 1) - 1;
      if (left > 0) queue.serving.set(request.transferId, left);
      else queue.serving.delete(request.transferId);
    };
    try {
      const bytes = await this.b.shares.read(request.fileId, request.offset, request.length);
      if (this.stopped) return;
      const chunk: HearthChunk = bytes
        ? {
            t: 'FileChunk',
            transferId: request.transferId,
            offset: request.offset,
            bytes: bytesToBase64(bytes),
          }
        : { t: 'FileGone', transferId: request.transferId };
      release();
      const sent = await this.b.send(from, chunk).then(
        () => true,
        () => {
          this.b.log('HearthFile send failed');
          return false;
        },
      );
      // Hearth sends do not go through the call's metered bus: a transfer is
      // recorded here when its last chunk was sent (ids and sizes only). A
      // last chunk asked for again logs again.
      const size = this.b.shares.size(request.fileId);
      if (sent && bytes && request.offset + bytes.length === size) {
        this.b.log(`HearthFile served id=${request.transferId} size=${size}`);
      }
    } finally {
      queue.inFlight--;
      queue.active.delete(`${request.transferId}#${request.offset}`);
      release();
      queue.lastSettledAt = this.b.clock.now();
      if (!this.stopped) this.drain(from);
    }
  }

  private quiet(to: AgentPubKeyB64, chunk: HearthChunk): void {
    this.b.send(to, chunk).catch(() => {});
  }
}
