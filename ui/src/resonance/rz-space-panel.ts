// The Resonance space panel: the space's header, the Channels and Rooms
// segments, the channel list with "New channel", and the room list with
// "New room" (Space-desktop, Space-rooms, New-space-room). It renders what
// `<rz-shell>` gives it and fires events; it holds no channel or room state
// of its own beyond the open segment and the two new-item forms. The new
// room form has the design's name and Shared or Private choice; its "Room
// code" and "Show earlier messages" fields have no Presence backing and are
// not built.

import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import type { AgentPubKeyB64 } from '@holochain/client';
import type { ChannelSummary } from './channel-policy';
import { channelIdFromName } from './channel-policy';
import { orderRooms, type RzRoom } from './space-rooms';
import { rzIcon } from './icon';
import './rz-live-badge';
import { RzLayoutController } from './rz-layout';

export type RzSegment = 'channels' | 'rooms';

/** The time of a message as the list row shows it. */
function timeOf(created: number): string {
  return new Date(created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

@customElement('rz-space-panel')
export class RzSpacePanel extends LitElement {
  @property()
  spaceName = '';

  @property({ type: Number })
  memberCount = 1;

  @property({ attribute: false })
  channels: ChannelSummary[] = [];

  @property({ attribute: false })
  rooms: RzRoom[] = [];

  @property()
  selectedChannel: string | undefined;

  @property()
  myPubKey: AgentPubKeyB64 | undefined;

  @property({ attribute: false })
  nicknameOf: (agent: AgentPubKeyB64) => string | undefined = () => undefined;

  @state()
  _segment: RzSegment = 'channels';

  /** Reflects `layout` (phone fills the width). */
  readonly layoutController = new RzLayoutController(this, { reflect: true });

  @state()
  _creating = false;

  @state()
  _createError = '';

  @state()
  _creatingRoom = false;

  @state()
  _roomPrivate = false;

  @state()
  _roomError = '';

  updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('_creating') && this._creating) {
      (this.renderRoot.querySelector('.new-channel-input') as HTMLInputElement | null)?.focus();
    }
    if (changed.has('_creatingRoom') && this._creatingRoom) {
      (this.renderRoot.querySelector('.new-room-input') as HTMLInputElement | null)?.focus();
    }
  }

  private _closeRoomForm() {
    this._creatingRoom = false;
    this._roomPrivate = false;
    this._roomError = '';
  }

  private _submitRoom() {
    const input = this.renderRoot.querySelector('.new-room-input') as HTMLInputElement | null;
    const name = input?.value.trim() ?? '';
    if (!name) {
      this._roomError = 'Enter a room name.';
      return;
    }
    const isPrivate = this._roomPrivate;
    this._closeRoomForm();
    this._fire('rz-new-room', { name, private: isPrivate });
  }

  private _onNewRoomKey(e: KeyboardEvent) {
    if (e.key === 'Escape') this._closeRoomForm();
    else if (e.key === 'Enter') this._submitRoom();
  }

  private _renderNewRoom() {
    if (!this._creatingRoom) {
      return html`<div class="new">
        <button class="btn new-room" @click=${() => (this._creatingRoom = true)}>
          ${rzIcon('plus', 18)}New room</button>
      </div>`;
    }
    const kind = (priv: boolean, label: string, help: string) => html`
      <button class="kind" data-kind=${priv ? 'private' : 'shared'}
        aria-pressed=${this._roomPrivate === priv ? 'true' : 'false'}
        @click=${() => (this._roomPrivate = priv)}>
        <span class="kind-label">${priv ? rzIcon('lock', 16) : rzIcon('door', 16)}${label}</span>
        <span class="kind-help">${help}</span>
      </button>`;
    return html`<div class="new new-room-form">
      <input class="new-room-input" placeholder="Room name" aria-label="Room name"
        maxlength="80" @keydown=${(e: KeyboardEvent) => this._onNewRoomKey(e)} />
      ${this._roomError ? html`<span class="error">${this._roomError}</span>` : ''}
      <div class="kinds" role="group" aria-label="Who can see it">
        ${kind(false, 'Shared', 'Everyone in the space sees it in Rooms and can enter.')}
        ${kind(true, 'Private', 'Hidden from the list. Only you see it here.')}
      </div>
      <div class="form-actions">
        <button class="btn cancel-room" @click=${() => this._closeRoomForm()}>Cancel</button>
        <button class="btn primary create-room" @click=${() => this._submitRoom()}>Create room</button>
      </div>
    </div>`;
  }

  private _fire(name: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private _onNewChannelKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      this._creating = false;
      this._createError = '';
      return;
    }
    if (e.key !== 'Enter') return;
    const id = channelIdFromName((e.target as HTMLInputElement).value);
    if (!id) {
      this._createError = 'Use letters, numbers and dashes.';
      return;
    }
    this._creating = false;
    this._createError = '';
    this._fire('rz-new-channel', { id });
  }

  private _preview(c: ChannelSummary): string {
    if (!c.last) return '';
    const who = c.last.from === this.myPubKey ? 'You' : this.nicknameOf(c.last.from);
    const text = c.last.text || (c.last.attachment ? 'Attachment' : '');
    return who ? `${who}: ${text}` : text;
  }

  private _renderChannels() {
    return html`
      <div class="rows" role="list">
        ${repeat(
          this.channels,
          c => c.id,
          c => html`
            <button class="row channel-row" role="listitem" data-id=${c.id}
              aria-current=${c.id === this.selectedChannel ? 'true' : 'false'}
              @click=${() => this._fire('rz-open-channel', { id: c.id })}>
              <span class="tile">${rzIcon('hash', 20)}</span>
              <span class="text">
                <span class="line">
                  <span class="name">${c.id}</span>
                  ${c.last ? html`<span class="time">${timeOf(c.last.created)}</span>` : ''}
                </span>
                <span class="line">
                  <span class="preview">${this._preview(c)}</span>
                  ${c.unread > 0 ? html`<span class="unread">${c.unread}</span>` : ''}
                </span>
              </span>
            </button>
          `
        )}
      </div>
      <div class="new">
        ${this._creating
          ? html`<input class="new-channel-input" placeholder="Channel name" aria-label="Channel name"
                maxlength="40" @keydown=${(e: KeyboardEvent) => this._onNewChannelKey(e)} />
              ${this._createError ? html`<span class="error">${this._createError}</span>` : ''}`
          : html`<button class="btn new-channel" @click=${() => (this._creating = true)}>
              ${rzIcon('plus', 18)}New channel</button>`}
      </div>
    `;
  }

  private _renderRooms() {
    return html`
      <div class="rows" role="list">
        ${repeat(
          orderRooms(this.rooms),
          r => r.roleName ?? r.networkSeed ?? r.name,
          r => html`
            <button class="row room-row" role="listitem"
              @click=${() => this._fire('rz-enter-room', { roleName: r.roleName, networkSeed: r.networkSeed })}>
              <span class="tile">${r.private ? html`<span class="lock">${rzIcon('lock', 20)}</span>` : rzIcon('door', 20)}</span>
              <span class="text">
                <span class="line">
                  <span class="name">${r.name}</span>
                  ${r.roleName ? html`<rz-live-badge .roleName=${r.roleName}></rz-live-badge>` : ''}
                </span>
              </span>
            </button>
          `
        )}
      </div>
      ${this._renderNewRoom()}
    `;
  }

  render() {
    const seg = (id: RzSegment, label: string, icon: 'chat' | 'door') => html`
      <button class="segment" data-segment=${id} aria-pressed=${this._segment === id ? 'true' : 'false'}
        @click=${() => (this._segment = id)}>${rzIcon(icon, 16)}${label}</button>`;
    return html`
      <header>
        <button class="icon-btn back" aria-label="All spaces" title="All spaces"
          @click=${() => this._fire('rz-open-space', { appId: null })}>${rzIcon('back', 20)}</button>
        <div class="heading">
          <div class="title">${this.spaceName}</div>
          <div class="subtitle">${this.memberCount === 1 ? '1 member' : `${this.memberCount} members`}</div>
        </div>
      </header>
      <div class="segments" role="group">
        ${seg('channels', 'Channels', 'chat')}${seg('rooms', 'Rooms', 'door')}
      </div>
      ${this._segment === 'channels' ? this._renderChannels() : this._renderRooms()}
    `;
  }

  static styles = css`
    :host([hidden]) {
      display: none;
    }
    :host([layout='phone']) {
      width: 100%;
      border-right: 0;
    }
    :host {
      display: flex;
      flex-direction: column;
      width: 340px;
      flex: none;
      background: var(--bg);
      border-right: 1px solid var(--line);
      color: var(--ink);
      font-family: var(--font);
      min-height: 0;
      /* The last row and the new-item forms clear a phone's home
         indicator (viewport-fit=cover). */
      box-sizing: border-box;
      padding-bottom: env(safe-area-inset-bottom, 0px);
    }
    button {
      font: inherit;
      color: inherit;
      border: 0;
      background: none;
      cursor: pointer;
    }
    button:focus-visible, input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 14px 12px 12px 16px;
      border-bottom: 1px solid var(--line);
    }
    .icon-btn {
      width: 40px;
      height: 40px;
      border-radius: var(--r-md);
      color: var(--ink-2);
      display: grid;
      place-items: center;
      flex: none;
    }
    .heading {
      flex: 1;
      min-width: 0;
    }
    .title {
      font: 800 20px/1.2 var(--font);
      letter-spacing: -0.02em;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .subtitle {
      font: 500 12.5px/1.2 var(--font);
      color: var(--mute);
      margin-top: 2px;
    }
    .segments {
      display: flex;
      gap: 4px;
      margin: 12px 16px;
      padding: 4px;
      border-radius: var(--r-lg);
      background: var(--surface);
    }
    .segment {
      flex: 1;
      height: 36px;
      border-radius: var(--r-sm);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font: 700 14px/1 var(--font);
      color: var(--ink-2);
    }
    .segment[aria-pressed='true'] {
      background: var(--accent);
      color: var(--on-accent);
    }
    .rows {
      overflow-y: auto;
    }
    .row {
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      padding: 10px 16px;
      text-align: left;
    }
    .row:hover {
      background: var(--surface);
    }
    .row[aria-current='true'] {
      background: var(--raised);
    }
    .tile {
      width: 40px;
      height: 40px;
      flex: none;
      border-radius: var(--r-md);
      background: var(--surface);
      color: var(--ink-2);
      display: grid;
      place-items: center;
    }
    .lock {
      display: grid;
    }
    .text {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .line {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font: 700 15px/1.2 var(--font);
    }
    .time {
      font: 500 12px/1 var(--font);
      color: var(--mute);
    }
    .preview {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font: 400 13.5px/1.2 var(--font);
      color: var(--ink-3);
    }
    .unread {
      min-width: 22px;
      height: 22px;
      padding: 0 6px;
      box-sizing: border-box;
      border-radius: 11px;
      background: var(--accent);
      color: var(--on-accent);
      font: 700 12px/22px var(--font);
      text-align: center;
    }
    .new {
      padding: 8px 16px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .btn {
      align-self: flex-start;
      height: 36px;
      padding: 0 14px;
      border-radius: var(--r-md);
      background: var(--raised);
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font: 700 14px/1 var(--font);
    }
    .new-channel-input {
      height: 40px;
      padding: 0 14px;
      border-radius: var(--r-md);
      border: 1px solid var(--line-strong);
      background: var(--bg);
      color: var(--ink);
      font: 400 15px/1 var(--font);
    }
    .error {
      font: 400 13px/1.4 var(--font);
      color: var(--danger-ink);
    }
    .new-room-form {
      margin: 0 16px 12px;
      padding: 14px;
      border-radius: var(--r-lg);
      background: var(--surface);
      border: 1px solid var(--line-strong);
      gap: 10px;
    }
    .new-room-input {
      height: 40px;
      padding: 0 14px;
      border-radius: var(--r-md);
      border: 1px solid var(--line-strong);
      background: var(--bg);
      color: var(--ink);
      font: 400 15px/1 var(--font);
    }
    .kinds {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .kind {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 10px 12px;
      border-radius: var(--r-md);
      border: 1px solid var(--line);
      text-align: left;
    }
    .kind[aria-pressed='true'] {
      border-color: var(--accent);
      background: var(--raised);
    }
    .kind-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font: 700 14px/1.2 var(--font);
    }
    .kind-help {
      font: 400 12.5px/1.35 var(--font);
      color: var(--ink-3);
    }
    .form-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .form-actions .btn {
      align-self: auto;
    }
    .btn.primary {
      background: var(--accent);
      color: var(--on-accent);
    }
  `;
}
