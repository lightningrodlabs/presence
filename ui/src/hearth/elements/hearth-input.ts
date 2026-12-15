// The row where a user writes a Hearth message. It knows nothing about the
// network: `send` is given by the panel. Behavior follows Moss
// `src/renderer/src/groups/elements/foyer-input.ts` at 3ae5522c (Enter sends,
// Shift+Enter is a new line, an unsent draft is given back); not a copy: a
// native textarea, text only (mentions, images, files and dictation come in
// later tasks). The `@` popup follows the same file: `hearth-mentions.ts`
// finds the query, `hearth-mention-popup.ts` shows the candidates.

import { css, html, LitElement } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { localized, msg, str } from '@lit/localize';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiSend } from '@mdi/js';
import '@shoelace-style/shoelace/dist/components/icon/icon.js';

import { MAX_MESSAGE_CHARACTERS } from '../hearth-payload.js';
import { giveBack, type HearthDraft } from './hearth-draft.js';
import {
  insertMention,
  mentionCandidates,
  mentionQuery,
  type MentionMember,
} from '../hearth-mentions.js';
import { inputKeyAction } from './hearth-input-keys.js';
import './hearth-mention-popup.js';

@localized()
@customElement('hearth-input')
export class HearthInput extends LitElement {
  /** Sends a draft, and resolves with what could not be sent. */
  @property({ attribute: false })
  send: ((draft: HearthDraft) => Promise<HearthDraft | undefined>) | undefined;

  /** The members that can be mentioned now; read on each keystroke, because profiles load late. */
  @property({ attribute: false })
  members: () => MentionMember[] = () => [];

  @query('textarea')
  private _textarea!: HTMLTextAreaElement;

  @state()
  private _text = '';

  /** The mention being typed, if any: where its `@` is and what follows it. */
  @state()
  private _mention: { start: number; query: string } | undefined;

  @state()
  private _selectedCandidate = 0;

  /** The `@` whose popup the user closed with Escape. */
  private _dismissedMention: number | undefined;

  focusInput() {
    this._textarea?.focus();
  }

  private _setText(text: string) {
    if (this._textarea) this._textarea.value = text;
    this._text = text;
    this._mention = undefined;
    this._dismissedMention = undefined;
  }

  private get _candidates(): MentionMember[] {
    return this._mention ? mentionCandidates(this._mention.query, this.members()) : [];
  }

  private _updateMention() {
    const mention = mentionQuery(this._textarea.value, this._textarea.selectionStart ?? 0);
    if (mention?.start !== this._dismissedMention) this._dismissedMention = undefined;
    if (mention?.start !== this._mention?.start || mention?.query !== this._mention?.query) {
      this._selectedCandidate = 0;
    }
    this._mention = this._dismissedMention === undefined ? mention : undefined;
  }

  private async _pickMention(member: MentionMember) {
    const textarea = this._textarea;
    if (!this._mention || !textarea) return;
    const { text, caret } = insertMention(
      textarea.value,
      textarea.selectionStart,
      this._mention.start,
      member.nickname,
    );
    this._setText(text);
    await this.updateComplete;
    this.focusInput();
    textarea.setSelectionRange(caret, caret);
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
    const candidates = this._candidates;
    const action = inputKeyAction(e, candidates.length > 0);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    const selected = Math.min(this._selectedCandidate, candidates.length - 1);
    switch (action) {
      case 'send':
        void this._send();
        break;
      case 'pick':
        void this._pickMention(candidates[selected]);
        break;
      case 'next':
        this._selectedCandidate = (selected + 1) % candidates.length;
        break;
      case 'previous':
        this._selectedCandidate = (selected + candidates.length - 1) % candidates.length;
        break;
      case 'dismiss':
        this._dismissedMention = this._mention?.start;
        this._mention = undefined;
        break;
      default: {
        const _exhaustive: never = action;
        return _exhaustive;
      }
    }
  }

  render() {
    const over = this._overBy;
    return html`
      <hearth-mention-popup
        .candidates=${this._candidates}
        .selected=${this._selectedCandidate}
        @pick=${(e: CustomEvent<MentionMember>) => void this._pickMention(e.detail)}
      ></hearth-mention-popup>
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
            this._updateMention();
          }}
          @keyup=${(e: KeyboardEvent) => {
            if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') {
              this._updateMention();
            }
          }}
          @click=${() => this._updateMention()}
          @blur=${() => {
            this._mention = undefined;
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
