// Mounts one fixed tile and drags it with the production startTileDrag
// (src/room/tile-drag.ts). The spec reads window.__tileDrag.
import { startTileDrag } from '../src/room/tile-drag';

const params = new URLSearchParams(location.search);
const tile = document.getElementById('tile') as HTMLElement;
if (params.get('touchAction') !== 'auto') tile.classList.add('drag');

const state = { moves: 0, drops: 0, clicks: 0, controlClicks: 0, cancels: 0 };
(window as any).__tileDrag = state;

tile.addEventListener('pointerdown', (e) => {
  startTileDrag(e, {
    onMove: (pos) => {
      state.moves++;
      tile.style.left = `${pos.x}px`;
      tile.style.top = `${pos.y}px`;
    },
    onDrop: () => {
      state.drops++;
    },
  });
});
tile.addEventListener('pointercancel', () => state.cancels++);
tile.addEventListener('click', () => state.clicks++);
document.getElementById('ctl')!.addEventListener('click', () => state.controlClicks++);
