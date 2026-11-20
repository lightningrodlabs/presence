import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import { voiceController } from '../modules/voice';
import { filmstripController } from '../modules/video-filmstrip';

/**
 * Our own tile's stats line (2026-11-20): what we send over signals, in
 * the same style as `peer-stats-panel` on the other tiles, which shows
 * what we receive from each person. Voice: kbps and packets the send
 * window dropped as too old. Video: fps, size and kbps actually sent.
 * The signals cadence is named when it is not `full`.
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
    const voice = this.streamsStore.voiceEncoderRunning ? voiceController.getSendStats() : null;
    const videoKbps = filmstripController.getSendKbps();
    const rate = filmstripController.getSendingRate();
    const item = (label: string, value: string) =>
      html`<span><span class="label">${label}</span> <span class="value">${value}</span></span>`;
    return html`
      ${voice
        ? html`<div class="panel" title="voice we send over signals">
            <span class="carrier">send</span>
            ${item('aud', `${voice.kbps}kbps`)}
            ${item('dropped', String(voice.dropped))}
            ${cadence === 'full' ? html`` : item('cadence', cadence)}
          </div>`
        : html``}
      ${videoKbps !== null
        ? html`<div class="panel" title="video we send over signals">
            <span class="carrier">vid</span>
            ${item('fps', `${rate.fps}fps`)}
            ${item('size', `${rate.side}px`)}
            ${item('bw', `${videoKbps}kbps`)}
          </div>`
        : html``}
    `;
  }
}
