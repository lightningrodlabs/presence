/**
 * RTCPeer — Thin wrapper around RTCPeerConnection.
 *
 * Replaces SimplePeer. Keeps RTCPeerConnection accessible and the FSM in control.
 * Implements the Perfect Negotiation pattern (W3C recommended).
 *
 * Does NOT provide:
 * - State management (FSM's job)
 * - Retry logic (ReconnectPolicy's job)
 * - Signal transport (injected as callback)
 */

import type {
  ConnectionConfig,
  Logger,
  RTCPeerEvent,
  RTCPeerEventHandler,
  TransportSnapshot,
  Unsubscribe,
} from './types.js';
import { NOOP_LOGGER } from './types.js';

export type RTCPeerOptions = {
  /** If true, this peer has lower pubkey and yields on offer collision (polite) */
  polite: boolean;
  /** WebRTC configuration */
  config: ConnectionConfig;
  /** Callback to send signaling data to remote peer */
  onSignal: (data: RTCSessionDescriptionInit | RTCIceCandidateInit) => void;
  /** Optional: factory for RTCPeerConnection (for testing) */
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  /** If true, use trickle ICE (send candidates as discovered). If false, wait for
   *  gathering to complete and send candidates bundled in the SDP description. */
  trickleICE?: boolean;
  /** Optional sink for non-fatal diagnostics. Defaults to a no-op. */
  logger?: Logger;
  /**
   * True when this peer was built in answer to a remote signal. It then
   * makes no offer of its own until a remote description has been
   * applied. Why: a trickle candidate can overtake its offer on a signal
   * channel that does not keep order; a peer built on that candidate
   * would send an offer for its constructor's data channel, and rolling
   * that offer back when the real one arrives leaves Chromium with a
   * stale data-channel mid, so its answer rejects the offerer's data
   * channel and both sides re-offer without end (field log 2026-11-24).
   * A candidate implies its offer is on the way; if it never comes, the
   * owner's connection timeout recovers.
   */
  awaitRemoteOffer?: boolean;
  /** Clock for the negotiation-loop budget (testing). Defaults to Date.now. */
  now?: () => number;
};

/**
 * The negotiation-loop budget: more than `NEGOTIATION_LOOP_MAX_OFFERS`
 * offers of our own within `NEGOTIATION_LOOP_WINDOW_MS` means every round
 * leaves negotiation still needed (the 2026-11-24 loop ran at 14 offers a
 * second for 16 s). The peer then stops offering and emits
 * `negotiation-loop`; only a fresh peer recovers. Normal use makes a
 * handful of offers per connection (the join, a track add, a channel
 * rebuild every `dataChannelStallTimeoutMs`). Serves negotiation health
 * only; not a liveness threshold.
 */
export const NEGOTIATION_LOOP_MAX_OFFERS = 8;
export const NEGOTIATION_LOOP_WINDOW_MS = 2000;

/** Whether one more offer fits the budget, and the offer times to keep. */
export function decideOfferBudget(
  offerTimes: readonly number[],
  nowMs: number,
): { allow: boolean; offerTimes: number[] } {
  const recent = offerTimes.filter(t => nowMs - t < NEGOTIATION_LOOP_WINDOW_MS);
  if (recent.length >= NEGOTIATION_LOOP_MAX_OFFERS) return { allow: false, offerTimes: recent };
  return { allow: true, offerTimes: [...recent, nowMs] };
}

/**
 * An offer of ours that gets no answer is sent again, the same
 * description, after `OFFER_RESEND_FIRST_MS`, then at twice the wait each
 * time up to `OFFER_RESEND_MAX_MS`, for as long as the peer still waits
 * for that answer. Why: the signal channel keeps no order and loses
 * messages. In the field log of 2026-12-23 the answering side's second
 * offer (the one that carries its tracks when the starting side's offer
 * had no media sections) arrived 5 ms before its answer; the starting
 * side, still waiting for that answer, ignored it as a collision, and the
 * answering side waited in `have-local-offer` for good: `connected`, no
 * media. A lost offer ends the same way.
 *
 * The SAME description, never a rollback and a new offer: in Chromium 156
 * and WebKit 27.2 (probed 2026-12-23) a remote that takes the same offer
 * twice answers twice and the second answer is the stale answer
 * `_handleRemoteDescription` already swallows, while an offer made after a
 * rollback orders its media sections differently, so the answer to the
 * old one is rejected and the next offer fails on both sides.
 *
 * There is no give-up: tearing down a link whose media flows because a
 * renegotiation went unanswered would cost more than one message per
 * `OFFER_RESEND_MAX_MS`, and the conductor stalls that lose signals are
 * when a rebuilt link could not be negotiated either. During the first
 * exchange the owner's SDP timeout still bounds the wait.
 *
 * The first wait is far above an answer's usual round trip (tens of ms in
 * the field logs) so that a resend is rare on a working channel. Both
 * constants serve negotiation health only; neither is a liveness
 * threshold.
 */
export const OFFER_RESEND_FIRST_MS = 2000;
export const OFFER_RESEND_MAX_MS = 16000;

/** The wait before resend number `resends + 1` of one unanswered offer. */
export function offerResendDelayMs(resends: number): number {
  return Math.min(OFFER_RESEND_MAX_MS, OFFER_RESEND_FIRST_MS * 2 ** Math.max(0, resends));
}

/**
 * Outbound trickle filter, two independent arms. Active-TCP candidates
 * advertise the discard port (9) and cannot be connected to by the
 * remote — the tcp-active arm drops them outright and does the bulk of
 * the filtering by volume (the 2026-08-11 field logs show ~35-candidate
 * floods per retry, roughly half of them tcp:9 repeats). The duplicate
 * arm is keyed `${sdpMid}|${candidate}`, so it catches only an EXACT
 * same-mid re-emission (the same candidate string handed to us again for
 * a mid we already sent it on, e.g. a renegotiation re-firing the
 * candidate callback) — a candidate string repeating across DIFFERENT
 * mids under bundle is deliberately NOT deduped, since a non-bundled
 * remote peer needs its own copy per m-section (corrected final-review
 * wave F6, 2026-08-13 — a prior version of this comment attributed the
 * duplicate arm to per-m-section repeats, which is exactly the case it
 * lets through). End-of-candidates ('') always passes.
 */
export function shouldTrickleCandidate(
  candidate: RTCIceCandidateInit,
  alreadySent: ReadonlySet<string>,
): { send: true } | { send: false; reason: 'tcp-active' | 'duplicate' } {
  const str = candidate.candidate ?? '';
  if (str === '') return { send: true };
  if (/ tcp /i.test(str) && (/tcptype active/i.test(str) || / 9 typ /.test(str))) {
    return { send: false, reason: 'tcp-active' };
  }
  const key = `${candidate.sdpMid ?? ''}|${str}`;
  if (alreadySent.has(key)) return { send: false, reason: 'duplicate' };
  return { send: true };
}

export class RTCPeer {
  readonly pc: RTCPeerConnection;
  private _polite: boolean;
  private _trickleICE: boolean;
  private _onSignal: (data: RTCSessionDescriptionInit | RTCIceCandidateInit) => void;
  private _logger: Logger;
  private _handlers: Map<string, RTCPeerEventHandler[]> = new Map();
  private _dataChannel: RTCDataChannel | null = null;
  private _remoteDataChannels: RTCDataChannel[] = [];
  // Outbound trickle dedup — keyed by `${sdpMid}|${candidate}`. `pc` is
  // readonly and assigned exactly once (constructor), so this needs no
  // separate reset site; if a future change makes the pc replaceable, this
  // set must be cleared alongside it (see shouldTrickleCandidate).
  private _sentCandidateKeys: Set<string> = new Set();

  // Outbound messages enqueued while the data channel isn't open (e.g. ICE+DTLS
  // are up and the call is `connected`, but the channel hasn't opened yet, or is
  // being recreated in place after a stall). Flushed in order when a channel
  // opens. Bounded — these are UI control/state-sync messages where the latest
  // value wins, so dropping the oldest on overflow is safe and preferable to
  // unbounded growth on a never-opening channel.
  private _sendBuffer: string[] = [];
  private static readonly _MAX_SEND_BUFFER = 64;
  private _destroyed = false;
  private _destroying = false;

  // Perfect Negotiation state
  private _makingOffer = false;
  /** See `RTCPeerOptions.awaitRemoteOffer`; cleared by the first remote description. */
  private _awaitingRemoteOffer: boolean;
  private _now: () => number;
  private _offerTimes: number[] = [];
  /** Set when the offer budget ran out; this peer offers no more. */
  private _offersHalted = false;
  /** The offer we sent and wait on, with its resend count and timer. See
   *  `OFFER_RESEND_FIRST_MS`. */
  private _unansweredOffer: {
    offer: number;
    resends: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** Counts the offers this peer made. It names the watched offer: the
   *  text of `pc.localDescription` cannot, because the browser adds each
   *  gathered candidate to it (found in Chromium by
   *  ui/harness/early-offer.spec.ts; the unit mock's text never changes). */
  private _offersMade = 0;
  private _ignoreOffer = false;
  private _isSettingRemoteAnswerPending = false;

  // ICE candidate queue (for candidates arriving before remote description)
  private _pendingCandidates: RTCIceCandidateInit[] = [];

  // Non-trickle ICE: resolve when gathering completes so we can send the
  // complete local description with all candidates bundled in the SDP.
  private _gatheringCompleteResolve: (() => void) | null = null;

  // Negotiation task queue — serializes ALL signaling operations (incoming signals
  // AND outgoing offers from negotiationneeded) to prevent concurrent
  // setLocalDescription/setRemoteDescription from corrupting signaling state.
  private _taskQueue: Array<() => Promise<void>> = [];
  private _taskResolvers: Array<() => void> = [];
  private _processingTasks = false;

  // Stream IDs already surfaced via the 'stream' event. The native `track`
  // event fires once per remote track, but `streams` references the same
  // MediaStream object for tracks that share a stream. Without this guard,
  // a 2-track stream produces 2 identical 'stream' emissions — which breaks
  // the invariant that downstream sees one `StreamReceived` event per
  // stream, the same way simplepeer behaves.
  private _emittedStreamIds = new Set<string>();

  constructor(options: RTCPeerOptions) {
    this._polite = options.polite;
    this._awaitingRemoteOffer = options.awaitRemoteOffer ?? false;
    this._now = options.now ?? Date.now;
    this._trickleICE = options.trickleICE ?? true;
    this._onSignal = options.onSignal;
    this._logger = options.logger ?? NOOP_LOGGER;

    const rtcConfig: RTCConfiguration = {
      iceServers: options.config.iceServers,
      ...(options.config.iceTransportPolicy !== undefined && {
        iceTransportPolicy: options.config.iceTransportPolicy,
      }),
      ...(options.config.iceCandidatePoolSize !== undefined && {
        iceCandidatePoolSize: options.config.iceCandidatePoolSize,
      }),
    };

    const factory = options.createPeerConnection ?? ((cfg: RTCConfiguration) => new RTCPeerConnection(cfg));
    this.pc = factory(rtcConfig);

    this._setupEventListeners();
    this._createDataChannel();
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Current transport state snapshot */
  get transportSnapshot(): TransportSnapshot {
    return {
      ice: (this.pc.iceConnectionState as any) ?? 'new',
      dtls: this._getDtlsState() as any,
      signaling: this.pc.signalingState ?? 'stable',
      gathering: this.pc.iceGatheringState ?? 'new',
      dataChannel: this._dataChannel?.readyState ?? null,
    };
  }

  /** Whether the peer has been destroyed */
  get destroyed(): boolean {
    return this._destroyed;
  }

  /**
   * Handle a remote signal (offer, answer, or ICE candidate).
   * Implements the Perfect Negotiation pattern.
   * Signals are queued and processed serially to prevent concurrent
   * setLocalDescription/setRemoteDescription from corrupting signaling state.
   */
  async handleSignal(signal: RTCSessionDescriptionInit | RTCIceCandidateInit): Promise<void> {
    if (this._destroyed) return;

    await this._enqueueTask(async () => {
      if ('candidate' in signal && signal.candidate !== undefined) {
        await this._handleRemoteCandidate(signal);
      } else {
        await this._handleRemoteDescription(signal as RTCSessionDescriptionInit);
      }
    });
  }

  /** Queue an outgoing offer from negotiationneeded */
  private _enqueueNegotiation(): void {
    this._enqueueTask(async () => {
      if (this._destroyed) return;
      // Decided when the task runs, not when the event fired: a remote
      // offer handled in between satisfies the wait.
      if (this._awaitingRemoteOffer || this._offersHalted) return;
      const budget = decideOfferBudget(this._offerTimes, this._now());
      this._offerTimes = budget.offerTimes;
      if (!budget.allow) {
        this._offersHalted = true;
        this._emit({
          type: 'negotiation-loop',
          data: { offers: NEGOTIATION_LOOP_MAX_OFFERS, windowMs: NEGOTIATION_LOOP_WINDOW_MS },
        });
        return;
      }
      try {
        this._makingOffer = true;
        await this.pc.setLocalDescription();
        this._offersMade++;
        await this._sendLocalDescription();
        this._watchUnansweredOffer(0);
      } catch (e) {
        this._emit({ type: 'error', data: e });
      } finally {
        this._makingOffer = false;
      }
    });
  }

  /**
   * Arm the resend of the offer we have just sent (or sent again). The
   * check itself runs on the task queue, so it never interleaves with a
   * description being applied.
   */
  private _watchUnansweredOffer(resends: number): void {
    this._clearUnansweredOffer();
    if (this._destroyed || this.pc.signalingState !== 'have-local-offer') return;
    const offer = this._offersMade;
    const timer = setTimeout(() => {
      void this._enqueueTask(async () => this._resendUnansweredOffer(offer));
    }, offerResendDelayMs(resends));
    this._unansweredOffer = { offer, resends, timer };
  }

  private _clearUnansweredOffer(): void {
    if (this._unansweredOffer) clearTimeout(this._unansweredOffer.timer);
    this._unansweredOffer = null;
  }

  private _resendUnansweredOffer(offer: number): void {
    const watched = this._unansweredOffer;
    if (this._destroyed || !watched || watched.offer !== offer) return;
    const local = this.pc.localDescription;
    // Answered, rolled back for the remote's offer, or replaced by a
    // newer offer of ours (which armed its own watch) since the timer
    // was set: nothing to resend.
    if (
      this.pc.signalingState !== 'have-local-offer' || !local || local.type !== 'offer' ||
      this._offersMade !== offer
    ) {
      this._clearUnansweredOffer();
      return;
    }
    const resends = watched.resends + 1;
    this._emit({ type: 'signal', data: { resent: true, sdpType: 'offer', resends } });
    this._onSignal(local);
    this._watchUnansweredOffer(resends);
  }

  /** Enqueue a task and drain the queue serially */
  private async _enqueueTask(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve) => {
      this._taskResolvers.push(resolve);
      this._taskQueue.push(async () => {
        // Settle the caller's promise even when the task throws: the drain
        // loop logs the error and moves on, and a promise that never
        // resolves strands any caller awaiting handleSignal — the same
        // stranded-latch failure shape signal-payload.ts exists to prevent
        // one layer up. destroy() already flushes these resolvers "so they
        // don't hang"; this makes the throw path honor the same intent.
        try {
          await task();
        } finally {
          resolve();
        }
      });
      if (!this._processingTasks) {
        this._drainTaskQueue();
      }
    });
  }

  private async _drainTaskQueue(): Promise<void> {
    if (this._processingTasks) return;
    this._processingTasks = true;
    try {
      while (this._taskQueue.length > 0) {
        if (this._destroyed) break;
        const next = this._taskQueue.shift()!;
        try {
          await next();
        } catch (e) {
          this._logger.error('RTCPeer task queue error:', e);
        }
      }
    } finally {
      this._processingTasks = false;
    }
  }

  /** Add a local media track */
  addTrack(track: MediaStreamTrack, stream: MediaStream): RTCRtpSender {
    if (this._destroyed) throw new Error('RTCPeer is destroyed');
    return this.pc.addTrack(track, stream);
  }

  /** Remove a local media track */
  removeTrack(sender: RTCRtpSender): void {
    if (this._destroyed) return;
    this.pc.removeTrack(sender);
  }

  /** Replace a track on an existing sender (no renegotiation needed) */
  async replaceTrack(sender: RTCRtpSender, newTrack: MediaStreamTrack | null): Promise<void> {
    if (this._destroyed) return;
    await sender.replaceTrack(newTrack);
  }

  /** Get all senders */
  getSenders(): RTCRtpSender[] {
    return this.pc.getSenders();
  }

  /** Get connection stats */
  async getStats(): Promise<RTCStatsReport> {
    return this.pc.getStats();
  }

  /** Trigger ICE restart */
  restartIce(): void {
    if (this._destroyed) return;
    // An ICE restart starts a new candidate generation on the same pc, so
    // the dedupe namespace resets with it. Chromium's candidate attribute
    // does carry ufrag/generation, so most re-gathered candidates already
    // come out byte-different and would clear the dedupe on their own
    // merits; this CLEAR is defense for agents whose candidate strings
    // omit them (or repeat a generation), where a re-gathered candidate
    // could otherwise be byte-identical to one from the restarted
    // session and get wrongly suppressed as a stale duplicate (corrected
    // final-review wave F6, 2026-08-13 — a prior version of this comment
    // claimed ufrag never appears in the candidate attribute, which is
    // wrong for Chromium).
    this._sentCandidateKeys.clear();
    this.pc.restartIce();
  }

  /**
   * Send data via the data channel. If the channel isn't open yet (still
   * opening, or being recreated in place after a stall), the message is buffered
   * and flushed in order when a channel opens — control/state-sync messages are
   * delayed, never silently dropped (§6.1). The buffer is bounded; on overflow
   * the oldest message is discarded.
   */
  send(data: string): void {
    if (this._destroyed) return;
    if (this._dataChannel?.readyState === 'open') {
      this._dataChannel.send(data);
      return;
    }
    this._sendBuffer.push(data);
    if (this._sendBuffer.length > RTCPeer._MAX_SEND_BUFFER) {
      this._sendBuffer.splice(0, this._sendBuffer.length - RTCPeer._MAX_SEND_BUFFER);
    }
  }

  /** Flush any buffered outbound messages over the now-open data channel. */
  private _flushSendBuffer(): void {
    if (this._dataChannel?.readyState !== 'open' || this._sendBuffer.length === 0) return;
    const pending = this._sendBuffer;
    this._sendBuffer = [];
    for (const data of pending) {
      try {
        this._dataChannel.send(data);
      } catch (e) {
        this._logger.warn('Failed to flush buffered data-channel message:', e);
      }
    }
  }

  /** Subscribe to events */
  on(type: string, handler: RTCPeerEventHandler): Unsubscribe {
    if (!this._handlers.has(type)) {
      this._handlers.set(type, []);
    }
    this._handlers.get(type)!.push(handler);
    return () => {
      const handlers = this._handlers.get(type);
      if (handlers) {
        this._handlers.set(type, handlers.filter(h => h !== handler));
      }
    };
  }

  /** Destroy the peer connection and clean up */
  destroy(): void {
    if (this._destroyed || this._destroying) return;
    this._destroying = true;

    // Clear handlers BEFORE closing to prevent stale event delivery during teardown
    this._handlers.clear();
    this._destroyed = true;
    this._destroying = false;
    this._clearUnansweredOffer();
    this._pendingCandidates = [];
    // Resolve any pending task promises so they don't hang
    for (const resolve of this._taskResolvers) {
      resolve();
    }
    this._taskResolvers = [];
    this._taskQueue = [];
    this._emittedStreamIds.clear();
    this._sendBuffer = [];
    // Unblock any pending gathering wait so it doesn't leak
    if (this._gatheringCompleteResolve) {
      this._gatheringCompleteResolve();
      this._gatheringCompleteResolve = null;
    }

    try {
      if (this._dataChannel) {
        this._dataChannel.close();
        this._dataChannel = null;
      }
      for (const ch of this._remoteDataChannels) {
        try { ch.close(); } catch (_) {}
      }
      this._remoteDataChannels = [];
      this.pc.close();
    } catch (e) {
      // Ignore errors during teardown
    }
  }

  // ---------------------------------------------------------------------------
  // Non-trickle ICE — wait for gathering then send complete SDP
  // ---------------------------------------------------------------------------

  /**
   * Send the local description to the remote peer. In trickle mode, sends
   * immediately. In non-trickle mode, waits for ICE gathering to complete
   * so the SDP contains all candidates, then sends the complete description.
   */
  private async _sendLocalDescription(): Promise<void> {
    if (this._trickleICE) {
      // Trickle: send SDP immediately; candidates trickle separately
      if (this.pc.localDescription) {
        this._onSignal(this.pc.localDescription);
      }
      return;
    }

    // Non-trickle: wait for gathering to complete before sending.
    // After gathering, pc.localDescription contains all candidates in the SDP.
    if (this.pc.iceGatheringState === 'complete') {
      // Already gathered (can happen if reusing descriptions or no network)
      if (this.pc.localDescription) {
        this._onSignal(this.pc.localDescription);
      }
      return;
    }

    // Wait for gathering to finish
    await new Promise<void>((resolve) => {
      this._gatheringCompleteResolve = resolve;
    });

    if (this._destroyed) return;

    if (this.pc.localDescription) {
      this._onSignal(this.pc.localDescription);
    }
  }

  // ---------------------------------------------------------------------------
  // Perfect Negotiation — handling remote descriptions
  // ---------------------------------------------------------------------------

  private async _handleRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {

    const readyForOffer = !this._makingOffer &&
      (this.pc.signalingState === 'stable' || this._isSettingRemoteAnswerPending);
    const offerCollision = description.type === 'offer' && !readyForOffer;

    this._ignoreOffer = !this._polite && offerCollision;

    if (this._ignoreOffer) {
      this._emit({ type: 'signal', data: { ignored: true, sdpType: description.type } });
      return;
    }

    if (offerCollision) {
      // Polite peer: accept the incoming offer (implicit rollback)
      // Discard any queued candidates from the rolled-back session
      this._pendingCandidates = [];
      this._emit({ type: 'signal', data: { collision: true, yielding: true } });
    }

    this._isSettingRemoteAnswerPending = description.type === 'answer';
    let applied = false;
    try {
      await this.pc.setRemoteDescription(description);
      applied = true;
    } catch (e: any) {
      // A stale/duplicate answer arriving in stable state is harmless — the
      // exchange already completed. This can happen when Holochain delivers
      // the same signal twice or when both peers call ensureConnection and
      // signals cross. Log and continue rather than propagating the error,
      // which would break the connection.
      if (description.type === 'answer' && this.pc.signalingState === 'stable') {
        // Silently ignore — the connection is already established
      } else {
        throw e;
      }
    } finally {
      this._isSettingRemoteAnswerPending = false;
    }

    // Flush any ICE candidates that arrived before the remote description.
    // After a collision rollback, the queue was cleared — only candidates
    // arriving AFTER the new remote description belong to the correct session.
    await this._flushPendingCandidates();
    // Only a description the browser took ends the wait: a swallowed
    // stale answer leaves us where we were (review L3).
    if (applied) this._awaitingRemoteOffer = false;
    // An applied answer ends the wait; an applied offer rolled ours back
    // (we are the polite side), and the browser asks for negotiation
    // again once stable. A swallowed stale answer changes nothing.
    if (applied) this._clearUnansweredOffer();

    if (description.type === 'offer') {
      await this.pc.setLocalDescription();
      await this._sendLocalDescription();
    }
  }

  private async _handleRemoteCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    // If we're currently ignoring a colliding offer, also ignore its candidates
    if (this._ignoreOffer) return;

    if (!this.pc.remoteDescription) {
      // Queue until remote description is set
      this._pendingCandidates.push(candidate);
      return;
    }

    try {
      await this.pc.addIceCandidate(candidate);
    } catch (e) {
      // Silently ignore candidate errors — they're typically from stale sessions
    }
  }

  private async _flushPendingCandidates(): Promise<void> {
    const candidates = [...this._pendingCandidates];
    this._pendingCandidates = [];
    for (const candidate of candidates) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch (e) {
        // Ignore errors for stale candidates
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Event setup
  // ---------------------------------------------------------------------------

  private _setupEventListeners(): void {
    // Perfect Negotiation: handle negotiationneeded
    // Serialized through the same queue as incoming signals to prevent
    // interleaving setLocalDescription with setRemoteDescription.
    this.pc.addEventListener('negotiationneeded', () => {
      if (this._destroyed) return;
      this._emit({ type: 'negotiation-needed' });
      this._enqueueNegotiation();
    });

    // ICE candidates — only trickle individually when trickle ICE is enabled.
    // In non-trickle mode, candidates are gathered and bundled into the SDP
    // description, sent when gathering completes (see _sendLocalDescriptionWhenReady).
    this.pc.addEventListener('icecandidate', (event: any) => {
      if (this._destroyed) return;
      if (event.candidate) {
        if (this._trickleICE) {
          const init = event.candidate.toJSON ? event.candidate.toJSON() : event.candidate;
          const verdict = shouldTrickleCandidate(init, this._sentCandidateKeys);
          if (verdict.send) {
            this._sentCandidateKeys.add(`${init.sdpMid ?? ''}|${init.candidate ?? ''}`);
            this._onSignal(init);
          }
        }
        // Non-trickle: candidates accumulate in pc.localDescription automatically
      } else {
        // event.candidate === null means gathering is complete (per spec).
        // In trickle mode, signal end-of-candidates to the remote so its ICE
        // agent stops expecting more candidates and can finalize its checklist
        // promptly (RFC 8838 §3 / W3C). An empty-string `candidate` is the
        // end-of-candidates indication. In non-trickle mode the complete SDP
        // already carries every candidate, so no separate marker is sent.
        if (this._trickleICE) {
          this._onSignal({ candidate: '' });
        }
        if (this._gatheringCompleteResolve) {
          this._gatheringCompleteResolve();
          this._gatheringCompleteResolve = null;
        }
      }
    });

    // ICE connection state
    this.pc.addEventListener('iceconnectionstatechange', () => {
      if (this._destroyed) return;
      this._emit({ type: 'ice-state-change', data: this.pc.iceConnectionState });
    });

    // Aggregate connection state
    this.pc.addEventListener('connectionstatechange', () => {
      if (this._destroyed) return;
      const state = this.pc.connectionState;
      if (state === 'connected') {
        this._emit({ type: 'connect' });
      } else if (state === 'failed' || state === 'closed') {
        this._emit({ type: 'close', data: state });
      }
    });

    // Signaling state
    this.pc.addEventListener('signalingstatechange', () => {
      if (this._destroyed) return;
      this._emit({ type: 'signaling-state-change', data: this.pc.signalingState });
    });

    // ICE gathering state
    this.pc.addEventListener('icegatheringstatechange', () => {
      if (this._destroyed) return;
      this._emit({ type: 'gathering-state-change', data: this.pc.iceGatheringState });
      // Fallback for non-trickle: if gathering completes, resolve the pending promise.
      // The primary mechanism is the null candidate in onicecandidate, but this
      // ensures we don't hang if that event is missed.
      if (this.pc.iceGatheringState === 'complete' && this._gatheringCompleteResolve) {
        this._gatheringCompleteResolve();
        this._gatheringCompleteResolve = null;
      }
    });

    // Remote tracks
    this.pc.addEventListener('track', (event: any) => {
      if (this._destroyed) return;
      this._emit({ type: 'track', data: { track: event.track, streams: event.streams } });
      const stream = event.streams?.[0] as MediaStream | undefined;
      if (stream && !this._emittedStreamIds.has(stream.id)) {
        this._emittedStreamIds.add(stream.id);
        this._emit({ type: 'stream', data: stream });
      }
    });
  }

  private _createDataChannel(): void {
    this._installLocalDataChannel();

    // Also listen for incoming data channels from remote. Registered once on
    // the pc (not per local channel) so recreateDataChannel doesn't stack
    // duplicate listeners.
    this.pc.addEventListener('datachannel', (event: any) => {
      if (this._destroyed) return;
      const channel = event.channel;
      this._remoteDataChannels.push(channel);
      channel.addEventListener('message', (msgEvent: any) => {
        if (this._destroyed) return;
        this._emit({ type: 'data', data: msgEvent.data });
      });
    });
  }

  /** Create the local 'data' channel and wire its lifecycle events. */
  private _installLocalDataChannel(): void {
    this._dataChannel = this.pc.createDataChannel('data', { ordered: true });

    this._dataChannel.addEventListener('open', () => {
      if (this._destroyed) return;
      this._flushSendBuffer();
      this._emit({ type: 'data-channel-state-change', data: 'open' });
    });

    this._dataChannel.addEventListener('close', () => {
      if (this._destroyed) return;
      this._emit({ type: 'data-channel-state-change', data: 'closed' });
    });

    this._dataChannel.addEventListener('message', (event: any) => {
      if (this._destroyed) return;
      this._emit({ type: 'data', data: event.data });
    });

    this._dataChannel.addEventListener('error', (event: any) => {
      if (this._destroyed) return;
      this._emit({ type: 'error', data: event.error || event });
    });
  }

  /**
   * Replace a stalled data channel in place. Closes the current local channel
   * and opens a fresh one on the SAME RTCPeerConnection — reusing the existing
   * ICE/DTLS/SCTP transport. Adding a replacement channel to an already-
   * negotiated SCTP m-section does not require SDP renegotiation, so this is a
   * cheap recovery that preserves the (slow, expensive) transport. No-op once
   * destroyed.
   */
  recreateDataChannel(): void {
    if (this._destroyed) return;
    try {
      this._dataChannel?.close();
    } catch (_e) {
      // Already closing/closed — fine, we're replacing it.
    }
    this._installLocalDataChannel();
  }

  private _getDtlsState(): string {
    // Access DTLS state via SCTP transport if available
    try {
      const sctp = (this.pc as any).sctp;
      if (sctp?.transport?.state) return sctp.transport.state;
    } catch (e) {
      // Not available in all browsers/mocks
    }

    // Fallback: derive from connection state
    const connState = this.pc.connectionState;
    if (connState === 'connected') return 'connected';
    if (connState === 'connecting') return 'connecting';
    if (connState === 'failed') return 'failed';
    if (connState === 'closed') return 'closed';
    return 'new';
  }

  // ---------------------------------------------------------------------------
  // Event emission
  // ---------------------------------------------------------------------------

  private _emit(event: RTCPeerEvent): void {
    const handlers = this._handlers.get(event.type);
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(event);
        } catch (e) {
          this._logger.error('RTCPeer event handler error:', e);
        }
      }
    }
  }
}
