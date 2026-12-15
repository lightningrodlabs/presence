// The `+` menu beside the input: what a message can get besides typed text.
// Behavior follows Moss `src/renderer/src/groups/elements/foyer-attach-menu.ts`
// at 3ae5522c, without the dictation part (Task 10) and without the Moss
// store context. A chosen file leaves as the `file-chosen` event.

import { css, html, LitElement } from 'lit';
import { customElement, query } from 'lit/decorators.js';
import { localized, msg } from '@lit/localize';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiPaperclip, mdiPlus } from '@mdi/js';
import '@shoelace-style/shoelace/dist/components/dropdown/dropdown.js';
import '@shoelace-style/shoelace/dist/components/icon/icon.js';
import '@shoelace-style/shoelace/dist/components/menu/menu.js';
import '@shoelace-style/shoelace/dist/components/menu-item/menu-item.js';

/** Fired once the user chose a file to offer; `detail` is the `File`. */
export const FILE_CHOSEN_EVENT = 'file-chosen';

declare global {
  interface HTMLElementEventMap {
    [FILE_CHOSEN_EVENT]: CustomEvent<File>;
  }
}

@localized()
@customElement('hearth-attach-menu')
export class HearthAttachMenu extends LitElement {
  @query('#file-input')
  private _fileInput!: HTMLInputElement;

  private _onSelect(e: CustomEvent<{ item: { value: string } }>) {
    if (e.detail.item.value === 'file') this._fileInput.click();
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

  render() {
    return html`
      <sl-dropdown placement="top-end" hoist>
        <button slot="trigger" class="trigger" aria-label=${msg('Add to message')}>
          <sl-icon .src=${wrapPathInSvg(mdiPlus)}></sl-icon>
        </button>
        <sl-menu @sl-select=${(e: CustomEvent) => this._onSelect(e)}>
          <sl-menu-item value="file">
            <sl-icon slot="prefix" .src=${wrapPathInSvg(mdiPaperclip)}></sl-icon>
            ${msg('Send file')}
          </sl-menu-item>
        </sl-menu>
      </sl-dropdown>
      <input id="file-input" type="file" hidden @change=${() => this._onFileChosen()} />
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
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-attach-menu': HearthAttachMenu;
  }
}
