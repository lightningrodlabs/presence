// The Resonance channel view (Chat-desktop): the header, the live-call
// banner, one channel's messages from the space Hearth and the input.
//
// Messages are `<hearth-stream-view channel=...>` and the input is
// `<hearth-input>`, wired as `<hearth-panel>` wires them; only the channel
// id is added to a send. Every channel's call is the main room's call
// (spike ruling): "Start call" and "Join" both fire `rz-start-call`, which
// the shell turns into entering the main room.
//
// Events: `rz-start-call` and `rz-channel-read` (after a read mark is
// written), both bubbling and composed.

import { LitElement, css, html, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { RoomHearth } from '../hearth/room-hearth';
import { keyed } from 'lit/directives/keyed.js';
import type {
  HearthDraft,
  HearthDraftHolder,
} from '../hearth/elements/hearth-draft';
import { channelOf, type HearthMessage } from '../hearth/hearth-stream';
import { isChannelId } from '../hearth/hearth-payload';
import type { ChannelStorage } from './channel-storage';
import { rzIcon } from './icon';
import '../hearth/elements/hearth-stream-view';
import '../hearth/elements/hearth-input';
import './rz-live-badge';
import { RzLayoutController } from './rz-layout';

@customElement('rz-channel-view')
export class RzChannelView extends LitElement {
  @property({ attribute: false })
  hearth: RoomHearth | undefined;

  @property()
  channelId = '';

  @property()
  spaceName = '';

  @property({ type: Number })
  memberCount = 1;

  /** The role of the space's main room, whose call the banner reports. */
  @property()
  mainRoomRole = 'presence';

  @property({ attribute: false })
  channelStore: ChannelStorage | undefined;

  /** Our own call in the main room is open (minimized over this view):
   *  the "Call in progress" banner would point at the call we are in. */
  @property({ type: Boolean })
  inCall = false;

  @state()
  _liveCount = 0;

  /** Reflects `layout`; on phone the header has a back chevron. */
  readonly layoutController = new RzLayoutController(this, { reflect: true });

  private _messages: HearthMessage[] = [];
  /** One unsent draft per channel, in memory for the life of the view. */
  private _drafts = new Map<string, HearthDraft>();
  private _holders = new Map<string, HearthDraftHolder>();

  private _draftFor(channel: string): HearthDraftHolder {
    let holder = this._holders.get(channel);
    if (!holder) {
      holder = {
        get: () => this._drafts.get(channel) ?? { text: '' },
        set: draft => void this._drafts.set(channel, draft),
      };
      this._holders.set(channel, holder);
    }
    return holder;
  }

  private _readDue = false;
  private _unsubscribe: (() => void) | undefined;
  private _subscribed: RoomHearth | undefined;

  connectedCallback(): void {
    super.connectedCallback();
    this._subscribe();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._release();
  }

  willUpdate(changed: PropertyValues<this>) {
    if (changed.has('hearth') && this.isConnected) this._subscribe();
    if (changed.has('channelId')) this._readDue = true;
  }

  updated() {
    // Read marks are written after the render, never inside it.
    if (this._readDue) {
      this._readDue = false;
      this._markRead();
    }
  }

  private _subscribe() {
    if (this._subscribed === this.hearth && this._unsubscribe) return;
    this._release();
    const hearth = this.hearth;
    if (!hearth) return;
    this._subscribed = hearth;
    this._unsubscribe = hearth.stream.messages.subscribe(messages => {
      this._messages = messages;
      this._readDue = true;
      this.requestUpdate();
    });
  }

  private _release() {
    this._unsubscribe?.();
    this._unsubscribe = undefined;
    this._subscribed = undefined;
  }

  /** Marks the channel's newest message read; the view is shown, so everything in it is seen. */
  private _markRead() {
    const id = this.channelId;
    if (!isChannelId(id) || !this.channelStore) return;
    let newest = -1;
    for (const m of this._messages)
      if (channelOf(m) === id && m.created > newest) newest = m.created;
    if (newest < 0) return;
    if (!this.channelStore.markRead(id, newest)) return;
    // The space panel's unread count reads the same storage.
    this.dispatchEvent(
      new CustomEvent('rz-channel-read', { bubbles: true, composed: true })
    );
  }

  private _send = async (
    draft: HearthDraft
  ): Promise<HearthDraft | undefined> => {
    // `sendText` does not validate the channel id; a bad one is not sent into a channel.
    if (!isChannelId(this.channelId)) return draft;
    await this.hearth?.sendText(draft.text, draft.image, this.channelId);
    return undefined;
  };

  private _startCall() {
    this.dispatchEvent(
      new CustomEvent('rz-start-call', { bubbles: true, composed: true })
    );
  }

  render() {
    const members = `${this.memberCount} member${
      this.memberCount === 1 ? '' : 's'
    }`;
    return html`
      <header class="header">
        ${this.layoutController.phone
          ? html`<button class="back" aria-label="Back to the space" title="Back"
              @click=${() => this.dispatchEvent(new CustomEvent('rz-back', { bubbles: true, composed: true }))}
              >${rzIcon('back', 20)}</button>`
          : ''}
        <div class="heading">
          <div class="title">#${' '}${this.channelId}</div>
          <div class="subtitle">${this.spaceName} · ${members}</div>
        </div>
        <rz-live-badge
          .roleName=${this.mainRoomRole}
          @rz-live-count=${(e: CustomEvent<{ count: number }>) =>
            (this._liveCount = e.detail.count)}
        ></rz-live-badge>
        <button class="start-call" aria-label="Start call" @click=${this._startCall}>
          ${rzIcon('phone', 18)}<span class="start-call-label">Start call</span>
        </button>
      </header>
      ${this._liveCount > 0 && !this.inCall
        ? html`<div class="banner" role="status">
            ${rzIcon('phone', 18)}<span class="banner-text"
              >Call in progress</span
            >
            <button class="join" @click=${this._startCall}>Join</button>
          </div>`
        : ''}
      <hearth-stream-view
        variant="chat"
        .hearth=${this.hearth}
        .channel=${this.channelId}
      ></hearth-stream-view>
      <div class="composer">
        ${keyed(
          this.channelId,
          html`<hearth-input
            .send=${this._send}
            .anyTargetOnSignalsMedia=${() =>
              this.hearth?.anyTargetOnSignalsMedia() ?? false}
            .members=${() => this.hearth?.mentionMembers() ?? []}
            .offerFile=${(file: File) =>
              this.hearth?.offerFile(file) ?? Promise.resolve()}
            .dictation=${this.hearth?.dictation}
            .draft=${this._draftFor(this.channelId)}
            skin="resonance"
            .placeholder=${`Message #${this.channelId}`}
            .sendIcon=${rzIcon('send', 20)}
            .attachIcon=${rzIcon('plus', 20)}
          ></hearth-input>`
        )}
      </div>
    `;
  }

  // No token sheet: the colours come from the shell's tokens (and its
  // `data-theme`), which custom properties carry into this shadow root.
  static styles = [
    css`
      :host([hidden]) {
        display: none;
      }
      .back {
        all: unset;
        box-sizing: border-box;
        flex: none;
        width: 40px;
        height: 40px;
        display: grid;
        place-items: center;
        border-radius: var(--r-md);
        color: var(--ink-2);
        cursor: pointer;
      }
      :host([layout='phone']) .header {
        padding: 12px 12px;
        gap: 8px;
      }
      :host([layout='phone']) .title {
        font-size: 18px;
      }
      :host([layout='phone']) .start-call {
        width: 40px;
        height: 40px;
        padding: 0;
        justify-content: center;
      }
      :host([layout='phone']) .start-call-label {
        display: none;
      }
      :host([layout='phone']) .composer {
        padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px));
      }
      :host {
        display: flex;
        flex-direction: column;
        flex: 1;
        min-width: 0;
        min-height: 0;
        width: 100%;
        height: 100%;
        background: var(--bg);
        color: var(--ink);
        font: 400 14px/1.2 var(--font);
      }
      .header {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 14px 16px;
        border-bottom: 1px solid var(--line);
      }
      .heading {
        flex: 1;
        min-width: 0;
      }
      .title {
        font: 800 20px/1.2 var(--font);
        color: var(--ink);
      }
      .subtitle {
        margin-top: 4px;
        font: 400 13px/1.2 var(--font);
        color: var(--mute);
      }
      .start-call {
        all: unset;
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 10px 16px;
        border-radius: var(--r-md);
        background: var(--raised);
        color: var(--ink);
        font: 700 14px/1 var(--font);
        cursor: pointer;
      }
      .start-call:focus-visible,
      .join:focus-visible {
        outline: 2px solid var(--accent);
      }
      .banner {
        display: flex;
        align-items: center;
        gap: 10px;
        margin: 10px 16px 0;
        padding: 10px 12px;
        border-radius: var(--r-lg);
        background: var(--live-bg);
        color: var(--live-ink);
      }
      .banner svg {
        color: var(--live);
      }
      .banner-text {
        flex: 1;
        font: 700 14px/1.2 var(--font);
      }
      .join {
        all: unset;
        padding: 8px 14px;
        border-radius: var(--r-sm);
        background: var(--live);
        color: var(--on-accent);
        font: 700 14px/1 var(--font);
        cursor: pointer;
      }
      hearth-stream-view {
        flex: 1;
        min-height: 0;
      }
      .composer {
        padding: 10px 16px 14px;
        border-top: 1px solid var(--line);
      }
    `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    'rz-channel-view': RzChannelView;
  }
}
