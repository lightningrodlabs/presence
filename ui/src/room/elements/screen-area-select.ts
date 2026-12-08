import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import { selectionToArea } from '../../screen-share-crop';
import { containedVideoBox } from '../annotation-geometry';
import { bindVideoStream } from '../video-bind';

/**
 * The own share tile's "Select area" control. Closed: a button at the
 * tile's top right. Open: an overlay over the tile showing the full
 * capture (`screenShareRawStream`) to drag a rectangle on. It takes no
 * store subscription; it reads the store's getters at render, and
 * room-view re-renders on `my-screen-share-off`. Fires `close` when done
 * and when the share stops under it (the latter never writes the area).
 */
@customElement('screen-area-select')
export class ScreenAreaSelect extends LitElement {
  @property({ attribute: false })
  store!: StreamsStore;

  @state() private _open = false;
  @state() private _drag: { x0: number; y0: number; x1: number; y1: number } | null = null;

  private _surface(): HTMLElement | null {
    return this.renderRoot.querySelector('.surface');
  }

  private _video(): HTMLVideoElement | null {
    return this.renderRoot.querySelector('video');
  }

  private _point(e: MouseEvent): { x: number; y: number } {
    const r = this._surface()!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private _area() {
    const surface = this._surface();
    const video = this._video();
    if (!surface || !video || !this._drag) return null;
    const r = surface.getBoundingClientRect();
    const box = containedVideoBox(r.width, r.height, video.videoWidth, video.videoHeight);
    if (!box) return null;
    const { x0, y0, x1, y1 } = this._drag;
    return selectionToArea(box, x0, y0, x1, y1);
  }

  private _done() {
    this._open = false;
    this._drag = null;
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  willUpdate() {
    if (this._open && (!this.store.canSelectScreenShareArea || !this.store.screenShareRawStream)) {
      this._done();
    }
  }

  updated() {
    if (this._open) bindVideoStream(this._video(), this.store.screenShareRawStream, 'ensure');
  }

  private _down = (e: PointerEvent) => {
    const { x, y } = this._point(e);
    this._drag = { x0: x, y0: y, x1: x, y1: y };
    try {
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    } catch {
      /* no capture available */
    }
  };

  private _move = (e: PointerEvent) => {
    if (!this._drag) return;
    const { x, y } = this._point(e);
    this._drag = { ...this._drag, x1: x, y1: y };
  };

  private _up = (e: PointerEvent) => {
    this._move(e);
  };

  private async _apply(area: ReturnType<ScreenAreaSelect['_area']>) {
    await this.store.setScreenShareArea(area);
    this._done();
  }

  render() {
    if (!this._open) {
      return html`<button class="open" @click=${() => (this._open = true)}>Select area</button>`;
    }
    const d = this._drag;
    const area = this._area();
    return html`
      <div
        class="surface"
        @pointerdown=${this._down}
        @pointermove=${this._move}
        @pointerup=${this._up}
        @dblclick=${(e: Event) => e.stopPropagation()}
      >
        <video muted class="raw"></video>
        ${d
          ? html`<div
              class="rect"
              style="left:${Math.min(d.x0, d.x1)}px;top:${Math.min(d.y0, d.y1)}px;width:${Math.abs(
                d.x1 - d.x0,
              )}px;height:${Math.abs(d.y1 - d.y0)}px"
            ></div>`
          : nothing}
        <div class="actions" @pointerdown=${(e: Event) => e.stopPropagation()}>
          <button class="share" ?disabled=${!area} @click=${() => this._apply(area)}>Share area</button>
          <button class="whole" @click=${() => this._apply(null)}>Whole screen</button>
          <button class="cancel" @click=${() => this._done()}>Cancel</button>
        </div>
      </div>
    `;
  }

  static styles = css`
    :host {
      display: contents;
    }
    .open {
      position: absolute;
      top: 10px;
      right: 10px;
      z-index: 5;
    }
    .surface {
      position: absolute;
      inset: 0;
      z-index: 10;
      background: rgba(0, 0, 0, 0.85);
      touch-action: none;
      cursor: crosshair;
    }
    .raw {
      width: 100%;
      height: 100%;
      object-fit: contain;
      pointer-events: none;
    }
    .rect {
      position: absolute;
      border: 2px solid #4af;
      background: rgba(68, 170, 255, 0.2);
      pointer-events: none;
    }
    .actions {
      position: absolute;
      bottom: 10px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      gap: 8px;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'screen-area-select': ScreenAreaSelect;
  }
}
