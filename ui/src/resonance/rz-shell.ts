// The Resonance skin's Home view in the stand-alone app: the spaces
// sidebar (`rz-space-list`), the open space's panel (`rz-space-panel`) and
// the main pane (Space-desktop). `<presence-app>` renders it in place of
// its Home view when the skin is on and the host has `spaces`.
//
// The channel list is `summarizeChannels` over the space channels' Hearth
// stream and this device's channel storage. Only a channel the user creates
// through "New channel" is stored as created (ruling R3): channels seen in
// messages are listed from the stream, never stored.
//
// Events: `rz-enter-room` (`detail: { roleName, networkSeed }`, from the
// panel) and `rz-open-channel` (`detail: { id }`), both bubbling and
// composed. `selectedChannel` is the open channel, for the main pane.

import { LitElement, css, html, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { PresenceHost, SpaceSummary } from '../host/host';
import { DEFAULT_CHANNEL_ID } from '../hearth/hearth-payload';
import type { RoomHearth } from '../hearth/room-hearth';
import type { HearthMessage } from '../hearth/hearth-stream';
import { summarizeChannels, type ChannelSummary } from './channel-policy';
import type { ChannelStorage } from './channel-storage';
import type { RzRoom } from './space-rooms';
import { decideTheme, readAppearance } from './skin';
import { resonanceTokens } from './tokens';
import { rzIcon } from './icon';
import { RzLayoutController } from './rz-layout';
import { ISSUES_URL, backgroundThrottlingControl, openUrl, tauriBridge } from '../host/standalone-host';
import { backgroundTestResumes } from '../standalone/background-audio-test';
import '../standalone/standalone-about';
import './rz-space-list';
import './rz-space-panel';
import './rz-channel-view';

declare const __APP_VERSION__: string;
declare const __APP_BUILD__: string;

/** The role of a space's main room. */
const MAIN_ROOM_ROLE = 'presence';

@customElement('rz-shell')
export class RzShell extends LitElement {
  @property({ attribute: false })
  host!: PresenceHost;

  /** The space channels' Hearth; absent when it failed to start. */
  @property({ attribute: false })
  channels: RoomHearth | undefined;

  /** The space channels' Hearth failed to start. */
  @property({ type: Boolean })
  channelsFailed = false;

  @property({ attribute: false })
  channelStore: ChannelStorage | undefined;

  @property({ attribute: false })
  rooms: RzRoom[] = [];

  @property({ type: Number })
  memberCount = 1;

  /** The role of the open call, if any (it is minimized while the shell
   *  shows). The channel view drops its "Call in progress" banner when
   *  that call is the main room's. */
  @property()
  callRoleName: string | undefined;

  /** The open channel, shown in the main pane. */
  @state()
  selectedChannel: string | undefined;

  /** The pane shown on a phone: the spaces list, the space panel or the channel. */
  @state()
  _phoneLevel: 'list' | 'panel' | 'channel' = 'panel';

  readonly layoutController = new RzLayoutController(this, { reflect: true });

  @state()
  _spaces: SpaceSummary[] = [];

  /** The About dialog, opened from the sidebar's gear. */
  @state()
  _aboutOpen = false;

  @state()
  _messages: HearthMessage[] = [];

  /** Bumped to re-read the channel storage after a write. */
  @state()
  _storeVersion = 0;

  private _unsubscribeMessages: (() => void) | undefined;

  connectedCallback(): void {
    super.connectedCallback();
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true;
    this.setAttribute('data-theme', decideTheme(readAppearance(window.localStorage), prefersDark));
    // The app was restarted for part 2 of the background audio test.
    if (backgroundTestResumes(window.localStorage)) this._aboutOpen = true;
    void this._loadSpaces();
    if (this.hasUpdated) this._subscribeMessages();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._unsubscribeMessages?.();
    this._unsubscribeMessages = undefined;
  }

  updated(changed: PropertyValues<this>) {
    if (changed.has('channels')) this._subscribeMessages();
  }

  private async _loadSpaces() {
    const spaces = this.host?.spaces;
    if (!spaces) return;
    try {
      this._spaces = await spaces.list();
    } catch (e) {
      console.warn('Spaces list failed', e instanceof Error ? e.name : '');
    }
  }

  private _subscribeMessages() {
    this._unsubscribeMessages?.();
    this._unsubscribeMessages = this.channels?.stream.messages.subscribe(m => (this._messages = m));
    if (!this.channels) this._messages = [];
  }

  private _summaries(): ChannelSummary[] {
    void this._storeVersion;
    return summarizeChannels({
      messages: this._messages,
      created: this.channelStore?.created() ?? [],
      lastRead: this.channelStore?.lastRead() ?? {},
      myPubKey: this.channels?.myPubKey ?? '',
    });
  }

  /** The open channel: the selection, else `general` while the channels Hearth exists. */
  private _effectiveChannel(): string | undefined {
    return this.selectedChannel ?? (this.channels ? DEFAULT_CHANNEL_ID : undefined);
  }

  private _openChannel(id: string) {
    this.selectedChannel = id;
    this._phoneLevel = 'channel';
    this.dispatchEvent(new CustomEvent('rz-open-channel', { detail: { id }, bubbles: true, composed: true }));
  }

  private _newChannel(id: string) {
    this.channelStore?.addCreated(id);
    this._storeVersion++;
    this._openChannel(id);
  }

  /** Every channel's call is the space's main room's call (spike ruling). */
  private _startCall() {
    this.dispatchEvent(
      new CustomEvent('rz-enter-room', { detail: { roleName: MAIN_ROOM_ROLE }, bubbles: true, composed: true }),
    );
  }

  private _openSpace(appId: string | null) {
    const spaces = this.host?.spaces;
    if (!spaces) return;
    if (appId === spaces.current) {
      this._phoneLevel = 'panel';
      return;
    }
    spaces.open(appId).catch(e => console.warn('Space switch failed', e instanceof Error ? e.name : ''));
  }

  render() {
    const current = this.host?.spaces?.current ?? '';
    const open = this._effectiveChannel();
    const spaceName = this._spaces.find(s => s.appId === current)?.name ?? '';
    const phone = this.layoutController.phone;
    const level = this._phoneLevel;
    // On a phone the channel pane is hidden until a channel is opened. Its
    // view is then not mounted: a hidden view still marks incoming messages
    // read for a channel the user is not looking at.
    const channelHidden = phone && level !== 'channel';
    return html`
      <rz-space-list
        ?hidden=${phone && level !== 'list'}
        .spaces=${this._spaces}
        .current=${current}
        .myName=${this.host?.ownProfile?.()?.nickname}
        @rz-open-space=${(e: CustomEvent<{ appId: string | null }>) => {
          e.stopPropagation();
          this._openSpace(e.detail.appId);
        }}
        @rz-open-about=${(e: Event) => {
          e.stopPropagation();
          this._aboutOpen = true;
        }}
      ></rz-space-list>
      <rz-space-panel
        ?hidden=${phone && level !== 'panel'}
        .spaceName=${spaceName}
        .memberCount=${this.memberCount}
        .channels=${this._summaries()}
        .rooms=${this.rooms}
        .selectedChannel=${open}
        .myPubKey=${this.channels?.myPubKey}
        .nicknameOf=${(agent: string) => this.channels?.nicknameOf(agent)}
        @rz-open-space=${(e: CustomEvent<{ appId: string | null }>) => {
          e.stopPropagation();
          // The panel's back button: on a phone it pops to the spaces list.
          if (phone) this._phoneLevel = 'list';
          else this._openSpace(e.detail.appId);
        }}
        @rz-open-channel=${(e: CustomEvent<{ id: string }>) => {
          e.stopPropagation();
          this._openChannel(e.detail.id);
        }}
        @rz-new-channel=${(e: CustomEvent<{ id: string }>) => {
          e.stopPropagation();
          this._newChannel(e.detail.id);
        }}
      ></rz-space-panel>
      <main class="main" ?hidden=${channelHidden}>
        ${channelHidden
          ? ''
          : open && this.channels
          ? html`<rz-channel-view
              .hearth=${this.channels}
              .channelId=${open}
              .spaceName=${spaceName}
              .memberCount=${this.memberCount}
              .mainRoomRole=${MAIN_ROOM_ROLE}
              .inCall=${this.callRoleName === MAIN_ROOM_ROLE}
              .channelStore=${this.channelStore}
              @rz-channel-read=${() => this._storeVersion++}
              @rz-back=${(e: Event) => {
                e.stopPropagation();
                this._phoneLevel = 'panel';
              }}
              @rz-start-call=${(e: Event) => {
                e.stopPropagation();
                this._startCall();
              }}
            ></rz-channel-view>`
          : html`<div class="placeholder">
              ${rzIcon('chat', 40)}<span
                >${this.channelsFailed
                  ? 'Channels are unavailable: could not start.'
                  : 'Loading channels…'}</span
              >
            </div>`}
      </main>
      ${this._aboutOpen
        ? html`<standalone-about
            .skin=${'resonance'}
            .version=${__APP_VERSION__}
            .build=${__APP_BUILD__}
            .issuesUrl=${ISSUES_URL}
            .openIssues=${() => {
              const bridge = tauriBridge();
              return bridge ? openUrl(bridge, ISSUES_URL) : Promise.reject(new Error('The Presence app bridge is missing.'));
            }}
            .throttling=${(() => {
              const bridge = tauriBridge();
              return bridge ? backgroundThrottlingControl(bridge) : undefined;
            })()}
            @close=${() => (this._aboutOpen = false)}
          ></standalone-about>`
        : ''}
    `;
  }

  static styles = [
    resonanceTokens,
    css`
      :host {
        position: fixed;
        inset: 0;
        /* viewport-fit=cover: a fixed box ignores <presence-root>'s
           safe-area padding, so it pads the insets itself. The bottom
           inset is left to the content that reaches it. */
        box-sizing: border-box;
        padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) 0
          env(safe-area-inset-left, 0px);
        display: flex;
        background: var(--bg);
        color: var(--ink);
        font: 400 14px/1.2 var(--font);
        -webkit-font-smoothing: antialiased;
      }
      [hidden] {
        display: none !important;
      }
      .main {
        flex: 1;
        min-width: 0;
        display: flex;
      }
      .placeholder {
        margin: auto;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        color: var(--mute);
        font: 400 14px/1.45 var(--font);
      }
    `,
  ];
}
