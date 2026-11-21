import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import { filmstripController } from '../modules/video-filmstrip';

/**
 * Our own tile's stats line (2026-11-20): what we send that is the same
 * for everyone, in the style of `peer-stats-panel`: the signals video
 * (fps, size, kbps actually sent), the signals cadence when it is not
 * `full`, and since 2026-11-21 our total WebRTC upload (one copy per
 * person in a mesh) with a limit the encoder reports
 * (`StreamsStore.ownWebrtcSend`). What we send each person is on that
 * person's tile, in their ↑ SND row.
 *
 * Polls at 1 Hz (the controllers publish one-second windows); armed in
 * connectedCallback so Lit DOM reuse re-arms it (view-teardown-symmetry).
 */
@customElement('own-stats-panel')
export class OwnStatsPanel extends LitElement {
  @property({ attribute: false })
  streamsStore!: StreamsStore;

  private _intervalId = 0;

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
      this._intervalId = window.setInterval(() => this.requestUpdate(), 1000);
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._intervalId) {
      window.clearInterval(this._intervalId);
      this._intervalId = 0;
    }
  }

  render() {
    if (!this.streamsStore) return html``;
    const cadence = this.streamsStore.signalsCadence().mode;
    const videoKbps = filmstripController.getSendKbps();
    const rtc = this.streamsStore.ownWebrtcSend();
    if (videoKbps === null && cadence === 'full' && rtc === null) return html``;
    const rate = filmstripController.getSendingRate();
    const item = (label: string, value: string) =>
      html`<span><span class="label">${label}</span> <span class="value">${value}</span></span>`;
    return html`
      <div class="panel" title="what we send, the same to everyone">
        <span class="carrier">↑ SND</span>
        ${videoKbps !== null
          ? html`${item('vid', `${rate.fps}fps`)} <span class="value">${rate.side}px</span>
              <span class="value">${videoKbps}kbps</span>`
          : html``}
        ${rtc
          ? html`<span title="our WebRTC upload, to ${rtc.peers} ${rtc.peers === 1 ? 'person' : 'people'}">${item('rtc', `${rtc.kbps}kbps`)}</span>
              ${rtc.limitation
                ? html`<span title="our video encoder reports this limit">${item('lim', rtc.limitation)}</span>`
                : html``}`
          : html``}
        ${cadence === 'full' ? html`` : item('cadence', cadence)}
      </div>
    `;
  }
}
