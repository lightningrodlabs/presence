/**
 * Drags a floating tile by any point of it, by mouse or touch (the self-view
 * thumbnail, 2026-12-16). A press that moves less than DRAG_START_DISTANCE
 * stays a click, so the tile's own controls work; the click that ends a drag
 * is swallowed. The tile must carry `touch-action: none`, or a touch drag
 * scrolls the page and the browser cancels the pointer
 * (`ui/harness/tile-drag.spec.ts` shows both).
 *
 * Returns a release function that removes the document listeners; call it
 * on teardown mid-drag.
 */
import { clampPanelPosition, dragPosition, isDragStarted, type PanelPos } from './floating-panel';

/** Presses on these start no drag: they are the tile's own controls. */
const TILE_CONTROLS = 'button, sl-dropdown, sl-icon-button, a, input';

export function startTileDrag(
  e: PointerEvent,
  opts: {
    /** The tile moved to this viewport position (already clamped). */
    onMove: (pos: PanelPos) => void;
    /** A drag ended at the last position `onMove` gave. */
    onDrop: () => void;
  },
): () => void {
  if (e.button !== 0) return () => {};
  if ((e.target as Element).closest?.(TILE_CONTROLS)) return () => {};
  const tile = e.currentTarget as HTMLElement;
  const rect = tile.getBoundingClientRect();
  const size = { w: rect.width, h: rect.height };
  const start = { x: rect.left, y: rect.top };
  const pointerStart = { x: e.clientX, y: e.clientY };
  const pointerId = e.pointerId;
  let dragging = false;

  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    const now = { x: ev.clientX, y: ev.clientY };
    if (!dragging) {
      if (!isDragStarted(pointerStart, now)) return;
      dragging = true;
    }
    ev.preventDefault();
    opts.onMove(
      clampPanelPosition(dragPosition(start, pointerStart, now), size, {
        w: window.innerWidth,
        h: window.innerHeight,
      }),
    );
  };
  const swallowClick = (ev: Event) => {
    ev.stopPropagation();
    ev.preventDefault();
  };
  const end = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    if (dragging) {
      opts.onDrop();
      // The click that ends a drag is not a click on the tile. A touch drag
      // fires none, so the listener goes again after this task.
      tile.addEventListener('click', swallowClick, { capture: true, once: true });
      setTimeout(() => tile.removeEventListener('click', swallowClick, { capture: true }), 0);
    }
    release();
  };
  const release = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
  };
  document.addEventListener('pointermove', move, { passive: false });
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
  return release;
}
