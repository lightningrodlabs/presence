// "Live · N" for a room, from the room's PingUi/LeaveUi signals, without
// joining the call. A second view over the same passive-presence authority
// (`PassivePresenceTracker`, `passive-presence.ts`), wired as
// `lobby/room-online-agents.ts` is; that element stays the lobby's view and
// this one is the Resonance skin's (working agreement 1: a parallel view,
// not a parallel model; the tracker stays the one source).

import { LitElement, css, html, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { AppClient, RoleName } from '@holochain/client';
import { consume } from '@lit/context';
import { clientContext } from '../contexts';
import { RoomClient } from '../room/room-client';
import { PassivePresenceTracker } from '../passive-presence';
import { rzIcon } from './icon';

@customElement('rz-live-badge')
export class RzLiveBadge extends LitElement {
  @consume({ context: clientContext, subscribe: true })
  @state()
  client: AppClient | undefined;

  @property()
  roleName: RoleName | undefined;

  @state()
  _count = 0;

  private _unsubscribe: (() => void) | undefined;

  private _tracker = new PassivePresenceTracker(list => {
    this._count = list.length;
  });

  willUpdate(changed: PropertyValues<this>) {
    if ((changed.has('roleName') || changed.has('client')) && this._count) this._count = 0;
  }

  updated(changed: PropertyValues<this>) {
    if (changed.has('_count')) {
      // For a view that needs the answer, not the badge (the channel view's banner).
      this.dispatchEvent(new CustomEvent('rz-live-count', { detail: { count: this._count }, bubbles: false }));
    }
    if (changed.has('roleName') || changed.has('client')) this._subscribe();
  }

  connectedCallback(): void {
    super.connectedCallback();
    // A DOM move disconnects and reconnects without a property change.
    if (this.hasUpdated) this._subscribe();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._teardown();
  }

  private _subscribe() {
    this._teardown();
    if (!this.roleName || !this.client) return;
    const roomClient = new RoomClient(this.client, this.roleName);
    this._tracker.start();
    this._unsubscribe = roomClient.onSignal(signal => this._tracker.handleSignal(signal));
  }

  private _teardown() {
    this._unsubscribe?.();
    this._unsubscribe = undefined;
    this._tracker.stop();
  }

  render() {
    if (this._count === 0) return html``;
    return html`<span class="live">${rzIcon('phone', 12)}Live · ${this._count}</span>`;
  }

  static styles = css`
    :host {
      display: inline-flex;
    }
    .live {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: var(--r-pill);
      background: var(--live-bg);
      color: var(--live);
      font: 700 12px/1 var(--font);
      white-space: nowrap;
    }
  `;
}
