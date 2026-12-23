// The Resonance sidebar: the app name, the + button, a search field over
// space names, the spaces, and the user's name at the bottom
// (Space-desktop / Home-desktop). It fires events; `<rz-shell>` acts.

import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import type { SpaceSummary } from '../host/host';
import { APP_NAME } from './skin';
import { avatarColor, initials } from './avatar-color';
import { rzIcon, rzLogo } from './icon';
import { RzLayoutController } from './rz-layout';

@customElement('rz-space-list')
export class RzSpaceList extends LitElement {
  @property({ attribute: false })
  spaces: SpaceSummary[] = [];

  @property()
  current = '';

  @property()
  myName: string | undefined;

  /** The name opens an editor (`rz-edit-name`): the stand-alone home. */
  @property({ type: Boolean })
  nameEditable = false;

  @state()
  _query = '';

  /** Reflects `layout` (phone fills the width). */
  readonly layoutController = new RzLayoutController(this, { reflect: true });

  private _fire(name: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  render() {
    const q = this._query.trim().toLowerCase();
    const shown = q ? this.spaces.filter(s => s.name.toLowerCase().includes(q)) : this.spaces;
    const me = this.myName ?? '';
    return html`
      <header>
        <h1>${rzLogo(22)}<span>${APP_NAME}</span></h1>
        <button class="icon-btn new-space" aria-label="New space or join" title="New space or join"
          @click=${() => this._fire('rz-open-space', { appId: null })}>${rzIcon('plus', 20)}</button>
      </header>
      <label class="search">
        ${rzIcon('search', 18)}
        <input type="search" placeholder="Search" aria-label="Search spaces"
          .value=${this._query}
          @input=${(e: Event) => (this._query = (e.target as HTMLInputElement).value)} />
      </label>
      <div class="rows" role="list">
        ${repeat(
          shown,
          s => s.appId,
          s => html`
            <button class="space-row" role="listitem" aria-current=${s.appId === this.current ? 'true' : 'false'}
              @click=${() => this._fire('rz-open-space', { appId: s.appId })}>
              <span class="avatar" style="background: var(${avatarColor(s.appId)})">
                ${initials(s.name)}<span class="badge">${rzIcon('layers', 11)}</span>
              </span>
              <span class="name">${s.name}</span>
            </button>
          `
        )}
      </div>
      <footer>
        <span class="me-avatar" style="background: var(${avatarColor(me)})">${initials(me)}</span>
        ${this.nameEditable
          ? html`<button class="me me-btn" title="Change your name" @click=${() => this._fire('rz-edit-name', {})}>${me}</button>`
          : html`<span class="me">${me}</span>`}
        <button class="icon-btn about-btn" aria-label="About" title="About"
          @click=${() => this._fire('rz-open-about', {})}>${rzIcon('settings', 20)}</button>
      </footer>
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
      background: var(--bg-chrome);
      border-right: 1px solid var(--line);
      color: var(--ink);
      font-family: var(--font);
      min-height: 0;
    }
    header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 14px 12px 12px 16px;
      border-bottom: 1px solid var(--line);
    }
    h1 {
      flex: 1;
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0;
      font: 800 20px/1.2 var(--font);
      letter-spacing: -0.02em;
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
    .icon-btn {
      width: 40px;
      height: 40px;
      border-radius: var(--r-md);
      background: var(--raised);
      color: var(--ink-2);
      display: grid;
      place-items: center;
    }
    .search {
      display: flex;
      align-items: center;
      gap: 10px;
      height: 40px;
      margin: 10px 16px 6px;
      padding: 0 12px;
      border-radius: var(--r-md);
      background: var(--surface);
      color: var(--mute);
    }
    .search input {
      flex: 1;
      min-width: 0;
      border: 0;
      background: none;
      color: var(--ink);
      font: 400 14px/1 var(--font);
    }
    .search input:focus-visible {
      outline: none;
    }
    .rows {
      flex: 1;
      overflow-y: auto;
    }
    .space-row {
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      padding: 10px 16px;
      text-align: left;
    }
    .space-row:hover {
      background: var(--surface);
    }
    .space-row[aria-current='true'] {
      background: var(--raised);
    }
    .avatar, .me-avatar {
      position: relative;
      flex: none;
      display: grid;
      place-items: center;
      color: #fff;
      font-weight: 700;
    }
    .avatar {
      width: 44px;
      height: 44px;
      border-radius: var(--r-md);
      font-size: 15px;
    }
    .badge {
      position: absolute;
      right: -4px;
      bottom: -4px;
      width: 18px;
      height: 18px;
      border-radius: var(--r-check);
      background: var(--raised);
      color: var(--ink-2);
      display: grid;
      place-items: center;
      box-shadow: 0 0 0 2px var(--bg);
    }
    .name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font: 700 15px/1.2 var(--font);
    }
    footer {
      display: flex;
      align-items: center;
      gap: 10px;
      /* Above a phone's home indicator (viewport-fit=cover). */
      padding: 16px 16px calc(16px + env(safe-area-inset-bottom, 0px));
      border-top: 1px solid var(--line);
    }
    .me-avatar {
      width: 32px;
      height: 32px;
      border-radius: 50%;
      font-size: 11px;
    }
    .me {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: left;
      font: 700 15px/1.2 var(--font);
    }
    .about-btn {
      width: 36px;
      height: 36px;
      background: none;
    }
  `;
}
