import { LitElement, html, css, PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import {
  filmstripController,
  FilmstripFrame,
} from '../modules/video-filmstrip';
import { voiceController } from '../modules/voice';
import { framePaceMs } from '../modules/av-sync';

/**
 * Self-updating filmstrip overlay for one peer with a playback jitter
 * buffer.
 *
 * On clip arrival, push that clip's N frames onto a queue. A single
 * setTimeout chain pops one frame every period and displays it,
 * regardless of when clips arrive. This decouples display timing from
 * receive timing — the visible playback is at constant cadence even
 * when clip arrivals jitter.
 *
 * Trade-off: latency. Initial playback waits for `BUFFER_CLIPS` clips
 * to accumulate so a slow clip arrival doesn't underrun immediately.
 * After playback has started, underrun (queue drains before the next
 * clip arrives) freezes on the last frame; the next clip arrival
 * resumes playback immediately (no re-buffering).
 *
 * Buffer cap: if clips arrive faster than they're consumed (e.g. signal
 * burst after a network gap), drop OLDEST frames first so the latency
 * doesn't grow unbounded.
 *
 * Positioned `position: absolute; inset: 0` so the parent video-container
 * mounts it as an overlay; the .strip is transparent until the first
 * frame is displayed, so the avatar shows through until then.
 *
 * Display is a `<canvas>` drawn from the image decoded when the frame
 * arrived (2026-11-19). It replaces a CSS `background-image` swap per
 * frame: a frame that waited in the queue was shown after its decoded
 * image had lost its last reference, the browser could drop the pixels,
 * and the swap painted nothing for a frame (black, with the avatar
 * hidden). The canvas keeps the previous picture until the next draw,
 * and the queue entry holds its decoded image until it is drawn. Pinned
 * in `peer-filmstrip-canvas.test.ts`.
 */

/**
 * Initial buffer depth, in clips. Playback starts once BUFFER_CLIPS
 * clips' worth of frames have arrived; every buffered clip is added
 * latency for the whole session, which directly widens audio/video
 * skew (audio runs at ~80ms of jitter buffer). BUFFER_CLIPS = 1 starts
 * on the first clip — a late next clip freezes on the last frame and
 * resumes on arrival (no re-buffering), which costs less than carrying
 * a permanent extra clip of latency. With per-frame clips (n=1) this
 * means display starts on the first received frame.
 */
const BUFFER_CLIPS = 1;

/**
 * Hard cap on queue depth, in clips. Drops oldest frames if exceeded.
 * Prevents unbounded growth from sender bursts (e.g. clips queued by a
 * network gap arrive together).
 */
const MAX_BUFFER_CLIPS = 4;

interface QueuedFrame {
  url: string;
  /** The image decoded on arrival; held until the frame is drawn. */
  image: HTMLImageElement;
  /** Per-frame edge height (px) in the source strip. */
  height: number;
  index: number;
  count: number;
  periodMs: number;
  /** Per-frame edge length (px), used to scale the display max-size. */
  width: number;
  /**
   * Sender wall-clock ms when this frame was captured (clip t0 +
   * index × period). Same sender clock as voice `wts`, so comparing it
   * against the voice playout sender-time yields A/V skew with no
   * cross-machine clock sync.
   */
  captureTimeMs: number;
}

@customElement('peer-filmstrip')
export class PeerFilmstrip extends LitElement {
  @property({ type: String })
  agentPubKeyB64 = '';

  /**
   * Callback invoked when filmstrip activity transitions. Parent uses
   * this to hide the avatar (which sits behind the filmstrip) while a
   * clip is being displayed — keeps the avatar from flashing through
   * any transparent moment in the display.
   */
  @property({ attribute: false })
  onActiveChange?: (active: boolean) => void;

  private _queue: QueuedFrame[] = [];
  private _started = false;
  private _animTimer: number | null = null;
  private _unsubscribe: (() => void) | null = null;
  /**
   * Receiver-side display scale, 0–100.
   *   - 0 = strip displayed at exactly the capture size (e.g. 96 px).
   *   - 100 = strip fills the pane (frame size).
   *   - linear interpolation between in pixels.
   * Per-element local state — adjusted by the slider in the host.
   * Defaults to 100 (fill the pane).
   */
  private _scalePercent = 100;
  /** Width (px) of the latest received frame; used by _applyScale. */
  private _lastFrameWidth = 0;
  /** Track active state to fire onActiveChange only on transitions. */
  private _active = false;
  /**
   * Display epoch, bumped by every clear (null frame or teardown). A
   * clip whose pre-decode await was in flight when a clear ran belongs
   * to the previous epoch and must be dropped, not queued: the sender's
   * courtesy stop arrives right behind the final clip of a
   * signals->webrtc handover (stopCapture in video-filmstrip.ts), and
   * without this guard the resolved decode re-queues the stale clip and
   * repaints a frame no future signal will ever clear — the
   * controller's inactivity TTL is armed only on clip arrival.
   */
  private _clearEpoch = 0;
  /** URL of the clip last drawn; null while nothing is painted. */
  private _paintedUrl: string | null = null;

  private _setActive(active: boolean): void {
    if (active === this._active) return;
    this._active = active;
    try { this.onActiveChange?.(active); } catch (e) {
      console.error('peer-filmstrip: onActiveChange threw', e);
    }
  }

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
      /* Center the .strip box inside the host so the filmstrip sits in
         the middle of the pane regardless of container size. */
      display: flex;
      align-items: center;
      justify-content: center;
      /* Match the parent video-container's frame so the filmstrip is
         clipped to the same shape as the WebRTC <video> would be (circle
         in circle view, rounded square in square view). The base
         .video-container class is overflow: visible in circle view and
         applies border-radius: 50% to the <video> directly, so we have
         to do equivalent clipping on the host ourselves. */
      border-radius: inherit;
      overflow: hidden;
      /* No explicit z-index — document order already puts us above the
         avatar (rendered before us) and below the connection-detail
         overlay, maximize icon, and tile-meta (rendered after us). An
         explicit z-index would lift us over those un-z-indexed siblings. */
    }
    .strip {
      /* Height is set imperatively by _applyScale via a calc() that
         linearly interpolates between capture size (slider=0) and pane
         size (slider=100). Width is derived from aspect-ratio so the
         strip stays square in any pane shape — in 16:9 panes a
         width-based calc would make the strip a rectangle (asymmetric
         "100%" in width vs height) and distort the picture. */
      height: 100%;
      aspect-ratio: 1 / 1;
      max-width: 100%;
      display: block;
      /* The canvas's own pixel size is the frame size (set in
         _applyFrame); CSS scales it to the box. Source frames are
         square, so this matches the box without distortion. */
    }
    /* Match the pane shape — circle in circle view, slightly rounded
       in square view. :host-context lets us peek at the .video-container
       parent's classes from inside the shadow DOM. */
    :host-context(.video-container:not(.square-view):not(.screen-share)) .strip {
      border-radius: 50%;
      overflow: hidden;
    }
    :host-context(.video-container.square-view) .strip {
      border-radius: 8px;
      overflow: hidden;
    }
    .size-slider {
      position: absolute;
      /* Sit just above the pane's bottom icon chrome (tile-meta).
         Square view: tile-meta is a single 36px row at bottom: 10px,
         so its top edge is ~46px from the bottom. Overridden for
         circle view via :host-context() below. */
      bottom: 50px;
      left: 50%;
      transform: translateX(-50%);
      width: 60%;
      max-width: 200px;
      height: 14px;
      pointer-events: auto;
      opacity: 0.4;
      transition: opacity 0.15s;
      cursor: pointer;
      /* Sit above the .strip — both are siblings inside the host;
         document order alone (slider first) puts the strip on top
         when it has a picture, hiding the slider. */
      z-index: 1;
      /* Hidden by default — shown only when a clip is being displayed.
         Visibility toggled imperatively in _applyFrame / null callback. */
      display: none;
    }
    /* Circle view: tile-meta is a stacked column at bottom: 10px —
       icons row (30px) + 4px margin + avatar row (36px) puts its top
       edge ~80px from the bottom; a little extra clearance keeps the
       slider from overlapping the icons. */
    :host-context(.video-container:not(.square-view):not(.screen-share)) .size-slider {
      bottom: 92px;
    }
    :host(:hover) .size-slider {
      opacity: 0.85;
    }
    .size-slider:focus-visible {
      opacity: 1;
      outline: 1px solid #9cf;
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
    if (changed.has('agentPubKeyB64')) {
      this._teardown();
      this._subscribe();
    }
  }

  private _subscribe(): void {
    if (!this.agentPubKeyB64) return;
    this._unsubscribe = filmstripController.subscribe(
      this.agentPubKeyB64,
      (frame) => this._onFrame(frame),
    );
  }

  private _teardown(): void {
    this._clearEpoch++;
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
    if (this._animTimer !== null) {
      window.clearTimeout(this._animTimer);
      this._animTimer = null;
    }
    this._queue = [];
    this._started = false;
    // Clear the canvas so a stale image from a previous
    // peer doesn't linger if `agentPubKeyB64` is reassigned without an
    // immediate replay-subscribe. Also hide the slider.
    this._clearCanvas();
    const slider = this.renderRoot?.querySelector?.('.size-slider') as HTMLInputElement | null;
    if (slider) slider.style.display = 'none';
    this._lastFrameWidth = 0;
    this._setActive(false);
  }

  private async _onFrame(frame: FilmstripFrame | null): Promise<void> {
    // null = sender stopped (explicit stop signal or inactivity TTL).
    // Drain the queue, stop animation, clear the canvas so the avatar
    // shows through, hide the size slider.
    if (frame === null) {
      this._clearEpoch++;
      if (this._animTimer !== null) {
        window.clearTimeout(this._animTimer);
        this._animTimer = null;
      }
      this._queue = [];
      this._started = false;
      this._clearCanvas();
      const slider = this.renderRoot.querySelector('.size-slider') as HTMLInputElement | null;
      if (slider) slider.style.display = 'none';
      filmstripController.setBufferDepth(this.agentPubKeyB64, 0);
      this._setActive(false);
      return;
    }

    // Decode the JPEG on arrival. The queue entries keep this image, so
    // its pixels stay available until the frame is drawn.
    const epoch = this._clearEpoch;
    const image = new Image();
    try {
      image.src = frame.url;
      await image.decode();
    } catch {
      // A clip that cannot be decoded is skipped: drawing a broken image
      // throws, which would stop playback until the next clip.
      return;
    }
    // The element may have been unmounted while we awaited decode.
    if (!this._unsubscribe) return;
    // A clear (stop payload, inactivity TTL, or teardown) ran while the
    // decode was in flight — this clip predates it and must not repaint.
    if (epoch !== this._clearEpoch) return;

    // Push N entries (one per frame) into the queue. The setTimeout
    // chain consumes them at periodMs intervals.
    for (let i = 0; i < frame.frameCount; i++) {
      this._queue.push({
        url: frame.url,
        image,
        height: frame.height,
        index: i,
        count: frame.frameCount,
        periodMs: frame.periodMs,
        width: frame.width,
        captureTimeMs: frame.captureT0Ms + i * frame.periodMs,
      });
    }

    // Cap the queue depth — drop oldest if a sender burst pushed us
    // over MAX_BUFFER_CLIPS. Preferring to lose old frames keeps the
    // displayed video as close to real-time as the cap allows.
    const max = MAX_BUFFER_CLIPS * frame.frameCount;
    while (this._queue.length > max) {
      this._queue.shift();
    }

    // Publish buffer depth to the controller's stats so the panel /
    // console log can show it.
    filmstripController.setBufferDepth(this.agentPubKeyB64, this._queue.length);

    if (!this._started) {
      // Initial buffering: wait for BUFFER_CLIPS clips before the first
      // frame is displayed. Adds startup latency, gains jitter tolerance.
      const target = BUFFER_CLIPS * frame.frameCount;
      if (this._queue.length >= target) {
        this._started = true;
        this._popAndSchedule();
      }
    } else if (this._animTimer === null) {
      // Resuming after underrun. Don't re-buffer — the user has already
      // seen the freeze; pushing them through more wait is worse than
      // resuming with whatever just arrived.
      this._popAndSchedule();
    }
  }

  /**
   * Pop one frame from the queue, display it, and schedule the next
   * tick. If the queue is empty, leave the timer null so a new clip's
   * `_onFrame` can resume playback. The displayed frame stays on
   * screen during the underrun (frozen on last shown frame).
   *
   * The tick period is paced by queue depth (framePaceMs): when a
   * relay burst leaves more than ~1.5 clips queued, play 25% fast
   * until the backlog drains, instead of letting the excess sit as
   * permanent added latency (and A/V skew) until the hard cap drops
   * frames.
   */
  private _popAndSchedule(): void {
    const next = this._queue.shift();
    if (!next) return;
    this._applyFrame(next);
    this._reportAvSkew(next);
    filmstripController.setBufferDepth(this.agentPubKeyB64, this._queue.length);
    const pace = framePaceMs(this._queue.length, next.count, next.periodMs);
    this._animTimer = window.setTimeout(() => {
      this._animTimer = null;
      this._popAndSchedule();
    }, pace);
  }

  /**
   * Measure audio/video skew at the moment a frame is displayed: the
   * sender-time of the audio currently audible minus this frame's
   * sender capture time. Both timestamps are on the sender's clock, so
   * no cross-machine sync is involved. Published into the controller's
   * stats map (shown by the stats panel and the 1 Hz rx console line).
   * Null (no anchored audio — peer muted, voice idle, legacy sender)
   * clears the stat rather than letting a stale value linger.
   */
  private _reportAvSkew(f: QueuedFrame): void {
    const audioSenderTimeMs = voiceController.getPlayoutSenderTimeMs(
      this.agentPubKeyB64,
    );
    filmstripController.setAvSkew(
      this.agentPubKeyB64,
      audioSenderTimeMs === null ? null : audioSenderTimeMs - f.captureTimeMs,
    );
  }

  private _applyFrame(f: QueuedFrame): void {
    const canvas = this.renderRoot.querySelector('.strip') as HTMLCanvasElement | null;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // Resizing clears the canvas; the draw below follows in the same
    // task, so no paint sees it empty.
    if (canvas.width !== f.width || canvas.height !== f.height) {
      canvas.width = f.width;
      canvas.height = f.height;
    }
    const srcW = f.image.naturalWidth || f.width;
    const srcH = (f.image.naturalHeight || f.height * f.count) / f.count;
    ctx.drawImage(f.image, 0, f.index * srcH, srcW, srcH, 0, 0, canvas.width, canvas.height);
    canvas.dataset.src = f.url;
    if (this._paintedUrl === null || f.width !== this._lastFrameWidth) {
      this._lastFrameWidth = f.width;
      this._applyScale();
    }
    if (this._paintedUrl === null) {
      // Show the slider — a clip is now being displayed. Need an
      // explicit value (not '') to override the stylesheet's
      // `display: none` default.
      const slider = this.renderRoot.querySelector('.size-slider') as HTMLInputElement | null;
      if (slider) slider.style.display = 'block';
      this._setActive(true);
    }
    this._paintedUrl = f.url;
  }

  /** Blank the canvas so the avatar shows through again. */
  private _clearCanvas(): void {
    this._paintedUrl = null;
    const canvas = this.renderRoot?.querySelector?.('.strip') as HTMLCanvasElement | null;
    if (!canvas) return;
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    delete canvas.dataset.src;
  }

  /**
   * Set the strip's height to a linear interpolation between the
   * capture size (at scale 0) and the pane height (at scale 100), via
   * CSS calc(). Width is derived from `aspect-ratio: 1/1` in the
   * stylesheet so the strip stays a square in any pane shape — in a
   * 16:9 square-view pane, setting both width and height would resolve
   * `100%` differently for each axis and stretch the strip into a
   * rectangle. Setting only height, then letting aspect-ratio compute
   * width, keeps it square (paneHeight × paneHeight) and centered.
   */
  private _applyScale(): void {
    const el = this.renderRoot.querySelector('.strip') as HTMLCanvasElement | null;
    if (!el) return;
    // Clear any inline width so the stylesheet's aspect-ratio drives it.
    el.style.width = '';
    if (this._lastFrameWidth === 0) {
      el.style.height = '100%';
      return;
    }
    const cap = `${this._lastFrameWidth}px`;
    const pct = this._scalePercent / 100;
    el.style.height = `calc(${cap} + (100% - ${cap}) * ${pct})`;
  }

  render() {
    // Static template — always renders an empty .strip canvas and the
    // size slider. _applyFrame draws imperatively. Until the first clip
    // is displayed the canvas is transparent, so the parent's avatar
    // shows through; a clear blanks it again.
    return html`
      <input
        type="range"
        class="size-slider"
        min="0"
        max="100"
        step="1"
        title="Display scale: 0% = capture size, 100% = pane size"
        .value=${String(this._scalePercent)}
        @input=${(e: Event) => this._onSlider(e)}
      />
      <canvas class="strip"></canvas>
    `;
  }

  private _onSlider(e: Event): void {
    const v = Number((e.target as HTMLInputElement).value);
    if (Number.isNaN(v)) return;
    this._scalePercent = Math.max(0, Math.min(100, v));
    this._applyScale();
  }
}
