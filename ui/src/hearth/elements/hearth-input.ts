// The row where a user writes a Hearth message. It knows nothing about the
// network: `send` is given by the panel. Behavior follows Moss
// `src/renderer/src/groups/elements/foyer-input.ts` at 3ae5522c (Enter sends,
// Shift+Enter is a new line, an unsent draft is given back); not a copy: a
// native textarea, text only (mentions, images, files and dictation come in
// later tasks).

import { css, html, LitElement } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { localized, msg, str } from '@lit/localize';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiSend } from '@mdi/js';
import '@shoelace-style/shoelace/dist/components/icon/icon.js';

import { MAX_MESSAGE_CHARACTERS } from '../hearth-payload.js';
import { giveBack, type HearthDraft } from './hearth-draft.js';
import { inputKeyAction } from './hearth-input-keys.js';

@localized()
@customElement('hearth-input')
export class HearthInput extends LitElement {
  /** Sends a draft, and resolves with what could not be sent. */
  @property({ attribute: false })
  send: ((draft: HearthDraft) => Promise<HearthDraft | undefined>) | undefined;

  @query('textarea')
  private _textarea!: HTMLTextAreaElement;

  @state()
  private _text = '';

  focusInput() {
    this._textarea?.focus();
  }

  private _setText(text: string) {
    if (this._textarea) this._textarea.value = text;
    this._text = text;
  }

  private get _overBy(): number {
    return this._text.length - MAX_MESSAGE_CHARACTERS;
  }

  private get _canSend(): boolean {
    return !!this.send && this._overBy <= 0 && this._text.trim() !== '';
  }

  private async _send() {
    if (!this._canSend || !this.send) return;
    const sending = this.send({ text: this._text });
    this._setText('');
    this.focusInput();
    const unsent = await sending;
    if (!unsent) return;
    this._setText(giveBack(unsent, { text: this._text }).text);
  }

  private _onKeydown(e: KeyboardEvent) {
    const action = inputKeyAction(e, false);
    if (action !== 'send') return;
    e.preventDefault();
    e.stopPropagation();
    void this._send();
  }

  render() {
    const over = this._overBy;
    return html`
      ${over > 0
        ? html`<div class="too-long" role="status">
            ${msg(str`${over} characters over the limit`)}
          </div>`
        : ''}
      <div class="row">
        <textarea
          rows="1"
          aria-label=${msg('Message to the room')}
          placeholder=${msg('Write to the room…')}
          @input=${(e: Event) => {
            this._text = (e.target as HTMLTextAreaElement).value;
          }}
          @keydown=${this._onKeydown}
        ></textarea>
        <button
          class="send"
          aria-label=${msg('Send')}
          ?disabled=${!this._canSend}
          @click=${() => void this._send()}
        >
          <sl-icon .src=${wrapPathInSvg(mdiSend)}></sl-icon>
        </button>
      </div>
    `;
  }

  static styles = css`
    :host {
      display: block;
    }
    .row {
      display: flex;
      align-items: flex-end;
      gap: 6px;
    }
    textarea {
      flex: 1;
      min-width: 0;
      resize: none;
      max-height: 120px;
      field-sizing: content;
      font: inherit;
      font-size: 15px;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid #ffffff40;
      background: #0e142c;
      color: #fff;
    }
    .send {
      all: unset;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      border-radius: 50%;
      background: #17529f;
      color: #facece;
      cursor: pointer;
      font-size: 18px;
    }
    .send:disabled {
      opacity: 0.4;
      cursor: default;
    }
    .send:focus-visible {
      outline: 2px solid currentColor;
    }
    .too-long {
      font-size: 12px;
      color: #ffb4b4;
      margin-bottom: 4px;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-input': HearthInput;
  }
}
