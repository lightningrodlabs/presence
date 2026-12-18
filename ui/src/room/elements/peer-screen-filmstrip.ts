import { LitElement, html, PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import {
  FilmstripPlayback,
  type FilmstripFrame,
  type QueuedFrame,
} from '@lightningrodlabs/signals-media';
import { screenFilmstripController } from '../modules/screen-filmstrip';
import type { NativeScreenSource } from '../../host/native-screen-source';

/**
 * A peer's screen share received over signals, painted on a canvas inside
 * the share frame. `screen-share.ts`'s `renderShare` mounts it whenever the
 * peer's incoming WebRTC screen slot is not connected.
 *
 * Built like `peer-filmstrip.ts`: a `FilmstripPlayback` with `decode`,
 * `paint` and `depth` sinks over `screenFilmstripController.subscribe`, set
 * up on connect and on a key change and torn down on disconnect. No scale
 * slider and no A/V skew report.
 *
 * Light DOM (spec D8): the annotations overlay in the same share frame
 * finds the canvas (`canvas.share-canvas`) by query and listens for the
 * bubbling `frame-size` event, sent when the painted frame's size changes.
 * `painted` and `held` are reflected so room-view's CSS hides the canvas
 * until a frame painted, hides the establishing line after, and dims a
 * held frame. `held` is the module's to compute (`renderShare`).
 *
 * Native own-share mode: with `nativeSource` set, the element is the
 * sharer's own tile for a native share. It paints `latest()` on connect and
 * each later clip from that source (JPEG decoded with `createImageBitmap`)
 * through the same `_applyFrame` paint, `painted` and `frame-size` code, and
 * has no establishing line. A bitmap that resolves after a newer clip, or
 * after teardown, is closed and not painted.
 *
 * Pinned in `peer-screen-filmstrip.test.ts`, `screen-share-render.test.ts`
 * and the `PeerScreenFilmstrip` block of `view-teardown-symmetry.test.ts`.
 */
@customElement('peer-screen-filmstrip')
export class PeerScreenFilmstrip extends LitElement {
  @property({ type: String })
  agentPubKeyB64 = '';

  /** The frame on the canvas is old enough to dim (spec D8). The module computes it. */
  @property({ type: Boolean, reflect: true })
  held = false;

  /** True once a frame painted; reflected, so CSS hides the establishing line. */
  @property({ type: Boolean, reflect: true })
  painted = false;

  /** Set for our own native share: paint this source instead of a peer's carrier frames. */
  @property({ attribute: false })
  nativeSource: NativeScreenSource | null = null;

  private _nativeEpoch = 0;
  private _playback: FilmstripPlayback | null = null;
  private _unsubscribe: (() => void) | null = null;

  createRenderRoot() {
    return this;
  }

  render() {
    return html`<canvas class="share-canvas"></canvas>${this.nativeSource
        ? ''
        : html`<div class="share-establishing">establishing connection...</div>`}`;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._subscribe();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._teardown();
  }

  willUpdate(changed: PropertyValues): void {
    // connectedCallback already subscribed with the initial values.
    if (this.hasUpdated && (changed.has('agentPubKeyB64') || changed.has('nativeSource'))) {
      this._teardown();
      this._subscribe();
    }
  }

  private _subscribeNative(source: NativeScreenSource): void {
    const epoch = ++this._nativeEpoch;
    const show = (clip: { bytes: ArrayBuffer; w: number; h: number; repeat: boolean }) => {
      // A repeat carries the picture already shown.
      if (clip.repeat && this.painted) return;
      const mine = ++this._nativeSeq;
      createImageBitmap(new Blob([clip.bytes], { type: 'image/jpeg' })).then(
        bitmap => {
          if (this._nativeEpoch !== epoch || this._nativeSeq !== mine) {
            bitmap.close();
            return;
          }
          this._applyFrame({
            image: bitmap,
            width: bitmap.width,
            height: bitmap.height,
            index: 0,
            count: 1,
          } as unknown as QueuedFrame);
          bitmap.close();
        },
        () => {
          // A clip that cannot be decoded is skipped.
        },
      );
    };
    this._unsubscribe = source.subscribe(show);
    const latest = source.latest();
    if (latest) show(latest);
  }

  private _nativeSeq = 0;

  private _subscribe(): void {
    if (this.nativeSource) {
      this._subscribeNative(this.nativeSource);
      return;
    }
    if (!this.agentPubKeyB64) return;
    const peer = this.agentPubKeyB64;
    const playback: FilmstripPlayback = new FilmstripPlayback({
      // A frame that cannot be decoded rejects here and is skipped.
      decode: async url => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image;
      },
      paint: frame => this._applyFrame(frame),
      depth: frames => {
        if (this._playback === playback) screenFilmstripController.setBufferDepth(peer, frames);
      },
    });
    this._playback = playback;
    this._unsubscribe = screenFilmstripController.subscribe(peer, frame => this._onFrame(frame));
  }

  private _teardown(): void {
    this._nativeEpoch += 1;
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
    const playback = this._playback;
    this._playback = null;
    playback?.clear();
    this._clearCanvas();
  }

  private _onFrame(frame: FilmstripFrame | null): void {
    // null = the sharer stopped (a stop payload or the inactivity TTL).
    if (frame === null) {
      this._playback?.clear();
      this._clearCanvas();
      return;
    }
    this._playback?.push(frame);
  }

  private _canvas(): HTMLCanvasElement | null {
    return this.querySelector('canvas.share-canvas');
  }

  private _applyFrame(f: QueuedFrame): void {
    const canvas = this._canvas();
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const image = f.image as HTMLImageElement | undefined;
    if (!image) return;
    // Resizing clears the canvas; the draw below follows in the same task.
    const resized = canvas.width !== f.width || canvas.height !== f.height;
    if (resized) {
      canvas.width = f.width;
      canvas.height = f.height;
    }
    const srcW = image.naturalWidth || f.width;
    const srcH = (image.naturalHeight || f.height * f.count) / f.count;
    ctx.drawImage(image, 0, f.index * srcH, srcW, srcH, 0, 0, canvas.width, canvas.height);
    const firstPaint = !this.painted;
    this.painted = true;
    // Lit reflects `painted` in its async update; set the attribute now so
    // a `frame-size` listener that measures in its handler already sees
    // the canvas shown.
    this.toggleAttribute('painted', true);
    // The annotations overlay re-maps its strokes to the shown surface: on
    // a size change, and when the canvas goes from hidden to shown (first
    // paint, or a restart after a stop at the same size).
    if (resized || firstPaint) {
      this.dispatchEvent(new CustomEvent('frame-size', { bubbles: true }));
    }
  }

  private _clearCanvas(): void {
    this.painted = false;
    this.toggleAttribute('painted', false);
    const canvas = this._canvas();
    if (!canvas) return;
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'peer-screen-filmstrip': PeerScreenFilmstrip;
  }
}
