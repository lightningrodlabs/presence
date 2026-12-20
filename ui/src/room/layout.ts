import type { AgentPubKeyB64 } from '@holochain/client';

/**
 * Pure tile-grid layout math, shared by the live room view and the standalone
 * layout harness so the harness can never drift from production behavior.
 *
 * The grid only commits to a column/row *count*. Actual pixel sizing is done in
 * CSS with container-query units (cqw/cqh) against the real pane, so absolute
 * measurement error (e.g. inside the nested Holochain iframe) cannot make a
 * tile overflow its box. Therefore every function here depends only on the
 * W:H *ratio* of the container, never on absolute pixels.
 */

// Smallest tile width the area-maximizing grid produces before it lets the
// pane scroll (matches the CSS `--tile-min` floor).
export const GRID_MIN_TILE_WIDTH = 60;

// Vertical space reserved at the bottom of the viewport for the fixed toolbar,
// subtracted from the measured height when choosing the grid shape.
export const GRID_TOOLBAR_RESERVE = 84;

// Per-tile margin+border subtracted by the CSS sizing rule (keep in sync with
// the `- 14px` terms in the .auto-grid tile width calc).
export const TILE_GAP_PX = 14;

/**
 * Pick the column count that maximizes tile area for the container's aspect
 * ratio. For each candidate count, lay out ceil(n/cols) rows and find the
 * largest tile of the given aspect ratio that fits a cell; keep the count that
 * yields the biggest tile. Only the ratio of W:H matters here.
 */
export function bestColumns(
  W: number,
  H: number,
  n: number,
  aspect: number
): number {
  if (n <= 1 || W <= 0 || H <= 0) return 1;
  let bestCols = 1;
  let best = 0;
  for (let cols = 1; cols <= n; cols += 1) {
    const rows = Math.ceil(n / cols);
    // Largest tile of the given aspect that fits a cell (gaps are a small
    // constant fraction, irrelevant to the comparison, so ignored here).
    const tileW = Math.min(W / cols, (H / rows) * aspect);
    if (tileW > best) {
      best = tileW;
      bestCols = cols;
    }
  }
  return bestCols;
}

/**
 * The one tile-count rule for the people grid: present peers + phantom
 * placeholders + the own tile, own only when it occupies a grid slot
 * (`selfTilePlacement` says `grid`; hidden self-view is display:none and
 * the phone thumbnail floats over the grid). Before this function, three
 * room-view sites hand-copied the sum with keep-in-sync comments
 * (_updateGrid, idToLayout, the CSS-var `n`) — PR #4 F7 was exactly one
 * of them drifting on `_selfViewHidden`.
 */
export function gridTileCount(input: {
  visiblePeerCount: number;
  phantomCount: number;
  selfInGrid: boolean;
}): number {
  return (
    input.visiblePeerCount +
    input.phantomCount +
    (input.selfInGrid ? 1 : 0)
  );
}

/** Height of the video-off strip (room-view.ts), which the room keeps
 *  free above the toolbar so no tile runs under it. A layout size, NOT
 *  liveness. */
export const VIDEO_OFF_STRIP_HEIGHT = 72;

/**
 * The video-off strip (spec 2026-12-19, section 4): the ONE decision of
 * which peers leave the grid for the strip under it. With the strip on,
 * a peer whose camera is off (`cameraMayBeOn` false, from
 * `peerCameraMayBeOn` over `expectedPeerCamera`) goes to the strip; an
 * unknown camera counts as may-be-on and stays. `keepInGrid` (the
 * layout-maximized peer, whatever the source: the speaker, a hand
 * maximize or the compact frame's fallback) stays in the grid even with
 * the camera off, so a maximized tile never vanishes into the strip. If no
 * video would be left on screen (no grid peer with video, nobody kept, and
 * `selfHasVideo` false), nobody moves: the room is the normal avatar grid.
 * `selfHasVideo` is our own camera on and our own tile on screen; with it,
 * a call with one camera-off peer moves that peer to the strip. Order
 * inside each list follows `tiles`. The own tile is not an input here:
 * `ownTileInStrip` decides it.
 */
export function partitionVideoOff(input: {
  tiles: AgentPubKeyB64[];
  cameraMayBeOn: Record<AgentPubKeyB64, boolean>;
  stripOn: boolean;
  keepInGrid: AgentPubKeyB64 | undefined;
  selfHasVideo?: boolean;
}): { grid: AgentPubKeyB64[]; strip: AgentPubKeyB64[] } {
  if (!input.stripOn) return { grid: [...input.tiles], strip: [] };
  const kept = input.keepInGrid !== undefined && input.tiles.includes(input.keepInGrid)
    ? input.keepInGrid
    : undefined;
  const hasVideo = (k: AgentPubKeyB64) => input.cameraMayBeOn[k] !== false;
  const grid = input.tiles.filter(k => k === kept || hasVideo(k));
  if (kept === undefined && grid.length === 0 && !input.selfHasVideo) {
    return { grid: [...input.tiles], strip: [] };
  }
  return { grid, strip: input.tiles.filter(k => !grid.includes(k)) };
}

/**
 * Whether our own tile leaves the grid for the video-off strip: the strip
 * is on, our camera is off (`ownCameraOn`, the fact we broadcast as
 * cameraOn), the self view is not hidden, and a grid peer still has
 * video. With no video left on screen nobody moves, our tile included.
 */
export function ownTileInStrip(input: {
  stripOn: boolean;
  ownCameraOn: boolean;
  selfView: 'grid' | 'thumbnail' | 'hidden';
  grid: AgentPubKeyB64[];
  cameraMayBeOn: Record<AgentPubKeyB64, boolean>;
}): boolean {
  if (!input.stripOn || input.ownCameraOn || input.selfView === 'hidden') return false;
  return input.grid.some(k => input.cameraMayBeOn[k] !== false);
}

/** The user's "Self view" choice: a grid tile, a small overlay, or none. */
export type SelfViewMode = 'grid' | 'thumbnail' | 'hidden';

/** Where the own tile goes. */
export type SelfTilePlacement = 'hidden' | 'grid' | 'thumbnail';

/**
 * The "Self view" choice in effect: the ONE read of it. A stored choice
 * wins. Without one, the released "Show self" switch
 * (`presence:selfViewHidden`) set to hidden still hides; otherwise a phone
 * gets the thumbnail and a wider window the grid tile.
 */
export function decideSelfViewMode(input: {
  stored: unknown;
  legacyHidden: boolean;
  phone: boolean;
}): SelfViewMode {
  if (input.stored === 'grid' || input.stored === 'thumbnail' || input.stored === 'hidden') {
    return input.stored;
  }
  if (input.legacyHidden) return 'hidden';
  return input.phone ? 'thumbnail' : 'grid';
}

/**
 * Where the own tile goes: the ONE authority. `hidden` when the choice is
 * hidden. A thumbnail only while something else is on screen (a peer, a
 * phantom or a share): alone in the room the own tile fills it as before.
 * Otherwise a tile in the grid.
 */
export function selfTilePlacement(input: {
  selfView: SelfViewMode;
  otherTileCount: number;
  /** The speaker view (or the compact frame) maximizes a tile that is not
   *  the own one: a full-size own tile shows as a thumbnail meanwhile
   *  (spec 2026-12-19, section 3, the builder's choice). */
  speakerViewActive: boolean;
  /** The compact frame (minimized call) shows the own tile, because the
   *  user is alone: it is the frame's one tile whatever the self view. */
  ownIsFrameTile?: boolean;
}): SelfTilePlacement {
  if (input.ownIsFrameTile) return 'grid';
  if (input.selfView === 'hidden') return 'hidden';
  if (input.speakerViewActive) return 'thumbnail';
  if (input.selfView === 'thumbnail' && input.otherTileCount > 0) return 'thumbnail';
  return 'grid';
}

/** The own tile's layout id (room-view.ts). */
export const OWN_TILE_ID = 'my-own-stream';

/**
 * The tile the room lays out maximized, and why. `hand`: the user
 * maximized it. `speaker`: the speaker view (or the compact frame) shows
 * the floor holder. `compact-fallback`: the compact frame before anyone
 * spoke shows the first tile in tile order, or the own tile when alone.
 * `none`: the normal layout.
 */
export type LayoutMaximized = {
  id: string | undefined;
  source: 'hand' | 'speaker' | 'compact-fallback' | 'none';
};

/**
 * The ONE decision of the maximized tile in effect (spec 2026-12-19,
 * section 3). A hand-maximized tile wins until the user un-maximizes it,
 * and the hand state stays apart from the speaker so the speaker view
 * resumes after. The compact frame (a minimized call) always shows a
 * people tile and ignores shares, a hand-maximized share included. The full speaker view stands down while any
 * share is on screen, and shows the normal grid before anyone spoke.
 */
export function decideLayoutMaximized(input: {
  hand: string | undefined;
  /** The hand value is a share key (isShareMaximizeKey). The compact frame
   *  shows no shares, so it ignores such a hand: else the frame is empty. */
  handIsShare: boolean;
  speakerViewOn: boolean;
  compact: boolean;
  speaker: AgentPubKeyB64 | undefined;
  visibleShareCount: number;
  firstTile: AgentPubKeyB64 | undefined;
}): LayoutMaximized {
  if (input.hand !== undefined && !(input.compact && input.handIsShare)) {
    return { id: input.hand, source: 'hand' };
  }
  if (input.compact) {
    if (input.speaker !== undefined) return { id: input.speaker, source: 'speaker' };
    return { id: input.firstTile ?? OWN_TILE_ID, source: 'compact-fallback' };
  }
  if (input.speakerViewOn && input.visibleShareCount === 0 && input.speaker !== undefined) {
    return { id: input.speaker, source: 'speaker' };
  }
  return { id: undefined, source: 'none' };
}

/** Column/row shape for n tiles in a W:H box of the given tile aspect. */
export function gridShape(
  W: number,
  H: number,
  n: number,
  aspect: number
): { cols: number; rows: number } {
  const cols = bestColumns(W, H, n, aspect);
  return { cols, rows: Math.ceil(n / cols) };
}

/**
 * The people grid on a phone: one column, each tile sized as if at most
 * two shared the screen. More tiles keep that size and the grid scrolls
 * (the auto grid's rows hug their tiles and its container scrolls).
 * `rows` is the CSS sizing input (`--rows`), not the number of rows laid out.
 */
export function phoneGridShape(n: number): { cols: number; rows: number } {
  return { cols: 1, rows: Math.min(Math.max(n, 1), 2) };
}

/** Space between the room's content and the top of the fixed toolbar. */
export const TOOLBAR_GUTTER = 8;

/**
 * Height the room keeps free at its bottom for the fixed toolbar: from the
 * toolbar's top edge to the bottom of the viewport, plus TOOLBAR_GUTTER. The
 * ONE source of `--toolbar-reserve` (room-view.ts). The toolbar's height
 * changes with the window's width (its buttons shrink), so a fixed 90px left
 * a gap that grew as the buttons shrank (field report 2026-12-17).
 * Undefined when there is nothing to measure: CSS then keeps its 90px.
 */
export function toolbarReserve(viewportHeight: number, toolbarTop: number | undefined): number | undefined {
  if (toolbarTop === undefined || !Number.isFinite(toolbarTop) || !Number.isFinite(viewportHeight)) {
    return undefined;
  }
  const below = viewportHeight - toolbarTop;
  if (below <= 0 || below > viewportHeight) return undefined;
  return Math.ceil(below) + TOOLBAR_GUTTER;
}

export type TileFill =
  | { fill: true; cols: number; rows: number; reason: 'one-tile' | 'two-rectangles' }
  | { fill: false; reason: 'count' | 'circle-pair' | 'circle-self-alone' };

/**
 * Whether the room's tiles fill it instead of keeping their shape: the ONE
 * authority (field reports 2026-12-17). One or two 16:9 tiles, or one
 * circle, leave most of the room empty, so:
 * - One tile fills the whole room as a rectangle, in either view, except
 *   our own circle when we are alone in the room.
 * - Two rectangle tiles each take an equal share: stacked in a portrait
 *   room, side by side in a landscape one.
 * The video is cropped to the tile (object-fit: cover). Two circles keep
 * their shape. `tileCount` is the grid's count (gridTileCount), so the own
 * thumbnail does not count. `cols`/`rows` are the grid's shape.
 */
export function decideTileFill(input: {
  circle: boolean;
  tileCount: number;
  selfInGrid: boolean;
  roomWidth: number;
  roomHeight: number;
}): TileFill {
  if (input.tileCount === 1) {
    if (input.circle && input.selfInGrid) return { fill: false, reason: 'circle-self-alone' };
    return { fill: true, cols: 1, rows: 1, reason: 'one-tile' };
  }
  if (input.tileCount === 2) {
    if (input.circle) return { fill: false, reason: 'circle-pair' };
    const portrait = input.roomHeight > input.roomWidth;
    return portrait
      ? { fill: true, cols: 1, rows: 2, reason: 'two-rectangles' }
      : { fill: true, cols: 2, rows: 1, reason: 'two-rectangles' };
  }
  return { fill: false, reason: 'count' };
}

/** The side panel (people, attachments, Hearth): its width in px. */
export const SIDE_PANEL_DEFAULT_WIDTH = 400;
export const SIDE_PANEL_MIN_WIDTH = 280;
/** The least width a docked panel leaves the room. The bottom toolbar needs
 *  it: 14 buttons at their 24px floor plus the row's 20px of margin is 356px
 *  (`.toggles-panel` in room-view.ts). Layout sizes, not liveness. */
export const SIDE_PANEL_ROOM_MIN_WIDTH = 400;

/** Where the side panel goes and how wide it is. `docked`: beside the room,
 *  which gives up `width`. `overlay`: over the room, which keeps its width. */
export type SidePanelPlacement = {
  mode: 'docked' | 'overlay';
  width: number;
  reason: 'fits-beside-room' | 'window-too-narrow';
};

/**
 * The side panel's placement for a wanted width (the stored one, or a drag)
 * in a window `windowWidth` wide. The ONE authority for it.
 *
 * Docked while the window holds the panel's minimum and the room's minimum
 * side by side: at least `SIDE_PANEL_MIN_WIDTH`, at most what leaves the room
 * `SIDE_PANEL_ROOM_MIN_WIDTH`. In a narrower window the panel lies over the
 * room, no wider than the window, and the room keeps all of its width.
 */
export function placeSidePanel(wanted: number, windowWidth: number): SidePanelPlacement {
  const w = Math.max(SIDE_PANEL_MIN_WIDTH, Number.isFinite(wanted) ? wanted : SIDE_PANEL_DEFAULT_WIDTH);
  const win = Number.isFinite(windowWidth) ? Math.max(0, windowWidth) : 0;
  if (win >= SIDE_PANEL_MIN_WIDTH + SIDE_PANEL_ROOM_MIN_WIDTH) {
    return {
      mode: 'docked',
      width: Math.round(Math.min(w, win - SIDE_PANEL_ROOM_MIN_WIDTH)),
      reason: 'fits-beside-room',
    };
  }
  return { mode: 'overlay', width: Math.round(Math.min(w, win)), reason: 'window-too-narrow' };
}

/** The minimized call frame's shape: the tile's shape, which is the
 *  view-shape choice (room-view's `_circleView`). room-view sends it with
 *  `minimize-call`, and presence-app draws the frame from it (review M4). */
export type MinimizedFrameShape = 'circle' | 'rectangle';

/** The minimized frame's size per shape, in px: presence-app's CSS and its
 *  on-screen clamp both read it (review M5). A layout size, NOT liveness. */
export const MINIMIZED_FRAME_SIZE: Record<MinimizedFrameShape, { w: number; h: number }> = {
  circle: { w: 180, h: 180 },
  rectangle: { w: 320, h: 180 },
};
