import { consume } from '@lit/context';
import { hashProperty, sharedStyles } from '@holochain-open-dev/elements';
import { css, html, LitElement, PropertyValueMap } from 'lit';
import { property, customElement } from 'lit/decorators.js';
import { AgentPubKey, encodeHashToBase64 } from '@holochain/client';
import { localized, msg } from '@lit/localize';
import { StoreSubscriber } from '@holochain-open-dev/stores';

import '@holochain-open-dev/elements/dist/elements/display-error.js';
import '@shoelace-style/shoelace/dist/components/avatar/avatar.js';
import '@shoelace-style/shoelace/dist/components/skeleton/skeleton.js';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';

import {
  Profile,
} from '@holochain-open-dev/profiles';
import { profilesViewContext, type ProfilesView } from '../../host/host';
import { EntryRecord } from '@holochain-open-dev/utils';
import '../../shared/holo-identicon';

@localized()
@customElement('avatar-with-nickname')
export class AvatarWithNickname extends LitElement {
  /** Public properties */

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

  /**
   * Font size of the nickname in pixels. The default suits a tile; a
   * share header or chip (room-view.ts) passes a smaller one so the name
   * fits a 36px strip.
   */
  @property({ type: Number })
  nicknameSize = 23;

  @property({ type: Boolean, attribute: 'hide-nickname' })
  hideNickname = false;

  @property({ type: Boolean, attribute: 'hide-avatar' })
  hideAvatar = false;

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

  /**
   * @internal
   */
  timeout: any;

  renderProfile(profile: EntryRecord<Profile> | undefined) {
    if (!profile) return this.renderIdenticon();
    const showImage =
      profile.entry.fields.avatar &&
      this.store?.config.avatarMode !== 'identicon';
    const avatar = showImage
      ? html`<img
          style="${this.hideNickname
            ? 'width: 100%; height: auto;'
            : `height: ${this.size}px; width: ${this.size}px;`} border-radius: 50%;${this.hideAvatar ? ' display: none;' : ''}"
          src=${profile.entry.fields.avatar}
          alt="${profile.entry.nickname}'s avatar"
        />`
      : html`<div style="line-height: 0;${this.hideAvatar ? ' display: none;' : ''}">
          ${this.renderIdenticon()}
        </div>`;
    return html`
      <div class="row" style="align-items: center; margin: 0; padding: 0;">
        ${avatar}
        <span style="margin-left: ${this.nicknameSize < 23 ? 6 : 10}px; font-size: ${this.nicknameSize}px; line-height: 1; white-space: nowrap; color: #cd9f9f; display: var(--nickname-display, inline);${this.hideNickname ? ' display: none;' : ''}"
          >${profile.entry.nickname}</span
        >
      </div>
    `;
  }

  render() {
    // No early identicon-mode return: the nickname comes from the profile,
    // so identicon mode routes through renderProfile too (which drops the
    // image in that mode) — review finding 1 of fix/nickname-without-avatar.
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

  static styles = [sharedStyles, css``];
}
