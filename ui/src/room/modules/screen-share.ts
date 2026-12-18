import { html } from 'lit';
import { get } from '@holochain-open-dev/stores';
import { mdiMonitorScreenshot, mdiPhoneRefresh } from '@mdi/js';
import { wrapPathInSvg } from '@holochain-open-dev/elements';
import { registerModule } from './registry';
import type { ModuleDefinition, ModuleRenderContext, ModuleStateEnvelope } from './types';
import { screenFilmstripController } from './screen-filmstrip';
import { FILMSTRIP_HELD_NOTICE_MS } from '../../peer-tile-policy';
import '../elements/peer-screen-filmstrip';

/**
 * DOM ids for screen-share <video> elements. These are referenced both by
 * renderShare() (which creates the elements) and by room-view's
 * peer-screen-share-stream / my-screen-share-on event handlers (which set
 * srcObject after the stream arrives). Keep them in one place so the two
 * sides can't drift.
 */
export const MY_OWN_SCREEN_VIDEO_ID = 'my-own-screen';
export const peerScreenVideoId = (pubKeyB64: string) => `video-screen-${pubKeyB64}`;

const screenShareModule: ModuleDefinition = {
  id: 'screen-share',
  type: 'share',
  label: 'Screen Share',
  icon: mdiMonitorScreenshot,
  activationControl: 'sender',
  shareWrapperClass: 'video-container screen-share',
  shareAccentColor: '#ffe100',
  // The share image is letterboxed by `.video-container.screen-share
  // .video-el { object-fit: contain }` (room-view.ts), so strokes map to
  // the video's content box, not the tile (spec "The drawing surface").
  annotationSurface: 'contained-video',

  renderShare(
    agentPubKeyB64: string,
    _state: ModuleStateEnvelope | null,
    context: ModuleRenderContext,
  ) {
    const store = context.streamsStore;
    const isMe = context.isMe;

    // Self side: render own screen stream
    if (isMe) {
      // A native share has no stream: the element paints the source's clips.
      if (store.nativeScreenSource) {
        return html`<peer-screen-filmstrip
          .nativeSource=${store.nativeScreenSource}
        ></peer-screen-filmstrip>`;
      }
      return html`
        <video
          muted
          id="${MY_OWN_SCREEN_VIDEO_ID}"
          class="video-el"
        ></video>
      `;
    }

    // Peer side: look up incoming connection by pubkey
    const incomingConnections = get(store._screenShareConnectionsIncoming);
    const incomingConn = incomingConnections[agentPubKeyB64];
    const videoElId = peerScreenVideoId(agentPubKeyB64);

    // Not connected over WebRTC: the share may be coming over signals.
    // `<peer-screen-filmstrip>` paints those frames and carries the
    // establishing line until one painted. `held` is decided here, at render
    // time, so the element only reflects it (spec D8). Pinned in
    // `screen-share-render.test.ts`.
    const connected = !!incomingConn?.connected;
    const held =
      !connected &&
      (screenFilmstripController.shownFrameAgeMs(agentPubKeyB64) ?? 0) > FILMSTRIP_HELD_NOTICE_MS;

    return html`
      <video
        style="${connected ? '' : 'display: none;'}"
        id="${videoElId}"
        class="video-el"
      ></video>
      ${connected
        ? ''
        : html`<peer-screen-filmstrip
            .agentPubKeyB64=${agentPubKeyB64}
            .held=${held}
          ></peer-screen-filmstrip>`}
    `;
  },

  // The sharer's name and avatar are in the frame's header strip
  // (room-view.ts, renderSharedPanel); a viewer's reconnect button goes in
  // the header's action slot. It closes the incoming WebRTC screen link, so
  // it renders only while one exists: a share that comes over signals alone
  // has no slot and nothing to reconnect. Pinned in
  // `screen-share-render.test.ts`.
  renderShareHeaderActions(agentPubKeyB64, _state, context) {
    if (context.isMe) return html``;
    const store = context.streamsStore;
    if (!get(store._screenShareConnectionsIncoming)[agentPubKeyB64]) return html``;
    return html`
      <sl-icon
        class="share-header-btn phone-refresh"
        title="reconnect"
        tabindex="0"
        .src=${wrapPathInSvg(mdiPhoneRefresh)}
        @click=${() => store.disconnectFromPeerScreen(agentPubKeyB64)}
        @keypress=${(e: KeyboardEvent) => {
          if (e.key === 'Enter') store.disconnectFromPeerScreen(agentPubKeyB64);
        }}
      ></sl-icon>
    `;
  },

  renderToolbarButton(myState, _toggle, streamsStore) {
    const active = !!myState;
    const handler = async () => {
      if (active) {
        await streamsStore.stopScreenShare();
      } else {
        // screenShareOn() opens the source picker and activates the
        // screen-share module itself, only once a source was actually
        // picked — so the share pane never opens (locally or on peers)
        // for a share that gets canceled.
        await streamsStore.screenShareOn();
      }
    };
    return html`
      <sl-tooltip content="${active ? 'Stop Screen Share' : 'Share Screen'}" hoist>
        <div
          class="toggle-btn ${active ? '' : 'btn-off'}"
          tabindex="0"
          @click=${handler}
          @keypress=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') handler();
          }}
        >
          <sl-icon
            class="toggle-btn-icon ${active ? '' : 'btn-icon-off'}"
            .src=${wrapPathInSvg(mdiMonitorScreenshot)}
          ></sl-icon>
        </div>
      </sl-tooltip>
    `;
  },
};

registerModule(screenShareModule);
