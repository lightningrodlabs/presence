import { consume } from "@lit/context";
import {
  hashProperty,
  sharedStyles,
} from "@holochain-open-dev/elements";
import { css, html, LitElement } from "lit";
import { property, customElement } from "lit/decorators.js";
import { AgentPubKey } from "@holochain/client";
import { localized, msg } from "@lit/localize";
import { StoreSubscriber } from "@holochain-open-dev/stores";

import "@holochain-open-dev/elements/dist/elements/display-error.js";
import "@shoelace-style/shoelace/dist/components/avatar/avatar.js";
import "@shoelace-style/shoelace/dist/components/skeleton/skeleton.js";
import "@shoelace-style/shoelace/dist/components/tooltip/tooltip.js";

import { Profile } from "@holochain-open-dev/profiles";
import { profilesViewContext, type ProfilesView } from "../host/host";
import { EntryRecord } from "@holochain-open-dev/utils";
import '../shared/holo-identicon';

@localized()
@customElement("agent-avatar")
export class AgentAvatar extends LitElement {
  /** Public properties */

  /**
   * REQUIRED. The public key identifying the agent whose profile is going to be shown.
   */
  @property(hashProperty("agent-pub-key"))
  agentPubKey!: AgentPubKey;

  /**
   * Size of the avatar image in pixels.
   */
  @property({ type: Number })
  size = 40;

  /** Show the nickname in a tooltip on hover (the video-off strip, whose
   *  avatars carry no name of their own). */
  @property({ type: Boolean })
  nameTooltip = false;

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

  renderIdenticon() {
    return html`
      <holo-identicon
        .disableCopy=${true}
        .disableTooltip=${true}
        .hash=${this.agentPubKey}
        .size=${this.size}
      >
      </holo-identicon>`;
  }

  /**
   * @internal
   */
  timeout: any;

  renderProfile(profile: EntryRecord<Profile> | undefined) {
    if (!profile || !profile.entry.fields.avatar) return this.renderIdenticon();

    return html`
        <img
          style="height: ${this.size}px; width: ${this.size}px; border-radius: 50%;"
          src=${profile.entry.fields.avatar}
          alt="${profile.entry.fields.nickname}'s avatar"
        />
    `;
  }

  /** Wraps the avatar in a tooltip with the nickname when `nameTooltip`
   *  is set and the profile has one. */
  withNameTooltip(inner: unknown, profile: EntryRecord<Profile> | undefined) {
    const nickname = profile?.entry?.nickname;
    if (!this.nameTooltip || !nickname) return inner;
    return html`<sl-tooltip content=${nickname} hoist>${inner}</sl-tooltip>`;
  }

  render() {
    const status = this._agentProfile.value.status;
    const profile = status === "complete" ? this._agentProfile.value.value : undefined;
    return this.withNameTooltip(this.renderAvatar(), profile);
  }

  renderAvatar() {
    if (this.store.config.avatarMode === "identicon")
      return this.renderIdenticon();
    switch (this._agentProfile.value.status) {
      case "pending":
        return html`<sl-skeleton
          effect="pulse"
          style="height: ${this.size}px; width: ${this.size}px"
        ></sl-skeleton>`;
      case "complete":
        return this.renderProfile(this._agentProfile.value.value);
      case "error":
        console.error(this._agentProfile.value.error);
        return html`
          <display-error
            tooltip
            .headline=${msg("Error fetching the agent's avatar")}
            .error=${this._agentProfile.value.error}
          ></display-error>
        `;
      default:
        return html``
    }
  }

  static styles = [
    sharedStyles,
    css``,
  ];
}
