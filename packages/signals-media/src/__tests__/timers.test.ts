import { describe, it, expect, vi, afterEach } from 'vitest';
import { timersOf } from '../timers.js';
import { ManualClock } from './manual-clock.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('timersOf', () => {
  it("uses the clock's own timers", () => {
    const clock = new ManualClock(0);
    const t = timersOf(clock);
    let fired = 0;
    t.setTimeout(() => fired++, 100);
    expect(fired).toBe(0);
    clock.advance(99);
    expect(fired).toBe(0);
    clock.advance(1);
    expect(fired).toBe(1);
  });

  it('clearTimeout cancels a ManualClock timer', () => {
    const clock = new ManualClock(0);
    const t = timersOf(clock);
    let fired = 0;
    const id = t.setTimeout(() => fired++, 10);
    t.clearTimeout(id);
    clock.advance(50);
    expect(fired).toBe(0);
  });

  it('falls back to the platform timers for a clock with only now()', () => {
    vi.useFakeTimers();
    const t = timersOf({ now: () => Date.now() });
    let fired = 0;
    t.setTimeout(() => fired++, 100);
    vi.advanceTimersByTime(99);
    expect(fired).toBe(0);
    vi.advanceTimersByTime(1);
    expect(fired).toBe(1);
    const id = t.setTimeout(() => fired++, 10);
    t.clearTimeout(id);
    t.clearTimeout(undefined);
    vi.advanceTimersByTime(50);
    expect(fired).toBe(1);
  });
});

describe('ManualClock.advance with timers', () => {
  it('fires timers in time order, including ones scheduled by a callback within the span', () => {
    const clock = new ManualClock(0);
    const order: string[] = [];
    clock.setTimeout(() => order.push('c@30'), 30);
    clock.setTimeout(() => {
      order.push('a@10');
      clock.setTimeout(() => order.push('nested@25'), 15);
    }, 10);
    clock.setTimeout(() => order.push('b@20'), 20);
    clock.advance(40);
    expect(order).toEqual(['a@10', 'b@20', 'nested@25', 'c@30']);
    expect(clock.now()).toBe(40);
  });

  it('now() reads the timer time while a callback runs', () => {
    const clock = new ManualClock(100);
    const seen: number[] = [];
    clock.setTimeout(() => seen.push(clock.now()), 25);
    clock.advance(50);
    expect(seen).toEqual([125]);
  });

  it('calls the clock timers detached, not as methods of the clock', () => {
    const clock: any = { now: () => 0 };
    let fired = 0;
    clock.setTimeout = function (this: unknown, fn: () => void) {
      if (this === clock) throw new TypeError('Illegal invocation');
      fn();
      return 1;
    };
    clock.clearTimeout = function (this: unknown) {
      if (this === clock) throw new TypeError('Illegal invocation');
    };
    const t = timersOf(clock);
    t.setTimeout(() => fired++, 10);
    t.clearTimeout(1);
    expect(fired).toBe(1);
  });
});
