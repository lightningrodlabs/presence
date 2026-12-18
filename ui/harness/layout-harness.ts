/**
 * Standalone layout harness — renders the video-tile grid with the EXACT CSS
 * and column math used by the live room, but with fake tiles and no Holochain.
 *
 * Fidelity is the whole point. Earlier this mounted .videos-container in a
 * pinned `position:fixed; inset:0` box, which silently gave the grid a bounded
 * height the real app does not have — so it could not reproduce the live
 * overflow. This version reproduces the real ancestor chain instead:
 *
 *     <presence-app host>           :host height:100vh; flex column; center
 *       <div.room-container host>   .room-container { display:flex; flex:1 }
 *         <room-view host>          :host flex column; flex:1; min-height:0
 *           .videos-container ...
 *
 * Each layer is a real shadow host with the REAL adopted stylesheets
 * (PresenceApp.styles / RoomContainer.styles / RoomView.styles), nested exactly
 * as production nests the custom elements. The only thing faked is leaf content
 * (tiles) — the height-constraint chain is identical, so a broken chain breaks
 * here too. Column choice uses the same bestColumns + document measurement as
 * the live `_updateGrid`.
 *
 * URL params:
 *   mode   = grid | split | maximized-person   (default grid) —
 *            `maximized-person` is render()'s output while a share is
 *            active and a PEOPLE tile is maximized: no split-mode, the
 *            share tiles `hidden` inside .screen-share-panel, tile 0
 *            `maximized`, the other people tiles `hidden`.
 *   shape  = circle | rect       (default circle)
 *   n      = people tile count   (default 2)
 *   shares = screen-share count  (default 1, split mode only)
 *   split  = split ratio %       (default 50, split mode only)
 *   content = fill | peer        (default fill) — `peer` gives tile 0 the
 *            in-flow content stack of RoomView._renderPeerTile instead of
 *            the flat fill, and exposes `harness.peerTile` to drive it
 *            through the WebRTC establishment states. See peerTileContent.
 */
import { PresenceApp } from '../src/presence-app';
import { RoomContainer } from '../src/room/room-container';
import { RoomView } from '../src/room/room-view';
import { bestColumns, decideTileFill, GRID_TOOLBAR_RESERVE } from '../src/room/layout';
import { bindVideoStream } from '../src/room/video-bind';
import { describePeerTile } from '../src/peer-tile-policy';
import type { PeerTileInputs } from '../src/peer-tile-policy';

type Mode = 'grid' | 'split' | 'maximized-person';

interface PaneReport {
  role: string;
  clientW: number;
  clientH: number;
  scrollW: number;
  scrollH: number;
  scrollbar: boolean;
}
interface TileReport {
  index: number;
  pane: string;
  role: string;
  expectAspect: number;
  left: number;
  top: number;
  width: number;
  height: number;
  aspect: number;
  overflow: number; // px past the immediate pane content box
  windowOverflow: number; // px past the visible window (documentElement)
}
interface HarnessReport {
  mode: Mode;
  shape: string;
  n: number;
  shares: number;
  cols: number;
  rows: number;
  // The document-derived size that the live _updateGrid feeds to bestColumns.
  measuredW: number;
  measuredH: number;
  // Height-constraint chain — proves whether each host is viewport-bounded
  // (offsetH ≈ viewport) or content-driven (scrollH >> clientH = unbounded).
  chain: {
    viewportH: number;
    appHostH: number;
    rcHostH: number;
    rvHostH: number;
    containerClientH: number;
    containerScrollH: number;
  };
  panes: PaneReport[];
  tiles: TileReport[];
}

const params = new URLSearchParams(location.search);
const mode = (params.get('mode') as Mode) ?? 'grid';
const shape = params.get('shape') ?? 'circle';
const n = Math.max(1, parseInt(params.get('n') ?? '2', 10));
const shares = Math.max(1, parseInt(params.get('shares') ?? '1', 10));
const splitRatio = parseFloat(params.get('split') ?? '50');
// bound=viewport (default): host height pinned to 100vh, like a top-level
// document. bound=content: drop that pin so the height chain is content-driven
// — reproduces what a nested/seamless embedder does, where cqh resolves against
// an over-tall container and tiles overflow the visible window.
const bound = params.get('bound') ?? 'viewport';
// content=peer: tile 0 carries the real peer-tile content stack (see
// peerTileContent) so the tile's automatic minimum height is driven by the
// same in-flow children the live tile has. Default `fill` keeps the flat
// fill the layout invariants were written against.
const content = params.get('content') ?? 'fill';
const isRect = shape === 'rect';
const aspect = isRect ? 16 / 9 : 1;

// Flatten a Lit `static styles` array into adoptable CSSStyleSheets.
function sheetsOf(cls: { styles?: unknown }): CSSStyleSheet[] {
  const styles = (cls.styles ?? []) as unknown[];
  return styles
    .flat()
    .map((s) => (s as { styleSheet?: CSSStyleSheet }).styleSheet)
    .filter((s): s is CSSStyleSheet => !!s);
}

function adopt(host: HTMLElement, cls: { styles?: unknown }): ShadowRoot {
  const sr = host.attachShadow({ mode: 'open' });
  sr.adoptedStyleSheets = sheetsOf(cls);
  return sr;
}

// ---- Reproduce the real ancestor chain ----
// Layer 1: stand-in for <presence-app> (real :host rules size it to 100vh).
const appHost = document.createElement('div');
appHost.setAttribute('style', 'display:flex; flex:1');
document.body.appendChild(appHost);
const appShadow = adopt(appHost, PresenceApp);

// Layer 2: stand-in for <room-container> — gets .room-container from the
// PresenceApp sheet (display:flex; flex:1; width:100%), exactly as production.
const rcHost = document.createElement('div');
rcHost.className = 'room-container';
appShadow.appendChild(rcHost);
const rcShadow = adopt(rcHost, RoomContainer);

// Layer 3: stand-in for <room-view> (its :host flex column / flex:1).
const rvHost = document.createElement('div');
rcShadow.appendChild(rvHost);
const rvShadow = adopt(rvHost, RoomView);

// Simulate an embedder that does not bound the app's height: inline style on
// the host beats the adopted `:host { height: 100vh }`, so the whole chain
// becomes content-driven and cqh stops tracking the visible window.
if (bound === 'content') {
  appHost.style.height = 'auto';
  appHost.style.minHeight = '0';
}

// vh=<px>: force the host to a definite height that differs from the visible
// window — simulates a nested iframe reporting 100vh/clientHeight taller than
// the actual pane (the documented unreliable-measurement case). With a value
// larger than the viewport this reproduces the live "tiles too big, window
// scrolls" overflow (distinct from the contain:size collapse of bound=content).
const vhOverride = params.get('vh');
if (vhOverride) {
  appHost.style.height = `${parseInt(vhOverride, 10)}px`;
}

// forceScroll=1: pin a vertical scrollbar on the grid (overflow-y:scroll) to
// reproduce the live "stuck scrollbar" state, where the scrollbar steals width
// but the container-query width the tiles size against does not shrink to
// match — so cols tiles no longer fit one row and flex-wrap stacks them.
if (params.get('forceScroll') === '1') {
  const c = rvShadow.querySelector('.videos-container') as HTMLElement | null;
  if (c) c.style.overflowY = 'scroll';
  // Headless Chromium uses 0-width overlay scrollbars; styling the webkit
  // pseudo forces a classic, space-stealing scrollbar (~14px) like Linux
  // hc-spin, so the width-steal that broke flex-wrap is reproducible here.
  const sb = document.createElement('style');
  sb.textContent = `
    .videos-container::-webkit-scrollbar { width: 14px; height: 14px; }
    .videos-container::-webkit-scrollbar-thumb { background: #666; }
  `;
  rvShadow.appendChild(sb);
}

// Mirror RoomView.idToLayout's count -> class mapping (split mode relies on it).
function layoutClass(num: number): string {
  if (num === 1) return 'single';
  if (num <= 2) return 'double';
  if (num === 3) return 'triplett';
  if (num <= 4) return 'quartett';
  if (num <= 6) return 'sextett';
  if (num <= 8) return 'octett';
  return 'unlimited';
}

function tile(
  label: string,
  classes: string[],
  role: 'person' | 'share',
  expectAspect: number,
  inner?: string
): string {
  const cls = ['video-container', ...classes].join(' ');
  const fill = inner ?? `<div class="harness-fill">${label}</div>`;
  // A share frame is a header strip over the content box, as in
  // RoomView.renderSharedPanel (stand-in glyphs for the sl-icons).
  const body =
    role === 'share'
      ? `<div class="share-header">
           <div class="share-header-left">
             <span class="share-kind-icon">▣</span>
             <span class="share-header-btn share-maximize">⛶</span>
             <span class="share-header-btn share-hide">◌</span>
             <span class="share-header-btn share-stop">✕</span>
           </div>
           <div class="share-header-sharer">Sharer ${label}</div>
         </div>
         <div class="share-body">${fill}</div>`
      : fill;
  const peerAttr = inner ? ' data-peer-tile' : '';
  const accent = role === 'share' ? ` style="--share-accent: ${label === 'S2' ? '#4fd1ff' : '#ffe100'};"` : '';
  return `<div class="${cls}" data-tile data-role="${role}" data-aspect="${expectAspect}"${peerAttr}${accent}>
    ${body}
  </div>`;
}

/**
 * The IN-FLOW content stack of one peer tile, mirroring
 * RoomView._renderPeerTile (src/room/room-view.ts) child by child, in
 * document order, with the same inline styles the template writes. Only
 * in-flow children can feed the tile's content-based automatic minimum
 * height, so that is where fidelity matters:
 *
 *   avatar-with-nickname   in-flow, `width: 35%`; hidden iff the policy's
 *                          `background !== 'avatar'` (filmstrip
 *                          inactive here). Stand-in:
 *                          a 35%-wide square, the profile-image branch
 *                          (`img { width:100%; height:auto }`). The
 *                          identicon branch is a fixed 40px
 *                          `holo-identicon`, taller than the 35% square
 *                          below ~115px tile width; immaterial to the
 *                          pin, since the avatar never shares the flow
 *                          with the video.
 *   peer-filmstrip         host is position:absolute (its :host rule);
 *                          out of flow. Stand-in keeps that positioning.
 *   video.video-el         in-flow when the policy's `background ===
 *                          'video'` (`display:none` otherwise);
 *                          `.video-el { width:100%; height:100% }` from
 *                          the real sheet.
 *   .tile-status           in-flow div (`_renderTileStatusLine`), real
 *                          `.tile-status*` classes, present iff the
 *                          policy returns a `statusLine`; rendered after
 *                          the video, outside the `conn` conditional.
 *   .tile-meta             position:absolute bottom rows (30px icon row +
 *                          4px margin, 36px avatar row); out of flow.
 *
 * Visibility and copy come from the REAL `describePeerTile`
 * (src/peer-tile-policy.ts) over each state's inputs, so a state here is
 * one render of the live template's in-flow stack.
 *
 * Not mirrored: the module-replace content and the connection-details
 * block — both position:absolute in the template.
 * The two custom elements are stand-ins because the real ones need a
 * profiles context / streams store the harness does not construct.
 */
function peerTileContent(): string {
  return `
    <div data-avatar style="width: 35%;">
      <div style="width: 100%; aspect-ratio: 1 / 1; border-radius: 50%; background: #556;"></div>
    </div>
    <div data-filmstrip style="position: absolute; top: 0; left: 0; right: 0; bottom: 0; width: 100%; height: 100%; pointer-events: none;"></div>
    <video data-video class="video-el" style="display: none;" muted playsinline></video>
    <div data-status class="tile-status" style="display: none;"></div>
    <div class="tile-meta circle" style="display: flex; flex-direction: column; align-items: center; position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); background: none; white-space: nowrap;">
      <div style="height: 30px; margin-bottom: 4px; width: 60px;"></div>
      <div style="height: 36px; width: 60px;"></div>
    </div>`;
}

function peopleTiles(count: number): string {
  const layout = layoutClass(count);
  const shapeCls = isRect ? 'square-view' : '';
  let out = '';
  for (let i = 0; i < count; i += 1) {
    const inner = content === 'peer' && i === 0 ? peerTileContent() : undefined;
    out += tile(
      `${i + 1}`,
      [layout, shapeCls].filter(Boolean),
      'person',
      aspect,
      inner
    );
  }
  return out;
}

function shareTiles(count: number): string {
  const layout = layoutClass(count);
  // Screen shares letterbox 16:9 content via object-fit:contain, so the
  // container aspect is intentionally free; tagged 'share' to skip aspect.
  let out = '';
  for (let i = 0; i < count; i += 1) {
    out += tile(`S${i + 1}`, ['screen-share', 'shared-panel-frame', layout], 'share', 16 / 9);
  }
  return out;
}

function buildGrid(): string {
  // Mirror the real render(): tiles live inside a display:contents wrapper
  // (.layout-transparent), so they participate in the grid as if direct
  // children but :last-child / direct-child selectors see the wrapper. Without
  // this wrapper the harness gave a false positive on last-row centering.
  return `
    <div class="row center-content room-name">Main Room</div>
    <div class="videos-container auto-grid" data-pane="videos-container">
      <div class="layout-transparent">
        ${peopleTiles(n)}
      </div>
    </div>`;
}

function buildSplit(): string {
  return `
    <div class="row center-content room-name">Main Room</div>
    <div class="videos-container split-mode" data-pane="videos-container">
      <div class="screen-share-panel" data-pane="screen-share-panel"
           style="flex-basis:${splitRatio}%">
        ${shareTiles(shares)}
      </div>
      <div class="resize-handle"></div>
      <div class="people-panel" data-pane="people-panel">
        ${peopleTiles(n)}
        <div class="attachments-btn panel row center-content" data-btn="panel">0 1</div>
      </div>
    </div>
    <div class="attachments-btn room-split row center-content" data-btn="room">0 1</div>`;
}

/**
 * Mirror of render() with `hasShared && _maximizedVideo === <a people
 * tile>`: splitMode and autoGrid are both false, renderSharedPanel gives
 * every share `idToLayout` = 'hidden', and the people tiles sit in the
 * .layout-transparent wrapper with the maximized one first.
 */
function buildMaximizedPerson(): string {
  const shapeCls = isRect ? ['square-view'] : [];
  let people = tile('1', ['maximized', ...shapeCls], 'person', aspect);
  for (let i = 1; i < n; i += 1) {
    people += tile(`${i + 1}`, ['hidden', ...shapeCls], 'person', aspect);
  }
  let shareHtml = '';
  for (let i = 0; i < shares; i += 1) {
    shareHtml += tile(`S${i + 1}`, ['screen-share', 'shared-panel-frame', 'hidden'], 'share', 16 / 9);
  }
  return `
    <div class="row center-content room-name">Main Room</div>
    <div class="videos-container" data-pane="videos-container">
      <div class="screen-share-panel" data-pane="screen-share-panel">
        ${shareHtml}
      </div>
      <div class="layout-transparent">
        ${people}
      </div>
    </div>`;
}

rvShadow.innerHTML =
  mode === 'split'
    ? buildSplit()
    : mode === 'maximized-person'
      ? buildMaximizedPerson()
      : buildGrid();

// A little fill so tiles are visible in screenshots without a real <video>.
const fillStyle = document.createElement('style');
fillStyle.textContent = `
  .harness-fill {
    width: 100%; height: 100%;
    display: flex; align-items: center; justify-content: center;
    color: #ffe100; font: 600 20px sans-serif;
    background: repeating-linear-gradient(45deg,#1b1f33,#1b1f33 10px,#232846 10px,#232846 20px);
  }
`;
rvShadow.appendChild(fillStyle);

let lastCols = 1;
let lastRows = 1;
let measuredW = 0;
let measuredH = 0;

/**
 * Re-run the production column math. Mirrors RoomView._updateGrid exactly:
 * measures document.documentElement (NOT the container) and reserves the
 * toolbar strip — so the harness chooses the same column count the live app
 * would for the same window size.
 */
function relayout(): void {
  if (mode !== 'grid') return;
  const container = rvShadow.querySelector(
    '.videos-container'
  ) as HTMLElement | null;
  if (!container) return;
  const doc = document.documentElement;
  const W = doc.clientWidth;
  const headerHeight = Math.max(
    0,
    container.getBoundingClientRect().top + window.scrollY
  );
  const H = Math.max(0, doc.clientHeight - headerHeight - GRID_TOOLBAR_RESERVE);
  measuredW = W;
  measuredH = H;
  // Mirror room-view: tiles that fill the room (decideTileFill). The
  // harness grid holds no own tile (selfInGrid: false), and a filled tile
  // is drawn as a rectangle (room-view's _tileIsCircle).
  const fillDecision = decideTileFill({ circle: !isRect, tileCount: n, selfInGrid: false, roomWidth: W, roomHeight: H });
  const fill = mode === 'grid' && fillDecision.fill;
  container.classList.toggle('fill-tiles', fill);
  if (fill) {
    for (const t of container.querySelectorAll('.video-container')) t.classList.add('square-view');
  }
  const cols = fill && fillDecision.fill ? fillDecision.cols : bestColumns(W, H, n, aspect);
  const rows = Math.ceil(n / cols);
  lastCols = cols;
  lastRows = rows;
  container.style.setProperty('--cols', `${cols}`);
  container.style.setProperty('--rows', `${rows}`);
  container.style.setProperty('--tile-aspect', isRect ? '1.7778' : '1');
  container.style.setProperty('--tile-min', '60px');
  // Match room-view: when the last row holds a single item, let it span the
  // row so justify-items:center centers it across the columns above.
  const lastK = ((n - 1) % cols) + 1;
  const lastSpans = lastK === 1 && cols > 1 ? cols : 1;
  container.style.setProperty('--last-spans', `${lastSpans}`);
}

/** Read back exact geometry for assertions / screenshots. */
function measure(): HarnessReport {
  const paneEls = Array.from(
    rvShadow.querySelectorAll('[data-pane]')
  ) as HTMLElement[];
  const panes: PaneReport[] = paneEls.map((el) => ({
    role: el.dataset.pane ?? 'unknown',
    clientW: el.clientWidth,
    clientH: el.clientHeight,
    scrollW: el.scrollWidth,
    scrollH: el.scrollHeight,
    scrollbar:
      el.scrollWidth > el.clientWidth + 1 ||
      el.scrollHeight > el.clientHeight + 1,
  }));

  const vpW = document.documentElement.clientWidth;
  const vpH = document.documentElement.clientHeight;

  const tileEls = Array.from(
    rvShadow.querySelectorAll('[data-tile]')
  ) as HTMLElement[];
  const tiles: TileReport[] = tileEls.map((el, index) => {
    const paneEl = (el.closest('[data-pane]') as HTMLElement) ?? rvHost;
    const pr = paneEl.getBoundingClientRect();
    const tr = el.getBoundingClientRect();
    const paneLeft = pr.left + paneEl.clientLeft;
    const paneTop = pr.top + paneEl.clientTop;
    const paneRight = paneLeft + paneEl.clientWidth;
    const paneBottom = paneTop + paneEl.clientHeight;
    const overflow = Math.max(
      0,
      paneLeft - tr.left,
      paneTop - tr.top,
      tr.right - paneRight,
      tr.bottom - paneBottom
    );
    // Overflow past the visible window — the real "tiles must stay inside the
    // pane if they could be shrunk to fit" invariant. Catches the embedding
    // failure where the pane itself grows past the window with the tiles.
    const windowOverflow = Math.max(
      0,
      -tr.left,
      -tr.top,
      tr.right - vpW,
      tr.bottom - vpH
    );
    return {
      index,
      pane: paneEl.dataset?.pane ?? 'root',
      role: el.dataset.role ?? 'person',
      expectAspect: parseFloat(el.dataset.aspect ?? '1'),
      left: tr.left - paneLeft,
      top: tr.top - paneTop,
      width: tr.width,
      height: tr.height,
      aspect: tr.height > 0 ? tr.width / tr.height : 0,
      overflow,
      windowOverflow,
    };
  });

  const container = rvShadow.querySelector(
    '.videos-container'
  ) as HTMLElement | null;

  return {
    mode,
    shape,
    n,
    shares,
    cols: lastCols,
    rows: lastRows,
    measuredW,
    measuredH,
    chain: {
      viewportH: document.documentElement.clientHeight,
      appHostH: appHost.getBoundingClientRect().height,
      rcHostH: rcHost.getBoundingClientRect().height,
      rvHostH: rvHost.getBoundingClientRect().height,
      containerClientH: container?.clientHeight ?? 0,
      containerScrollH: container?.scrollHeight ?? 0,
    },
    panes,
    tiles,
  };
}

relayout();
window.addEventListener('resize', () => relayout());

// ---- content=peer: drive tile 0 through the WebRTC establishment states ----
//
// Each state is a `PeerTileInputs` snapshot — the slot shapes are the
// ones the store writes to `_openConnections[peer]` (src/media-links.ts)
// and the rest are what `StreamsStore.peerTileFor` gathers. The real
// `describePeerTile` turns it into background + status line, and the
// stack's visibility follows with the SAME expressions
// RoomView._renderPeerTile uses, so a state here is one render of the
// live template.
//
// The oval-prone states are the ones where a visible <video> and a
// status line are in flow together: since the peer-tile round that is
// the spec's row 1k (slot still `connected` through ICE recovery, the
// frozen track shown, audio down) — `video-with-wait-line` and
// `video-with-act-line`. `video-before-connected`, the state the
// original field report came from, no longer shows the <video> at all
// (the policy requires `connected`), and is kept as the control.
const TILE_NOW = 1_000_000;
const TILE_BASE: PeerTileInputs = {
  webrtcExpected: true,
  audioLink: 'signals',
  peerMicMuted: false,
  peerCameraOn: true,
  slot: undefined,
  filmstripShownAgeMs: null,
  audioSilentSince: undefined,
  videoSilentSince: undefined,
  qualityBucket: undefined,
  reconnectAvailable: false,
  now: TILE_NOW,
};
type PeerTileState =
  | 'no-conn' // no slot, audio over signals: avatar, no line
  | 'establishing-silent' // slot, not connected, silent past grace: avatar + wait line
  | 'video-before-connected' // video && !connected: avatar (video hidden), no line
  | 'connected-video-track-muted' // track arrived muted: avatar + "connecting video…"
  | 'connected-video' // connected && video: <video> only
  | 'video-with-wait-line' // row 1k: <video> + "no audio — reconnecting…"
  | 'video-with-act-line'; // row 1k past the act threshold: <video> + the act line

const PEER_STATES: Record<PeerTileState, Partial<PeerTileInputs>> = {
  'no-conn': {},
  'establishing-silent': {
    slot: { connected: false, video: false },
    audioLink: 'negotiating',
    audioSilentSince: TILE_NOW - 3_000,
    reconnectAvailable: true,
  },
  'video-before-connected': { slot: { connected: false, video: true } },
  'connected-video-track-muted': {
    slot: { connected: true, video: true, videoMuted: true },
    audioLink: 'webrtc',
  },
  'connected-video': { slot: { connected: true, video: true }, audioLink: 'webrtc' },
  'video-with-wait-line': {
    slot: { connected: true, video: true },
    audioLink: 'down',
    audioSilentSince: TILE_NOW - 3_000,
    reconnectAvailable: true,
  },
  'video-with-act-line': {
    slot: { connected: true, video: true },
    audioLink: 'down',
    audioSilentSince: TILE_NOW - 31_000,
    reconnectAvailable: true,
  },
};

interface PeerTileMeasure {
  state: PeerTileState;
  tile: { width: number; height: number };
  video: { shown: boolean; width: number; height: number };
  /** summed heights of the in-flow children currently displayed */
  inFlow: number;
  lines: string[];
}

let peerStream: MediaStream | null = null;
function peerVideoStream(): MediaStream {
  if (peerStream) return peerStream;
  // A 4:3 source, like a 640x480 camera: the shape a real remote stream
  // would give the <video> if its percentage height ever fell back to the
  // intrinsic ratio.
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#2a6';
    ctx.fillRect(0, 0, 640, 480);
  }
  peerStream = canvas.captureStream(5);
  return peerStream;
}

function nextFrames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(() => step(left - 1));
    };
    step(n);
  });
}

function peerTileEls() {
  const tileEl = rvShadow.querySelector('[data-peer-tile]') as HTMLElement | null;
  if (!tileEl) throw new Error('content=peer not active');
  const q = (sel: string) => tileEl.querySelector(sel) as HTMLElement;
  return {
    tileEl,
    avatar: q('[data-avatar]'),
    video: q('[data-video]') as HTMLVideoElement,
    status: q('[data-status]'),
  };
}

let peerState: PeerTileState = 'no-conn';

async function setPeerTileState(state: PeerTileState): Promise<PeerTileMeasure> {
  const tile = describePeerTile({ ...TILE_BASE, ...PEER_STATES[state] });
  const { avatar, video, status } = peerTileEls();
  peerState = state;

  // Mirrors _renderPeerTile's `avatarHidden` (filmstrip inactive):
  // `filmstripActive || tile.background !== 'avatar'`.
  avatar.style.display = tile.background !== 'avatar' ? 'none' : '';

  // Mirrors `style="${tile.background === 'video' ? '' : 'display: none;'}"`.
  const videoShown = tile.background === 'video';
  video.style.display = videoShown ? '' : 'none';
  if (videoShown) {
    const stream = peerVideoStream();
    const bound = bindVideoStream(video, stream, 'ensure');
    if (bound.action === 'bound' && video.readyState < 1) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        video.addEventListener(
          'loadedmetadata',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true }
        );
      });
    }
  }

  // Mirrors _renderTileStatusLine: copy and attention only from the policy.
  status.textContent = tile.statusLine ?? '';
  status.style.display = tile.statusLine ? '' : 'none';
  status.className =
    tile.attention === 'act'
      ? 'tile-status tile-status-act'
      : tile.attention === 'wait'
        ? 'tile-status tile-status-wait'
        : 'tile-status';

  await nextFrames(2);
  return measurePeerTile();
}

function measurePeerTile(): PeerTileMeasure {
  const { tileEl, avatar, video, status } = peerTileEls();
  const tr = tileEl.getBoundingClientRect();
  const vr = video.getBoundingClientRect();
  const inFlowEls = [avatar, video, status].filter(
    (el) => el.style.display !== 'none'
  );
  const inFlow = inFlowEls.reduce(
    (sum, el) => sum + el.getBoundingClientRect().height,
    0
  );
  const lines = [status]
    .filter((el) => el.style.display !== 'none')
    .map((el) => el.textContent?.trim() ?? '');
  return {
    state: peerState,
    tile: { width: tr.width, height: tr.height },
    video: {
      shown: video.style.display !== 'none',
      width: vr.width,
      height: vr.height,
    },
    inFlow,
    lines,
  };
}

(window as unknown as Record<string, unknown>).harness = {
  relayout,
  measure,
  /**
   * One tile of the given width with the pane chrome's real classes and
   * inline styles (room-view's four tile-meta sites). Reports whether the
   * chrome shows, whether the name shows, and the chrome's scale.
   */
  async tileMeta(width: number, kind: 'circle' | 'square') {
    rvShadow.querySelector('[data-meta-probe]')?.remove();
    const t = document.createElement('div');
    t.setAttribute('data-meta-probe', '');
    t.className = `video-container${kind === 'square' ? ' square-view' : ''}`;
    t.style.cssText = `width: ${width}px; flex: none; position: fixed; top: 0; left: 0;`;
    const inline = kind === 'circle'
      ? 'display: flex; flex-direction: column; align-items: center; position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); background: none; white-space: nowrap;'
      : 'display: flex; flex-direction: row; align-items: center; position: absolute; bottom: 10px; right: 10px; background: none;';
    t.innerHTML = `<div class="tile-meta ${kind}" style="${inline}">
      <div style="width: 36px; height: 36px;"></div>
      <span data-name style="display: var(--nickname-display, inline);">Name</span>
      <sl-dropdown placement="top" hoist open>
        <button slot="trigger">m</button>
        <div data-menu style="width: 120px; height: 80px;"></div>
      </sl-dropdown>
    </div>`;
    rvShadow.appendChild(t);
    await customElements.whenDefined('sl-dropdown');
    await (t.querySelector('sl-dropdown') as any).updateComplete;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const menu = t.querySelector('[data-menu]') as HTMLElement;
    const meta = t.querySelector('.tile-meta') as HTMLElement;
    const name = t.querySelector('[data-name]') as HTMLElement;
    const shown = getComputedStyle(meta).display !== 'none';
    const r = meta.getBoundingClientRect();
    const tr = t.getBoundingClientRect();
    const out = {
      shown,
      nameShown: shown && getComputedStyle(name).display !== 'none',
      scale: shown ? r.height / meta.offsetHeight : 0,
      // A menu of the chrome keeps its full size (80px tall content).
      menuH: menu.getBoundingClientRect().height,
      // Distance of the chrome's anchor from where the inline style puts it.
      bottomGap: tr.bottom - r.bottom,
      centerOff: (r.left + r.right) / 2 - (tr.left + tr.right) / 2,
      rightGap: tr.right - r.right,
    };
    t.remove();
    return out;
  },
  /**
   * Split mode's two panel buttons: which one shows, and whether a click
   * at its centre reaches it.
   */
  panelButtons() {
    const one = (k: string) => {
      const b = rvShadow.querySelector(`[data-btn="${k}"]`) as HTMLElement;
      const shown = getComputedStyle(b).display !== 'none';
      const r = b.getBoundingClientRect();
      const hit = shown
        ? rvShadow.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b
        : false;
      return { shown, hit, top: r.top, left: r.left, right: r.right };
    };
    const share = (rvShadow.querySelector('.screen-share-panel') as HTMLElement).getBoundingClientRect();
    return { panel: one('panel'), room: one('room'), shareBottom: share.bottom };
  },
  /** The people panel's box and its tiles' boxes (split mode). */
  peoplePanel() {
    const box = (e: Element) => {
      const r = e.getBoundingClientRect();
      return { w: r.width, h: r.height, l: r.left, r: r.right, t: r.top, b: r.bottom };
    };
    const panel = rvShadow.querySelector('.people-panel') as HTMLElement;
    return {
      panel: box(panel),
      tiles: [...panel.querySelectorAll('.video-container')].map(box),
    };
  },
  expectedAspect: aspect,
  /**
   * Split mode with two or more shares: hide the first one for this
   * user, as RoomView does (frame keeps its place with class hidden,
   * the chips row becomes the panel's first child, the remaining shares
   * take the layout class of the visible count). Returns the heights.
   */
  hideFirstShare: (): { panel: number; chips: number; visible: number } => {
    const panel = rvShadow.querySelector('.screen-share-panel') as HTMLElement;
    const frames = Array.from(panel.querySelectorAll('.shared-panel-frame')) as HTMLElement[];
    const rest = frames.slice(1);
    frames[0].className = 'video-container screen-share shared-panel-frame hidden';
    for (const f of rest) {
      f.className = `video-container screen-share shared-panel-frame ${layoutClass(rest.length)}`;
    }
    const chips = document.createElement('div');
    chips.className = 'hidden-shares';
    chips.innerHTML = '<button class="hidden-share-chip">S1</button>';
    panel.prepend(chips);
    const h = (e: Element) => e.getBoundingClientRect().height;
    return { panel: h(panel), chips: h(chips), visible: rest.reduce((a, f) => a + h(f), 0) };
  },
  /**
   * The bottom toolbar with `n` buttons (the last is Leave), built from
   * the production classes. Returns how many rows the buttons take, the
   * buttons' box, and the panel's horizontal extent.
   */
  toolbar: async (n: number, phone = false): Promise<{ rows: number; w: number; h: number; iconW: number; left: number; right: number; panelH: number; subShown: number }> => {
    rvShadow.querySelector('.toggles-panel')?.remove();
    const panel = document.createElement('div');
    // The phone row (RoomView._renderPhoneToolbar) has no dropdown button.
    panel.className = phone ? 'toggles-panel phone' : 'toggles-panel';
    for (let i = 0; i < (phone ? n - 1 : n - 2); i++) {
      panel.insertAdjacentHTML(
        'beforeend',
        '<div class="toggle-btn"><span class="toggle-btn-icon" style="display:inline-block"></span><div class="toggle-sub-btn"></div></div>',
      );
    }
    // One button inside a real <sl-dropdown>, as the timer's start button
    // is (modules/timer.ts): the dropdown is then the flex item.
    if (!phone) panel.children[Math.min(2, panel.children.length - 1)]?.insertAdjacentHTML(
      'afterend',
      '<sl-dropdown><div slot="trigger" class="toggle-btn"><span class="toggle-btn-icon" style="display:inline-block"></span></div></sl-dropdown>',
    );
    panel.insertAdjacentHTML('beforeend', '<div class="btn-stop"><span class="hangup-icon" style="display:inline-block"></span></div>');
    rvShadow.appendChild(panel);
    await customElements.whenDefined('sl-dropdown');
    await (panel.querySelector('sl-dropdown') as any)?.updateComplete;
    await new Promise(r => requestAnimationFrame(() => r(null)));
    const btns = Array.from(panel.querySelectorAll('.toggle-btn, .btn-stop')) as HTMLElement[];
    const sizes = btns.map(x => x.getBoundingClientRect().width);
    if (Math.max(...sizes) - Math.min(...sizes) > 0.6) throw new Error('buttons differ in size: ' + sizes.map(v => v.toFixed(1)).join(' '));
    const tops = new Set(btns.map(b => Math.round(b.getBoundingClientRect().top)));
    const first = btns[0].getBoundingClientRect();
    const last = btns[btns.length - 1].getBoundingClientRect();
    const icon = (btns[0].firstElementChild as HTMLElement).getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    if (Math.abs(first.width - last.width) > 0.5) throw new Error('leave button differs in size');
    return { rows: tops.size, w: first.width, h: first.height, iconW: icon.width, left: Math.min(pr.left, first.left), right: Math.max(pr.right, last.right), panelH: pr.height, subShown: Array.from(panel.querySelectorAll('.toggle-sub-btn')).filter(e => (e as HTMLElement).getBoundingClientRect().width > 0).length };
  },
  /**
   * mode=maximized-person, turned into "a share is maximized": the people
   * tile goes hidden and the first share frame takes `maximized`, as
   * idToLayout does. Returns true iff a click at the centre of the
   * frame's maximize button lands inside the frame's header.
   */
  maximizedShareTakesClicks: (): boolean => {
    const person = rvShadow.querySelector('.video-container.maximized') as HTMLElement;
    person.classList.replace('maximized', 'hidden');
    const frame = rvShadow.querySelector('.shared-panel-frame') as HTMLElement;
    frame.className = 'video-container screen-share shared-panel-frame maximized';
    const header = frame.querySelector('.share-header') as HTMLElement;
    const r = (frame.querySelector('.share-maximize') as HTMLElement).getBoundingClientRect();
    const hit = rvShadow.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.width > 0 && !!hit && header.contains(hit);
  },
  /**
   * mode=maximized-person with the chips row added to the panel: the
   * panel's geometry when every share is hidden. Returns how far below
   * the panel's top the chips row starts.
   */
  chipsRowOffset: (): number => {
    const panel = rvShadow.querySelector('.screen-share-panel') as HTMLElement;
    const chips = document.createElement('div');
    chips.className = 'hidden-shares';
    chips.innerHTML = '<button class="hidden-share-chip">S1</button>';
    panel.prepend(chips);
    return chips.getBoundingClientRect().top - panel.getBoundingClientRect().top;
  },
  /**
   * What a click at the centre of the maximized tile lands on: true iff
   * the hit element is the tile or inside it.
   */
  maximizedTileTakesClicks: (): boolean => {
    const t = rvShadow.querySelector('.video-container.maximized');
    if (!t) throw new Error('no maximized tile');
    const r = t.getBoundingClientRect();
    const hit = rvShadow.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && t.contains(hit);
  },
  peerTile:
    content === 'peer'
      ? { setState: setPeerTileState, measure: measurePeerTile, states: Object.keys(PEER_STATES) }
      : undefined,
};
