/**
 * LiveLinks: the owner of the iroh-live carrier's session, the endpoint
 * announcement, the audience, the subscriptions and the choice of media
 * carrier per peer. One session lives for one room visit.
 *
 * `start()` opens the session, announces our endpoint in the conversation
 * payload and starts publishing audio. `tick()` runs on the presence tick:
 * it keeps the host's audience equal to the endpoint ids of the present
 * peers on our protocol, and for each present peer and each peer we hold
 * a subscription to it picks the carrier to attempt (`attemptFor`) and
 * opens or closes the subscription (`decideLiveSubscription`). `stop()`
 * closes the session.
 *
 * A link has two halves: our receive state (`PeerRecord.liveRx`) and the
 * peer's report of its receive state of us, read from its pong
 * (`onPong`). Our half is `connected` only once the handle is connected
 * and an audio block arrived on it (`decideLiveRx`). `_liveLinks` holds
 * both halves. The send side and the carrier of the stats and the tile
 * (`decideCarrier`, transport/carrier-coverage.ts) count a link as live
 * only when both are connected. `_liveLinks` is read by the store's
 * `_signalsTargets` and `_presentPeers`. Playout keys on our half only
 * (`decideLivePlayout`, read here through `playsLive`).
 *
 * This class is the one executor of the `'live'` rows of
 * `closeCleanupPlan` (transport/close-cleanup-policy.ts). Pinned in the
 * `the live carrier` blocks of `__tests__/streams-store-wiring.test.ts`.
 * Time comes from the injected `now` only
 * (`__tests__/no-ambient-clock.test.ts` pins this file).
 */
import { get, writable, type Writable } from '@holochain-open-dev/stores';
import type {
  LiveMediaApi,
  LivePublishStats,
  LiveSession,
  LiveState,
  LiveSubscription,
  RawVideoFrame,
} from './host/live-media';
import {
  liveEndpointOf,
  originOf,
  parseLiveRx,
  type LiveEndpointV1,
  type LiveRxState,
  type MediaPreference,
} from './live-endpoint';
import {
  LIVE_VIDEO,
  LIVE_VIEW_MAX_HEIGHT,
  computeLiveAudience,
  decideLiveFrozen,
  decideLiveRx,
  decideLiveSubscription,
  foldLiveSubState,
  formatLiveLinkLine,
  liveRxReport,
} from './live-link-policy';
import { decideLivePublishing, type LiveSender } from './live-capture';
import type { LiveAudioOut } from './live-playout';
import type { PresenceLogger } from './logging';
import { resetPeerRecord, type PeerRecord, type PeerRecordResetArm } from './peer-record';
import type { ConversationPayload } from './room/modules/conversation';
import { MEDIA_LIVE_WINDOW_MS } from './presence-policy';
import type { PeerLinkSnapshot } from './types';
import {
  decideCarrier,
  decideLiveEligibility,
  decideLivePlayout,
  decideMediaAttempt,
  type LiveLink,
  type WebrtcSlot,
} from './transport/carrier-coverage';
import {
  closeCleanupPlan,
  type CloseCleanupOutcome,
  type CloseCleanupVia,
} from './transport/close-cleanup-policy';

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
  /** Is our own conversation module active? */
  conversationActive: () => boolean;
  /** Is media off for this link: the global switch, our per-peer switch,
   *  or the peer's own `webrtcDisabled`. */
  mediaDisabledWith: (peer: string) => boolean;
  /** `decideWebrtcEligibility` with `attempt: 'webrtc'`: may WebRTC carry
   *  this link if it is the carrier we attempt? */
  webrtcEligibleIgnoringAttempt: (peer: string) => boolean;
  myPreference: () => MediaPreference;
  /** Closes the WebRTC media connection (the store's `disconnectFromPeerVideo`). */
  closeWebrtc: (peer: string, reason: string) => void;
  /** The peer's `_openConnections` entry. */
  webrtcSlot: (peer: string) => WebrtcSlot | undefined;
  /** Sends this peer a pong now (the store's immediate pong). Does not
   *  wait for the send, and logs a failed one. */
  sendPong: (peer: string) => void;
  /** The send path (`live-capture.ts`). */
  sender: LiveSender;
  /** Plays received audio (`live-playout.ts`). */
  audioOut: LiveAudioOut;
  /** `mic.wanted || mic.includeSystemAudio`: is there a microphone output
   *  to send? It chooses the audio source only, never whether audio goes. */
  micOutputWanted: () => boolean;
  /** Camera wanted and its capture live. */
  cameraWantedAndLive: () => boolean;
};

export class LiveLinks {
  /** The links by peer, both halves. Read by `_signalsTargets` and
   *  `_presentPeers`. A peer with neither half has no entry. */
  readonly _liveLinks: Writable<Record<string, LiveLink>> = writable({});

  private session: LiveSession | undefined;
  private announced: LiveEndpointV1 | undefined;
  /** Bumped by `stop()`, so a `start()` still waiting on the host knows it
   *  was stopped. */
  private generation = 0;
  /** The generation of an open still waiting on the host. */
  private opening: number | undefined;
  /** The list last sent, or in flight. Undefined after a rejected send,
   *  so the next tick sends again. */
  private sentAudience: string[] | undefined = [];
  /** The newest list a tick computed. */
  private wantedAudience: string[] = [];
  /** At most one `setAudience` in flight: two could complete out of order
   *  and leave the host with an old list. */
  private audienceInFlight = false;
  /** Peers we hold a subscription handle for. */
  private readonly subscribed = new Set<string>();
  /** Peers whose carrier was live at the last check, for `CarrierSwitch`. */
  private readonly liveCarried = new Set<string>();
  /** Peers whose live media we played at the last check: leaving the set
   *  drops the playout. */
  private readonly playing = new Set<string>();
  /** The `moduleStatesAt` of the pong whose report of the peer half was
   *  last applied, by peer. An older pong is not applied. */
  private readonly peerRxAt = new Map<string, number>();
  /** The `LiveLink` line last logged, by peer: one line per change. */
  private readonly loggedLink = new Map<string, string>();
  /** Our receive half as last reported to each peer, so a change is sent
   *  in a pong at once instead of at the peer's next ping. */
  private readonly reportedRx = new Map<string, LiveRxState>();
  /** The peers with a stats read in flight: one at a time per handle, so a
   *  read that never settles is not asked again and blocks no other peer. */
  private readonly statsInFlight = new Set<LiveSubscription>();
  /** The session's own stats as last read. Dropped when the session is
   *  lost or stopped. Reporting only: nothing decides from it. */
  private sessionStats: LivePublishStats | undefined;
  /** One stats read at a time per session: a read that never settles is
   *  not asked again, blocks nothing, and does not hold up a later session. */
  private readonly sessionStatsInFlight = new Set<LiveSession>();
  /** The `video` we last told the host to publish. */
  private publishedVideo = false;
  /** The sender holds capture state that `stop()` of it must clear. */
  private senderActive = false;
  /** The page's video listeners, one set per peer. They outlive a handle:
   *  a replaced subscription feeds the same listeners. */
  private readonly videoListeners = new Map<string, Set<(frame: RawVideoFrame) => void>>();

  constructor(private readonly b: LiveLinksBindings) {}

  /** Set while a session is open. */
  get sessionProtocol(): string | undefined {
    return this.session?.protocol;
  }

  /** The session's stats from the last successful poll, if a session is open. */
  get publishStats(): LivePublishStats | undefined {
    return this.sessionStats;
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
    if (this.session || this.opening === this.generation) return;
    const gen = this.generation;
    this.opening = gen;
    let session: LiveSession;
    try {
      session = await host.api.open({ roomKey: host.roomKey, video: LIVE_VIDEO });
    } catch (e) {
      this.log(`Live session open failed: ${errorText(e)}`);
      return;
    } finally {
      if (this.opening === gen) this.opening = undefined;
    }
    if (gen !== this.generation) {
      await session.close().catch(() => {});
      return;
    }
    this.session = session;
    this.publishedVideo = false;
    session.onLost(reason => {
      if (this.session !== session) return;
      this.log(`Live session lost: ${reason}`);
      this.session = undefined;
      this.sessionStats = undefined;
      this.stopSender();
      this.announced = undefined;
      this.resetAudience();
      this.b.announce(undefined);
      this.onLost();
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

  /** The presence tick: the audience, then the carrier and the
   *  subscription of each present or subscribed peer. */
  tick(): void {
    if (!this.b.liveMedia) return;
    const session = this.session;
    // A sync throw in one step is logged and stops no other step and no
    // other peer (M2).
    if (session) {
      try {
        this.wantedAudience = computeLiveAudience({
          presentPeers: this.b.presentPeers(),
          endpointOf: peer => this.b.peerPayload(peer)?.liveEndpoint ?? null,
          sessionProtocol: session.protocol,
        });
        this.sendAudience(session);
      } catch (e) {
        this.log(`Live audience failed: ${errorText(e)}`);
      }
    }
    const peers = new Set([...this.b.presentPeers(), ...this.subscribed]);
    for (const peer of peers) {
      try {
        this.driveSubscription(peer);
      } catch (e) {
        this.log(`Live tick failed [${peer.slice(0, 8)}]: ${errorText(e)}`);
      }
    }
    this.reconcileSender();
  }

  /** The end of the tick, and the camera and microphone gestures
   *  (`videoOn`, `videoOff`, `audioOn`, `audioOff` in streams-store.ts):
   *  decide what we publish and tell the host and the send path. Capture
   *  runs only while a present peer attempts live. */
  reconcileSender(): void {
    if (!this.b.liveMedia) return;
    const session = this.session;
    if (!session) {
      this.stopSender();
      return;
    }
    const decision = decideLivePublishing({
      sessionOpen: true,
      anyLiveAttempt: this.b
        .presentPeers()
        .some(peer => this.b.peerRecord(peer)?.mediaAttempt === 'live'),
      micOutputWanted: this.b.micOutputWanted(),
      cameraWantedAndLive: this.b.cameraWantedAndLive(),
    });
    if (decision.video !== this.publishedVideo) {
      this.publishedVideo = decision.video;
      session.setPublishing({ audio: true, video: decision.video }).catch(e => {
        // Asked again when the answer next changes.
        if (this.session === session) this.publishedVideo = !decision.video;
        this.log(`Live setPublishing failed: ${errorText(e)}`);
      });
    }
    this.senderActive = true;
    try {
      this.b.sender.reconcile(
        { audio: decision.audio, audioSource: decision.audioSource, video: decision.video },
        session,
      );
    } catch (e) {
      // Asked again at the next tick or gesture (M2).
      this.log(`Live sender failed: ${errorText(e)}`);
    }
  }

  private stopSender(): void {
    if (!this.senderActive) return;
    this.senderActive = false;
    this.b.sender.stop();
  }

  async stop(): Promise<void> {
    this.generation++;
    const session = this.session;
    this.session = undefined;
    this.sessionStats = undefined;
    this.stopSender();
    this.announced = undefined;
    this.resetAudience();
    for (const peer of this.subscribed) {
      const rec = this.b.peerRecord(peer);
      this.closeHandle(peer, rec?.liveSub);
      if (rec) this.b.setPeerRecord(peer, resetPeerRecord(rec, 'live-close'));
      this.dropPlayout(peer);
    }
    this.subscribed.clear();
    this.liveCarried.clear();
    this.playing.clear();
    this.peerRxAt.clear();
    this.reportedRx.clear();
    this._liveLinks.set({});
    if (!session) return;
    try {
      await session.close();
    } catch (e) {
      this.log(`Live session close failed: ${errorText(e)}`);
    }
  }

  /**
   * Which media carrier to attempt with this peer (`decideMediaAttempt`).
   * Forgets the ended marks when the decision says so, and stores the
   * answer in `PeerRecord.mediaAttempt`. When the attempt moves from
   * WebRTC to iroh-live while a WebRTC slot exists, that slot is closed
   * with reason `attempt-live`.
   */
  attemptFor(peer: string): 'webrtc' | 'live' | 'none' {
    const rec = this.b.ensurePeerRecord(peer);
    const payload = this.b.peerPayload(peer);
    const liveEligible = decideLiveEligibility({
      hostHasSeam: !!this.b.liveMedia,
      sessionProtocol: this.session?.protocol,
      conversationActive: this.b.conversationActive(),
      mediaDisabled: this.b.mediaDisabledWith(peer),
      peerEndpoint: payload?.liveEndpoint ?? null,
    }).eligible;
    const decision = decideMediaAttempt({
      myPreference: this.b.myPreference(),
      peerPreference: payload?.mediaPreference,
      webrtcEligible: this.b.webrtcEligibleIgnoringAttempt(peer),
      liveEligible,
      ended: rec.mediaEnded,
      peerLiveRx: rec.livePeerRx,
    });
    const previous = rec.mediaAttempt;
    if (decision.clearEnded || previous !== decision.attempt) {
      const next: PeerRecord = { ...rec, mediaAttempt: decision.attempt };
      if (decision.clearEnded) {
        next.mediaEnded = { webrtc: false, live: false };
        // Our failed receive half is an ended mark too: without clearing
        // it, `decideLiveSubscription` holds `failed-awaiting-attempt` and
        // a restarted live attempt never subscribes again.
        if (next.liveRx === 'failed' && next.liveSub === undefined) next.liveRx = undefined;
      }
      this.b.setPeerRecord(peer, next);
      if (next.liveRx !== rec.liveRx) this.publish(peer, 'attempt-restart', true);
      else this.logLink(peer);
    }
    if (previous === 'webrtc' && decision.attempt === 'live' && this.b.webrtcSlot(peer)) {
      this.b.closeWebrtc(peer, 'attempt-live');
    }
    return decision.attempt;
  }

  /**
   * The track-health poll for live links, called by the ping cycle without
   * waiting. For each peer with a handle: the frozen-link decision runs
   * first, from the block stamps and the subscribe time, so a stats read
   * that never settles cannot hold it back. Then, for a connected half,
   * the stats read starts, one in flight per handle. The returned promise settles when the reads started here
   * have.
   */
  async checkHealth(): Promise<void> {
    const reads: Promise<void>[] = [];
    if (this.session) reads.push(this.readSessionStats(this.session));
    for (const peer of [...this.subscribed]) {
      // A throw for one peer is logged and does not stop the others.
      try {
        const rec = this.b.peerRecord(peer);
        const sub = rec?.liveSub;
        if (!rec || !sub) continue;
        if (this.checkFrozen(peer, rec)) continue;
        if (rec.liveRx === 'connected') reads.push(this.readStats(peer, sub));
      } catch (e) {
        this.log(`Live health check failed [${peer.slice(0, 8)}]: ${errorText(e)}`);
      }
    }
    await Promise.all(reads);
  }

  /** Runs the frozen rule. True if it tore the link down. */
  private checkFrozen(peer: string, rec: PeerRecord): boolean {
    // Audio is the link's heartbeat (`decideLiveFrozen`'s docblock). Video
    // is not a liveness signal: stale video never tears a link down.
    const decision = decideLiveFrozen({
      rx: rec.liveRx,
      subscribedAtMs: rec.liveSubscribedAtMs,
      connectedSinceMs: rec.liveConnectedSinceMs,
      lastAudioMs: rec.liveLastAudioMs,
      staleCycles: rec.liveStaleCycles,
      now: this.b.now(),
      windowMs: MEDIA_LIVE_WINDOW_MS,
    });
    switch (decision.action) {
      case 'ok':
      case 'count':
        if (decision.staleCycles !== rec.liveStaleCycles) {
          this.b.setPeerRecord(peer, { ...rec, liveStaleCycles: decision.staleCycles });
        }
        return false;
      case 'teardown':
        this.b.logger.logAgentEvent({
          agent: peer,
          timestamp: this.b.now(),
          event: 'LiveFrozen',
          detail: decision.reason,
        });
        this.b.setPeerRecord(peer, { ...rec, mediaEnded: { ...rec.mediaEnded, live: true } });
        this.runRow(peer, 'stale-teardown', 'live');
        return true;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  }

  private async readSessionStats(session: LiveSession): Promise<void> {
    if (this.sessionStatsInFlight.has(session)) return;
    this.sessionStatsInFlight.add(session);
    try {
      const stats = await session.stats();
      // A session that was lost or stopped meanwhile has no say.
      if (this.session === session) this.sessionStats = stats;
    } catch {
      // A failed read keeps the old value.
    } finally {
      this.sessionStatsInFlight.delete(session);
    }
  }

  private async readStats(peer: string, sub: LiveSubscription): Promise<void> {
    if (this.statsInFlight.has(sub)) return;
    this.statsInFlight.add(sub);
    try {
      const stats = await sub.stats();
      const rec = this.b.peerRecord(peer);
      // A handle that was replaced or closed meanwhile has no say.
      if (rec?.liveSub === sub) this.b.setPeerRecord(peer, { ...rec, liveStats: stats });
    } catch {
      // A failed read keeps the old value.
    } finally {
      this.statsInFlight.delete(sub);
    }
  }

  /** Folds the peer's report of its receive state of us, from its pong.
   *  `ownLink` is remote input, so `liveRx` is read through `parseLiveRx`.
   *  `at` is the pong's `moduleStatesAt`: a pong older than the last one
   *  applied is not applied, so a reordered pong cannot bring back an old
   *  half. A pong with no stamp is applied. */
  onPong(peer: string, ownLink: PeerLinkSnapshot | undefined, at?: number): void {
    if (at !== undefined) {
      const last = this.peerRxAt.get(peer);
      if (last !== undefined && at < last) return;
      this.peerRxAt.set(peer, at);
    }
    const peerRx = parseLiveRx((ownLink as { liveRx?: unknown } | undefined)?.liveRx);
    const rec = this.b.peerRecord(peer);
    if (rec?.livePeerRx === peerRx) return;
    const r = rec ?? this.b.ensurePeerRecord(peer);
    this.b.setPeerRecord(peer, { ...r, livePeerRx: peerRx });
    this.publish(peer, `peer-rx=${peerRx ?? 'none'}`, true);
  }

  /** The peer-leave rows of `closeCleanupPlan`. */
  onPeerLeave(peer: string): void {
    this.peerRxAt.delete(peer);
    const outcome: CloseCleanupOutcome = this.b.peerRecord(peer)?.liveSub ? 'live' : 'no-slot';
    this.runRow(peer, 'peer-leave', outcome);
  }

  liveLinkFor(peer: string): LiveLink | undefined {
    return get(this._liveLinks)[peer];
  }

  /** Our receive half as we report it in the pong link snapshot. */
  liveRxReportFor(peer: string): LiveRxState | undefined {
    return liveRxReport({ rx: this.b.peerRecord(peer)?.liveRx });
  }

  // -------------------------------------------------------------------------

  private sendAudience(session: LiveSession): void {
    if (this.audienceInFlight) return;
    const list = this.wantedAudience;
    if (this.sentAudience && sameList(this.sentAudience, list)) return;
    this.sentAudience = list;
    this.audienceInFlight = true;
    let sent: Promise<{ skipped: string[] }>;
    try {
      sent = session.setAudience(list);
    } catch (e) {
      // A sync throw goes the way of a rejection: logged, sent again (M2).
      sent = Promise.reject(e);
    }
    sent.then(
      ({ skipped }) => {
        if (this.session !== session) return;
        this.audienceInFlight = false;
        // The host skips an id it cannot parse and admits the rest
        // (`Session::set_audience`, crates/weave-live/src/session.rs).
        if (skipped.length > 0) {
          this.log(`Live audience skipped: ${skipped.map(id => id.slice(0, 8)).join(' ')}`);
        }
        // A tick may have computed a newer list meanwhile.
        this.sendAudience(session);
      },
      e => {
        if (this.session !== session) return;
        this.audienceInFlight = false;
        this.log(`Live audience failed: ${errorText(e)}`);
        if (this.sentAudience === list) this.sentAudience = undefined;
      },
    );
  }

  private resetAudience(): void {
    this.sentAudience = [];
    this.wantedAudience = [];
    this.audienceInFlight = false;
  }

  private driveSubscription(peer: string): void {
    const attempt = this.attemptFor(peer);
    const rec = this.b.ensurePeerRecord(peer);
    const endpoint = this.b.peerPayload(peer)?.liveEndpoint;
    const action = decideLiveSubscription({
      sessionOpen: this.session !== undefined,
      attempt,
      peerEndpointId: endpoint?.endpointId,
      subEndpointId: rec.liveSubEndpointId,
      rx: rec.liveRx,
    });
    switch (action.action) {
      case 'subscribe':
        if (endpoint) this.subscribe(peer, endpoint);
        break;
      case 'resubscribe':
        this.closeSubscription(peer, action.reason);
        if (endpoint) this.subscribe(peer, endpoint);
        break;
      case 'close':
        this.closeSubscription(peer, action.reason);
        break;
      case 'hold':
        break;
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  }

  private subscribe(peer: string, endpoint: LiveEndpointV1): void {
    const session = this.session;
    if (!session) return;
    const sub = session.subscribe(originOf(endpoint), { maxHeight: LIVE_VIEW_MAX_HEIGHT });
    this.subscribed.add(peer);
    const rec = this.b.ensurePeerRecord(peer);
    this.b.setPeerRecord(peer, {
      ...rec,
      liveSub: sub,
      liveSubEndpointId: endpoint.endpointId,
      liveSubscribedAtMs: this.b.now(),
      liveRx: 'connecting',
    });
    this.publish(peer, 'subscribe', true);
    // Registered after the record holds the handle, so an event the host
    // delivers at once finds it current.
    sub.on('state', state => this.onSubState(peer, sub, state));
    sub.on('audio', samples => {
      if (!this.stamp(peer, sub, 'liveLastAudioMs')) return;
      // The stamp is the link's heartbeat. The first block makes our half
      // connected (`decideLiveRx`).
      if (this.b.peerRecord(peer)?.liveRx !== 'connected') this.applyRx(peer);
      // Playing waits for the playout rule: another carrier plays this
      // peer's audio otherwise.
      if (!this.playsLive(peer)) return;
      try {
        this.b.audioOut.play(peer, samples);
      } catch (e) {
        this.log(`Live audio playout failed [${peer.slice(0, 8)}]: ${errorText(e)}`);
      }
    });
    sub.on('video', frame => {
      if (!this.stamp(peer, sub, 'liveLastVideoMs')) return;
      if (!this.playsLive(peer)) return;
      const listeners = this.videoListeners.get(peer);
      if (!listeners) return;
      // One listener's failure stops no other and not the stamp above.
      for (const cb of [...listeners]) {
        try {
          cb(frame);
        } catch (e) {
          this.log(`Live video listener failed [${peer.slice(0, 8)}]: ${errorText(e)}`);
        }
      }
    });
  }

  /** Do we play this peer's live media (`decideLivePlayout`)? The ONE
   *  read of the playout rule: live audio, live frames, the store's
   *  `livePlayoutFor` and the signals voice mute all come here. */
  playsLive(peer: string): boolean {
    return decideLivePlayout({
      rx: this.b.peerRecord(peer)?.liveRx,
      webrtcSlot: this.b.webrtcSlot(peer),
    }).play;
  }

  /**
   * The page's listener for this peer's video frames. The frame is valid
   * only during the call. Returns the release.
   */
  onVideo(peer: string, cb: (frame: RawVideoFrame) => void): () => void {
    let set = this.videoListeners.get(peer);
    if (!set) {
      set = new Set();
      this.videoListeners.set(peer, set);
    }
    set.add(cb);
    return () => {
      const current = this.videoListeners.get(peer);
      current?.delete(cb);
      if (current?.size === 0) this.videoListeners.delete(peer);
    };
  }

  /** Our own close of the handle: `live-close`, not a table row. */
  private closeSubscription(peer: string, reason: string): void {
    const rec = this.b.peerRecord(peer);
    if (!rec) return;
    this.closeHandle(peer, rec.liveSub);
    this.subscribed.delete(peer);
    this.b.setPeerRecord(peer, resetPeerRecord(rec, 'live-close'));
    this.dropPlayout(peer);
    this.publish(peer, reason, true);
  }

  /** Per block and per frame: one record write, no store publish. A handle
   *  that is no longer the record's current one stamps nothing and the
   *  caller plays and paints nothing: the answer says whether it was. */
  private stamp(
    peer: string,
    sub: LiveSubscription,
    field: 'liveLastAudioMs' | 'liveLastVideoMs',
  ): boolean {
    const rec = this.b.peerRecord(peer);
    if (rec?.liveSub !== sub) return false;
    this.b.setPeerRecord(peer, { ...rec, [field]: this.b.now() });
    return true;
  }

  private onSubState(peer: string, sub: LiveSubscription, state: LiveState): void {
    if (this.b.peerRecord(peer)?.liveSub !== sub) {
      // The `close-event/superseded` row: nothing to do. This covers a
      // replaced handle and a handle left behind by `stop()`, `onLost` or
      // a peer leave, so a late event writes nothing.
      return;
    }
    const ev = foldLiveSubState(state);
    switch (ev.action) {
      case 'set-rx': {
        const rec = this.b.ensurePeerRecord(peer);
        const handleConnected = ev.rx === 'connected';
        if (rec.liveHandleConnected !== handleConnected) {
          this.b.setPeerRecord(peer, { ...rec, liveHandleConnected: handleConnected });
        }
        this.applyRx(peer);
        break;
      }
      case 'fail': {
        this.log(`Live subscription failed [${peer.slice(0, 8)}]: ${ev.reason}`);
        const rec = this.b.ensurePeerRecord(peer);
        this.b.setPeerRecord(peer, { ...rec, mediaEnded: { ...rec.mediaEnded, live: true } });
        this.runRow(peer, 'close-event', 'live');
        break;
      }
      case 'ignore':
        break;
      default: {
        const exhaustive: never = ev;
        return exhaustive;
      }
    }
  }

  /** Writes our receive half from the handle state and the first audio
   *  block (`decideLiveRx`), and publishes a change. */
  private applyRx(peer: string): void {
    const rec = this.b.peerRecord(peer);
    if (!rec?.liveSub) return;
    const rx = decideLiveRx({
      handleConnected: rec.liveHandleConnected === true,
      audioArrived: rec.liveLastAudioMs !== undefined,
    }).rx;
    if (rec.liveRx === rx) return;
    this.b.setPeerRecord(peer, {
      ...rec,
      liveRx: rx,
      // Written with the state: `decideLiveFrozen` reads a link with no
      // stamp as not stale.
      ...(rx === 'connected' ? { liveConnectedSinceMs: this.b.now() } : {}),
    });
    this.publish(peer, `rx=${rx}`, true);
  }

  /** Closes a handle. A throw is logged, so the caller still clears the
   *  record and, in `stop()`, still closes the session (M3). */
  private closeHandle(peer: string, sub: LiveSubscription | undefined): void {
    try {
      sub?.close();
    } catch (e) {
      this.log(`Live subscription close failed [${peer.slice(0, 8)}]: ${errorText(e)}`);
    }
  }

  /** Executes one `'live'` row of `closeCleanupPlan`. `closeTransport`
   *  closes the subscription, `clearSlot` deletes the `_liveLinks` entry. */
  private runRow(peer: string, via: CloseCleanupVia, outcome: CloseCleanupOutcome): void {
    const plan = closeCleanupPlan({ target: 'live', via, outcome });
    if (plan.closeTransport === 'before-slot-clear') {
      this.closeHandle(peer, this.b.peerRecord(peer)?.liveSub);
    }
    if (plan.clearSlot) {
      this._liveLinks.update(links => {
        if (!(peer in links)) return links;
        const next = { ...links };
        delete next[peer];
        return next;
      });
    }
    if (plan.recordReset !== 'none') this.resetRecord(peer, plan.recordReset);
    if (!this.b.peerRecord(peer)?.liveSub) {
      this.subscribed.delete(peer);
      this.dropPlayout(peer);
    }
    this.publish(peer, plan.reason, plan.emitCarrierSwitch);
  }

  private resetRecord(peer: string, arm: PeerRecordResetArm): void {
    const rec = this.b.peerRecord(peer);
    if (rec) this.b.setPeerRecord(peer, resetPeerRecord(rec, arm));
  }

  /** The host ended the session: every link with a handle failed. */
  private onLost(): void {
    const failed = [...this.subscribed];
    for (const peer of failed) {
      const rec = this.b.peerRecord(peer);
      if (!rec) continue;
      this.b.setPeerRecord(
        peer,
        resetPeerRecord({ ...rec, mediaEnded: { ...rec.mediaEnded, live: true } }, 'live-fail'),
      );
      this.dropPlayout(peer);
    }
    this.subscribed.clear();
    this.playing.clear();
    this._liveLinks.set({});
    for (const peer of failed) this.reportRx(peer);
    for (const peer of [...this.liveCarried]) this.checkCarrier(peer, 'session-lost', true);
  }

  /** Writes the peer's two halves to `_liveLinks`, then logs a carrier
   *  switch if the link crossed into or out of live. */
  private publish(peer: string, reason: string, emitSwitch: boolean): void {
    const rec = this.b.peerRecord(peer);
    const link: LiveLink | undefined =
      rec && (rec.liveRx !== undefined || rec.livePeerRx !== undefined)
        ? { rx: rec.liveRx, peerRx: rec.livePeerRx }
        : undefined;
    const current = get(this._liveLinks)[peer];
    if (current?.rx !== link?.rx || current?.peerRx !== link?.peerRx || !current !== !link) {
      this._liveLinks.update(links => {
        const next = { ...links };
        if (link) next[peer] = link;
        else delete next[peer];
        return next;
      });
    }
    this.checkCarrier(peer, reason, emitSwitch);
    this.checkPlayout(peer);
    this.reportRx(peer);
    this.logLink(peer);
  }

  /** Logs a `LiveLink` line when the peer's (attempt, rx, peerRx) changed
   *  (`formatLiveLinkLine`), through the PresenceLogger pipeline. Only on
   *  a host with the live seam. */
  private logLink(peer: string): void {
    if (!this.b.liveMedia) return;
    const rec = this.b.peerRecord(peer);
    const line = formatLiveLinkLine({
      peer,
      attempt: rec?.mediaAttempt,
      rx: rec?.liveRx,
      peerRx: rec?.livePeerRx,
    });
    if (this.loggedLink.get(peer) === line) return;
    this.loggedLink.set(peer, line);
    this.log(line);
  }

  /** Leaving the playout rule drops the scheduled head, so none lingers
   *  under another carrier. */
  private checkPlayout(peer: string): void {
    if (this.playsLive(peer)) this.playing.add(peer);
    else if (this.playing.has(peer)) this.dropPlayout(peer);
  }

  /** The one drop of a peer's playout: once per leave of the playout. */
  private dropPlayout(peer: string): void {
    this.playing.delete(peer);
    this.b.audioOut.drop(peer);
  }

  /** Sends the peer a pong when our report of its broadcast changed: to a
   *  state, or cleared while the peer is still present. */
  private reportRx(peer: string): void {
    const rx = liveRxReport({ rx: this.b.peerRecord(peer)?.liveRx });
    if (this.reportedRx.get(peer) === rx) return;
    if (rx === undefined) {
      this.reportedRx.delete(peer);
      if (!this.b.presentPeers().includes(peer)) return;
    } else {
      this.reportedRx.set(peer, rx);
    }
    this.b.sendPong(peer);
  }

  private checkCarrier(peer: string, reason: string, emitSwitch: boolean): void {
    const slot = this.b.webrtcSlot(peer);
    const decision = decideCarrier({
      webrtcSlot: slot,
      liveLink: get(this._liveLinks)[peer],
      preference: this.b.myPreference(),
    });
    const was = this.liveCarried.has(peer);
    const is = decision.carrier === 'live';
    if (was === is) return;
    if (is) {
      this.liveCarried.add(peer);
      this.b.logger.logAgentEvent({
        agent: peer,
        timestamp: this.b.now(),
        event: 'CarrierSwitch',
        detail: `${slot?.connected ? 'webrtc' : 'signals'}->live`,
      });
      return;
    }
    this.liveCarried.delete(peer);
    if (!emitSwitch) return;
    this.b.logger.logAgentEvent({
      agent: peer,
      timestamp: this.b.now(),
      event: 'CarrierSwitch',
      detail: `live->${decision.carrier} reason="${reason}"`,
    });
  }
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
