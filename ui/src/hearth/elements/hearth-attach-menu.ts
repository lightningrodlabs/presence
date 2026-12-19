// The `+` menu beside the input: what a message can get besides typed text.
// Behavior follows Moss `src/renderer/src/groups/elements/foyer-attach-menu.ts`
// at 3ae5522c, without the Moss store context. A chosen file leaves as the
// `file-chosen` event. The "Dictate" row shows only with a `dictation`; the
// input owns the session and is told by the `dictate-toggle` event. While a
// dictation runs the menu button is its stop button, as in Moss.

import { css, html, LitElement } from 'lit';
import { customElement, property, query } from 'lit/decorators.js';
import { localized, msg } from '@lit/localize';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiMicrophone, mdiPaperclip, mdiPlus, mdiStop } from '@mdi/js';
import '@shoelace-style/shoelace/dist/components/dropdown/dropdown.js';
import '@shoelace-style/shoelace/dist/components/icon/icon.js';
import '@shoelace-style/shoelace/dist/components/menu/menu.js';
import '@shoelace-style/shoelace/dist/components/menu-item/menu-item.js';
import '@shoelace-style/shoelace/dist/components/spinner/spinner.js';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';
import type { HearthDictation } from '../hearth-dictation.js';

/** Fired once the user chose a file to offer; `detail` is the `File`. */
export const FILE_CHOSEN_EVENT = 'file-chosen';

/** Fired when the user asks to start or stop dictating. */
export const DICTATE_TOGGLE_EVENT = 'dictate-toggle';

export type DictationState = 'idle' | 'starting' | 'listening';

declare global {
  interface HTMLElementEventMap {
    [FILE_CHOSEN_EVENT]: CustomEvent<File>;
    [DICTATE_TOGGLE_EVENT]: CustomEvent<void>;
  }
}

@localized()
@customElement('hearth-attach-menu')
export class HearthAttachMenu extends LitElement {
  /** Absent where the host has no local models: no Dictate row then. */
  @property({ attribute: false })
  dictation: HearthDictation | undefined;

  @property({ attribute: false })
  dictationState: DictationState = 'idle';

  /** `resonance` restyles the button as the design's square control. */
  @property({ reflect: true })
  skin: 'resonance' | undefined;

  /** The skin's own icon for the button (set by the owner of the skin, so this file imports none). */
  @property({ attribute: false })
  icon: unknown;

  @query('#file-input')
  private _fileInput!: HTMLInputElement;

  private _toggleDictation() {
    this.dispatchEvent(
      new CustomEvent(DICTATE_TOGGLE_EVENT, { bubbles: true, composed: true }),
    );
  }

  private _onSelect(e: CustomEvent<{ item: { value: string } }>) {
    if (e.detail.item.value === 'file') this._fileInput.click();
    else if (e.detail.item.value === 'dictate' && !this.dictation?.blocked()) this._toggleDictation();
  }

  private _onFileChosen() {
    const file = this._fileInput.files?.[0];
    // Choosing the same file again must fire `change` again.
    this._fileInput.value = '';
    if (file) {
      this.dispatchEvent(
        new CustomEvent(FILE_CHOSEN_EVENT, { detail: file, bubbles: true, composed: true }),
      );
    }
  }

  private _renderDictateRow() {
    if (!this.dictation) return '';
    // Read when the menu opens (`sl-show` re-renders), not kept: the live
    // transcript can be started or stopped at any time.
    const blocked = this.dictation.blocked();
    const row = html`<sl-menu-item value="dictate" ?disabled=${!!blocked}>
      <sl-icon slot="prefix" .src=${wrapPathInSvg(mdiMicrophone)}></sl-icon>
      ${msg('Dictate a message')}
    </sl-menu-item>`;
    return blocked
      ? html`<sl-tooltip content=${msg('Stop the live transcript to dictate')} placement="left"
          >${row}</sl-tooltip
        >`
      : row;
  }

  private _renderStopButton() {
    // While starting, a click cancels the start.
    const starting = this.dictationState === 'starting';
    const label = starting ? msg('Cancel') : msg('Stop dictation');
    return html`<sl-tooltip content=${label}>
      <button
        class="trigger stop-dictation ${starting ? 'starting' : 'listening'}"
        aria-label=${label}
        @click=${() => this._toggleDictation()}
      >
        ${starting
          ? html`<sl-spinner></sl-spinner>`
          : html`<sl-icon .src=${wrapPathInSvg(mdiStop)}></sl-icon>`}
      </button>
    </sl-tooltip>`;
  }

  render() {
    return html`
      ${this.dictationState === 'idle' ? this._renderMenu() : this._renderStopButton()}
      <input id="file-input" type="file" hidden @change=${() => this._onFileChosen()} />
    `;
  }

  private _renderMenu() {
    return html`
      <sl-dropdown placement="top-end" hoist @sl-show=${() => this.requestUpdate()}>
        <button slot="trigger" class="trigger" aria-label=${msg('Add to message')}>
          ${this.icon ?? html`<sl-icon .src=${wrapPathInSvg(mdiPlus)}></sl-icon>`}
        </button>
        <sl-menu @sl-select=${(e: CustomEvent) => this._onSelect(e)}>
          <sl-menu-item value="file">
            <sl-icon slot="prefix" .src=${wrapPathInSvg(mdiPaperclip)}></sl-icon>
            ${msg('Send file')}
          </sl-menu-item>
          ${this._renderDictateRow()}
        </sl-menu>
      </sl-dropdown>
    `;
  }

  static styles = css`
    :host {
      display: flex;
    }
    .trigger {
      all: unset;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      border-radius: 50%;
      background: #0e142c;
      color: #fff;
      cursor: pointer;
      font-size: 18px;
    }
    .trigger:focus-visible {
      outline: 2px solid currentColor;
    }
    :host([skin='resonance']) .trigger {
      width: 40px;
      height: 40px;
      border-radius: var(--r-md, 12px);
      background: var(--raised, #0e142c);
      color: var(--ink-2, #fff);
    }
    :host([skin='resonance']) .trigger.listening {
      background: var(--danger, #b3261e);
      color: #fff;
    }
    .trigger.listening {
      background: #b3261e;
    }
    .trigger:disabled {
      cursor: default;
      opacity: 0.7;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-attach-menu': HearthAttachMenu;
  }
}
