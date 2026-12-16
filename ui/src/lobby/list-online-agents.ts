import { css, html, LitElement } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { AgentPubKey, encodeHashToBase64 } from '@holochain/client';
import { consume } from '@lit/context';
import { StoreSubscriber } from '@holochain-open-dev/stores';
import { localized } from '@lit/localize';

import '@holochain-open-dev/elements/dist/elements/display-error.js';

import {
  Profile,
} from '@holochain-open-dev/profiles';
import { profilesViewContext, type ProfilesView } from '../host/host';
import { EntryRecord } from '@holochain-open-dev/utils';
import { sharedStyles } from '../sharedStyles.js';

import './agent-avatar.js';

/**
 * @element list-profiles
 * @fires agent-selected - Fired when the user selects an agent from the list. Detail will have this shape: { agentPubKey: <AGENT_PUB_KEY as Uint8Array> }
 */
@localized()
@customElement('list-online-agents')
export class ListOnlineAgents extends LitElement {
  /**
   * Profiles store for this element, from `profilesViewContext` (provided by presence-app).
   */
  @consume({ context: profilesViewContext, subscribe: true })
  @property()
  store!: ProfilesView;

  @property()
  agents!: AgentPubKey[];

  @property()
  avatarSize: number | undefined;

  /** Private properties */

  /**
   * @internal
   */
  private _onlineAgents = new StoreSubscriber(
    this,
    () => this.store.agentsProfiles(this.agents),
    // Keyed on WHO is in the list, not on the array: `room-online-agents`
    // passes a new array on every render, and a resubscribe makes the
    // profile read of an agent with no group profile pending again.
    () => [this.store, this._agentsKey()]
  );

  private _agentsKey(): string {
    return (this.agents ?? []).map(a => encodeHashToBase64(a)).sort().join(',');
  }

  /**
   * The last list that completed. Shown while a new read is pending, so a
   * change of membership does not blank the row for the length of a
   * profile fetch (field report 2026-12-15: the row flashed after Leave).
   */
  private _lastList: ReadonlyMap<AgentPubKey, EntryRecord<Profile> | undefined> | undefined;

  initials(nickname: string): string {
    return nickname
      .split(' ')
      .map(name => name[0])
      .join('');
  }

  renderList(
    profiles: ReadonlyMap<AgentPubKey, EntryRecord<Profile> | undefined>
  ) {
    return html`
      <div class="row" style="align-items: center;">
        ${Array.from(profiles.entries()).sort(([key_a, _maybeProfile_a], [key_b, _maybeProfile_b]) => encodeHashToBase64(key_a).localeCompare(encodeHashToBase64(key_b))).map(
          ([agent_pub_key, maybeProfile]) => {
            if (maybeProfile) {
              return html`
                <agent-avatar
                  .size=${this.avatarSize ? this.avatarSize : 40}
                  .disableTooltip=${true}
                  title="${maybeProfile.entry.nickname}"
                  .agentPubKey=${agent_pub_key}
                  style="height: ${this.avatarSize ? this.avatarSize : '40'}px; margin-right: 5px;"
                >
                </agent-avatar>
              `;
            }
            return html`
              <div
                class="column"
                style="${this.avatarSize
                  ? `height: ${this.avatarSize}px; width: ${this.avatarSize}px;`
                  : 'height: 40px; width: 40px;'}
                  background: gray;
                  align-items: center;
                  justify-content: center
                "
              >
                ?
              </div>
            `;
          }
        )}
      </div>
    `;
  }

  render() {
    switch (this._onlineAgents.value.status) {
      case 'pending':
        return this._lastList ? this.renderList(this._lastList) : html``;
      case 'error':
        console.error(
          `Failed to fetch profiles: ${JSON.stringify(
            this._onlineAgents.value.error
          )}`
        );
        return html``;
      case 'complete':
        this._lastList = this._onlineAgents.value.value;
        return this.renderList(this._lastList);
      default:
        return html``;
    }
  }

  static styles = [
    sharedStyles,
    css`
      :host {
        display: flex;
      }
    `,
  ];
}
