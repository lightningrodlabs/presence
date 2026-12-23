import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import {
  AgentPubKeyB64,
  AppClient,
  RoleName,
  encodeHashToBase64,
} from '@holochain/client';
import { get } from '@holochain-open-dev/stores';
import { localized } from '@lit/localize';
import { consume, provide } from '@lit/context';
import { WAL } from '@theweave/api';

import '@shoelace-style/shoelace/dist/components/icon/icon.js';
import '@shoelace-style/shoelace/dist/components/tooltip/tooltip.js';
import './room-view';
import type { RoomView } from './room-view';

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
import { StreamsStore } from '../streams-store';
import { PresenceLogger } from '../logging';
import { roomTranscriptKey } from './transcripts/store';
import { systemClock } from '../clock';
import { hearthEnabled } from '../hearth/hearth-enabled';
import { hearthDictationFor } from '../hearth/hearth-dictation';
import { hearthHostFor, nicknameReaders, type HearthHostSlots } from '../hearth/hearth-host';
import { IndexedDbHearthImageStore } from '../hearth/hearth-image-store';
import { removeExpiredHearthHistories } from '../hearth/hearth-storage';
import { RoomHearth } from '../hearth/room-hearth';
import { parseTranscriptionPayload, transcriptionController } from './modules/transcription';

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

  /** The minimized call's frame: passed to room-view, which then shows
   *  one tile and three buttons (RoomView.compact). */
  @property({ type: Boolean, reflect: true })
  compact = false;

  /** The host lets this call minimize (RoomView.canMinimize). */
  @property({ type: Boolean })
  canMinimize = false;

  /** The call's skin, passed through to room-view. */
  @property()
  skin: 'classic' | 'resonance' = 'classic';

  @state()
  _private = false;

  @state()
  loading = true;

  /** This room's Hearth; undefined when the Hearth is off on this device
   *  (`hearthEnabled`). Set before room-view first renders. */
  roomHearth: RoomHearth | undefined;
  private _hearthSlots: HearthHostSlots | undefined;
  private _disposeHearth: (() => void) | undefined;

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
    if (hearthEnabled(this._host.kind, window.localStorage).enabled) {
      // The Hearth rides on the room; a failed start must not stop the join.
      try {
        this._startHearth(roomKey);
      } catch {
        // A cleanup that throws too must not stop the join either.
        try {
          this._stopHearth();
        } catch {
          /* the join goes on with no hearth */
        }
        this._presenceLogger.logCustomMessage('Hearth start failed');
      }
    }
    try {
      this.streamsStore = await StreamsStore.connect(
        this.roomStore,
        this._presenceLogger,
        this._host,
        roomKey
      );
    } catch (e) {
      // No call: the Hearth started above must not run on with nothing to stop it.
      this._stopHearth();
      throw e;
    }

    // Disconnected while connecting streams — disconnectedCallback ran before
    // these existed, so tear them down here to avoid orphaning the logger.
    if (!this.isConnected) {
      try {
        this.streamsStore?.disconnect('room-container-firstUpdated-disconnected');
      } catch (e) {
        console.warn('streamsStore.disconnect failed', e);
      }
      this._stopHearth();
      this._endLogger();
      return;
    }

    if (this._hearthSlots) {
      const store = this.streamsStore;
      this._hearthSlots.signalsMediaTargets = () => [...get(store._signalsTargets)];
    }
    this.loading = false;
  }

  private _presenceLogger: PresenceLogger | undefined;

  /** Builds and starts this room's Hearth over the room's client. The
   *  agent list is the room store's `allAgents` (self excluded), held from
   *  its subscription; the subscription is released with the Hearth. May
   *  throw (storage, history parsing); the caller then runs `_stopHearth`,
   *  which releases whatever this built. */
  private _startHearth(roomKey: string): void {
    let agents: AgentPubKeyB64[] = [];
    const unsubscribeAgents = this.roomStore.allAgents.subscribe(status => {
      if (status.status === 'complete') agents = status.value.map(a => encodeHashToBase64(a));
    });
    // Released by _stopHearth, also when a later step of this start throws.
    this._disposeHearth = unsubscribeAgents;
    // Once per join: histories of rooms not opened for longer than the
    // retention have no running history to expire them.
    removeExpiredHearthHistories(
      window.localStorage,
      new IndexedDbHearthImageStore(window.indexedDB),
      systemClock.now(),
    );
    const nicknames = nicknameReaders(this._host.profiles);
    // Released by _stopHearth if the next step throws.
    this._disposeHearth = () => {
      nicknames.dispose();
      unsubscribeAgents();
    };
    const { host, slots, dispose } = hearthHostFor({
      roomClient: this.roomStore.client,
      roomAgents: () => agents,
      roomKey,
      clock: systemClock,
      local: window.localStorage,
      session: window.sessionStorage,
      idb: window.indexedDB,
      myNickname: nicknames.myNickname,
      nicknameOf: nicknames.nicknameOf,
      nicknameChanges: nicknames.nicknameChanges,
      dictation: this._hearthDictation(),
      log: line => this._presenceLogger?.logCustomMessage(line),
    });
    this._hearthSlots = slots;
    this._disposeHearth = () => {
      dispose();
      nicknames.dispose();
      unsubscribeAgents();
    };
    this.roomHearth = new RoomHearth(host);
    this.roomHearth.start();
  }

  /** Dictation into the Hearth input; undefined where the host has no local
   *  models. It reads the call's microphone track when a call has one open
   *  (never stopping or replacing it) and opens its own microphone otherwise,
   *  so the closures look the call up when they run: the Hearth is built
   *  before the call's store exists. */
  private _hearthDictation() {
    return hearthDictationFor({
      localModels: this._host.localModels,
      micDeviceTrack: () => {
        const track = this.streamsStore?.micSource?.deviceTrack;
        return track && track.readyState === 'live' ? track : undefined;
      },
      openMic: async () => {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const track = stream.getAudioTracks()[0];
        if (!track) {
          stream.getTracks().forEach(t => t.stop());
          throw new Error('No microphone was found');
        }
        return { track, release: () => stream.getTracks().forEach(t => t.stop()) };
      },
      // Our own live transcript: its session, or its capture, is running.
      transcriptionRunning: () => {
        const store = this.streamsStore;
        if (!store) return false;
        return (
          get(transcriptionController.isCapturing) ||
          get(transcriptionController.isStarting) ||
          !!parseTranscriptionPayload(get(store._myModuleStates)['transcription'] ?? null)?.enabled
        );
      },
    });
  }

  /** Idempotent. */
  private _stopHearth(): void {
    this.roomHearth?.stop();
    this._disposeHearth?.();
    this.roomHearth = undefined;
    this._hearthSlots = undefined;
    this._disposeHearth = undefined;
  }

  /** Leave the room by its Leave path (`RoomView.quitRoom`, with its
   *  finalize budget and its second-click guard). Resolves at once while
   *  the room view is not rendered yet (the store is still connecting). */
  async leave(): Promise<void> {
    const view = this.renderRoot?.querySelector('room-view') as RoomView | null | undefined;
    await view?.quitRoom();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    try {
      this.streamsStore?.disconnect('room-container-disconnectedCallback');
    } catch (e) {
      console.warn('streamsStore.disconnect failed', e);
    }
    this._stopHearth();
    this._endLogger();
  }

  /** End the logger's session and destroy it. A removal (a room switch,
   *  a takeover, the stand-alone app rebinding the window to another
   *  space) ends the call as Leave does (`RoomView.quitRoom`), which marks
   *  the session ended before the element goes; a second `endSession`
   *  after Leave only restamps the end. */
  private _endLogger(): void {
    this._presenceLogger?.endSession();
    this._presenceLogger?.destroy();
    this._presenceLogger = undefined;
  }

  render() {
    if (this.loading) return html``;
    return html`
      <room-view
        skin=${this.skin}
        ?private=${this._private}
        .compact=${this.compact}
        .canMinimize=${this.canMinimize}
        .wal=${this.wal}
        .hearth=${this.roomHearth}
        .saveFile=${this._host.saveFile
          ? (name: string, bytes: Uint8Array) => this._host.saveFile!(name, bytes)
          : undefined}
        .openExternal=${this._host.openExternal
          ? (url: string) => this._host.openExternal!(url)
          : undefined}
      ></room-view>
    `;
  }

  static styles = [sharedStyles, css``];
}
