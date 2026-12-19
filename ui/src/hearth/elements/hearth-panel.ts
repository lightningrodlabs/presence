// The room Hearth panel: the conversation and the input, and, while
// `settingsOpen`, the settings above them (the retention; a host-specific
// setting comes in through the `settings` slot, where room-view puts the Moss
// off switch). It has no title of its own: the side panel's tab names it and
// holds the gear that sets `settingsOpen`. The elements in it read profiles
// from `profilesViewContext` and nothing else, so any page that has a
// `RoomHearth` can mount it.

import { css, html, LitElement, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { ifDefined } from 'lit/directives/if-defined.js';
import { localized, msg, str } from '@lit/localize';
import type { AgentPubKeyB64 } from '@holochain/client';

import type { SaveFileResult } from '../../host/host.js';
import type { RoomHearth } from '../room-hearth.js';
import type { HearthDraft } from './hearth-draft.js';
import './hearth-input.js';
import './hearth-stream-view.js';

/** The choices of the "Keep messages for" setting, in days. */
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

  /** `resonance` renders the design's thread panel: chat messages and the skin composer. */
  @property({ reflect: true })
  skin: 'resonance' | undefined;

  /** The skin's send and attach icons, passed on to the input. */
  @property({ attribute: false })
  sendIcon: unknown;

  @property({ attribute: false })
  attachIcon: unknown;

  /** Whether the settings show; the side panel's gear sets it. */
  @property({ attribute: false })
  settingsOpen = false;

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
  private _onRetentionChange(e: Event) {
    const days = Number((e.target as HTMLSelectElement).value);
    if (!RETENTION_CHOICES.includes(days as (typeof RETENTION_CHOICES)[number])) return;
    this.hearth?.retention.set(days);
    this._retentionDays = days;
  }

  private _send = async (draft: HearthDraft): Promise<HearthDraft | undefined> => {
    await this.hearth?.sendText(draft.text, draft.image);
    return undefined;
  };

  render() {
    return html`
      ${this.settingsOpen
        ? html`<div class="settings">
            <label class="setting">
              <span>${msg('Keep messages for')}</span>
              <select class="retention" @change=${this._onRetentionChange}>
                ${RETENTION_CHOICES.map(
                  days => html`<option value=${String(days)} ?selected=${this._retentionDays === days}>
                    ${days === 1 ? msg('1 day') : msg(str`${days} days`)}
                  </option>`,
                )}
              </select>
            </label>
            <slot name="settings"></slot>
          </div>`
        : ''}
      <hearth-stream-view
        variant=${ifDefined(this.skin ? 'chat' : undefined)}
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
        .skin=${this.skin}
        .sendIcon=${this.sendIcon}
        .attachIcon=${this.attachIcon}
        .placeholder=${this.skin ? msg('Message the Hearth') : undefined}
      ></hearth-input>
    `;
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      color: var(--ink, #fff);
    }
    .settings {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin: 6px 8px 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface, #0e142c);
      font-size: 14px;
    }
    .setting {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    select {
      /* WebKitGTK draws a native select with the GTK theme (light) and
         ignores the background unless appearance is none (as .cp-select in
         room-view and the About box's select). */
      appearance: none;
      -webkit-appearance: none;
      color-scheme: dark;
      cursor: pointer;
      font: inherit;
      padding: 2px 24px 2px 8px;
      border-radius: 6px;
      border: 1px solid var(--line-strong, #ffffff40);
      background-color: var(--raised, #2b304a);
      background-image: linear-gradient(45deg, transparent 50%, var(--ink, #fff) 50%),
        linear-gradient(135deg, var(--ink, #fff) 50%, transparent 50%);
      background-position: calc(100% - 13px) 50%, calc(100% - 8px) 50%;
      background-size: 5px 5px, 5px 5px;
      background-repeat: no-repeat;
      color: var(--ink, #fff);
    }
    select option {
      background-color: var(--raised, #2b304a);
      color: var(--ink, #fff);
    }
    hearth-stream-view {
      flex: 1;
      min-height: 0;
    }
    .nobody-here {
      font-size: 12px;
      padding: 4px 10px;
      color: var(--mute, #0d1543);
    }
    hearth-input {
      padding: 6px 8px 8px;
    }
    /* The design's thread panel: 28px avatars, a 12px-padded composer over a line. */
    :host([skin='resonance']) hearth-stream-view {
      --chat-avatar-size: 28px;
    }
    :host([skin='resonance']) hearth-input {
      padding: 12px;
      border-top: 1px solid var(--line, #21263a);
    }
    :host([skin='resonance']) .nobody-here {
      padding: 4px 16px;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-panel': HearthPanel;
  }
}
