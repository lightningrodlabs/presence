// The row where a user writes a Hearth message. It knows nothing about the
// network: `send` is given by the panel. Behavior follows Moss
// `src/renderer/src/groups/elements/foyer-input.ts` at 3ae5522c (Enter sends,
// Shift+Enter is a new line, an unsent draft is given back); not a copy: a
// native textarea, plus dictation (`hearth-dictation.ts`) and a pasted image (`hearth-image-scale.ts`). The `@` popup follows the same file: `hearth-mentions.ts`
// finds the query, `hearth-mention-popup.ts` shows the candidates.

import { css, html, LitElement } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { localized, msg, str } from '@lit/localize';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiClose, mdiSend } from '@mdi/js';
import '@shoelace-style/shoelace/dist/components/icon/icon.js';

import { decideImageLimits, MAX_FILE_BYTES, type ImageAttachment } from '../hearth-attachment.js';
import { formatFileSize } from '../file-size.js';
import { MAX_MESSAGE_CHARACTERS } from '../hearth-payload.js';
import { giveBack, type HearthDraft, type HearthDraftHolder } from './hearth-draft.js';
import {
  insertMention,
  mentionCandidates,
  mentionQuery,
  type MentionMember,
} from '../hearth-mentions.js';
import { canEncodeWebp, scaleImage } from './hearth-image-scale.js';
import { inputKeyAction } from './hearth-input-keys.js';
import { insertAtCaret, type HearthDictation } from '../hearth-dictation.js';
import type { DictationState } from './hearth-attach-menu.js';
import './hearth-attach-menu.js';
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

  /** Whether a message sent now would reach an agent on signals media (smaller images then). */
  @property({ attribute: false })
  anyTargetOnSignalsMedia: () => boolean = () => false;

  /** Offers a file to the room; rejects for a file that cannot be sent. */
  @property({ attribute: false })
  offerFile: ((file: File) => Promise<void>) | undefined;

  /** Dictation into this input; absent where the host has no local models. */
  @property({ attribute: false })
  dictation: HearthDictation | undefined;

  /** Keeps the unsent text and image while this input is not mounted. */
  @property({ attribute: false })
  draft: HearthDraftHolder | undefined;

  /** `resonance` restyles the field and the buttons as the design's composer. */
  @property({ reflect: true })
  skin: 'resonance' | undefined;

  /** The field's placeholder; the room's by default. */
  @property()
  placeholder: string | undefined;

  /** The skin's send and attach icons (set by the owner of the skin, so this file imports none). */
  @property({ attribute: false })
  sendIcon: unknown;

  @property({ attribute: false })
  attachIcon: unknown;

  /** Injected so tests need no canvas; the defaults are the browser's. */
  @property({ attribute: false })
  scaleImage: typeof scaleImage = scaleImage;

  @property({ attribute: false })
  canEncodeWebp: typeof canEncodeWebp = canEncodeWebp;

  @query('textarea')
  private _textarea!: HTMLTextAreaElement;

  @state()
  private _text = '';

  /** A pasted image that waits for Send. */
  @state()
  private _image: ImageAttachment | undefined;

  /** Why the last paste held nothing. */
  @state()
  private _imageError: string | undefined;

  /** Why the last chosen file was not offered. */
  @state()
  private _fileError: string | undefined;

  /** The mention being typed, if any: where its `@` is and what follows it. */
  @state()
  private _mention: { start: number; query: string } | undefined;

  @state()
  private _selectedCandidate = 0;

  @state()
  private _dictationState: DictationState = 'idle';

  /** What is being said now: shown apart from the message, never part of it. */
  @state()
  private _interim = '';

  @state()
  private _dictationError: string | undefined;

  /** The running session; undefined while idle or while a start is pending. */
  private _dictationHandle: { stop(): Promise<void> } | undefined;
  /** Cancels a start still pending. */
  private _dictationAbort: AbortController | undefined;
  /**
   * Bumped when a pending start is cancelled and when the element leaves, so
   * that start stops what it gets. Not at a start: the finals a stopped
   * session delivers while it closes still land after a new start.
   */
  private _dictationRun = 0;
  /** The running session's own flag, set when the user stops it: its interim and error lines end there. */
  private _dictationSession: { stopped: boolean } | undefined;

  /** The `@` whose popup the user closed with Escape. */
  private _dismissedMention: number | undefined;

  protected firstUpdated() {
    const kept = this.draft?.get();
    if (kept) {
      this._setText(kept.text);
      this._image = kept.image;
    }
  }

  protected updated(changed: Map<PropertyKey, unknown>) {
    // Written on every change, so a send (which empties both) clears it too.
    if ((changed.has('_text') || changed.has('_image')) && this.hasUpdated) {
      this.draft?.set({ text: this._text, ...(this._image ? { image: this._image } : {}) });
    }
  }

  disconnectedCallback() {
    this._dictationRun += 1;
    this._dictationAbort?.abort();
    this._dictationAbort = undefined;
    void this._endDictation();
    super.disconnectedCallback();
  }

  private async _endDictation() {
    const handle = this._dictationHandle;
    this._dictationHandle = undefined;
    if (this._dictationSession) this._dictationSession.stopped = true;
    this._dictationState = 'idle';
    this._interim = '';
    await handle?.stop().catch(() => undefined);
  }

  private async _toggleDictation() {
    // The stop branches come first: a running dictation stops even when the
    // `dictation` property has gone away since it started.
    if (this._dictationState === 'listening') {
      const handle = this._dictationHandle;
      this._dictationHandle = undefined;
      if (this._dictationSession) this._dictationSession.stopped = true;
      this._dictationState = 'idle';
      this._interim = '';
      // Finals still in flight land in the text while the session closes. The
      // input does not wait for that: a host that never answers must not
      // leave it stuck, and a start before the close ends says so itself.
      void handle?.stop().catch(() => undefined);
      return;
    }
    if (this._dictationState === 'starting') {
      // A click while the start is pending cancels it.
      this._dictationRun += 1;
      this._dictationAbort?.abort();
      this._dictationAbort = undefined;
      this._dictationState = 'idle';
      return;
    }
    const dictation = this.dictation;
    if (!dictation || this._dictationState !== 'idle' || dictation.blocked()) return;
    this._dictationError = undefined;
    this._dictationState = 'starting';
    const run = this._dictationRun;
    const session = { stopped: false };
    this._dictationSession = session;
    const abort = new AbortController();
    this._dictationAbort = abort;
    const current = () => run === this._dictationRun && this.isConnected && !session.stopped;
    try {
      const handle = await dictation.start(
        {
        interim: text => {
          if (current()) this._interim = text;
        },
        final: text => {
          if (!this.isConnected || run !== this._dictationRun) return;
          this._interim = '';
          this._insertDictated(text);
        },
        error: e => {
          if (!current()) return;
          this._dictationHandle = undefined;
          this._dictationState = 'idle';
          this._interim = '';
          this._dictationError = msg(
            str`Dictation stopped: ${e instanceof Error ? e.message : String(e)}`,
          );
        },
        },
        { signal: abort.signal },
      );
      if (!current()) {
        await handle.stop().catch(() => undefined);
        return;
      }
      // An error that fired while the start was settling has already ended it.
      if (this._dictationState === 'starting') {
        this._dictationHandle = handle;
        this._dictationState = 'listening';
      } else {
        await handle.stop().catch(() => undefined);
      }
    } catch (e) {
      // A cancelled start is the user's own doing, not an error to show.
      if (!current() || (e instanceof Error && e.name === 'AbortError')) return;
      this._dictationState = 'idle';
      this._dictationError = msg(
        str`Dictation did not start: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private _insertDictated(text: string) {
    const textarea = this._textarea;
    if (!textarea) return;
    const { text: next, caret } = insertAtCaret(
      textarea.value,
      textarea.selectionStart ?? textarea.value.length,
      textarea.selectionEnd ?? textarea.value.length,
      text,
    );
    this._setText(next);
    textarea.setSelectionRange(caret, caret);
  }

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
    return !!this.send && this._overBy <= 0 && (this._text.trim() !== '' || !!this._image);
  }

  private async _send() {
    if (!this._canSend || !this.send) return;
    const sending = this.send({ text: this._text, ...(this._image ? { image: this._image } : {}) });
    this._setText('');
    this._image = undefined;
    this._imageError = undefined;
    this.focusInput();
    const unsent = await sending;
    if (!unsent) return;
    const kept = giveBack(unsent, { text: this._text, image: this._image });
    this._setText(kept.text);
    this._image = kept.image;
  }

  private async _onPaste(e: ClipboardEvent) {
    // Office programs put a picture of copied text next to the text itself.
    if (e.clipboardData?.getData('text/plain')) return;
    const file = Array.from(e.clipboardData?.files ?? []).find(f => f.type.startsWith('image/'));
    if (!file) return;
    e.preventDefault();
    this._imageError = undefined;
    if (!(await this.canEncodeWebp())) {
      this._imageError = msg('This app cannot send images');
      return;
    }
    const image = await this.scaleImage(
      file,
      decideImageLimits({ anyTargetOnSignalsMedia: this.anyTargetOnSignalsMedia() }),
    ).catch(() => undefined);
    if (!image) {
      this._imageError = msg('This image cannot be read or made small enough');
      return;
    }
    this._image = image;
  }

  private async _onFileChosen(file: File) {
    this._fileError = undefined;
    if (file.size > MAX_FILE_BYTES) {
      this._fileError = msg(str`A file can be at most ${formatFileSize(MAX_FILE_BYTES)}`);
      return;
    }
    try {
      await this.offerFile?.(file);
    } catch {
      this._fileError = msg('This file cannot be sent');
    }
  }

  private _renderAttachment() {
    return html`${this._imageError
      ? html`<div class="image-error" role="status">${this._imageError}</div>`
      : ''}
    ${this._fileError ? html`<div class="file-error" role="status">${this._fileError}</div>` : ''}
    ${this._image
      ? html`<div class="attachment">
          <img src=${this._image.dataUrl} alt=${msg('Pasted image')} />
          <button
            class="remove-attachment"
            aria-label=${msg('Remove')}
            @click=${() => {
              this._image = undefined;
              this.focusInput();
            }}
          >
            <sl-icon .src=${wrapPathInSvg(mdiClose)}></sl-icon>
          </button>
        </div>`
      : ''}`;
  }

  private _onKeydown(e: KeyboardEvent) {
    const candidates = this._candidates;
    const action = inputKeyAction(e, candidates.length > 0);
    // Escape with no popup open does nothing here, and must not reach the
    // room, which would close the panel.
    if (!action && e.key === 'Escape' && !e.isComposing) e.stopPropagation();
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
      ${this._renderAttachment()}
      ${this._dictationError
        ? html`<div class="dictation-error" role="status">${this._dictationError}</div>`
        : ''}
      ${this._interim
        ? html`<div class="interim" role="status" aria-live="polite">${this._interim}</div>`
        : ''}
      <div class="row">
        <hearth-attach-menu
          .dictation=${this.dictation}
          .dictationState=${this._dictationState}
          .skin=${this.skin}
          .icon=${this.attachIcon}
          @dictate-toggle=${() => void this._toggleDictation()}
          @file-chosen=${(e: CustomEvent<File>) => void this._onFileChosen(e.detail)}
        ></hearth-attach-menu>
        <textarea
          rows="1"
          aria-label=${this.placeholder ?? msg('Message to the room')}
          placeholder=${this.placeholder ?? msg('Write to the room…')}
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
          @paste=${(e: ClipboardEvent) => void this._onPaste(e)}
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
          ${this.sendIcon ?? html`<sl-icon .src=${wrapPathInSvg(mdiSend)}></sl-icon>`}
        </button>
      </div>
    `;
  }

  static styles = css`
    :host {
      display: block;
      /* The mention popup opens above this element (its bottom: 100%). */
      position: relative;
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
      border: 1px solid var(--line-strong, #ffffff40);
      background: var(--raised, #0e142c);
      color: var(--ink, #fff);
    }
    .send {
      all: unset;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      border-radius: 50%;
      background: var(--accent, #17529f);
      color: var(--on-accent, #facece);
      cursor: pointer;
      font-size: 18px;
    }
    /* The Resonance composer (Chat-desktop, Call-desktop): a 12px field on
       --surface and a square sage send button. */
    :host([skin='resonance']) .row {
      align-items: center;
      gap: 8px;
    }
    :host([skin='resonance']) textarea {
      box-sizing: border-box;
      min-height: 40px;
      padding: 10px 12px;
      border: 0;
      border-radius: var(--r-md, 12px);
      background: var(--surface, #191d2c);
      color: var(--ink, #eceef5);
      font-size: 14px;
      line-height: 20px;
    }
    :host([skin='resonance']) textarea::placeholder {
      color: var(--mute, #858ca6);
    }
    :host([skin='resonance']) textarea:focus-visible {
      outline: 2px solid var(--accent, #a8c69a);
    }
    :host([skin='resonance']) .send {
      flex: none;
      width: 40px;
      height: 40px;
      border-radius: var(--r-md, 12px);
      background: var(--accent, #a8c69a);
      color: var(--on-accent, #0d1019);
    }
    .send:disabled {
      opacity: 0.4;
      cursor: default;
    }
    .send:focus-visible {
      outline: 2px solid currentColor;
    }
    .attachment {
      position: relative;
      display: inline-block;
      margin-bottom: 6px;
    }
    .attachment img {
      display: block;
      max-width: 100%;
      max-height: 120px;
      border-radius: 8px;
    }
    .remove-attachment {
      all: unset;
      position: absolute;
      top: 2px;
      right: 2px;
      display: flex;
      width: 22px;
      height: 22px;
      align-items: center;
      justify-content: center;
      border-radius: 50%;
      background: var(--raised, #0e142ce0);
      color: var(--ink, #fff);
      cursor: pointer;
    }
    .remove-attachment:focus-visible {
      outline: 2px solid currentColor;
    }
    .interim {
      font-size: 13px;
      font-style: italic;
      opacity: 0.7;
      margin-bottom: 4px;
    }
    .image-error,
    .file-error,
    .dictation-error,
    .too-long {
      font-size: 12px;
      color: var(--danger-ink, #ffb4b4);
      margin-bottom: 4px;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-input': HearthInput;
  }
}
