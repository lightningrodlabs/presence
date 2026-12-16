/**
 * Position math for the room's draggable panels (the connection panel and
 * the live transcript pane, 2026-11-20; the self-view thumbnail,
 * 2026-12-16). Pure: viewport coordinates in,
 * viewport coordinates out. Layout only, no time.
 */

export type PanelPos = { x: number; y: number };

/** A dragged panel stays this far inside the viewport's edges. */
export const PANEL_EDGE_MARGIN = 8;

/** Where the panel goes when the pointer moved from `pointerStart` to
 *  `pointerNow`, having started at `start`. */
export function dragPosition(start: PanelPos, pointerStart: PanelPos, pointerNow: PanelPos): PanelPos {
  return { x: start.x + pointerNow.x - pointerStart.x, y: start.y + pointerNow.y - pointerStart.y };
}

/** Keeps a panel of `size` inside `viewport`. A panel larger than the
 *  viewport keeps its top-left corner (its title bar) on screen. */
export function clampPanelPosition(
  pos: PanelPos,
  size: { w: number; h: number },
  viewport: { w: number; h: number },
): PanelPos {
  const clamp = (v: number, span: number, room: number) =>
    Math.max(PANEL_EDGE_MARGIN, Math.min(v, room - span - PANEL_EDGE_MARGIN));
  return { x: clamp(pos.x, size.w, viewport.w), y: clamp(pos.y, size.h, viewport.h) };
}

/** A press on a draggable tile that moves less than this (in px) is a click,
 *  not a drag. A layout bound, not time. */
export const DRAG_START_DISTANCE = 4;

/** Whether a press that moved from `from` to `to` has become a drag. */
export function isDragStarted(from: PanelPos, to: PanelPos): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) >= DRAG_START_DISTANCE;
}
