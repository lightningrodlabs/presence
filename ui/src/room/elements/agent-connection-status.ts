import { consume } from '@lit/context';
import {
  hashProperty,
  sharedStyles,
  wrapPathInSvg,
} from '@holochain-open-dev/elements';
import { css, html, LitElement, PropertyValueMap } from 'lit';
import { property, customElement, state } from 'lit/decorators.js';
import { AgentPubKey, encodeHashToBase64 } from '@holochain/client';
import { localized, msg } from '@lit/localize';
import { StoreSubscriber } from '@holochain-open-dev/stores';
import {
  mdiCancel,
  mdiHandBackRight,
  mdiMicrophoneOff,
  mdiMonitorScreenshot,
  mdiSubtitlesOutline,
  mdiVideoOff,
  mdiVolumeOff,
} from '@mdi/js';

import '@holochain-open-dev/elements/dist/elements/display-error.js';
import '@shoelace-style/shoelace/dist/components/avatar/avatar.js';
import '@shoelace-style/shoelace/dist/components/skeleton/skeleton.js';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';

import {
  Profile,
} from '@holochain-open-dev/profiles';
import { profilesViewContext, type ProfilesView } from '../../host/host';
import { EntryRecord } from '@holochain-open-dev/utils';
import { StreamsStore } from '../../streams-store';
import '../../shared/holo-identicon';
import { streamsStoreContext } from '../../contexts';
import type { PersonBadge } from '../people-list-policy';

/** Each row icon: its glyph and the words it stands for. */
const BADGES: Record<PersonBadge, { icon: string; label: () => string }> = {
  'mic-muted': { icon: mdiMicrophoneOff, label: () => msg('Microphone muted') },
  'camera-off': { icon: mdiVideoOff, label: () => msg('Camera off') },
  'hand-raised': { icon: mdiHandBackRight, label: () => msg('Hand raised') },
  'sharing-screen': { icon: mdiMonitorScreenshot, label: () => msg('Sharing the screen') },
  transcribing: { icon: mdiSubtitlesOutline, label: () => msg('Transcribing') },
  'muted-by-you': { icon: mdiVolumeOff, label: () => msg('Muted by you') },
};

@localized()
@customElement('agent-connection-status')
export class AgentConnectionStatus extends LitElement {
  @consume({ context: streamsStoreContext, subscribe: true })
  @state()
  streamsStore!: StreamsStore;

  /**
   * REQUIRED. The public key identifying the agent whose profile is going to be shown.
   */
  @property(hashProperty('agent-pub-key'))
  agentPubKey!: AgentPubKey;

  /**
   * Size of the avatar image in pixels.
   */
  @property({ type: Number })
  size = 40;

  /** In the room by the present predicate. A row for someone who is not
   *  present is dimmed. The people tab (`room-view.renderConnectionStatuses`)
   *  sets it from `groupPeople`. */
  @property({ type: Boolean })
  present = false;

  /** The line under the name, from `describePresentPerson` or the group. */
  @property()
  statusLine = '';

  /** The row's icons (`personBadges`, `room/people-list-policy.ts`). */
  @property({ attribute: false })
  badges: PersonBadge[] = [];

  /** This user's own row: no block button. */
  @property({ type: Boolean })
  isSelf = false;

  @property()
  appVersion: string | undefined;

  /** Dependencies */

  /**
   * Profiles store for this element, from `profilesViewContext` (provided by presence-app).
   */
  @consume({ context: profilesViewContext, subscribe: true })
  @property()
  store!: ProfilesView;

  /**
   * @internal
   */
  private _agentProfile = new StoreSubscriber(
    this,
    () => this.store.profiles.get(this.agentPubKey)!,
    () => [this.agentPubKey, this.store]
  );

  _isAgentBlocked = new StoreSubscriber(
    this,
    () =>
      this.streamsStore.isAgentBlocked(encodeHashToBase64(this.agentPubKey)),
    () => [this.agentPubKey, this.streamsStore]
  );

  async willUpdate(
    changedProperties: PropertyValueMap<any> | Map<PropertyKey, unknown>
  ) {
    if (changedProperties.has('agentPubKey')) {
      this.requestUpdate();
    }
  }

  renderIdenticon() {
    return html` <holo-identicon
      .disableCopy=${true}
      .disableTooltip=${true}
      .hash=${this.agentPubKey}
      .size=${this.size}
      title="${encodeHashToBase64(this.agentPubKey)}"
    >
    </holo-identicon>`;
  }

  renderProfile(profile: EntryRecord<Profile> | undefined) {
    return html`
      <div
        class="row person-row"
        style="align-items: center; margin: 0; padding: 0; ${this.present
          ? ''
          : 'opacity: 0.5'}"
      >
        <sl-tooltip
          class="tooltip-filled"
          content="${this.appVersion
            ? `Uses Presence v${this.appVersion}`
            : `Uses unknown Presence version`}"
        >
          ${profile && profile.entry.fields.avatar
            ? html`
                <img
                  style="height: ${this.size}px; width: ${this
                    .size}px; border-radius: 50%;"
                  src=${profile.entry.fields.avatar}
                  alt="${profile.entry.nickname}'s avatar"
                />
              `
            : html`
                <holo-identicon
                  .disableCopy=${true}
                  .disableTooltip=${true}
                  .hash=${this.agentPubKey}
                  .size=${this.size}
                  title="${encodeHashToBase64(this.agentPubKey)}"
                >
                </holo-identicon>
              `}
        </sl-tooltip>
        <div class="column" style="align-items: flex-start;">
          <!-- Line heights, not a negative margin, set the two lines'
               spacing, so it holds in any font: a -12px margin tuned to
               Baloo 2 overlapped them in the Resonance skin's font. -->
          <span
            class="person-name"
            style="margin-left: 10px; font-size: 23px; line-height: 1.15; font-weight: 600; color: #c3c9eb;"
            >${profile ? profile.entry.nickname : 'Unknown'}</span
          >
          <span
            class="person-status"
            style="margin-left: 12px; font-size: 14px; line-height: 1.25; color: ${this.present
              ? '#c3c9eb'
              : 'gray'}; font-weight: 600;"
            >${this.statusLine}</span
          >
        </div>
        <span style="display: flex; flex: 1;"></span>
        <div class="row badges">
          ${this.badges.map(
            badge => html`<sl-icon
              class="badge ${badge}"
              role="img"
              aria-label=${BADGES[badge].label()}
              title=${BADGES[badge].label()}
              .src=${wrapPathInSvg(BADGES[badge].icon)}
            ></sl-icon>`
          )}
        </div>
        ${this.isSelf
          ? ''
          : html`<sl-tooltip
          class="tooltip-filled ${this._isAgentBlocked.value
            ? 'unblock'
            : 'block-btn'}"
          content=${this._isAgentBlocked.value
            ? msg('Unblock this person')
            : msg('Block this person for the duration of this call.')}
        >
          <sl-icon-button
            src=${wrapPathInSvg(mdiCancel)}
            @click=${() => {
              if (this._isAgentBlocked.value) {
                this.streamsStore.unblockAgent(
                  encodeHashToBase64(this.agentPubKey)
                );
              } else {
                this.streamsStore.blockAgent(
                  encodeHashToBase64(this.agentPubKey)
                );
              }
            }}
          ></sl-icon-button>
        </sl-tooltip>`}
      </div>
    `;
  }

  render() {
    switch (this._agentProfile.value.status) {
      case 'pending':
        return html`<sl-skeleton
          effect="pulse"
          style="height: ${this.size}px; width: ${this.size}px"
        ></sl-skeleton>`;
      case 'complete':
        return this.renderProfile(this._agentProfile.value.value);
      case 'error':
        console.error(this._agentProfile.value.error);
        return html`
          <display-error
            tooltip
            .headline=${msg("Error fetching the agent's avatar")}
            .error=${this._agentProfile.value.error}
          ></display-error>
        `;
      default:
        return html``;
    }
  }

  static styles = [
    sharedStyles,
    css`
      /* A block that fills its row, so the block button sits at the right
         edge. A custom element is inline by default. */
      :host {
        display: block;
        width: 100%;
        box-sizing: border-box;
      }

      .person-row {
        width: 100%;
      }

      .badges {
        align-items: center;
        gap: 4px;
        margin-right: 6px;
      }

      .badge {
        font-size: 20px;
        color: #c3c9eb;
      }

      .badge.hand-raised {
        color: #ffd900;
      }

      .badge.muted-by-you {
        color: #e35d42;
      }

      .block-btn sl-icon-button::part(base) {
        color: #c72100;
      }
      .block-btn sl-icon-button::part(base):hover,
      .block-btn sl-icon-button::part(base):focus {
        color: #e35d42;
      }
      .block-btn sl-icon-button::part(base):active {
        color: #e35d42;
      }

      .unblock {
        background: 'green';
      }

      .unblock sl-icon-button::part(base) {
        color: #09b500;
      }
      .unblock sl-icon-button::part(base):hover,
      .unblock sl-icon-button::part(base):focus {
        color: #39e430;
      }
      .unblock sl-icon-button::part(base):active {
        color: #39e430;
      }

      .tooltip-filled {
        --sl-tooltip-background-color: #c3c9eb;
        --sl-tooltip-arrow-size: 6px;
        --sl-tooltip-border-radius: 5px;
        --sl-tooltip-padding: 4px;
        --sl-tooltip-font-size: 14px;
        --sl-tooltip-color: #0d1543;
        --sl-tooltip-font-family: 'Ubuntu', sans-serif;
      }
    `,
  ];
}
