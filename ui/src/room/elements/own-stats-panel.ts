import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import { filmstripController } from '../modules/video-filmstrip';

/**
 * Our own tile's stats line (2026-11-20): what we send over signals that
 * is the same for everyone, in the style of `peer-stats-panel`: the video
 * (fps, size, kbps actually sent) and the signals cadence when it is not
 * `full`. Our voice to each person is per person (its send window), so it
 * is on that person's tile, in their ↑ SND row.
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
    if (videoKbps === null && cadence === 'full') return html``;
    const rate = filmstripController.getSendingRate();
    const item = (label: string, value: string) =>
      html`<span><span class="label">${label}</span> <span class="value">${value}</span></span>`;
    return html`
      <div class="panel" title="what we send over signals, the same to everyone">
        <span class="carrier">↑ SND</span>
        ${videoKbps !== null
          ? html`${item('vid', `${rate.fps}fps`)} <span class="value">${rate.side}px</span>
              <span class="value">${videoKbps}kbps</span>`
          : html``}
        ${cadence === 'full' ? html`` : item('cadence', cadence)}
      </div>
    `;
  }
}
