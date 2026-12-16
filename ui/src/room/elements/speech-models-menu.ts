/**
 * The speech models of the stand-alone app, in the transcription button's
 * menu: download one, choose the one that transcribes, remove one
 * (`PresenceHost.speechModels`, `host/standalone-asr.ts`). Moss manages its
 * models in its own settings, so this renders only where the host has the
 * seam (`room-view.ts`, `_renderTranscriptionMenu`).
 *
 * Fires `speech-models-changed` (bubbles, composed) after each change to
 * what is installed or active, so the room can ask the host again whether
 * it can transcribe.
 */
import { css, html, LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { SpeechModel, SpeechModelsApi } from '../../host/host';

/** How often the list is read again while a download runs. A paint timer,
 *  NOT a liveness predicate. */
export const SPEECH_MODELS_POLL_MS = 1000;

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** `base.en-q5_1` as "base, English, compact". */
export function describeSpeechModel(model: Pick<SpeechModel, 'id' | 'englishOnly'>): string {
  const [stem, quantization] = model.id.split('-');
  const size = stem.split('.')[0];
  return [size, model.englishOnly ? 'English' : 'all languages', ...(quantization ? ['compact'] : [])].join(', ');
}

@customElement('speech-models-menu')
export class SpeechModelsMenu extends LitElement {
  @property({ attribute: false })
  models!: SpeechModelsApi;

  @state()
  private _list: SpeechModel[] | undefined;

  @state()
  private _error: string | undefined;

  private _poll: number | undefined;
  /** Ids whose download was asked for and has not settled. The command
   *  marks a download as running only after it starts, so the first list
   *  can miss it; these rows show progress and keep the poll going. */
  private _requested = new Set<string>();

  connectedCallback() {
    super.connectedCallback();
    void this._refresh();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._stopPoll();
  }

  private _stopPoll() {
    if (this._poll !== undefined) window.clearInterval(this._poll);
    this._poll = undefined;
  }

  private async _refresh() {
    try {
      this._list = await this.models.list();
    } catch (e) {
      this._error = e instanceof Error ? e.message : String(e);
      this._list = this._list ?? [];
    }
    const downloading =
      this._requested.size > 0 || (this._list ?? []).some(m => m.downloading !== undefined);
    if (downloading && this._poll === undefined && this.isConnected) {
      this._poll = window.setInterval(() => void this._refresh(), SPEECH_MODELS_POLL_MS);
    } else if (!downloading) {
      this._stopPoll();
    }
  }

  private async _run(action: () => Promise<void>) {
    this._error = undefined;
    try {
      await action();
    } catch (e) {
      this._error = e instanceof Error ? e.message : String(e);
    }
    await this._refresh();
    this.dispatchEvent(new CustomEvent('speech-models-changed', { bubbles: true, composed: true }));
  }

  private _download(model: SpeechModel) {
    // The download resolves when the file is stored; the poll shows its
    // progress meanwhile.
    this._requested.add(model.id);
    void this._run(async () => {
      try {
        await this.models.download(model.id);
      } finally {
        this._requested.delete(model.id);
      }
    });
    void this._refresh();
  }

  private _renderRow(model: SpeechModel) {
    const button = (label: string, onClick: () => void) =>
      html`<button class="action" @click=${onClick}>${label}</button>`;
    let actions;
    if (model.downloading !== undefined || this._requested.has(model.id)) {
      const percent = Math.min(99, Math.floor(((model.downloading ?? 0) / model.sizeBytes) * 100));
      actions = html`<span class="progress">${percent}%</span>`;
    } else if (!model.installed) {
      actions = button('Download', () => this._download(model));
    } else {
      actions = html`
        ${model.active
          ? html`<span class="in-use">in use</span>`
          : button('Use', () => void this._run(() => this.models.setActive(model.id)))}
        ${button('Remove', () => void this._run(() => this.models.remove(model.id)))}
      `;
    }
    return html`
      <div class="model ${model.active ? 'active' : ''}" data-model=${model.id}>
        <div class="name">
          <div>${describeSpeechModel(model)}</div>
          <div class="size">${megabytes(model.sizeBytes)}</div>
        </div>
        <div class="actions">${actions}</div>
      </div>
      ${model.downloadError ? html`<div class="error">Download failed: ${model.downloadError}</div>` : html``}
    `;
  }

  render() {
    if (this._list === undefined) return html`<div class="hint">Loading…</div>`;
    const anyInstalled = this._list.some(m => m.installed);
    return html`
      <div class="title">Speech model</div>
      ${anyInstalled
        ? html``
        : html`<div class="hint">
            To transcribe, download a speech model. It runs on this device; no audio leaves it.
          </div>`}
      ${this._list.map(m => this._renderRow(m))}
      ${this._error ? html`<div class="error">${this._error}</div>` : html``}
    `;
  }

  static styles = css`
    :host {
      display: block;
      width: 100%;
      box-sizing: border-box;
      border-top: 1px solid #2b3358;
      margin-top: 6px;
      padding-top: 6px;
      font-size: 13px;
      text-align: left;
    }
    .title {
      font-weight: 600;
      margin-bottom: 4px;
    }
    .hint {
      opacity: 0.8;
      margin-bottom: 6px;
    }
    .model {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 4px 0;
    }
    .size {
      opacity: 0.65;
      font-size: 12px;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .action {
      font: inherit;
      color: inherit;
      background: #232c52;
      border: 1px solid #3a4680;
      border-radius: 6px;
      padding: 2px 8px;
      cursor: pointer;
    }
    .action:hover {
      background: #2f3a6b;
    }
    .in-use {
      color: #9be8c4;
    }
    .progress {
      font-variant-numeric: tabular-nums;
    }
    .error {
      color: #ffb4b4;
      font-size: 12px;
      overflow-wrap: anywhere;
    }
  `;
}
