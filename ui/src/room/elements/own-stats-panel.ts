import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import { filmstripController } from '../modules/video-filmstrip';
import { pushRateSample, windowRateKbps } from '../../transport/rate-window';
import type { RateSample } from '../../transport/rate-window';
import { describeBuildIdentity, describeBuildIdentityShort, type BuildIdentity } from '../../build-identity';

/**
 * Our own tile's stats line (2026-11-20): what we send that is the same
 * for everyone, in the style of `peer-stats-panel`:
 *   - `sig`, everything we upload over signals: every kind of message and
 *     every copy (`SignalsTraffic.txBytesTotal`, 2026-11-23). It replaced
 *     a kbps figure that was one copy of the video only. Averaged over
 *     `RATE_WINDOW_MS` (`transport/rate-window.ts`, 2026-12-17): over one
 *     second it read 0 every other second, and the line flashed.
 *   - `vid`, the signals video rate we send (fps, size).
 *   - the signals cadence when it is not `full`.
 *   - `rtc`, our total WebRTC upload, with a limit the encoder reports
 *     (`StreamsStore.ownWebrtcSend`). Same unit as `sig`.
 * What we send each person is on that person's tile, in their ↑ SND row.
 *
 * Polls at 1 Hz (the controllers publish one-second windows); armed in
 * connectedCallback so Lit DOM reuse re-arms it (view-teardown-symmetry).
 */
@customElement('own-stats-panel')
export class OwnStatsPanel extends LitElement {
  @property({ attribute: false })
  streamsStore!: StreamsStore;

  private _intervalId = 0;

  /** Samples of the cumulative signals upload over the rate window,
   *  and the rate across them; null before two samples. */
  private _samples: RateSample[] = [];
  private _sigKbps: number | null = null;

  static styles = css`
    :host {
      display: inline-flex;
      flex-direction: column;
      gap: 2px;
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

  connectedCallback() {
    super.connectedCallback();
    if (!this._intervalId) {
      this._intervalId = window.setInterval(() => this._sample(), 1000);
      this._sample();
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._intervalId) {
      window.clearInterval(this._intervalId);
      this._intervalId = 0;
    }
    this._samples = [];
    this._sigKbps = null;
  }

  /** One poll: the signals upload rate over the rate window. */
  _sample() {
    if (!this.streamsStore) return;
    this._samples = pushRateSample(this._samples, {
      bytes: this.streamsStore.signalsTraffic.txBytesTotal(),
      atMs: this.streamsStore.clock.now(),
    });
    this._sigKbps = windowRateKbps(this._samples);
    this.requestUpdate();
  }

  /** Our build in a few words; the full sentence is its hover text. */
  private _renderBuild(build: BuildIdentity) {
    return html`<div class="panel build" title="the Presence build you run: ${describeBuildIdentity(build)}">${describeBuildIdentityShort(build)}</div>`;
  }

  render() {
    if (!this.streamsStore) return html``;
    const cadence = this.streamsStore.signalsCadence().mode;
    const videoKbps = filmstripController.getSendKbps();
    const rtc = this.streamsStore.ownWebrtcSend();
    const sig = this._sigKbps !== null && this._sigKbps > 0 ? this._sigKbps : null;
    const build = this._renderBuild(this.streamsStore.ownBuild);
    if (videoKbps === null && cadence === 'full' && rtc === null && sig === null) return build;
    const rate = filmstripController.getSendingRate();
    const item = (label: string, value: string) =>
      html`<span><span class="label">${label}</span> <span class="value">${value}</span></span>`;
    return html`
      <div class="panel" title="what we send, the same to everyone">
        <span class="carrier">↑ SND</span>
        ${sig !== null
          ? html`<span title="everything we upload over signals: every kind of message, every copy">${item('sig', `${sig}kbps`)}</span>`
          : html``}
        ${videoKbps !== null
          ? html`${item('vid', `${rate.fps}fps`)} <span class="value">${rate.side}px</span>`
          : html``}
        ${rtc
          ? html`<span title="our WebRTC upload, to ${rtc.peers} ${rtc.peers === 1 ? 'person' : 'people'}">${item('rtc', `${rtc.kbps}kbps`)}</span>
              ${rtc.limitation
                ? html`<span title="our video encoder reports this limit">${item('lim', rtc.limitation)}</span>`
                : html``}`
          : html``}
        ${cadence === 'full' ? html`` : item('cadence', cadence)}
      </div>
      ${build}
    `;
  }
}
