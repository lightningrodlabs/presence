// The room Hearth panel: the conversation, the input, and a `⋮` menu with
// the retention setting. Its one property is `hearth`; the elements in it
// read profiles from `profilesViewContext` and nothing else, so any page that
// has a `RoomHearth` can mount it. A host-specific menu item comes in through
// the `menu` slot (room-view puts the Moss off switch there).

import { css, html, LitElement, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';
import { localized, msg, str } from '@lit/localize';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { mdiDotsVertical } from '@mdi/js';
import type { AgentPubKeyB64 } from '@holochain/client';
import '@shoelace-style/shoelace/dist/components/dropdown/dropdown.js';
import '@shoelace-style/shoelace/dist/components/icon-button/icon-button.js';
import '@shoelace-style/shoelace/dist/components/menu/menu.js';
import '@shoelace-style/shoelace/dist/components/menu-item/menu-item.js';
import '@shoelace-style/shoelace/dist/components/menu-label/menu-label.js';
import '@shoelace-style/shoelace/dist/components/divider/divider.js';
import type SlMenuItem from '@shoelace-style/shoelace/dist/components/menu-item/menu-item.js';

import type { SaveFileResult } from '../../host/host.js';
import type { RoomHearth } from '../room-hearth.js';
import type { HearthDraft } from './hearth-draft.js';
import './hearth-input.js';
import './hearth-stream-view.js';

/** The choices of the "Keep messages for" menu, in days. */
const RETENTION_CHOICES = [1, 3, 7, 14, 30] as const;

@localized()
@customElement('hearth-panel')
export class HearthPanel extends LitElement {
  @property({ attribute: false })
  hearth: RoomHearth | undefined;

  /** The host's save of a received file. Absent: files cannot be downloaded here. */
  @property({ attribute: false })
  saveFile: ((filename: string, bytes: Uint8Array) => Promise<SaveFileResult>) | undefined;

  /** The host's opener of an http(s) link. Absent: links are plain text. */
  @property({ attribute: false })
  openExternal: ((url: string) => void) | undefined;

  @state() private _reachable: AgentPubKeyB64[] = [];
  @state() private _retentionDays = 1;

  private _unsubs: Array<() => void> = [];
  private _subscribed: RoomHearth | undefined;

  connectedCallback() {
    super.connectedCallback();
    this._subscribe();
  }

  disconnectedCallback() {
    this._release();
    super.disconnectedCallback();
  }

  protected willUpdate(changed: PropertyValues<this>) {
    if (changed.has('hearth') && this.isConnected) this._subscribe();
  }

  private _subscribe() {
    if (this._subscribed === this.hearth && this._unsubs.length > 0) return;
    this._release();
    const hearth = this.hearth;
    if (!hearth) return;
    this._subscribed = hearth;
    this._retentionDays = hearth.retention.get();
    this._unsubs.push(
      hearth.reachable.subscribe(reachable => {
        this._reachable = reachable;
      }),
      // The input's popup list is read through a new function at each render.
      hearth.nicknameChanges.subscribe(() => this.requestUpdate()),
    );
  }

  private _release() {
    for (const unsubscribe of this._unsubs.splice(0)) unsubscribe();
    this._subscribed = undefined;
  }

  /** The history reads the new value at its next beat. */
  private _onMenuSelect(e: CustomEvent<{ item: SlMenuItem }>) {
    const days = Number(e.detail.item.value);
    if (!RETENTION_CHOICES.includes(days as (typeof RETENTION_CHOICES)[number])) return;
    this.hearth?.retention.set(days);
    this._retentionDays = days;
    // A click on the choice already made unchecks its item, and the state
    // does not change: render again so `live` puts the check back.
    this.requestUpdate();
  }

  private _send = async (draft: HearthDraft): Promise<HearthDraft | undefined> => {
    await this.hearth?.sendText(draft.text, draft.image);
    return undefined;
  };

  render() {
    return html`
      <div class="header">
        <span class="title">${msg('Hearth')}</span>
        <sl-dropdown placement="bottom-end" hoist>
          <sl-icon-button
            slot="trigger"
            label=${msg('Hearth settings')}
            .src=${wrapPathInSvg(mdiDotsVertical)}
          ></sl-icon-button>
          <sl-menu @sl-select=${this._onMenuSelect}>
            <sl-menu-label>${msg('Keep messages for')}</sl-menu-label>
            ${RETENTION_CHOICES.map(
              days => html`<sl-menu-item
                type="checkbox"
                value=${String(days)}
                .checked=${live(this._retentionDays === days)}
                >${days === 1 ? msg('1 day') : msg(str`${days} days`)}</sl-menu-item
              >`,
            )}
            <slot name="menu"></slot>
          </sl-menu>
        </sl-dropdown>
      </div>
      <hearth-stream-view
        .hearth=${this.hearth}
        .saveFile=${this.saveFile}
        .openExternal=${this.openExternal}
      ></hearth-stream-view>
      ${this._reachable.length === 0
        ? html`<div class="nobody-here" role="status">
            ${msg('Nobody else is here now. Messages reach only people who are here.')}
          </div>`
        : ''}
      <hearth-input
        .send=${this._send}
        .anyTargetOnSignalsMedia=${() => this.hearth?.anyTargetOnSignalsMedia() ?? false}
        .members=${() => this.hearth?.mentionMembers() ?? []}
        .offerFile=${(file: File) => this.hearth?.offerFile(file) ?? Promise.resolve()}
        .dictation=${this.hearth?.dictation}
        .draft=${this.hearth?.draft}
      ></hearth-input>
    `;
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      color: #fff;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 4px 8px;
    }
    .title {
      font-weight: 600;
      color: #0d1543;
    }
    sl-icon-button {
      font-size: 20px;
      color: #0d1543;
    }
    hearth-stream-view {
      flex: 1;
      min-height: 0;
    }
    .nobody-here {
      font-size: 12px;
      padding: 4px 10px;
      color: #0d1543;
    }
    hearth-input {
      padding: 6px 8px 8px;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-panel': HearthPanel;
  }
}
