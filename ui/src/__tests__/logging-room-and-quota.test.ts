// @vitest-environment jsdom
/**
 * Review wave 2026-11-26, two Critical findings on the logger.
 *
 * C1: stored logs carried no room, and every room of the Tool shares one
 * localStorage, so a `DiagnosticRequest` that named a time range was
 * answered with logs from the responder's OTHER rooms. Each call is now
 * marked with its room, and the logger serves only its own room's calls.
 *
 * C2: the constructor's write had no guard and ran before the cleanup,
 * so a full store made a room join throw (and left the single-instance
 * flag set, so every later join threw too).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PresenceLogger } from '../logging';

let live: PresenceLogger | undefined;
function join(room?: string): PresenceLogger {
  live?.destroy();
  live = new PresenceLogger(room);
  return live;
}
const event = (logger: PresenceLogger, agent: string) =>
  logger.logAgentEvent({ agent, timestamp: Date.now(), event: 'Connected' });
const agents = (r: { agentEvents: Array<{ agent: string }> }) => r.agentEvents.map(e => e.agent).sort();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  window.localStorage.clear();
  window.sessionStorage.clear();
  (window as any).__PRESENCE_LOGGER_ACTIVE__ = false;
});
afterEach(() => {
  vi.restoreAllMocks();
  try { live?.destroy(); } catch { /* storage stub */ }
  live = undefined;
  vi.useRealTimers();
});

describe('logs are served for this room only', () => {
  it('a range read returns this room\'s calls and none of another room\'s, in one session', () => {
    const a1 = join('room-A');
    vi.setSystemTime(1_010_000); event(a1, 'alice'); a1.logCustomMessage('in A');
    vi.setSystemTime(1_100_000);
    const b = join('room-B');
    vi.setSystemTime(1_110_000); event(b, 'carol'); b.logCustomMessage('in B');
    vi.setSystemTime(1_200_000);
    const a2 = join('room-A');
    vi.setSystemTime(1_210_000); event(a2, 'bob');

    const got = a2.getLogsInRange(0, 9_999_999);
    expect(agents(got)).toEqual(['alice', 'bob']);
    expect(got.customLogs.map(l => l.log)).not.toContain('in B');
    expect(got.customLogs.map(l => l.log)).toContain('in A');
  });

  it('and across sessions (another window, or a restart)', () => {
    const b = join('room-B');
    event(b, 'carol');
    live!.destroy(); live = undefined;
    window.sessionStorage.clear();
    vi.setSystemTime(1_500_000);
    const a = join('room-A');
    event(a, 'alice');
    expect(agents(a.getLogsInRange(0, 9_999_999))).toEqual(['alice']);
  });

  it('a call stored by a build that marked no room is served to nobody', () => {
    const legacy = join(); // no room, as 2026-11-23 builds stored it
    event(legacy, 'mallory');
    vi.setSystemTime(1_100_000);
    expect(agents(join('room-A').getLogsInRange(0, 9_999_999))).toEqual([]);
  });

  it('the default window is this room\'s too: an earlier room in the same session is left out', () => {
    const b = join('room-B');
    event(b, 'carol'); b.logCustomMessage('in B');
    vi.setSystemTime(1_060_000);
    const a = join('room-A');
    event(a, 'alice');
    expect(Object.keys(a.getRecentAgentEvents())).toEqual(['alice']);
    expect(a.getRecentCustomLogs().map(l => l.log)).not.toContain('in B');
  });

  it('negative control: the other room\'s entries are in storage, so the filter is what hides them', () => {
    const b = join('room-B');
    event(b, 'carol');
    vi.setSystemTime(1_100_000);
    join('room-A');
    expect(agents(live!.getLogsInRange(0, 9_999_999))).toEqual([]);
    expect(agents(join('room-B').getLogsInRange(0, 9_999_999))).toEqual(['carol']);
  });
});

/**
 * Third review 2026-11-26: sorting one window's entries into rooms by
 * their clock time failed whenever the clock stepped back. Each room now
 * has its own stored keys and its own memory, so a logger cannot read
 * another room's entries, whatever their timestamps.
 */
describe('each room has its own storage', () => {
  it('the clock steps back between two calls: nothing crosses', () => {
    const a = join('room-A');
    vi.setSystemTime(1_300_000);
    event(a, 'alice');
    vi.setSystemTime(900_000); // corrected backwards, past A's start
    const b = join('room-B');
    vi.setSystemTime(1_050_000);
    event(b, 'carol'); b.logCustomMessage('in B');
    vi.setSystemTime(1_400_000);
    const again = join('room-A');
    const got = again.getLogsInRange(0, 9_999_999);
    expect(agents(got)).toEqual(['alice']);
    expect(got.customLogs.map(l => l.log)).not.toContain('in B');
    expect(agents(join('room-B').getLogsInRange(0, 9_999_999))).toEqual(['carol']);
  });

  it('the clock steps back during a call: its later entries stay its own', () => {
    const a = join('room-A');
    vi.setSystemTime(1_300_000);
    event(a, 'alice');
    vi.setSystemTime(1_100_000);
    const b = join('room-B');
    expect(agents(b.getLogsInRange(0, 9_999_999))).toEqual([]);
    expect(Object.keys(b.getRecentAgentEvents())).toEqual([]);
  });

  it('a future-dated entry stays in its room', () => {
    const a = join('room-A');
    a.logCustomMessage('planned', 5_000_000);
    vi.setSystemTime(1_100_000);
    expect(join('room-B').getLogsInRange(0, 9_999_999).customLogs.map(l => l.log)).not.toContain('planned');
  });

  it('a logger holds only its own room in memory after a room switch in one window', () => {
    const a = join('room-A');
    event(a, 'alice');
    vi.setSystemTime(1_100_000);
    const b = join('room-B');
    expect(Object.keys(b.agentEvents)).toEqual([]);
    expect(b.customLogs.every(l => l.log !== 'in A')).toBe(true);
  });

  it('a rejoin of the same room in the same window continues that room\'s log', () => {
    const a = join('room-A');
    event(a, 'alice');
    vi.setSystemTime(1_100_000);
    join('room-B');
    vi.setSystemTime(1_200_000);
    expect(Object.keys(join('room-A').agentEvents)).toEqual(['alice']);
  });

  it('a window that joins a room again is not listed as ended', () => {
    const a = join('room-A');
    a.endSession();
    vi.setSystemTime(1_100_000);
    const again = join('room-A');
    const infos = JSON.parse(window.localStorage.getItem('session_infos')!);
    expect(infos[again.sessionId].end).toBeUndefined();
  });
});

describe('an entry never lands in an earlier room (second review)', () => {
  it('a custom event backdated to before this call started is stamped at the call start', () => {
    const a = join('room-A');
    vi.setSystemTime(1_100_000);
    const b = join('room-B');
    vi.setSystemTime(1_150_000);
    b.logCustomMessage('said in B, backdated', 1_050_000);
    b.logAgentEvent({ agent: 'carol', timestamp: 1_050_000, event: 'Connected' });
    vi.setSystemTime(1_200_000);
    const again = join('room-A');
    const got = again.getLogsInRange(0, 9_999_999);
    expect(got.customLogs.map(l => l.log)).not.toContain('said in B, backdated');
    expect(agents(got)).toEqual([]);
    void a;
  });

  it('the entry is kept, in its own room', () => {
    join('room-A');
    vi.setSystemTime(1_100_000);
    const b = join('room-B');
    b.logCustomMessage('said in B, backdated', 1_050_000);
    expect(b.getLogsInRange(0, 9_999_999).customLogs.map(l => l.log)).toContain('said in B, backdated');
  });
});

describe('a full store never blocks a join', () => {
  const quota = () => { throw new DOMException('full', 'QuotaExceededError'); };

  it('the constructor does not throw when every write fails, and the logger works in memory', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    const logger = join('room-A');
    event(logger, 'alice');
    expect(agents(logger.getLogsInRange(0, 9_999_999))).toEqual(['alice']);
  });

  it('the periodic write does not throw either', () => {
    const logger = join('room-A');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    event(logger, 'alice');
    expect(() => vi.advanceTimersByTime(16_000)).not.toThrow();
  });

  it('a later join works after a join that could not write', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    join('room-A');
    vi.restoreAllMocks();
    expect(() => join('room-A')).not.toThrow();
  });

  it('old sessions are deleted BEFORE the first write, so a full store is relieved on join', () => {
    window.localStorage.setItem('session_infos', JSON.stringify({ old: { start: 1_000_000 - 2 * 86_400_000 } }));
    window.localStorage.setItem('agent_events_old', '{"x":[]}');
    const order: string[] = [];
    const remove = Storage.prototype.removeItem;
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
      order.push('remove:' + k); return remove.call(this, k);
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      order.push('set:' + k); return set.call(this, k, v);
    });
    join('room-A');
    const firstLogWrite = order.findIndex(o => o.startsWith('set:custom_logs_'));
    expect(order.indexOf('remove:agent_events_old')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('remove:agent_events_old')).toBeLessThan(firstLogWrite);
    expect(window.localStorage.getItem('agent_events_old')).toBeNull();
  });

  it('when a write fails, the oldest other session is given up and the write retried', () => {
    window.localStorage.setItem('session_infos', JSON.stringify({ older: { start: 900_000 } }));
    window.localStorage.setItem('custom_logs_older', '[]');
    window.localStorage.setItem('agent_events_older', '{}');
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('custom_logs_') && this.getItem('agent_events_older') !== null) quota();
      return set.call(this, k, v);
    });
    const logger = join('room-A');
    expect(window.localStorage.getItem('agent_events_older')).toBeNull();
    expect(window.localStorage.getItem(`custom_logs_${logger.sessionId}`)).toContain('CallStart');
  });

  it('a session that has ended is given up before one that may still be open in another window', () => {
    window.localStorage.setItem('session_infos', JSON.stringify({
      liveOlder: { start: 800_000 },
      endedNewer: { start: 900_000, end: 950_000 },
    }));
    for (const id of ['liveOlder', 'endedNewer']) {
      window.localStorage.setItem(`custom_logs_${id}`, '[]');
      window.localStorage.setItem(`agent_events_${id}`, '{}');
    }
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('custom_logs_') && this.getItem('agent_events_endedNewer') !== null) quota();
      return set.call(this, k, v);
    });
    join('room-A');
    expect(window.localStorage.getItem('agent_events_endedNewer')).toBeNull();
    expect(window.localStorage.getItem('agent_events_liveOlder')).not.toBeNull();
  });

  it('a session whose listing was lost is listed again by its next write', () => {
    const logger = join('room-A');
    window.localStorage.setItem('session_infos', '{}'); // another window dropped us
    vi.advanceTimersByTime(16_000);
    const infos = JSON.parse(window.localStorage.getItem('session_infos')!);
    expect(infos[logger.sessionId]?.start).toBeTypeOf('number');
  });
});
