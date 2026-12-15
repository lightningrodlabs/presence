// A file that a member offers, as a row in the stream. Behavior follows Moss
// `src/renderer/src/groups/elements/foyer-file-offer.ts` and `file-name.ts`
// at 3ae5522c; not a copy: the row knows nothing of the transfer. It shows
// the `DownloadState` it is given and fires `accept`, `cancel` and `save`,
// which `hearth-stream-view.ts` turns into `RoomHearth` calls. Nothing is
// transferred before the reader accepts. The name is remote input: it is
// cleaned (`cleanFileName`) again here, whatever the parser did.

import { css, html, LitElement } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { localized, msg } from '@lit/localize';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';

import { cleanFileName, type FileOffer } from '../hearth-attachment.js';
import type { DownloadState } from '../hearth-file-downloads.js';
import { formatFileSize } from '../file-size.js';

/** The characters at the end of a name that stay visible when it is cut. */
const NAME_TAIL_LENGTH = 10;

@localized()
@customElement('hearth-file-offer')
export class HearthFileOffer extends LitElement {
  @property({ attribute: false })
  offer!: FileOffer;

  /** Absent means offered. */
  @property({ attribute: false })
  state: DownloadState | undefined;

  /** Our own offer: held in memory while the room stays open. */
  @property({ type: Boolean })
  mine = false;

  /** Whether the host can save a file. Without it nothing is downloaded. */
  @property({ type: Boolean })
  canSave = false;

  @property({ type: Boolean })
  saving = false;

  @property({ type: Boolean })
  saveFailed = false;

  /** The last save went to the host's download; the file stays here to save again. */
  @property({ type: Boolean })
  handedOff = false;

  private _fire(name: 'accept' | 'cancel' | 'save') {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true }));
  }

  /** The name on one line; a long one loses its middle, because its end tells the kind of file. */
  private _renderName() {
    const characters = Array.from(cleanFileName(this.offer.name));
    const split = Math.max(0, characters.length - NAME_TAIL_LENGTH);
    return html`<div class="name">
      <span class="head">${characters.slice(0, split).join('')}</span
      ><span class="tail">${characters.slice(split).join('')}</span>
    </div>`;
  }

  /** A button that starts a download: disabled, with the reason, where the host cannot save. */
  private _renderStart(label: string) {
    const button = html`<button
      ?disabled=${!this.canSave}
      @click=${() => this.canSave && this._fire('accept')}
    >
      ${label}
    </button>`;
    if (this.canSave) return button;
    return html`<sl-tooltip content=${msg('This app cannot save files')} hoist
      ><span class="tip">${button}</span></sl-tooltip
    >`;
  }

  private _renderStatus() {
    const size = formatFileSize(this.offer.size);
    const status = (text: string) => html`<div class="status">${size} · ${text}</div>`;
    if (this.mine) return status(msg('Available while this room stays open'));
    const state = this.state ?? { state: 'offered' as const };
    switch (state.state) {
      case 'offered':
        return html`<div class="status">${size}</div>
          ${this._renderStart(msg('Accept'))}`;
      case 'downloading': {
        const percent = state.total > 0 ? Math.floor((100 * state.done) / state.total) : 0;
        return html`
          <div class="progress-row">
            <progress max=${state.total} .value=${state.done}></progress>
            <span class="status">${percent}%</span>
          </div>
          ${state.slow ? html`<div class="status">${msg('Slower during this call')}</div>` : ''}
          <button @click=${() => this._fire('cancel')}>${msg('Cancel')}</button>
        `;
      }
      case 'done':
        return html`${status(msg('Received'))}
          ${this.saveFailed
            ? html`<div class="error" role="status">${msg('Could not save the file')}</div>`
            : ''}
          ${this.handedOff ? html`<div class="status">${msg('Sent to your downloads')}</div>` : ''}
          <button ?disabled=${this.saving} @click=${() => this._fire('save')}>${msg('Save')}</button>`;
      case 'saved':
        return status(msg('Saved'));
      case 'error':
        return html`${status(reasonText(state.reason))} ${this._renderStart(msg('Retry'))}`;
      default: {
        const _exhaustive: never = state;
        return _exhaustive;
      }
    }
  }

  render() {
    return html`${this._renderName()} ${this._renderStatus()}`;
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: 4px;
      box-sizing: border-box;
      width: 220px;
      max-width: 100%;
      padding: 8px;
      margin: 4px 0;
      border-radius: 8px;
      font-size: 14px;
      background: #0e142c;
      color: #fff;
    }
    .name {
      display: flex;
      min-width: 0;
      font-weight: 600;
      white-space: pre;
    }
    .head {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tail {
      flex-shrink: 0;
    }
    .status {
      font-size: 12px;
      color: #ffffffa0;
    }
    .error {
      font-size: 12px;
      color: #ffb4b4;
    }
    .progress-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    progress {
      flex: 1;
      min-width: 0;
    }
    .tip {
      display: inline-block;
    }
    button {
      align-self: flex-start;
      padding: 4px 10px;
      border-radius: 8px;
      border: 1px solid #ffffff40;
      background: #17529f;
      color: #fff;
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    button:disabled {
      opacity: 0.4;
      cursor: default;
    }
    button:focus-visible {
      outline: 2px solid currentColor;
    }
  `;
}

function reasonText(reason: Extract<DownloadState, { state: 'error' }>['reason']): string {
  switch (reason) {
    case 'timeout':
      return msg('The sender did not answer');
    case 'gone':
      return msg('No longer available');
    case 'hash-mismatch':
      return msg('The file arrived damaged');
    case 'cancelled':
      return msg('Cancelled');
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-file-offer': HearthFileOffer;
  }
}
