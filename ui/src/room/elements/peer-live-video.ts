import { LitElement, html, css, PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { StreamsStore } from '../../streams-store';
import type { RawVideoFrame } from '../../host/live-media';
import { i420Bytes, i420ToRgba } from '../../live-frames';

/**
 * Paints the live carrier's received video for one peer onto a canvas.
 *
 * Each frame is I420, valid only during the host's callback, so it is
 * converted to RGBA at once into an `ImageData` that is reused until the
 * frame size changes. The canvas is sized to the frame and painted with
 * `putImageData`.
 *
 * It does not use `StoreSubscriber`: the library never resubscribes after
 * a `repeat()` DOM move. The element subscribes in `connectedCallback`,
 * releases in `disconnectedCallback` and resubscribes when the peer or the
 * store changes (pinned in `__tests__/peer-live-video.test.ts` and
 * `__tests__/view-teardown-symmetry.test.ts`).
 *
 * Host style as `peer-filmstrip`: an overlay over the tile.
 */
@customElement('peer-live-video')
export class PeerLiveVideo extends LitElement {
  @property({ type: String })
  agentPubKeyB64 = '';

  @property({ attribute: false })
  streamsStore?: StreamsStore;

  private _unsubscribe: (() => void) | null = null;
  private _image: ImageData | null = null;
  /** What the current subscription was made for. */
  private _subscribedTo: { peer: string; store: StreamsStore } | null = null;

  static styles = css`
    :host {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: inherit;
      overflow: hidden;
    }
    canvas {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this._subscribe();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._teardown();
  }

  willUpdate(changed: PropertyValues): void {
    if (!changed.has('agentPubKeyB64') && !changed.has('streamsStore')) return;
    const held = this._subscribedTo;
    if (held && held.peer === this.agentPubKeyB64 && held.store === this.streamsStore) return;
    this._teardown();
    if (this.isConnected) this._subscribe();
  }

  private _subscribe(): void {
    if (this._unsubscribe || !this.agentPubKeyB64 || !this.streamsStore) return;
    this._subscribedTo = { peer: this.agentPubKeyB64, store: this.streamsStore };
    const held = this._subscribedTo;
    // A frame delivered after the release paints nothing.
    this._unsubscribe = this.streamsStore.liveLinks.onVideo(this.agentPubKeyB64, frame => {
      if (this._subscribedTo === held) this._paint(frame);
    });
  }

  private _teardown(): void {
    this._unsubscribe?.();
    this._unsubscribe = null;
    this._subscribedTo = null;
    this._image = null;
    // The next picture may be another peer's.
    const canvas = this.renderRoot?.querySelector?.('canvas') as HTMLCanvasElement | null;
    canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  }

  private _paint(frame: RawVideoFrame): void {
    const canvas = this.renderRoot?.querySelector?.('canvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const { width, height } = frame;
    const even = (n: number) => Number.isInteger(n) && n > 0 && n % 2 === 0;
    if (!even(width) || !even(height)) return;
    if (frame.data.length !== i420Bytes(width, height)) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (!this._image || this._image.width !== width || this._image.height !== height) {
      this._image = ctx.createImageData(width, height);
    }
    i420ToRgba(frame.data, width, height, this._image.data);
    ctx.putImageData(this._image, 0, 0);
  }

  render() {
    return html`<canvas></canvas>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'peer-live-video': PeerLiveVideo;
  }
}
