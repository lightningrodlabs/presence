/**
 * A fake of the socket under `liveMediaOver` (`live-media-client.ts`). A test
 * reads what the client sent and delivers what the bridge would send, in any
 * order it chooses.
 */
import type { LiveSocket } from './live-media-client';

export class FakeLiveSocket implements LiveSocket {
  binaryType = 'blob';
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  readonly sent: (string | ArrayBuffer)[] = [];
  closeCalls = 0;
  /** Bytes queued and not yet sent, as a real socket reports them. A test sets it. */
  bufferedAmount = 0;

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 1) throw new Error('the socket is not open');
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.deliverClose();
  }

  deliverOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  deliver(data: string | ArrayBuffer | object): void {
    const wire = typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data);
    this.onmessage?.({ data: wire });
  }

  /** The socket ends. A second call does nothing, as a real socket closes once. */
  deliverClose(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  /** The JSON messages the client sent, parsed, in order. */
  sentJson(): Record<string, unknown>[] {
    return this.sent.filter((m): m is string => typeof m === 'string').map(m => JSON.parse(m));
  }

  sentBinary(): ArrayBuffer[] {
    return this.sent.filter((m): m is ArrayBuffer => m instanceof ArrayBuffer);
  }

  /** The newest request with this op. */
  last(op: string): Record<string, unknown> {
    const found = this.sentJson().filter(m => m.op === op).pop();
    if (!found) throw new Error(`no ${op} was sent: ${JSON.stringify(this.sentJson())}`);
    return found;
  }

  ok(op: string, value: unknown = {}): void {
    this.deliver({ id: this.last(op).id, ok: value });
  }

  err(op: string, code: string, message = code): void {
    this.deliver({ id: this.last(op).id, err: { code, message } });
  }
}
