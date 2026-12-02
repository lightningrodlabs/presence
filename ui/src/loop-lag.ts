/**
 * How late this page's own timers fire (2026-11-24): a timer is armed
 * every `LOOP_LAG_INTERVAL_MS` and the monitor records how long past its
 * due time it ran. A busy main thread (rendering, JPEG decode, encoding)
 * delays every message handler by the same amount, on the sending and on
 * the receiving page, and no network figure shows it.
 *
 * Why: signals voice arrived a median 80 ms late in the 2026-11-24 field
 * runs while two conductors alone add 2 ms
 * (`tests/src/signal-latency/signal-latency.test.ts`). This is the
 * page's share, logged per seat in the `SignalsTraffic` record.
 *
 * Time comes from the injected clock. Reporting only: nothing here is a
 * liveness predicate or feeds a decision.
 */
import type { Clock } from './clock';
import { latenessPercentiles } from '@lightningrodlabs/signals-media';

/** The probe's cadence. A measurement interval, NOT a liveness threshold. */
export const LOOP_LAG_INTERVAL_MS = 50;

/** Samples one log window keeps (a memory bound for a window nobody
 *  reads: five minutes at the probe's cadence). */
const LOOP_LAG_MAX_SAMPLES = 6000;

export type LoopLag = { p50: number; p90: number; p99: number; max: number };

export class LoopLagMonitor {
  private _timer: number | undefined;
  private _dueMs = 0;
  private _samples: number[] = [];
  private _running = false;

  constructor(private readonly clock: Clock) {}

  start(): void {
    if (this._running) return;
    this._running = true;
    this._arm();
  }

  stop(): void {
    this._running = false;
    this.clock.clearTimeout(this._timer);
    this._timer = undefined;
  }

  /** The window's lag, for the stats log (its one reader); null with no sample. */
  take(): LoopLag | null {
    const p = latenessPercentiles(this._samples);
    const max = this._samples.length > 0 ? Math.round(Math.max(...this._samples)) : 0;
    this._samples = [];
    return p ? { ...p, max } : null;
  }

  /** Each wait is measured from when it was armed, so one late timer
   *  does not make the next one look late. */
  private _arm(): void {
    this._dueMs = this.clock.now() + LOOP_LAG_INTERVAL_MS;
    this._timer = this.clock.setTimeout(() => {
      if (!this._running) return;
      if (this._samples.length < LOOP_LAG_MAX_SAMPLES) {
        this._samples.push(Math.max(0, this.clock.now() - this._dueMs));
      }
      this._arm();
    }, LOOP_LAG_INTERVAL_MS);
  }
}
