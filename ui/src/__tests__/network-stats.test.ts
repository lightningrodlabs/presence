import { describe, expect, it } from 'vitest';
import {
  NETWORK_LINK_LOG_INTERVAL_MS,
  NETWORK_STATS_REFRESH_MS,
  NetworkStatsMonitor,
  describeLink,
  networkLinkLogIntervalMs,
  agentCoreOf,
  parseAgentUrls,
  type NetworkSource,
} from '../network-stats';
import { DIAGNOSTIC_WINDOW_MS } from '../logging';
import { DIAGNOSTIC_PAYLOAD_BUDGET_CHARS } from '../diagnostic-snapshot-policy';

/**
 * The fixture is what two Holochain 0.7.1 conductors returned on
 * 2026-12-07 (`dumpNetworkStats` and `agentInfo`, iroh transport),
 * shortened to the fields read here. Alice's view of Bob.
 */
const ALICE = 'uhCAkbyGDRH7934gd4l22_P9XCAVsV4fiBSg0KIbcsrxAjEhyCAhk';
const BOB = 'uhCAkVLziPBuxl72jE6Ea-TUiTLNgyZ_WgD_NbSml00nIs0bdnewc';
const ALICE_NODE = '733518cafc4649a0fa30b4b25ac05652c84650f5db0ee6d71900658f907c4bf8';
const BOB_NODE = 'd3fa8aff34e47cf9b92f797b330c63820220e36242e525878acce8d04bb7d6e6';

const info = (agent: string, url: string | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    agentInfo: JSON.stringify({ agent, space: 's', createdAt: '1796667349646322', isTombstone: false, url, ...extra }),
    signature: 'sig',
  });
const INFOS = [
  info('byGDRH7934gd4l22_P9XCAVsV4fiBSg0KIbcsrxAjEg', `https://relay-a.example:8443/${ALICE_NODE}`),
  info('VLziPBuxl72jE6Ea-TUiTLNgyZ_WgD_NbSml00nIs0Y', `https://relay-b.example/${BOB_NODE}`),
];
const stats = (over: Record<string, unknown> = {}) => ({
  transport_stats: {
    backend: 'iroh',
    peer_urls: [`https://relay-a.example:8443/${ALICE_NODE}`],
    connections: [
      {
        pub_key: BOB_NODE, send_message_count: 46, send_bytes: 11628, recv_message_count: 42,
        recv_bytes: 7147, opened_at_s: 1796667349, is_direct: true, ...over,
      },
    ],
  },
  blocked_message_counts: {},
});

function setup(source: Partial<NetworkSource> = {}) {
  let now = 1_000_000;
  const full: NetworkSource = {
    stats: async () => stats() as never,
    agentInfos: async () => INFOS,
    ...source,
  };
  const monitor = new NetworkStatsMonitor({ now: () => now, source: full });
  return { monitor, advance: (ms: number) => { now += ms; } };
}
const settle = () => new Promise<void>(r => setTimeout(r, 0));

describe('agentCoreOf', () => {
  it('is the 42 characters an agent info and a holo hash share', () => {
    expect(agentCoreOf(ALICE)).toBe('byGDRH7934gd4l22_P9XCAVsV4fiBSg0KIbcsrxAjE');
    expect(agentCoreOf('byGDRH7934gd4l22_P9XCAVsV4fiBSg0KIbcsrxAjEg')).toBe(agentCoreOf(ALICE));
  });
});

describe('parseAgentUrls', () => {
  it('maps each agent to its peer url', () => {
    const urls = parseAgentUrls(INFOS);
    expect(urls.get(agentCoreOf(BOB))).toBe(`https://relay-b.example/${BOB_NODE}`);
    expect(urls.size).toBe(2);
  });
  it('skips tombstones, agents with no url and entries that do not parse', () => {
    const urls = parseAgentUrls([
      info('VLziPBuxl72jE6Ea-TUiTLNgyZ_WgD_NbSml00nIs0Y', 'https://x/y', { isTombstone: true }),
      info('byGDRH7934gd4l22_P9XCAVsV4fiBSg0KIbcsrxAjEg', null),
      'not json',
      JSON.stringify({ agentInfo: 'not json either' }),
    ]);
    expect(urls.size).toBe(0);
  });
  it('the newest entry for an agent wins', () => {
    const a = 'VLziPBuxl72jE6Ea-TUiTLNgyZ_WgD_NbSml00nIs0Y';
    const urls = parseAgentUrls([
      info(a, 'https://new/n', { createdAt: '300' }),
      info(a, 'https://old/o', { createdAt: '200' }),
    ]);
    expect(urls.get(agentCoreOf(BOB))).toBe('https://new/n');
  });
});

describe('NetworkStatsMonitor', () => {
  it('knows nothing before the first answer', () => {
    const { monitor } = setup();
    expect(monitor.forPeer(BOB)).toBeNull();
    expect(monitor.seat()).toBeNull();
  });

  it('gives a peer its connection, its relay host and the answer\'s age', async () => {
    const { monitor, advance } = setup();
    monitor.tick();
    await settle();
    advance(1200);
    expect(monitor.forPeer(BOB)).toEqual({
      relayHost: 'relay-b.example',
      ageMs: 1200,
      conn: { direct: true, sendBytes: 11628, recvBytes: 7147, openedAtS: 1796667349 },
    });
    expect(monitor.seat()).toEqual({ connections: 1, direct: 1, homeRelay: 'relay-a.example:8443', ageMs: 1200 });
  });

  it('a relayed connection reads direct: false', async () => {
    const { monitor } = setup({ stats: async () => stats({ is_direct: false }) as never });
    monitor.tick();
    await settle();
    expect(monitor.forPeer(BOB)?.conn?.direct).toBe(false);
    expect(monitor.seat()).toMatchObject({ connections: 1, direct: 0 });
  });

  it('a peer with a url and no connection has conn null; an unknown agent has no relay either', async () => {
    const { monitor } = setup({
      stats: async () => ({ transport_stats: { backend: 'iroh', peer_urls: [], connections: [] }, blocked_message_counts: {} }) as never,
    });
    monitor.tick();
    await settle();
    expect(monitor.forPeer(BOB)).toEqual({ relayHost: 'relay-b.example', ageMs: 0, conn: null });
    expect(monitor.forPeer('uhCAk' + 'Z'.repeat(48))).toEqual({ relayHost: null, ageMs: 0, conn: null });
    expect(monitor.seat()).toEqual({ connections: 0, direct: 0, homeRelay: null, ageMs: 0 });
  });

  it('asks at most once per refresh interval, and never while a request is open', async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const { monitor, advance } = setup({
      stats: () => { calls++; return new Promise(r => { release = () => r(stats() as never); }); },
    });
    monitor.tick();
    advance(NETWORK_STATS_REFRESH_MS * 3);
    monitor.tick();
    expect(calls).toBe(1);
    release!();
    await settle();
    monitor.tick();
    expect(calls).toBe(2);
    release!();
    await settle();
    advance(NETWORK_STATS_REFRESH_MS - 1);
    monitor.tick();
    expect(calls).toBe(2);
    advance(1);
    monitor.tick();
    expect(calls).toBe(3);
  });

  it('a source that rejects keeps the last answer, which ages', async () => {
    let fail = false;
    const { monitor, advance } = setup({
      stats: async () => { if (fail) throw new Error('refused'); return stats() as never; },
    });
    monitor.tick();
    await settle();
    fail = true;
    advance(NETWORK_STATS_REFRESH_MS);
    monitor.tick();
    await settle();
    expect(monitor.forPeer(BOB)?.ageMs).toBe(NETWORK_STATS_REFRESH_MS);
    expect(monitor.forPeer(BOB)?.conn?.sendBytes).toBe(11628);
  });

  it('a source that rejects from the start leaves nothing known', async () => {
    const { monitor } = setup({ stats: async () => { throw new Error('refused'); } });
    monitor.tick();
    await settle();
    expect(monitor.forPeer(BOB)).toBeNull();
  });
});

describe('describeLink', () => {
  const conn = { direct: false, sendBytes: 11628, recvBytes: 7147, openedAtS: 1796667349 };
  it('direct or relayed, the relay host, when it opened, bytes each way, the answer\'s age', () => {
    expect(describeLink({ conn, relayHost: 'relay-b.example', ageMs: 5 })).toBe(
      'direct=0 relay=relay-b.example open=1796667349 tx=11628 rx=7147 age=5',
    );
    expect(describeLink({ conn: { ...conn, direct: true }, relayHost: null, ageMs: 5 })).toMatch(/^direct=1 relay=- open=/);
    expect(describeLink({ conn: null, relayHost: 'relay-b.example', ageMs: 5 })).toBe('conn=none relay=relay-b.example age=5');
  });
});

describe('NetworkStatsMonitor.takeLinkLine', () => {
  const line = (direct: 0 | 1, age: number) => `direct=${direct} relay=relay-b.example open=1796667349 tx=11628 rx=7147 age=${age}`;

  it('gives a peer\'s link at once when it changes, and otherwise once per log interval', async () => {
    let direct = false;
    const { monitor, advance } = setup({ stats: async () => stats({ is_direct: direct }) as never });
    expect(monitor.takeLinkLine(BOB, 1)).toBeNull(); // nothing known yet
    monitor.tick();
    await settle();
    expect(monitor.takeLinkLine(BOB, 1)).toBe(line(0, 0));
    expect(monitor.takeLinkLine(BOB, 1)).toBeNull();

    // A change of direct, relay host or opening time is logged at once.
    direct = true;
    advance(NETWORK_STATS_REFRESH_MS);
    monitor.tick();
    await settle();
    expect(monitor.takeLinkLine(BOB, 1)).toBe(line(1, 0));

    // With no change: nothing until the interval has passed. The byte
    // counters are no change.
    advance(NETWORK_LINK_LOG_INTERVAL_MS - 1);
    expect(monitor.takeLinkLine(BOB, 1)).toBeNull();
    advance(1);
    expect(monitor.takeLinkLine(BOB, 1)).toBe(line(1, NETWORK_LINK_LOG_INTERVAL_MS));
    expect(monitor.takeLinkLine(BOB, 1)).toBeNull();
  });

  it('a bigger room waits longer, so any room adds under 6% of the diagnostic budget per export window', () => {
    expect(networkLinkLogIntervalMs(0)).toBe(NETWORK_LINK_LOG_INTERVAL_MS);
    expect(networkLinkLogIntervalMs(4)).toBe(NETWORK_LINK_LOG_INTERVAL_MS);
    expect(networkLinkLogIntervalMs(5)).toBe(2 * NETWORK_LINK_LOG_INTERVAL_MS);
    const worst = describeLink({
      conn: { direct: false, sendBytes: 2_000_000_000, recvBytes: 2_000_000_000, openedAtS: 1_796_667_349 },
      relayHost: 'a-long-relay-host-name.region.example.org:8443',
      ageMs: 12_345,
    });
    // 120 is the JSON wrapper of an event.
    const perLine = worst.length + 120;
    for (let peers = 1; peers <= 16; peers++) {
      const lines = peers * (DIAGNOSTIC_WINDOW_MS / networkLinkLogIntervalMs(peers));
      expect(perLine * lines, `${peers} peers`).toBeLessThan(DIAGNOSTIC_PAYLOAD_BUDGET_CHARS * 0.06);
    }
  });

  it('in a room of five the unchanged link waits two intervals', async () => {
    const { monitor, advance } = setup();
    monitor.tick();
    await settle();
    expect(monitor.takeLinkLine(BOB, 5)).not.toBeNull();
    advance(2 * NETWORK_LINK_LOG_INTERVAL_MS - 1);
    expect(monitor.takeLinkLine(BOB, 5)).toBeNull();
    advance(1);
    expect(monitor.takeLinkLine(BOB, 5)).not.toBeNull();
  });
});
