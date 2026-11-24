import { describe, expect, it } from 'vitest';
import { LOOP_LAG_INTERVAL_MS, LoopLagMonitor } from '../loop-lag';

/**
 * How late this page's own timers fire (2026-11-24). Signals voice
 * arrives a median 80 ms late on one wifi network while the conductors
 * alone add 2 ms (tests/src/signal-latency). A page whose main thread is
 * busy handles its messages late; this measures that, per seat.
 */

/** A clock whose timers fire only when the test says, at a time it picks. */
function steppedClock() {
  let now = 1000;
  let next: (() => void) | null = null;
  return {
    clock: {
      now: () => now,
      setTimeout: (fn: () => void) => { next = fn; return 1; },
      clearTimeout: () => { next = null; },
      setInterval: () => 0,
      clearInterval: () => {},
    },
    /** Fires the pending timer `lateMs` after it was due. */
    fire(lateMs = 0) {
      now += LOOP_LAG_INTERVAL_MS + lateMs;
      const fn = next; next = null; fn?.();
    },
    pending: () => next !== null,
  };
}

describe('LoopLagMonitor', () => {
  it('reports nothing before it has a sample', () => {
    const c = steppedClock();
    const m = new LoopLagMonitor(c.clock);
    m.start();
    expect(m.take()).toBeNull();
  });

  it('a timer that fires on time has no lag; one that fires late has that lag', () => {
    const c = steppedClock();
    const m = new LoopLagMonitor(c.clock);
    m.start();
    for (let i = 0; i < 9; i++) c.fire(0);
    c.fire(180);
    expect(m.take()).toEqual({ p50: 0, p90: 0, p99: 180, max: 180 });
  });

  it('take clears the window', () => {
    const c = steppedClock();
    const m = new LoopLagMonitor(c.clock);
    m.start();
    c.fire(40);
    expect(m.take()).toMatchObject({ max: 40 });
    expect(m.take()).toBeNull();
  });

  it('a late timer does not make the next one look late', () => {
    const c = steppedClock();
    const m = new LoopLagMonitor(c.clock);
    m.start();
    c.fire(300);
    m.take();
    c.fire(0);
    expect(m.take()).toMatchObject({ max: 0 });
  });

  it('stop disarms it, and start twice arms one timer', () => {
    const c = steppedClock();
    const m = new LoopLagMonitor(c.clock);
    m.start();
    m.start();
    c.fire(0);
    expect(m.take()).toEqual({ p50: 0, p90: 0, p99: 0, max: 0 });
    m.stop();
    expect(c.pending()).toBe(false);
  });
});
