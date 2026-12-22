/**
 * Screen share over signals harness: page side.
 *
 * One page = one agent running the production `StreamsStore`, built from
 * the same deps record and `BroadcastChannel` bus as
 * `screen-share-harness.ts` (see its header for the declared stand-ins:
 * the deps binding, the roster seed, the ping-loop arming and the
 * conversation-module activation through `_syncConversationPayload`).
 *
 * What differs from that harness:
 *   - `?role=sharer` builds the store with `deps.webrtcSupported = false`,
 *     so its conversation payload drops `sdp-fsm`/`sdp-fsm-screen`
 *     (`StreamsStore._initialConversationPayload`) and no screen WebRTC
 *     link can form: the share has only the signals carrier. Without the
 *     role, the page has WebRTC (the negative control).
 *   - `deps.acquireScreen` is the host seam, standing where the Moss host's
 *     `acquireScreen` stands (`ui/src/host/moss-host.ts`), and returns a
 *     `canvas.captureStream` source (640 by 360, a moving rectangle) with
 *     no area. `share()` calls the REAL `store.screenShareOn()` and
 *     `stop()` the REAL `store.screenShareOff()`; the old harness's
 *     acquisition injection is not used here.
 *   - The page mounts the REAL `<peer-screen-filmstrip>` for the peer's
 *     key inside a 400 by 300 share frame (`.video-container.screen-share`
 *     over `.share-body`), in a shadow root that adopts `RoomView`'s own
 *     styles, so `canvas.painted` and the canvas's box are read from the
 *     production element under the production CSS. A second instance
 *     sits in a 1600 by 800 frame built with the real share-frame classes
 *     (`.shared-panel-frame` over `.share-header` and `.share-body`), larger
 *     than the clip, so the spec can check that the canvas is scaled up to
 *     where the annotations overlay's `surfaceBox('contained-video', ...)`
 *     puts the picture (`annotations.ts` `_measure`).
 *
 * Observe-only tallies: `screenSignalTypes` counts every `SdpFsmScreen`
 * and `ModuleData` message this page sent or received on the bus;
 * `framesReceived` counts the non-null clips the screen carrier hands a
 * `subscribe` callback for the peer.
 *
 * Exposes `window.screenHarness`. Driven by `screen-share-signals.spec.ts`.
 */

import { encodeHashToBase64, decodeHashFromBase64 } from '@holochain/client';
import type { AgentPubKey } from '@holochain/client';
import { get } from '@holochain-open-dev/stores';
import { adoptStyles } from 'lit';
import { DefaultReconnectPolicy } from '@lightningrodlabs/webrtc-peer';
import { StreamsStore } from '../src/streams-store';
import { PresenceLogger } from '../src/logging';
import { systemClock } from '../src/clock';
import { FsmTransport } from '../src/transport/fsm/fsm-transport';
import { PING_INTERVAL } from '../src/presence-policy';
import { filmstripController } from '../src/room/modules/video-filmstrip';
import { screenFilmstripController } from '../src/room/modules/screen-filmstrip';
// Registers the `screen-share` module, so `screenShareOn`'s activation
// runs the production share-type path (the annotations epoch stamp).
import '../src/room/modules/screen-share';
import '../src/room/elements/peer-screen-filmstrip';
import { RoomView } from '../src/room/room-view';
import { surfaceBox } from '../src/room/annotation-geometry';
import type { StreamsStoreDeps } from '../src/store-deps';
import type { RoomSignal } from '../src/types';

const params = new URLSearchParams(location.search);
const ME = params.get('me') ?? 'A';
const PEER = params.get('peer') ?? (ME === 'A' ? 'B' : 'A');
const SHARER_ROLE = params.get('role') === 'sharer';

function agentKey(name: string): AgentPubKey {
  const bytes = new Uint8Array(39);
  for (let i = 0; i < name.length && i < 39; i += 1) {
    bytes[i] = name.charCodeAt(i);
  }
  return bytes as AgentPubKey;
}

const MY_KEY = agentKey(ME);
const MY_B64 = encodeHashToBase64(MY_KEY);
const PEER_B64 = encodeHashToBase64(agentKey(PEER));

// --- the bus (see screen-share-harness.ts) ---
const channel = new BroadcastChannel('screen-share-signals-signaling');
const busHandlers = new Set<(signal: RoomSignal) => void | Promise<void>>();
const screenSignalTypes: Record<string, number> = {};
const moduleDataById: Record<string, number> = {};

function tally(msgType: string, payload: string): void {
  if (msgType !== 'SdpFsmScreen' && msgType !== 'ModuleData') return;
  screenSignalTypes[msgType] = (screenSignalTypes[msgType] ?? 0) + 1;
  if (msgType === 'ModuleData') {
    try {
      const id = JSON.parse(payload)?.moduleId;
      if (typeof id === 'string') moduleDataById[id] = (moduleDataById[id] ?? 0) + 1;
    } catch {
      // the store's problem, deliberately
    }
  }
}

channel.onmessage = (msg: MessageEvent) => {
  const { from, to, msgType, payload } = msg.data ?? {};
  if (to !== MY_B64) return;
  tally(msgType, payload ?? '');
  const signal: RoomSignal = {
    type: 'Message',
    from_agent: decodeHashFromBase64(from),
    msg_type: msgType,
    payload: payload ?? '',
  };
  busHandlers.forEach(handler => handler(signal));
};

/** A real, continuously drawn video source without a picker. */
function makeShareStream(): MediaStream {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext('2d')!;
  let frame = 0;
  setInterval(() => {
    frame += 1;
    ctx.fillStyle = '#20304a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = `hsl(${(frame * 7) % 360}, 70%, 55%)`;
    ctx.fillRect((frame * 12) % (canvas.width - 120), 120, 120, 120);
    ctx.fillStyle = '#fff';
    ctx.font = '28px monospace';
    ctx.fillText(`${ME} f${frame}`, 16, 44);
  }, 100);
  return canvas.captureStream(10);
}

const logger = new PresenceLogger('harness-room');

const deps: StreamsStoreDeps = {
  clock: systemClock,
  storage: {
    local: window.localStorage,
    session: window.sessionStorage,
  },
  bus: {
    myPubKey: MY_KEY,
    onSignal: handler => {
      busHandlers.add(handler);
      return () => busHandlers.delete(handler);
    },
    sendMessage: async (toAgents, msgType, payload = '') => {
      for (const agent of toAgents) {
        tally(msgType, payload);
        channel.postMessage({
          from: MY_B64,
          to: encodeHashToBase64(agent),
          msgType,
          payload,
        });
      }
    },
  },
  transportFactory: (_purpose, options) =>
    new FsmTransport({
      ...options,
      iceServers: [],
      configOverrides: {
        ...options.configOverrides,
        connectionTimeoutMs: 5_000,
        sdpExchangeTimeoutMs: 4_000,
        dtlsStallTimeoutMs: 3_000,
        iceDisconnectedGraceMs: 1_500,
      },
      reconnectPolicy: new DefaultReconnectPolicy({
        maxAttempts: 2,
        iceRestartMaxAttempts: 1,
        baseDelayMs: 250,
        maxDelayMs: 1_000,
        jitterMs: 100,
      }),
    }),
  mediaDevices: navigator.mediaDevices,
  buildIdentity: { host: 'standalone', platform: 'linux', version: '0.0.0-harness' },
  acquireScreen: async () => ({ stream: makeShareStream(), area: null }),
};
if (SHARER_ROLE) deps.webrtcSupported = false;

// --- the share frame: the real element under RoomView's own styles ---
const frameHost = document.getElementById('frame-host')!;
const frameRoot = frameHost.attachShadow({ mode: 'open' });
adoptStyles(frameRoot, RoomView.elementStyles);
frameRoot.innerHTML = `
  <div class="video-container screen-share"
       style="width: 400px; height: 300px; display: flex; flex-direction: column; position: relative;">
    <div class="share-body"></div>
  </div>`;
const frameEl = frameRoot.querySelector('.video-container') as HTMLElement;
const filmstripEl = document.createElement('peer-screen-filmstrip');
filmstripEl.agentPubKeyB64 = PEER_B64;
(frameRoot.querySelector('.share-body') as HTMLElement).appendChild(filmstripEl);

// The large frame: the real share-frame classes, larger than any clip.
const largeHost = document.getElementById('large-frame-host')!;
const largeRoot = largeHost.attachShadow({ mode: 'open' });
adoptStyles(largeRoot, RoomView.elementStyles);
largeRoot.innerHTML = `
  <div class="video-container screen-share shared-panel-frame"
       style="width: 1600px; height: 800px; position: relative;">
    <div class="share-header"></div>
    <div class="share-body"></div>
  </div>`;
const largeBody = largeRoot.querySelector('.share-body') as HTMLElement;
const largeFilmstripEl = document.createElement('peer-screen-filmstrip');
largeFilmstripEl.agentPubKeyB64 = PEER_B64;
largeBody.appendChild(largeFilmstripEl);

type Box = { x: number; y: number; w: number; h: number };

/** Where the canvas's picture is drawn: its element box, with the picture
 *  contained in it when object-fit is contain (as the CSS sets it). */
function pictureBox(canvas: HTMLCanvasElement): Box | null {
  const r = canvas.getBoundingClientRect();
  if (getComputedStyle(canvas).objectFit !== 'contain') return { x: r.x, y: r.y, w: r.width, h: r.height };
  const inner = surfaceBox('contained-video', r.width, r.height, canvas.width, canvas.height);
  return inner ? { x: r.x + inner.left, y: r.y + inner.top, w: inner.width, h: inner.height } : null;
}

/** Where the annotations overlay, which fills `.share-body`, puts the picture. */
function overlaySurface(body: HTMLElement, canvas: HTMLCanvasElement): Box | null {
  const r = body.getBoundingClientRect();
  const s = surfaceBox('contained-video', r.width, r.height, canvas.width, canvas.height);
  return s ? { x: r.x + s.left, y: r.y + s.top, w: s.width, h: s.height } : null;
}

// --- observe-only counters on the received side ---
let framesReceived = 0;
let frameImagesReceived = 0;
let firstFrameAtMs: number | null = null;
let lastFrameAtMs: number | null = null;
let firstPaintAtMs: number | null = null;
screenFilmstripController.subscribe(PEER_B64, frame => {
  if (!frame) return;
  framesReceived += 1;
  frameImagesReceived += frame.frameCount;
  const now = Date.now();
  if (firstFrameAtMs === null) firstFrameAtMs = now;
  lastFrameAtMs = now;
});
new MutationObserver(() => {
  if (firstPaintAtMs === null && filmstripEl.hasAttribute('painted')) {
    firstPaintAtMs = Date.now();
  }
}).observe(filmstripEl, { attributes: true, attributeFilter: ['painted'] });

let store: StreamsStore | null = null;
let shareStartedAtMs: number | null = null;
let lastSend: ReturnType<typeof screenFilmstripController.getSendLogState> = null;

function start(): void {
  if (store) return;
  store = new StreamsStore(deps, logger);
  store.start();
  render();
}

/** static connect's glue, reproduced as in screen-share-harness.ts: roster
 *  seed, conversation payload (the real path, carrying this build's caps),
 *  and the ping cadence. */
function connect(): void {
  if (!store) return;
  store._knownAgents.update(agents => {
    agents[PEER_B64] = {
      pubkey: PEER_B64,
      type: 'known',
      lastSeen: undefined,
      appVersion: undefined,
    };
    return agents;
  });
  store._syncConversationPayload({}).catch(() => {});
  store.pingAgents().catch(() => {});
  window.setInterval(() => {
    store?.pingAgents().catch(() => {});
    render();
  }, PING_INTERVAL);
}

async function share(): Promise<void> {
  if (!store) return;
  shareStartedAtMs = Date.now();
  await store.screenShareOn();
  render();
}

function stop(): void {
  store?.screenShareOff();
  render();
}

function state() {
  const canvas = filmstripEl.querySelector('canvas.share-canvas') as HTMLCanvasElement | null;
  const canvasRect = canvas?.getBoundingClientRect();
  const frameRect = frameEl.getBoundingClientRect();
  // Null while the screen carrier is not capturing: keep the last reading.
  const send = screenFilmstripController.getSendLogState();
  if (send) lastSend = send;
  return {
    me: ME,
    peer: PEER,
    peerB64: PEER_B64,
    role: SHARER_ROLE ? 'sharer' : 'webrtc',
    started: store !== null,
    sharing: !!store?.screenShareStream,
    peerPresent: store ? get(store._presentPeers).includes(PEER_B64) : false,
    screenTargets: store ? [...get(store._screenSignalsTargets)] : [],
    outSlotConnected: store
      ? !!get(store._screenShareConnectionsOutgoing)[PEER_B64]?.connected
      : false,
    inSlotConnected: store
      ? !!get(store._screenShareConnectionsIncoming)[PEER_B64]?.connected
      : false,
    framesSent: lastSend?.clipsSent ?? 0,
    send: lastSend
      ? { fps: lastSend.fps, side: lastSend.side, dropped: lastSend.dropped, heldBack: lastSend.heldBack }
      : null,
    framesReceived,
    frameImagesReceived,
    firstFrameAtMs,
    lastFrameAtMs,
    firstPaintAtMs,
    shareStartedAtMs,
    canvas: {
      w: canvas?.width ?? 0,
      h: canvas?.height ?? 0,
      painted: filmstripEl.hasAttribute('painted'),
      box: canvasRect
        ? { x: canvasRect.x, y: canvasRect.y, w: canvasRect.width, h: canvasRect.height }
        : null,
    },
    frameBox: { x: frameRect.x, y: frameRect.y, w: frameRect.width, h: frameRect.height },
    largeFrame: (() => {
      const c = largeFilmstripEl.querySelector('canvas.share-canvas') as HTMLCanvasElement | null;
      return {
        painted: largeFilmstripEl.hasAttribute('painted'),
        w: c?.width ?? 0,
        h: c?.height ?? 0,
        picture: c ? pictureBox(c) : null,
        surface: c ? overlaySurface(largeBody, c) : null,
      };
    })(),
    cameraCeiling: filmstripController.getLevelCeiling(),
    screenSignalTypes: { ...screenSignalTypes },
    moduleDataById: { ...moduleDataById },
  };
}

function render(): void {
  const el = document.getElementById('state');
  if (el) el.textContent = JSON.stringify(state(), null, 2);
}

(globalThis as any).screenHarness = { start, connect, share, stop, state };
render();
