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

/** Where the own tile goes. */
export type SelfTilePlacement = 'hidden' | 'grid' | 'thumbnail';

/**
 * Where the own tile goes: the ONE authority. `hidden` when "Show self" is
 * off. On a phone with "Self as thumbnail" on, a small overlay in the
 * corner, but only while something else is on screen (a peer, a phantom
 * or a share): alone in the room the own tile fills it as before.
 * Everywhere else, a tile in the grid.
 */
export function selfTilePlacement(input: {
  selfViewHidden: boolean;
  phone: boolean;
  selfThumbnail: boolean;
  otherTileCount: number;
}): SelfTilePlacement {
  if (input.selfViewHidden) return 'hidden';
  if (input.phone && input.selfThumbnail && input.otherTileCount > 0) return 'thumbnail';
  return 'grid';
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
