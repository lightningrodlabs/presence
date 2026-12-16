/**
 * LiveLinks: the owner of the iroh-live carrier's session, the endpoint
 * announcement and the audience. One session lives for one room visit.
 *
 * `start()` opens the session, announces our endpoint in the conversation
 * payload and starts publishing audio. `tick()` runs on the presence tick
 * and keeps the host's audience equal to the endpoint ids of the present
 * peers on our protocol. `stop()` closes the session. Subscriptions,
 * capture and playout come later (Tasks 11 to 14).
 *
 * `_liveLinks` is read by the store's `_signalsTargets` and
 * `_presentPeers`. Nothing writes it yet. Time comes from the injected
 * `now` only (`__tests__/no-ambient-clock.test.ts` pins this file).
 */
import { writable, type Writable } from '@holochain-open-dev/stores';
import type { LiveMediaApi, LiveSession } from './host/live-media';
import { liveEndpointOf, type LiveEndpointV1 } from './live-endpoint';
import { LIVE_VIDEO, computeLiveAudience } from './live-link-policy';
import type { PresenceLogger } from './logging';
import type { PeerRecord } from './peer-record';
import type { ConversationPayload } from './room/modules/conversation';
import type { LiveLink } from './transport/carrier-coverage';

export type LiveLinksBindings = {
  liveMedia: { api: LiveMediaApi; roomKey: string } | undefined;
  now: () => number;
  logger: Pick<PresenceLogger, 'logCustomMessage' | 'logAgentEvent'>;
  presentPeers: () => string[];
  peerPayload: (peer: string) => ConversationPayload | null;
  peerRecord: (peer: string) => PeerRecord | undefined;
  ensurePeerRecord: (peer: string) => PeerRecord;
  setPeerRecord: (peer: string, r: PeerRecord) => void;
  /** Writes `liveEndpoint` into our conversation payload, or removes it. */
  announce: (endpoint: LiveEndpointV1 | undefined) => void;
};

export class LiveLinks {
  /** The links by peer. Read by `_signalsTargets` and `_presentPeers`. */
  readonly _liveLinks: Writable<Record<string, LiveLink>> = writable({});

  private session: LiveSession | undefined;
  private announced: LiveEndpointV1 | undefined;
  /** Bumped by `stop()`, so a `start()` still waiting on the host knows it
   *  was stopped. */
  private generation = 0;
  /** The list last sent. Undefined after a rejected send, so the next tick
   *  sends again. */
  private lastAudience: string[] | undefined = [];

  constructor(private readonly b: LiveLinksBindings) {}

  /** Set while a session is open. */
  get sessionProtocol(): string | undefined {
    return this.session?.protocol;
  }

  /** The endpoint we announce, while a session is open. The store seeds
   *  the first conversation payload with it. */
  get endpoint(): LiveEndpointV1 | undefined {
    return this.announced;
  }

  private log(msg: string): void {
    this.b.logger.logCustomMessage(msg, this.b.now());
  }

  async start(): Promise<void> {
    const host = this.b.liveMedia;
    if (!host) return;
    const gen = this.generation;
    let session: LiveSession;
    try {
      session = await host.api.open({ roomKey: host.roomKey, video: LIVE_VIDEO });
    } catch (e) {
      this.log(`Live session open failed: ${errorText(e)}`);
      return;
    }
    if (gen !== this.generation) {
      await session.close().catch(() => {});
      return;
    }
    this.session = session;
    session.onLost(reason => {
      if (this.session !== session) return;
      this.log(`Live session lost: ${reason}`);
      this.session = undefined;
      this.announced = undefined;
      this.lastAudience = [];
      this.b.announce(undefined);
    });
    try {
      const origin = await session.origin();
      await session.setPublishing({ audio: true, video: false });
      if (gen !== this.generation || this.session !== session) return;
      this.announced = liveEndpointOf(session.protocol, origin);
      this.b.announce(this.announced);
    } catch (e) {
      if (gen !== this.generation || this.session !== session) return;
      this.log(`Live session open failed: ${errorText(e)}`);
      this.session = undefined;
      await session.close().catch(() => {});
    }
  }

  /** The presence tick: keeps the host's audience current. */
  tick(): void {
    const session = this.session;
    if (!session) return;
    const audience = computeLiveAudience({
      presentPeers: this.b.presentPeers(),
      endpointOf: peer => this.b.peerPayload(peer)?.liveEndpoint ?? null,
      sessionProtocol: session.protocol,
    });
    if (this.lastAudience && sameList(this.lastAudience, audience)) return;
    this.lastAudience = audience;
    session.setAudience(audience).catch(e => {
      this.log(`Live audience failed: ${errorText(e)}`);
      if (this.lastAudience === audience) this.lastAudience = undefined;
    });
  }

  async stop(): Promise<void> {
    this.generation++;
    const session = this.session;
    this.session = undefined;
    this.announced = undefined;
    this.lastAudience = [];
    if (!session) return;
    try {
      await session.close();
    } catch (e) {
      this.log(`Live session close failed: ${errorText(e)}`);
    }
  }
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
