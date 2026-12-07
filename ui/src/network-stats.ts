/**
 * What the conductor says about its connection to each peer
 * (2026-12-07): direct or through a relay server, the bytes each way,
 * and the peer's relay host.
 *
 * Why: in the 2026-12-07 field log signals voice from one seat reached
 * another 0.5 to 4 s late in one direction only, and nothing in the
 * export said whether that connection was relayed, or where the bytes
 * waited. Each peer's link is now logged as a `NetworkLink` event
 * (`describeLink`), when it changes and every
 * `networkLinkLogIntervalMs`, and the seat's stats record
 * (`carrier-stats-log.ts`) counts the connections. The per-peer stats
 * record has no room for it: it fills the diagnostic budget at four
 * peers. Two ends of one connection can be compared: our `tx` against
 * their `rx`.
 *
 * Source: `AppClient.dumpNetworkStats` and `AppClient.agentInfo`. A
 * connection is found for an agent through the agent's peer url: the
 * url's last path segment is the connection's `pub_key`, and the url's
 * host is the agent's relay (checked against two Holochain 0.7.1
 * conductors, iroh transport; the fixture in the test is their output).
 *
 * Declared measure: the byte and message counts are the whole
 * connection, so they include gossip and every other cell the two
 * conductors share, not only this room's signals.
 *
 * Reporting only. Nothing here is a liveness predicate or feeds a
 * decision. What retires it: the cause of the slow direction being
 * found, the same trigger as the lateness probe (`loop-lag.ts`).
 */

/** The two conductor reads, as the store's deps record supplies them. */
export type NetworkSource = {
  stats(): Promise<{
    transport_stats: {
      peer_urls: string[];
      connections: Array<{
        pub_key: string;
        send_bytes: number;
        recv_bytes: number;
        opened_at_s: number;
        is_direct: boolean;
      }>;
    };
  }>;
  /** Encoded agent infos for this room's DNA. */
  agentInfos(): Promise<string[]>;
};

export type PeerConnectionStats = {
  /** False while the connection runs through a relay server. */
  direct: boolean;
  sendBytes: number;
  recvBytes: number;
  /** UNIX seconds, the conductor's clock. */
  openedAtS: number;
};

export type PeerNetwork = {
  /** Null: the conductor lists no connection to this peer. */
  conn: PeerConnectionStats | null;
  /** The host of the peer's url, which is its relay. Null: no agent info. */
  relayHost: string | null;
  /** How old the conductor's answer is. */
  ageMs: number;
};

export type SeatNetwork = {
  connections: number;
  direct: number;
  /** The host of our own peer url. */
  homeRelay: string | null;
  ageMs: number;
};

/**
 * How often the conductor is asked. A reporting cadence, NOT a liveness
 * threshold: half the stats record interval, so a record's answer is at
 * most about one interval old.
 */
export const NETWORK_STATS_REFRESH_MS = 5_000;

/**
 * The part of an agent key that a holo hash (39 bytes: 3 of prefix, the
 * 32-byte key, 4 of location) and a kitsune agent id (the 32-byte key)
 * share in base64url: 42 characters, 252 of the key's 256 bits. In a
 * holo hash string they follow the `u` and the 4 characters of the
 * prefix. The 43rd character differs between the two forms because of
 * what follows the key.
 */
export function agentCoreOf(agent: string): string {
  return agent.length > 43 ? agent.slice(5, 47) : agent.slice(0, 42);
}

/** Agent core to peer url, from encoded agent infos. The newest entry
 *  for an agent wins. Tombstones and entries with no url are skipped. */
export function parseAgentUrls(infos: string[]): Map<string, string> {
  const best = new Map<string, { url: string; createdAt: number }>();
  for (const encoded of infos) {
    try {
      const inner = JSON.parse(JSON.parse(encoded).agentInfo);
      if (inner.isTombstone || typeof inner.url !== 'string' || typeof inner.agent !== 'string') continue;
      const createdAt = Number(inner.createdAt) || 0;
      const core = agentCoreOf(inner.agent);
      const prev = best.get(core);
      if (!prev || createdAt > prev.createdAt) best.set(core, { url: inner.url, createdAt });
    } catch {
      // An entry that does not parse says nothing.
    }
  }
  return new Map([...best].map(([core, b]) => [core, b.url]));
}

/**
 * How often a peer's link is logged when nothing about it changed. A
 * reporting cadence sized against the diagnostic export (pinned in the
 * test), NOT a liveness threshold.
 */
export const NETWORK_LINK_LOG_INTERVAL_MS = 60_000;

/** The interval for a room with `peers` other people: one base interval
 *  per four peers, as the stats record does. */
export function networkLinkLogIntervalMs(peers: number): number {
  return NETWORK_LINK_LOG_INTERVAL_MS * Math.max(1, Math.ceil(peers / 4));
}

/**
 * One peer's link as a log line: direct or relayed (`direct=0` means a
 * relay server carries it), the host of the peer's url (its relay), when
 * the connection opened (UNIX seconds), the bytes each way on the whole
 * connection since then, and how old the conductor's answer is.
 */
export function describeLink(net: PeerNetwork): string {
  const relay = `relay=${net.relayHost ?? '-'}`;
  return net.conn
    ? `direct=${net.conn.direct ? 1 : 0} ${relay} open=${net.conn.openedAtS} tx=${net.conn.sendBytes} rx=${net.conn.recvBytes} age=${net.ageMs}`
    : `conn=none ${relay} age=${net.ageMs}`;
}

/** The part of a link that is the same from one answer to the next. */
const linkIdentity = (net: PeerNetwork): string =>
  net.conn ? `${net.conn.direct}|${net.relayHost}|${net.conn.openedAtS}` : `none|${net.relayHost}`;

function splitPeerUrl(url: string): { host: string | null; key: string } {
  const key = url.slice(url.lastIndexOf('/') + 1);
  try {
    return { host: new URL(url).host || null, key };
  } catch {
    return { host: null, key };
  }
}

export type NetworkStatsBindings = {
  /** The store's clock. */
  now: () => number;
  source: NetworkSource;
};

export class NetworkStatsMonitor {
  private _answer: {
    at: number;
    urls: Map<string, string>;
    conns: Map<string, PeerConnectionStats>;
    homeRelay: string | null;
  } | null = null;
  private _askedAt: number | null = null;
  private readonly _reported = new Map<string, { identity: string; at: number }>();
  private _open = false;

  constructor(private readonly bindings: NetworkStatsBindings) {}

  /** Called on every presence tick. Asks the conductor when a refresh
   *  interval has passed and no request is open. Never throws. */
  tick(): void {
    const now = this.bindings.now();
    if (this._open) return;
    if (this._askedAt !== null && now - this._askedAt < NETWORK_STATS_REFRESH_MS) return;
    this._askedAt = now;
    this._open = true;
    const { source } = this.bindings;
    const ask = <T>(read: () => Promise<T>): Promise<T> => {
      try {
        return read();
      } catch (e) {
        return Promise.reject(e);
      }
    };
    Promise.all([ask(() => source.stats()), ask(() => source.agentInfos())])
      .then(([stats, infos]) => {
        const t = stats.transport_stats;
        this._answer = {
          at: this.bindings.now(),
          urls: parseAgentUrls(infos),
          conns: new Map(
            t.connections.map(c => [
              c.pub_key,
              {
                direct: c.is_direct,
                sendBytes: c.send_bytes,
                recvBytes: c.recv_bytes,
                openedAtS: c.opened_at_s,
              },
            ]),
          ),
          homeRelay: t.peer_urls.length ? splitPeerUrl(t.peer_urls[0]).host : null,
        };
      })
      .catch(() => {
        // A host that refuses the call leaves the last answer, which ages.
      })
      .finally(() => {
        this._open = false;
      });
  }

  /** Null before the first answer. */
  forPeer(agent: string): PeerNetwork | null {
    const a = this._answer;
    if (!a) return null;
    const ageMs = this.bindings.now() - a.at;
    const url = a.urls.get(agentCoreOf(agent));
    if (!url) return { conn: null, relayHost: null, ageMs };
    const { host, key } = splitPeerUrl(url);
    return { conn: a.conns.get(key) ?? null, relayHost: host, ageMs };
  }

  /** The peer's link line (`describeLink`) when the link changed since
   *  the last line for the peer, or a log interval for a room of `peers`
   *  has passed; null otherwise and before the first answer. Called once
   *  per presence tick by the store, its one caller. */
  takeLinkLine(agent: string, peers: number): string | null {
    const net = this.forPeer(agent);
    if (!net) return null;
    const now = this.bindings.now();
    const identity = linkIdentity(net);
    const last = this._reported.get(agent);
    if (last && last.identity === identity && now - last.at < networkLinkLogIntervalMs(peers)) return null;
    this._reported.set(agent, { identity, at: now });
    return describeLink(net);
  }

  /** Null before the first answer. */
  seat(): SeatNetwork | null {
    const a = this._answer;
    if (!a) return null;
    let direct = 0;
    for (const c of a.conns.values()) if (c.direct) direct++;
    return { connections: a.conns.size, direct, homeRelay: a.homeRelay, ageMs: this.bindings.now() - a.at };
  }
}
