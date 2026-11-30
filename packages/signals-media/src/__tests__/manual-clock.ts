/**
 * Test clock satisfying `MediaClock`; time only moves when a test moves it.
 * `advance` fires due timers in time order, including timers a firing
 * callback schedules inside the advanced span.
 */
export class ManualClock {
  private _timers: { id: number; at: number; fn: () => void }[] = [];
  private _nextId = 1;
  constructor(private _now = 0) {}
  now(): number {
    return this._now;
  }
  // Arrow properties: `timersOf` calls them detached.
  setTimeout = (fn: () => void, ms: number): number => {
    const id = this._nextId++;
    this._timers.push({ id, at: this._now + ms, fn });
    return id;
  };
  clearTimeout = (id: number | undefined): void => {
    this._timers = this._timers.filter(t => t.id !== id);
  };
  get pendingTimers(): number {
    return this._timers.length;
  }
  advance(ms: number): void {
    const end = this._now + ms;
    for (;;) {
      let next: (typeof this._timers)[number] | undefined;
      for (const t of this._timers) {
        if (t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) {
          next = t;
        }
      }
      if (!next) break;
      this._timers = this._timers.filter(t => t !== next);
      this._now = Math.max(this._now, next.at);
      next.fn();
    }
    this._now = end;
  }
  set(ms: number): void {
    this._now = ms;
  }
}
