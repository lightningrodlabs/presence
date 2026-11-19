/**
 * The one home of signals send timings (spec
 * `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`).
 *
 * `sendDirectSignal` resolves only after the conductor has written the
 * data onto the connection's one ordered stream, so a send's await
 * tracks the path (field probe 2026-11-19). Voice and filmstrip both time
 * their sends here; the filmstrip rate policy reads one window of both.
 *
 * The time source is passed in by each caller (its bound clock), so this
 * file reads no ambient time.
 */
import type { SendSample } from './filmstrip-rate-policy';

export type SendKind = 'voice' | 'filmstrip';

export class SendTimings {
  private samples: Record<SendKind, SendSample[]> = { voice: [], filmstrip: [] };

  /** Records the send's await once `p` settles, whether it resolves or rejects. */
  timeSend(kind: SendKind, bytes: number, now: () => number, p: Promise<unknown>): Promise<void> {
    const startedAt = now();
    const record = () => {
      this.samples[kind].push({ bytes, awaitMs: now() - startedAt });
    };
    return p.then(record, record);
  }

  /** Returns the samples recorded since the last drain and clears them. */
  drain(): { voice: SendSample[]; filmstrip: SendSample[] } {
    const out = this.samples;
    this.samples = { voice: [], filmstrip: [] };
    return out;
  }
}

export const signalsSendTimings = new SendTimings();
