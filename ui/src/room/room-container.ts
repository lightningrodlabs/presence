import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { AppClient, RoleName, encodeHashToBase64 } from '@holochain/client';
import { localized } from '@lit/localize';
import { consume, provide } from '@lit/context';
import { WAL } from '@theweave/api';

import '@shoelace-style/shoelace/dist/components/icon/icon.js';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';
import './room-view';

import { RoomStore } from './room-store';
import {
  clientContext,
  roomStoreContext,
  streamsStoreContext,
} from '../contexts';
import { RoomClient } from './room-client';
import { sharedStyles } from '../sharedStyles';
import { getCellTypes } from '../utils';
import { presenceHostContext, type PresenceHost } from '../host/host';
import type { MossPresenceHost } from '../host/moss-host';
import { StreamsStore } from '../streams-store';
import { PresenceLogger } from '../logging';
import { roomTranscriptKey } from './transcripts/store';

@localized()
@customElement('room-container')
export class RoomContainer extends LitElement {
  @provide({ context: roomStoreContext })
  @property({ type: Object })
  roomStore!: RoomStore;

  @provide({ context: streamsStoreContext })
  @property({ type: Object })
  streamsStore!: StreamsStore;

  @consume({ context: clientContext })
  @state()
  client!: AppClient;

  @consume({ context: presenceHostContext })
  @state()
  _host!: PresenceHost;

  @state()
  @property()
  roleName!: RoleName;

  @property()
  wal!: WAL;

  @state()
  _private = false;

  @state()
  loading = true;

  async firstUpdated() {
    this.roomStore = new RoomStore(
      new RoomClient(this.client, this.roleName, 'room')
    );
    const appInfo = await this.client.appInfo();
    if (!appInfo) throw new Error('AppInfo is null');

    // If we were removed from the DOM during the await above (e.g. the room was
    // taken over by another pane and the view switched to EnterRoom), abort
    // before creating the PresenceLogger. Otherwise we'd leak a logger that
    // disconnectedCallback already ran too early to destroy, leaving
    // __PRESENCE_LOGGER_ACTIVE__ stuck true and making the next mount throw.
    if (!this.isConnected) return;

    const cellTypes = getCellTypes(appInfo);
    const myCell = cellTypes.cloned.find(
      cell => cell.clone_id === this.roleName
    );
    if (
      myCell &&
      myCell.dna_modifiers.network_seed.startsWith('privateRoom#')
    ) {
      this._private = true;
    }

    // Transcripts are filed per cell so a re-created room with a reused
    // clone id never inherits another room's history.
    const cell = myCell ?? cellTypes.provisioned;
    const roomKey = roomTranscriptKey(encodeHashToBase64(cell.cell_id[0]), this.roleName);

    this._presenceLogger = new PresenceLogger(roomKey);
    // Transitional (Task 4 of the stand-alone plan): `connect` still takes
    // the raw Moss client, read through the host until its signature moves
    // onto the seam.
    const weaveClient = (this._host as MossPresenceHost).weaveClient;
    this.streamsStore = await StreamsStore.connect(
      this.roomStore,
      () => weaveClient.userSelectScreen(),
      this._presenceLogger,
      weaveClient.captureAudioSources
        ? opts => weaveClient.captureAudioSources!(opts)
        : undefined,
      weaveClient,
      roomKey
    );

    // Disconnected while connecting streams — disconnectedCallback ran before
    // these existed, so tear them down here to avoid orphaning the logger.
    if (!this.isConnected) {
      try {
        this.streamsStore?.disconnect('room-container-firstUpdated-disconnected');
      } catch (e) {
        console.warn('streamsStore.disconnect failed', e);
      }
      this._presenceLogger?.destroy();
      this._presenceLogger = undefined;
      return;
    }

    this.loading = false;
  }

  private _presenceLogger: PresenceLogger | undefined;

  disconnectedCallback(): void {
    super.disconnectedCallback();
    try {
      this.streamsStore?.disconnect('room-container-disconnectedCallback');
    } catch (e) {
      console.warn('streamsStore.disconnect failed', e);
    }
    this._presenceLogger?.destroy();
    this._presenceLogger = undefined;
  }

  render() {
    if (this.loading) return html``;
    return html`
      <room-view ?private=${this._private} .wal=${this.wal}></room-view>
    `;
  }

  static styles = [sharedStyles, css``];
}
