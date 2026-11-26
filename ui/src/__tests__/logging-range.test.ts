// @vitest-environment jsdom
/**
 * Logs from an earlier call, read back in a later one (2026-11-23): the
 * mobile test ends, the laptop moves to another network, and the next
 * call fetches the earlier call's logs from every seat, by time span. The logger marks
 * each call's start and reads a time range across all stored sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callStartMarker, PresenceLogger } from '../logging';

const CALL_START_MARKER = callStartMarker('room-A');

let live: PresenceLogger | undefined;
/** One room throughout: room scoping is pinned in logging-room-and-quota.test.ts. */
const ROOM = 'room-A';

function join(): PresenceLogger {
  live?.destroy();
  live = new PresenceLogger(ROOM);
  return live;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  live?.destroy();
  live = undefined;
  vi.useRealTimers();
});

const event = (logger: PresenceLogger, agent: string) =>
  logger.logAgentEvent({ agent, timestamp: Date.now(), event: 'Connected' });

describe('call markers', () => {
  it('each room join logs a call start', () => {
    const logger = join();
    expect(logger.customLogs.map(l => l.log)).toEqual([CALL_START_MARKER]);
    expect(logger.customLogs[0].timestamp).toBe(1_000_000);
  });
});

describe('getLogsInRange', () => {
  it('returns the events and custom logs inside the range, from the current call', () => {
    const logger = join();
    vi.setSystemTime(1_010_000);
    event(logger, 'a');
    logger.logCustomMessage('early');
    vi.setSystemTime(1_050_000);
    event(logger, 'b');
    logger.logCustomMessage('late');
    const got = logger.getLogsInRange(1_005_000, 1_020_000);
    expect(got.agentEvents.map(e => e.agent)).toEqual(['a']);
    expect(got.customLogs.map(l => l.log)).toEqual(['early']);
  });

  it('reads an earlier call that is stored under another session id', () => {
    const first = join();
    vi.setSystemTime(1_010_000);
    event(first, 'a');
    first.logCustomMessage('from the first call');
    first.destroy();
    live = undefined;
    window.sessionStorage.clear();

    vi.setSystemTime(1_600_000);
    const second = join();
    event(second, 'b');
    const got = second.getLogsInRange(1_000_000, 1_600_000);
    expect(got.agentEvents.map(e => e.agent)).toEqual(['a']);
    expect(got.customLogs.map(l => l.log)).toEqual([CALL_START_MARKER, 'from the first call']);
  });

  it('counts nothing twice when the earlier call is in this same session', () => {
    const first = join();
    vi.setSystemTime(1_010_000);
    event(first, 'a');
    vi.setSystemTime(1_600_000);
    const second = join();
    const got = second.getLogsInRange(0, 2_000_000);
    expect(got.agentEvents).toHaveLength(1);
    expect(got.customLogs.filter(l => l.log === CALL_START_MARKER)).toHaveLength(2);
  });

  it('the range is half-open: an entry at its end belongs to the next call', () => {
    const logger = join();
    vi.setSystemTime(1_020_000);
    logger.logCustomMessage('at the end');
    expect(logger.getLogsInRange(1_000_000, 1_020_000).customLogs.map(l => l.log)).toEqual([CALL_START_MARKER]);
  });
});
