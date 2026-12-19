// The room Hearth's conversation: messages and cuts in the order of
// `hearthTimeline`, with the sender, the time, the text and, on our own
// messages, the confirmation mark. Behavior follows Moss
// `src/renderer/src/groups/elements/foyer-stream.ts` at 3ae5522c; not a copy:
// the text is rendered as text nodes and links (`hearth-text.ts`), never as
// HTML; the marks follow `decideAckMark`; the subscriptions are taken in
// `connectedCallback` and released in `disconnectedCallback`, because a
// `StoreSubscriber` does not resubscribe after a `repeat()` move.

import { css, html, LitElement, type PropertyValues } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { localized, msg, str } from '@lit/localize';
import { decodeHashFromBase64, type AgentPubKeyB64 } from '@holochain/client';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';

import '../../room/elements/avatar-with-nickname';
import { decideAckMark } from '../hearth-ack-mark.js';
import type { SaveFileResult } from '../../host/host.js';
import { cleanFileName, type FileOffer } from '../hearth-attachment.js';
import type { DownloadState } from '../hearth-file-downloads.js';
import { hearthTimeline, type HearthCut } from '../hearth-history.js';
import { channelOf, type HearthMessage } from '../hearth-stream.js';
import { avatarColor, initials } from '../../resonance/avatar-color.js';
import type { RoomHearth } from '../room-hearth.js';
import './hearth-file-offer.js';
import { hearthMessageParts, isOpenableLink, type HearthMentionName } from './hearth-text.js';
import { hearthTime } from './hearth-time.js';

/** How close to the end the view must be to follow new messages, in pixels. */
const AT_BOTTOM_SLACK_PX = 40;

@localized()
@customElement('hearth-stream-view')
export class HearthStreamView extends LitElement {
  @property({ attribute: false })
  hearth: RoomHearth | undefined;

  /** The host's save of a received file; without it a file is not downloaded. */
  @property({ attribute: false })
  saveFile: ((filename: string, bytes: Uint8Array) => Promise<SaveFileResult>) | undefined;

  /** The host's opener of an http(s) link; without it a link is plain text. */
  @property({ attribute: false })
  openExternal: ((url: string) => void) | undefined;

  /** When set, only the messages whose `channelOf` equals it show (the Resonance channel view). */
  @property()
  channel: string | undefined;

  /** `chat` renders the Resonance message layout; the default is the room Hearth's bubbles. */
  @property({ reflect: true })
  variant: 'bubble' | 'chat' = 'bubble';

  @state() private _downloads: Record<number, DownloadState> = {};
  /** Offers being saved now, and offers whose last save failed (by `created`). */
  @state() private _saving = new Set<number>();
  @state() private _saveFailed = new Set<number>();
  /** Offers whose last save went to the host's download, which cannot say whether it was kept. */
  @state() private _handedOff = new Set<number>();
  @state() private _messages: HearthMessage[] = [];
  @state() private _acks: Record<number, AgentPubKeyB64[]> = {};
  @state() private _cuts: HearthCut[] = [];
  @state() private _reachable: AgentPubKeyB64[] = [];

  @query('.stream')
  private _scroller: HTMLElement | undefined;

  private _unsubs: Array<() => void> = [];
  private _subscribed: RoomHearth | undefined;
  /** Whether the next render should end at the newest message. */
  private _stickToBottom = true;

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

  protected updated() {
    if (this._stickToBottom && this._scroller) {
      this._scroller.scrollTop = this._scroller.scrollHeight;
      // Until the next message: an ack or a cut does not pull a reader down.
      this._stickToBottom = false;
    }
  }

  private _subscribe() {
    if (this._subscribed === this.hearth && this._unsubs.length > 0) return;
    this._release();
    const hearth = this.hearth;
    if (!hearth) return;
    this._subscribed = hearth;
    this._stickToBottom = true;
    this._unsubs.push(
      hearth.stream.messages.subscribe(messages => {
        this._stickToBottom = this._isAtBottom();
        this._messages = messages;
      }),
      hearth.stream.acks.subscribe(acks => {
        this._acks = acks;
      }),
      hearth.history.cuts.subscribe(cuts => {
        this._cuts = cuts;
      }),
      hearth.downloads.subscribe(downloads => {
        this._downloads = downloads;
      }),
      hearth.reachable.subscribe(reachable => {
        this._reachable = reachable;
      }),
      // A nickname that arrives late re-marks the mentions.
      hearth.nicknameChanges.subscribe(() => this.requestUpdate()),
    );
  }

  private _release() {
    for (const unsubscribe of this._unsubs.splice(0)) unsubscribe();
    this._subscribed = undefined;
  }

  private _isAtBottom(): boolean {
    const s = this._scroller;
    if (!s) return true;
    return s.scrollHeight - (s.scrollTop + s.clientHeight) < AT_BOTTOM_SLACK_PX;
  }

  /** Who a mention is marked for: us, then everyone whose nickname we know. */
  private _mentionNames(): HearthMentionName[] {
    const hearth = this.hearth;
    if (!hearth) return [];
    const names: HearthMentionName[] = [];
    const seen = new Set<string>();
    const add = (nickname: string | undefined, me: boolean) => {
      if (!nickname || seen.has(nickname.toLowerCase())) return;
      seen.add(nickname.toLowerCase());
      names.push({ nickname, me });
    };
    add(hearth.myNickname(), true);
    for (const agent of this._reachable) add(hearth.nicknameOf(agent), false);
    for (const message of this._messages) {
      if (message.from !== hearth.myPubKey) add(hearth.nicknameOf(message.from), false);
    }
    return names;
  }

  private _renderText(text: string, names: HearthMentionName[]) {
    return hearthMessageParts(text, names).map(part => {
      switch (part.kind) {
        case 'text':
          return part.text;
        case 'link': {
          // A new window is the host's to open: the stand-alone app denies
          // one, so without an opener the link stays plain, selectable text.
          const open = this.openExternal;
          if (!open || !isOpenableLink(part.href)) return part.text;
          return html`<a
            href=${part.href}
            rel="noopener noreferrer"
            @click=${(e: Event) => {
              e.preventDefault();
              open(part.href);
            }}
            >${part.text}</a
          >`;
        }
        case 'mention':
          return html`<span class="mention ${part.me ? 'mention-me' : ''}">${part.text}</span>`;
        case 'break':
          return html`<br />`;
        default: {
          const _exhaustive: never = part;
          return _exhaustive;
        }
      }
    });
  }

  /** Saves the downloaded bytes through the host, then releases them. A cancelled or failed save keeps them. */
  private async _save(created: number, offer: FileOffer) {
    const hearth = this.hearth;
    const download = this._downloads[created];
    if (!hearth || !this.saveFile || download?.state !== 'done' || this._saving.has(created)) return;
    this._saving = new Set(this._saving).add(created);
    this._saveFailed = new Set([...this._saveFailed].filter(c => c !== created));
    this._handedOff = new Set([...this._handedOff].filter(c => c !== created));
    try {
      const outcome = await this.saveFile(cleanFileName(offer.name), download.bytes);
      // Only a save the host vouches for releases the bytes.
      if (outcome.result === 'saved') hearth.markFileSaved(created);
      else if (outcome.result === 'handed-off') this._handedOff = new Set(this._handedOff).add(created);
    } catch {
      this._saveFailed = new Set(this._saveFailed).add(created);
    } finally {
      this._saving = new Set([...this._saving].filter(c => c !== created));
    }
  }

  private _renderFile(message: HearthMessage, offer: FileOffer, mine: boolean) {
    const { created } = message;
    return html`<hearth-file-offer
      .offer=${offer}
      .state=${this._downloads[created]}
      .mine=${mine}
      .canSave=${!!this.saveFile}
      .saving=${this._saving.has(created)}
      .saveFailed=${this._saveFailed.has(created)}
      .handedOff=${this._handedOff.has(created)}
      @accept=${() => this.hearth?.download(created)}
      @cancel=${() => this.hearth?.cancelDownload(created)}
      @save=${() => void this._save(created, offer)}
    ></hearth-file-offer>`;
  }

  private _renderMark(message: HearthMessage) {
    const confirmed = this._acks[message.created] ?? [];
    const mark = decideAckMark({ confirmed, reachable: this._reachable });
    if (mark.marks === 0) return '';
    return html`
      <sl-tooltip hoist>
        <div slot="content" class="confirmed-by">
          <div>${msg('Received by')}</div>
          ${confirmed.map(
            agent => html`<avatar-with-nickname
              .agentPubKey=${decodeHashFromBase64(agent)}
              .size=${16}
              .nicknameSize=${13}
            ></avatar-with-nickname>`,
          )}
        </div>
        <span
          class="ack"
          tabindex="0"
          aria-label=${mark.marks === 2
            ? msg('Received by everyone here')
            : msg(str`Received by ${confirmed.length}`)}
          >${mark.marks === 2 ? '✓✓' : '✓'}</span
        >
      </sl-tooltip>
    `;
  }

  /** Asks the page for the large view; room-view shows it over the whole room. */
  private _showImage(dataUrl: string) {
    this.dispatchEvent(
      new CustomEvent('hearth-show-image', { detail: { dataUrl }, bubbles: true, composed: true }),
    );
  }

  private _renderMessage(
    message: HearthMessage,
    beforeCut: boolean,
    now: number,
    names: HearthMentionName[],
  ) {
    const mine = message.from === this.hearth?.myPubKey;
    const image = message.attachment?.kind === 'image' ? message.attachment : undefined;
    return html`
      <div class="msg ${mine ? 'mine' : ''} ${beforeCut ? 'before-cut' : ''}">
        <div class="msg-head">
          ${mine
            ? html`<span class="me">${msg('you')}</span>`
            : html`<avatar-with-nickname
                .agentPubKey=${decodeHashFromBase64(message.from)}
                .size=${20}
                .nicknameSize=${14}
              ></avatar-with-nickname>`}
          <span class="time">${hearthTime(message.created, now)}</span>
        </div>
        ${image
          ? html`<img
              class="msg-image"
              src=${image.dataUrl}
              width=${image.width}
              height=${image.height}
              alt=${msg('Image in the message')}
              title=${msg('Show it larger')}
              tabindex="0"
              @click=${() => this._showImage(image.dataUrl)}
              @keydown=${(e: KeyboardEvent) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                this._showImage(image.dataUrl);
              }}
            />`
          : ''}
        ${message.attachment?.kind === 'file' ? this._renderFile(message, message.attachment, mine) : ''}
        <div class="msg-body">
          <div class="msg-text">${this._renderText(message.text, names)}</div>
          ${mine ? this._renderMark(message) : ''}
        </div>
      </div>
    `;
  }

  private _renderChatMessage(message: HearthMessage, now: number, names: HearthMentionName[]) {
    const hearth = this.hearth;
    const mine = message.from === hearth?.myPubKey;
    const author = mine ? (hearth?.myNickname() ?? msg('you')) : (hearth?.nicknameOf(message.from) ?? message.from.slice(0, 8));
    const image = message.attachment?.kind === 'image' ? message.attachment : undefined;
    return html`
      <div class="chat-msg">
        <span class="chat-avatar" style="background: var(${avatarColor(message.from)})" aria-hidden="true"
          >${initials(author)}</span
        >
        <div class="chat-main">
          <div class="chat-head">
            <span class="chat-author">${author}</span>
            <span class="time">${hearthTime(message.created, now)}</span>
          </div>
          ${image
            ? html`<img
                class="msg-image"
                src=${image.dataUrl}
                width=${image.width}
                height=${image.height}
                alt=${msg('Image in the message')}
                @click=${() => this._showImage(image.dataUrl)}
              />`
            : ''}
          ${message.attachment?.kind === 'file' ? this._renderFile(message, message.attachment, mine) : ''}
          <div class="msg-body">
            <div class="msg-text">${this._renderText(message.text, names)}</div>
            ${mine ? this._renderMark(message) : ''}
          </div>
        </div>
      </div>
    `;
  }

  private _renderCut(cuts: HearthCut[], now: number) {
    const from = hearthTime(cuts[0].from, now);
    const to = hearthTime(cuts[cuts.length - 1].to, now);
    return html`
      <div class="cut" role="separator">${msg(str`Could not receive from ${from} to ${to}`)}</div>
    `;
  }

  render() {
    // A wall-clock read for the time labels only (paint, not liveness):
    // message times are wall-clock times, so "today" is decided on the same clock.
    const now = Date.now();
    const channel = this.channel;
    const shown = channel ? this._messages.filter(m => channelOf(m) === channel) : this._messages;
    const items = hearthTimeline(shown, this._cuts);
    const names = this._mentionNames();
    return html`
      <div class="stream" role="log">
        ${repeat(
          items,
          item => (item.type === 'cut' ? `cut-${item.cuts[0].from}` : `msg-${item.message.created}`),
          item =>
            item.type === 'cut'
              ? this._renderCut(item.cuts, now)
              : this.variant === 'chat'
                ? this._renderChatMessage(item.message, now, names)
                : this._renderMessage(item.message, item.beforeCut, now, names),
        )}
      </div>
    `;
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .stream {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overflow-x: hidden;
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 4px 8px;
      scrollbar-width: thin;
    }
    .msg {
      align-self: flex-start;
      max-width: calc(100% - 24px);
      padding: 4px 10px;
      border-radius: 10px;
      background: var(--raised, #0e142cb0);
      color: var(--ink, #fff);
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .msg.mine {
      align-self: flex-end;
      background: var(--surface, #17529f);
    }
    .msg-head {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
    }
    .me {
      font-weight: 600;
      color: var(--ink-2, #cd9f9f);
    }
    .time {
      color: var(--mute, #ffffffa0);
      font-size: 12px;
    }
    .msg-body {
      display: flex;
      align-items: flex-end;
      gap: 6px;
    }
    .msg-text {
      flex: 1;
      font-size: 15px;
      white-space: pre-wrap;
    }
    .mention {
      font-weight: 600;
      color: var(--accent, #c6d2ff);
    }
    .mention-me {
      background: var(--raised, #facece40);
      color: var(--accent, #facece);
      border-radius: 4px;
      padding: 0 2px;
    }
    .msg-image {
      display: block;
      max-width: 100%;
      height: auto;
      margin-top: 4px;
      border-radius: 8px;
      cursor: zoom-in;
    }
    a {
      color: inherit;
      text-decoration: underline;
    }
    .ack {
      font-size: 12px;
      color: var(--accent, #c6d2ff);
      cursor: default;
    }
    .confirmed-by {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    :host([variant='chat']) .stream {
      gap: 0;
      padding: 6px 16px;
    }
    /* Few messages sit at the bottom, as in the design. */
    :host([variant='chat']) .stream::before {
      content: '';
      margin-top: auto;
    }
    .chat-msg {
      display: flex;
      gap: 10px;
      padding: 6px 16px 6px 0;
      font-family: var(--font, inherit);
    }
    .chat-avatar {
      flex: none;
      /* The panel sets 28px; the channel view keeps 32px. */
      width: var(--chat-avatar-size, 32px);
      height: var(--chat-avatar-size, 32px);
      border-radius: 50%;
      display: grid;
      place-items: center;
      color: #fff;
      font-size: 11px;
      font-weight: 700;
    }
    .chat-main {
      min-width: 0;
      flex: 1;
    }
    .chat-head {
      display: flex;
      align-items: baseline;
      gap: 8px;
    }
    .chat-author {
      font-size: 14px;
      font-weight: 700;
      color: var(--ink, #fff);
    }
    :host([variant='chat']) .msg-text {
      font-size: 14.5px;
      line-height: 1.45;
      color: var(--ink-body, #fff);
    }
    .before-cut {
      opacity: 0.6;
    }
    .before-cut:hover,
    .before-cut:focus-within {
      opacity: 1;
    }
    .cut {
      margin: 8px 0;
      padding: 6px;
      text-align: center;
      font-size: 12px;
      font-weight: 600;
      color: var(--mute, #0d1543);
      border-top: 1px dashed var(--line, #0d154380);
      border-bottom: 1px dashed var(--line, #0d154380);
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-stream-view': HearthStreamView;
  }
}
