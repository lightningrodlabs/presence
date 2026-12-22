import { LitElement, html, css, PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import { MEDIA_LIVE_WINDOW_MS } from '../../presence-policy';
import { decideFlowGlyph } from '../../transport/carrier-stats-policy';
import { filmstripController } from '../modules/video-filmstrip';
import { voiceController } from '../modules/voice';
import type { WebrtcSendSample } from '../../transport/webrtc-send-stats';
import type { FilmstripCarrier } from '@lightningrodlabs/signals-media';
import type { RecvVideoStats } from '../../transport/webrtc-recv-video-stats';
import { describeBuildIdentity, describeBuildIdentityShort } from '../../build-identity';

/** The WebRTC ↑ SND row's numbers (`StreamsStore.webrtcSendFor`). */
type RtcSnd = Omit<WebrtcSendSample, 'bytesSent'> & { kbps: number | null };

/**
 * Small semi-transparent panel showing per-peer carrier stats.
 *
 * Reads `streamsStore.statsFor(peer)` — the one carrier+stats authority
 * (`transport/carrier-stats-policy.ts`):
 *   - carrier 'webrtc' (ICE + DTLS up) → webrtcStats (RTT from
 *     remote-inbound-rtp, jitter + loss from inbound-rtp)
 *   - carrier 'signals' → signalsStats (RTT from ping-pong echo,
 *     jitter from voice frame inter-arrival, loss from seq gaps)
 *
 * Polls at 1Hz via setInterval — stats update at most once a second
 * anyway (VoiceController publishes on a 1s window, WebRTC poll runs
 * every 2s).
 */
@customElement('peer-stats-panel')
export class PeerStatsPanel extends LitElement {
  @property({ attribute: false })
  streamsStore!: StreamsStore;

  @property({ type: String })
  agentPubKeyB64 = '';

  /** The carrier the video row reads: the camera's on a tile, the
   *  screen's on a share frame (room-view.ts, renderSharedPanel). */
  @property({ attribute: false })
  filmstrip: FilmstripCarrier = filmstripController;

  /** A share frame's panel: the video row from `filmstrip`, and the
   *  "webrtc ↓ screen" row from the WebRTC screen link
   *  (`StreamsStore.screenRecvStatsFor`). The link and voice rows belong
   *  to the person's tile. */
  @property({ type: Boolean })
  videoOnly = false;

  /** The video row's label. */
  @property({ type: String })
  videoLabel = '↓ VID';

  private _intervalId = 0;

  /** Cached rendered state so we only requestUpdate when a number changed */
  private _lastCarrier: 'webrtc' | 'signals' | 'none' = 'none';
  private _lastRtt: number | null = null;
  /** Signals only: the round trip shown is an unanswered ping's age, a
   *  lower bound (`StreamsStore.signalsRttFor`). */
  private _lastRttAtLeast = false;
  private _lastJitter: number | null = null;
  private _lastLoss: number | null = null;
  private _lastFlow: 'both' | 'tx' | 'rx' | 'idle' | 'muted' = 'idle';
  /** Signals voice only: the extra delay of the newest audio (ms): how
   *  late it arrived plus the playout buffer; and the audible gaps in
   *  the last minute (`voice-quality.ts` in `@lightningrodlabs/signals-media`). */
  private _lastLateMs: number | null = null;
  private _lastGaps: number | null = null;
  /** Signals voice only, our voice to this person (`getSendQuality`):
   *  null = no SND row. */
  private _lastSnd: { queueMs: number | null; held: number } | null = null;
  /** WebRTC only, what we send this person and how it reaches them
   *  (`webrtc-send-stats.ts`): null = no SND row. */
  private _lastRtcSnd: RtcSnd | null = null;
  // Video filmstrip stats (only shown when present — i.e. when this peer
  // is currently sending us a filmstrip).
  private _lastVidFps: number | null = null;
  private _lastVidJitter: number | null = null;
  private _lastVidTransit: number | null = null;
  private _lastVidBuf: number | null = null;
  /** A/V skew (ms, sender timebase): positive = video lags audio. */
  private _lastVidSkew: number | null = null;
  /** Share frame only: the WebRTC screen link's row. */
  private _lastScreenRtc: Pick<RecvVideoStats, 'width' | 'height' | 'fps' | 'kbps' | 'lossPercent' | 'jitterMs'> | null = null;

  static styles = css`
    :host {
      display: inline-flex;
      flex-direction: column;
      gap: 2px;
      vertical-align: middle;
      font-size: 13px;
      line-height: 1;
      font-family: monospace;
    }
    .panel {
      display: inline-flex;
      gap: 10px;
      padding: 4px 10px;
      background: rgba(0, 0, 0, 0.45);
      border-radius: 4px;
      color: #c3c9eb;
      white-space: nowrap;
      align-self: flex-start;
    }
    .label {
      opacity: 0.6;
    }
    .value {
      font-weight: 600;
    }
    .carrier {
      opacity: 0.75;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
  `;

  render() {
    const carrier = this._lastCarrier;
    const carrierLabel = carrier;
    const fmt = (v: number | null, unit: string) =>
      v === null ? '-' : `${v}${unit}`;
    const flowGlyph =
      this._lastFlow === 'both' ? '⇅'
      : this._lastFlow === 'tx' ? '↑'
      : this._lastFlow === 'rx' ? '↓'
      : this._lastFlow === 'muted' ? '∅'
      : '·';
    const flowColor =
      this._lastFlow === 'idle' ? '#e07070'
      : this._lastFlow === 'muted' ? '#c3c9eb'
      : '#7adc7a';
    const hasVid = this._lastVidFps !== null;
    if (this.videoOnly) {
      return html`${this._lastScreenRtc ? this._renderScreenRtc(this._lastScreenRtc, fmt) : html``}${hasVid ? this._renderVid(fmt) : html``}`;
    }
    return html`
      <div class="panel">
        <span class="carrier">${carrierLabel}</span>
        <span class="flow" style="color: ${flowColor}" title="audio flow: ${
          this._lastFlow === 'both' ? 'transmitting & receiving'
          : this._lastFlow === 'tx' ? 'transmitting'
          : this._lastFlow === 'rx' ? 'receiving'
          : this._lastFlow === 'muted' ? 'peer is muted'
          : 'idle'
        }">${flowGlyph}</span>
        <span title=${this._lastRttAtLeast ? 'a ping they have not answered has waited this long' : 'round trip'}><span class="label">rtt</span> <span class="value">${fmt(this._lastRtt, 'ms')}${this._lastRttAtLeast ? '+' : ''}</span></span>
      </div>
      <div class="panel" title="their voice reaching us">
        <span class="carrier">↓ RCV</span>
        <span><span class="label">jit</span> <span class="value">${fmt(this._lastJitter, 'ms')}</span></span>
        ${carrier === 'signals'
          ? html`<span title="audio frames that never arrived: mostly frames their sender withheld because they would have arrived late"><span class="label">miss</span> <span class="value">${fmt(this._lastLoss, '%')}</span></span>`
          : html`<span title="packets lost on the way, over the last few seconds"><span class="label">loss</span> <span class="value">${fmt(this._lastLoss, '%')}</span></span>`}
        ${this._lastGaps !== null ? html`
          <span title="extra delay of their audio: how much later than their fastest recent audio it arrives, plus our playout buffer"><span class="label">delay</span> <span class="value">${((this._lastLateMs ?? 0) / 1000).toFixed(1)}s</span></span>
          <span title="audible gaps in their audio in the last minute"><span class="label">gaps</span> <span class="value">${this._lastGaps}</span></span>
        ` : html``}
      </div>
      ${this._lastSnd ? html`
        <div class="panel" title="our voice reaching them">
          <span class="carrier">↑ SND</span>
          <span title="how far our audio to them is backed up, from their acks"><span class="label">queue</span> <span class="value">${this._lastSnd.queueMs === null ? '-' : `${(this._lastSnd.queueMs / 1000).toFixed(1)}s`}</span></span>
          <span title="voice packets withheld from them in the last minute: they would have arrived too late"><span class="label">held</span> <span class="value">${this._lastSnd.held}</span></span>
        </div>
      ` : html``}
      ${this._lastRtcSnd ? this._renderRtcSnd(this._lastRtcSnd, fmt) : html``}
      ${hasVid ? this._renderVid(fmt) : html``}
      ${this._renderBuild()}
    `;
  }

  /** Their build, from their profile (`StreamsStore.peerBuildFor`). */
  private _renderBuild() {
    const build = this.streamsStore?.peerBuildFor(this.agentPubKeyB64);
    return build
      ? html`<div class="panel build" title="the Presence build they run: ${describeBuildIdentity(build)}">${describeBuildIdentityShort(build)}</div>`
      : html``;
  }

  private _renderVid(fmt: (v: number | null, unit: string) => string) {
    return html`
        <div class="panel" title="video filmstrip stats">
          <span class="carrier">${this.videoLabel}</span>
          <span><span class="label">fps</span> <span class="value">${fmt(this._lastVidFps, '')}</span></span>
          <span><span class="label">jit</span> <span class="value">${fmt(this._lastVidJitter, 'ms')}</span></span>
          <span><span class="label">tr</span> <span class="value">${fmt(this._lastVidTransit, 'ms')}</span></span>
          <span><span class="label">buf</span> <span class="value">${fmt(this._lastVidBuf, '')}</span></span>
          <span title="A/V skew: positive = video lags audio"><span class="label">skew</span> <span class="value">${fmt(this._lastVidSkew, 'ms')}</span></span>
        </div>
    `;
  }

  private _renderScreenRtc(
    s: NonNullable<PeerStatsPanel['_lastScreenRtc']>,
    fmt: (v: number | null, unit: string) => string,
  ) {
    return html`
      <div class="panel">
        <span class="carrier">webrtc ↓ screen</span>
        ${s.width && s.height ? html`<span class="value">${s.width}x${s.height}</span>` : html``}
        <span><span class="label">fps</span> <span class="value">${fmt(s.fps, '')}</span></span>
        <span class="value">${fmt(s.kbps, '')}kbps</span>
        <span title="packets lost on the way, over the last few seconds"><span class="label">loss</span> <span class="value">${fmt(s.lossPercent, '%')}</span></span>
        <span><span class="label">jit</span> <span class="value">${fmt(s.jitterMs, 'ms')}</span></span>
      </div>
    `;
  }

  private _renderRtcSnd(s: RtcSnd, fmt: (v: number | null, unit: string) => string) {
    return html`
      <div class="panel" title="what we send them over WebRTC, and how it reaches them (their receiver reports)">
        <span class="carrier">↑ SND</span>
        <span class="value">${fmt(s.kbps, '')}kbps</span>
        ${s.video
          ? html`<span><span class="label">vid</span> <span class="value">${s.video.width}×${s.video.height}</span>
              <span class="value">${fmt(s.video.fps, 'fps')}</span></span>`
          : html``}
        <span><span class="label">loss</span> <span class="value">${fmt(s.remoteLossPercent, '%')}</span></span>
        <span><span class="label">jit</span> <span class="value">${fmt(s.remoteJitterMs, 'ms')}</span></span>
        ${s.limitation
          ? html`<span title="our video encoder reports this limit"><span class="label">lim</span> <span class="value">${s.limitation}</span></span>`
          : html``}
      </div>
    `;
  }

  /**
   * repeat() reuses this element for a DIFFERENT peer when the roster
   * shifts — the keyed tile above survives, the panel inside it gets a
   * new agentPubKeyB64. The `_last*` cache belongs to the OLD peer; left
   * in place it renders the old peer's numbers for up to a full poll
   * interval (and forever if the new peer's numbers happen to match the
   * change-detection compare). Reset the cache and resample now, in the
   * same update cycle.
   */
  willUpdate(changed: PropertyValues) {
    if (changed.has('agentPubKeyB64') || changed.has('filmstrip')) {
      this._lastCarrier = 'none';
      this._lastRtt = null;
      this._lastRttAtLeast = false;
      this._lastJitter = null;
      this._lastLoss = null;
      this._lastFlow = 'idle';
      this._lastLateMs = null;
      this._lastGaps = null;
      this._lastSnd = null;
      this._lastRtcSnd = null;
      this._lastVidFps = null;
      this._lastVidJitter = null;
      this._lastVidTransit = null;
      this._lastVidBuf = null;
      this._lastVidSkew = null;
      this._lastScreenRtc = null;
      this._tick();
    }
  }

  connectedCallback() {
    super.connectedCallback();
    // Armed here, not in firstUpdated: Lit DOM reuse inside repeat()
    // reconnects an element without re-running firstUpdated, so the
    // 1Hz poll stayed dead after reuse and the panel froze (Round 3
    // item 4b(4); clock.ts/timer.ts/peer-filmstrip.ts are the template).
    if (!this._intervalId) {
      this._intervalId = window.setInterval(this._tick, 1000);
      this._tick();
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._intervalId) {
      clearInterval(this._intervalId);
      this._intervalId = 0;
    }
  }

  private _tick = () => {
    if (!this.streamsStore) return;

    // Carrier + numbers come from the one authority (Phase 4 item 2):
    // statsFor keys the carrier on `connected` (ICE + DTLS up, via
    // carrierFor) — the panel used to key on "any _openConnections entry
    // exists", which claimed webrtc for half-open negotiations while
    // signals carried the audio.
    const peerStats = this.streamsStore.statsFor(this.agentPubKeyB64);
    const carrier = peerStats.carrier;
    // A signals round trip shows an unanswered ping's age when that is
    // larger than the average (2026-11-23): the average freezes in a stall.
    const sigRtt = carrier === 'signals' ? this.streamsStore.signalsRttFor(this.agentPubKeyB64) : null;
    const rtt = sigRtt && sigRtt.rttMs !== null ? sigRtt.rttMs : peerStats.rttMs;
    const rttAtLeast = !!sigRtt?.atLeast;
    const jitter = peerStats.jitterMs;
    const loss = peerStats.lossPercent;

    // Flow glyph: is audio actually moving in each direction right now?
    // The decision is `decideFlowGlyph` (carrier-stats-policy.ts, Round
    // 3 item 5) — both carrier arms answer via the media-flowing
    // predicate's rules, on that predicate's window. This _tick only
    // gathers the snapshot.
    // signalsLastRecv/-Sent are stamped from the store clock, so the
    // freshness comparison must read the same clock (PR #4 F2).
    const now = this.streamsStore.clock.now();
    const conn = this.streamsStore.openConnectionInfo(this.agentPubKeyB64);
    const flow = decideFlowGlyph({
      carrier,
      now,
      windowMs: MEDIA_LIVE_WINDOW_MS,
      encoderRunning: !!this.streamsStore.voiceEncoderRunning,
      lastSentMs: this.streamsStore.signalsLastSent.get(this.agentPubKeyB64),
      lastRecvMs: this.streamsStore.signalsLastRecv.get(this.agentPubKeyB64),
      webrtcConnected: !!conn?.connected,
      webrtcAudioIn: !!conn?.audio,
      linkMuted: this.streamsStore.audioLinkFor(this.agentPubKeyB64) === 'muted',
    }).flow;

    // Voice quality: only when signals carries this peer's audio.
    const quality = carrier === 'signals' ? voiceController.getReceiveQuality(this.agentPubKeyB64) : null;
    const lateMs = quality ? quality.lateMs + quality.bufMs : null;
    const gaps = quality?.gaps ?? null;
    const snd = carrier === 'signals' ? voiceController.getSendQuality(this.agentPubKeyB64) : null;
    const sndChanged =
      (snd === null) !== (this._lastSnd === null) ||
      (snd !== null && this._lastSnd !== null &&
        (snd.queueMs !== this._lastSnd.queueMs || snd.held !== this._lastSnd.held));

    const rtcRaw = carrier === 'webrtc' ? this.streamsStore.webrtcSendFor(this.agentPubKeyB64) : undefined;
    const rtcSnd: RtcSnd | null = rtcRaw
      ? {
          kbps: rtcRaw.kbps,
          video: rtcRaw.video,
          limitation: rtcRaw.limitation,
          remoteLossPercent: rtcRaw.remoteLossPercent,
          remoteJitterMs: rtcRaw.remoteJitterMs,
        }
      : null;
    const rtcSndChanged = JSON.stringify(rtcSnd) !== JSON.stringify(this._lastRtcSnd);

    // Video filmstrip stats (only for peers actively sending us video).
    // We pull from the controller's map; the controller clears the map
    // on _clearPeerDisplay so when video stops the row disappears.
    const vid = this.filmstrip.signalsVideoStats.get(this.agentPubKeyB64);
    const vidFps = vid?.fpsActual ?? null;
    const vidJitter = vid?.jitterMs ?? null;
    const vidTransit = vid?.transitMs ?? null;
    const vidBuf = vid?.bufferDepth ?? null;
    const vidSkew = vid?.avSkewMs ?? null;

    const rtcIn = this.videoOnly ? this.streamsStore.screenRecvStatsFor(this.agentPubKeyB64) : undefined;
    const screenRtc = rtcIn
      ? { width: rtcIn.width, height: rtcIn.height, fps: rtcIn.fps, kbps: rtcIn.kbps, lossPercent: rtcIn.lossPercent, jitterMs: rtcIn.jitterMs }
      : null;
    const screenRtcChanged = JSON.stringify(screenRtc) !== JSON.stringify(this._lastScreenRtc);

    if (
      carrier !== this._lastCarrier ||
      rtt !== this._lastRtt ||
      rttAtLeast !== this._lastRttAtLeast ||
      jitter !== this._lastJitter ||
      loss !== this._lastLoss ||
      flow !== this._lastFlow ||
      lateMs !== this._lastLateMs ||
      gaps !== this._lastGaps ||
      sndChanged ||
      rtcSndChanged ||
      screenRtcChanged ||
      vidFps !== this._lastVidFps ||
      vidJitter !== this._lastVidJitter ||
      vidTransit !== this._lastVidTransit ||
      vidBuf !== this._lastVidBuf ||
      vidSkew !== this._lastVidSkew
    ) {
      this._lastCarrier = carrier;
      this._lastRtt = rtt;
      this._lastRttAtLeast = rttAtLeast;
      this._lastJitter = jitter;
      this._lastLoss = loss;
      this._lastFlow = flow;
      this._lastLateMs = lateMs;
      this._lastGaps = gaps;
      this._lastSnd = snd;
      this._lastRtcSnd = rtcSnd;
      this._lastScreenRtc = screenRtc;
      this._lastVidFps = vidFps;
      this._lastVidJitter = vidJitter;
      this._lastVidTransit = vidTransit;
      this._lastVidBuf = vidBuf;
      this._lastVidSkew = vidSkew;
      this.requestUpdate();
    }
  };
}
