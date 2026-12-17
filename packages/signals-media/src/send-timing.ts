// Copied from presence ui/src/room/modules/send-timing.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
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
import type { SendSample } from './filmstrip-rate-policy.js';

export type SendKind = 'voice' | 'filmstrip';

/**
 * Most samples kept per kind between drains. Voice sends about 17 times
 * a second with video off, and only the filmstrip stats handler drains,
 * so the store must be bounded (final review F3). The newest are kept.
 */
export const SEND_TIMINGS_MAX_SAMPLES = 200;

export class SendTimings {
  private samples: Record<SendKind, SendSample[]> = { voice: [], filmstrip: [] };

  /** Records the send's await once `p` settles, whether it resolves or rejects. */
  timeSend(
    kind: SendKind,
    bytes: number,
    now: () => number,
    p: Promise<unknown>,
    part?: SendSample['part'],
  ): Promise<void> {
    const startedAt = now();
    const record = () => {
      const list = this.samples[kind];
      list.push(part ? { bytes, awaitMs: now() - startedAt, part } : { bytes, awaitMs: now() - startedAt });
      if (list.length > SEND_TIMINGS_MAX_SAMPLES) list.splice(0, list.length - SEND_TIMINGS_MAX_SAMPLES);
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

/**
 * A write-only fan-out over `records` (spec 2026-12-14, D7): one writer,
 * the voice carrier, times its sends into every record, and each
 * filmstrip carrier drains its own. One shared record would be emptied by
 * whichever carrier's stats window drains first (the negative control in
 * `__tests__/send-timing-tee.test.ts`). `timeSend` returns the first
 * record's promise; `drain()` throws.
 */
export function teeSendTimings(...records: SendTimings[]): SendTimings {
  // No constructor runs: only `timeSend` and `drain` are overridden, so a
  // method added to SendTimings later runs on a tee with no `samples`.
  const tee = Object.create(SendTimings.prototype) as SendTimings;
  tee.timeSend = (kind, bytes, now, p, part) => {
    const settled = records.map(r => r.timeSend(kind, bytes, now, p, part));
    return settled[0] ?? p.then(() => {}, () => {});
  };
  tee.drain = () => {
    throw new Error('teeSendTimings: a tee is write-only');
  };
  return tee;
}
