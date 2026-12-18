// Copied from presence ui/src/room/modules/video-filmstrip.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
import { FilmstripSampler, FILMSTRIP_PLAY_TIMEOUT_MS } from './filmstrip-sampler.js';
import { bytesToBase64, base64ToBytes } from './base64.js';
import { timersOf } from './timers.js';
import { SendTimings } from './send-timing.js';
import {
  decideFilmstripRate,
  followDemand,
  initialRateState,
  levelBps,
  updateEstimate,
  maxLevelBps,
  windowBusyFraction,
  type RateDecision,
  type RateState,
  type RateWindow,
} from './filmstrip-rate-policy.js';
import {
  admitClip,
  applyReport,
  emptyTargets,
  recordClipSent,
  shouldLogTargetChange,
  syncTargets,
  targetDemand,
  tickTargets,
  type TargetChange,
  type TargetsState,
} from './filmstrip-targets.js';
import { targetLinkParamsFor, type TargetLinkParams, type TargetLinkPhase } from './filmstrip-target-link.js';
import { CAMERA_FILMSTRIP_PROFILE, type FilmstripLevel, type FilmstripProfile } from './filmstrip-profile.js';
import {
  feedbackStaleMs,
  clipStaleMs,
  closeIdleWindow,
  FILMSTRIP_FEEDBACK_WINDOW_MS,
  FILMSTRIP_STALE_DISPLAY_MS,
  initialRxWindow,
  parseRxReport,
  recordClipArrival,
  type RxReport,
  type RxWindowState,
} from './filmstrip-feedback-policy.js';
import { ackLagMs, outstandingBytes, targetWindowBytes } from './filmstrip-ack-window.js';
import {
  assembleChunks,
  chunkClip,
  emptyAssembly,
  isChunkPayload,
  validChunkFields,
  validEdges,
  type AssemblyState,
} from './filmstrip-chunking.js';
import type { ClipSource, FilmstripHost, MediaClock, PeerId, SourceClip, TrackHandle } from './types.js';

/**
 * Filmstrip carrier — sends low-fps JPEG video frames to a host-supplied set
 * of peers over whatever message channel the host owns (Holochain remote
 * signals, a WebSocket, …), as a low-bandwidth fallback where WebRTC video
 * isn't available. Mirrors `VoiceCarrier` for video.
 *
 * Wire format: a JPEG "filmstrip" — N frames stacked vertically into one
 * JPEG ArrayBuffer (the seatcamp pattern). The sender now sends each
 * frame immediately as its own 1-frame clip (n=1): clip batching was
 * the largest structural source of video-behind-audio skew (a frame
 * waited up to a clip length before send), and per-frame signals cost
 * ≤7/sec next to voice's 50/sec. The receive path still handles any N
 * for compatibility with older batching senders.
 *
 * Capture: `host.acquireVideo()` track -> `FilmstripSampler` (`<video>` +
 *          createImageBitmap at the sample period) -> the JPEG worker
 *          (`filmstrip-worker.ts`, OffscreenCanvas drawImage +
 *          convertToBlob('image/jpeg') per frame).
 * Wire   : { seq, ts, w, h, n, p, t0, data(base64) } in JSON via
 *          `host.send('filmstrip', …)`. Receivers report back once per
 *          window on `host.send('filmstrip-feedback', …)` (spec D6/D7);
 *          the sender's rate policy and ack window read those reports.
 * Play   : URL.createObjectURL on receive; subscribers (a per-peer overlay
 *          element) swap their <img> src and step a CSS background-position
 *          animator at the original sample period.
 *
 * Lifecycle: the receive side is always live once `bind(host)` is called
 * (mirrors voice). The send side is the host's to gate — it calls
 * `startCapture()` only when the user has the camera on AND at least one
 * peer is in `host.targets()`. `stopCapture()` releases the camera handle;
 * the device closes via the host's refcount.
 */

/** A clip source's stats window (see `_armStatsTimer`). */
const SOURCE_STATS_WINDOW_MS = 1000;

/** Default clock when unbound; `bind()` adopts the host's. Its timers are
 *  the platform's (`timersOf`). */
const systemClock: Required<MediaClock> = timersOf({ now: () => Date.now() });

/**
 * Most filmstrip sends in flight at once (spec 2026-11-19, D1). A clip
 * that arrives while a send is unresolved is dropped, not queued: the
 * conductor writes every frame onto one ordered stream, so a queue of
 * clips delays voice and grows the receiver's delay without limit.
 * Send-pacing control, declared NOT liveness (working agreement 2).
 */
export const FILMSTRIP_MAX_SENDS_IN_FLIGHT = 1;

/**
 * A send unresolved this long is abandoned so it cannot hold the slot
 * for the session; the window counts it as a drop (congested).
 * Send-pacing control, declared NOT liveness (working agreement 2).
 */
export const FILMSTRIP_SEND_STALL_MS = 5000;

/**
 * The camera's sender frame rates: the Fixed menu's choices and the Auto
 * policy's steps (`CAMERA_FILMSTRIP_PROFILE.fpsSteps`,
 * `filmstrip-profile.ts`).
 */
export const FILMSTRIP_FPS_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15] as const;
export type FilmstripFps = typeof FILMSTRIP_FPS_OPTIONS[number];

/**
 * Sender capture resolutions (square, in pixels per frame) for the
 * Fixed menu. Auto uses the carrier profile's `sides`
 * (`FILMSTRIP_AUTO_SIDES`, from 128 px up, for the camera profile). The
 * receiver's size slider interpolates display size between the capture
 * size and the full pane, so larger captures stay crisp when scaled up.
 */
export const FILMSTRIP_CAPTURE_SIZES = [48, 64, 96, 128, 160, 192, 256, 320, 384] as const;
export type FilmstripCaptureSize = typeof FILMSTRIP_CAPTURE_SIZES[number];

/**
 * The sender's quality setting (spec 2026-11-19, D4). Auto is the
 * default, with the carrier profile's maximums. The fields are numbers so
 * a profile's own ladders fit (the screen's 0.5 fps, its 1280 px side);
 * the camera's `FilmstripFps`/`FilmstripCaptureSize` literals are
 * assignable to them.
 */
export type FilmstripRateMode =
  | { mode: 'auto'; maxFps: number; maxSide: number }
  | { mode: 'fixed'; fps: number; side: number };

/** Where the worker lives when the host does not override `createWorker`. */
const defaultWorker = (): Worker =>
  new Worker(new URL('./filmstrip-worker.js', import.meta.url), {
    type: 'module',
  });

/**
 * Delay before revoking a swapped-out blob URL. Must be safely larger
 * than the clip cadence and any reasonable JS event-loop hiccup,
 * otherwise the OLD URL can be revoked before the receiver has applied
 * the NEW bg-image, leaving the strip pointed at a now-dead URL —
 * visible as an avatar flash through the (transparent) host. With
 * per-frame clips (~7/s of a few KB each) 10 s keeps ≤ ~70 small blobs
 * alive — a few hundred KB, negligible.
 */
const URL_REVOKE_DELAY_MS = 10000;

/**
 * Wire format. `kind` distinguishes a clip payload (default, the
 * filmstrip case) from an explicit "stop" payload that tells the
 * receiver the sender has turned video off and the receiver should
 * clear its display immediately. Older peers without `kind` are
 * treated as 'clip' for backwards compat.
 *
 * A profile with `chunkBytes` sends a large clip as parts
 * (`filmstrip-chunking.ts`, spec 2026-12-14 D4): each part carries
 * `part` (0-based) and `parts` (count), repeats the header and holds its
 * slice of `data`. Both absent is a whole clip.
 */
export interface FilmstripClipPayload {
  kind?: 'clip';
  seq: number;
  ts: number; // wall-clock ms when sent
  w: number;  // single-frame width
  h: number;  // single-frame height
  n: number;  // frame count
  p: number;  // playback period ms
  /**
   * Sender wall-clock ms when the clip's FIRST frame was captured, so
   * frame i's capture time is t0 + i*p on the same sender clock that
   * voice frames stamp as `wts` — the shared timebase for receiver-side
   * A/V skew measurement. Absent on legacy senders (receivers fall back
   * to deriving it from `ts`).
   */
  t0?: number;
  /** This part's index, 0-based; present only on a part of a chunked clip. */
  part?: number;
  /** The clip's part count; present only on a part of a chunked clip. */
  parts?: number;
  data: string; // base64-encoded JPEG filmstrip, or this part's slice of it
}
export interface FilmstripStopPayload {
  kind: 'stop';
  seq: number;
  ts: number;
}
type FilmstripPayload = FilmstripClipPayload | FilmstripStopPayload;

/**
 * Upper bound on a clip's declared frame count (`n`) that the receive
 * path will act on. Senders here emit n=1 (per-frame clips); the legacy
 * batching senders the receive path still accepts topped out around a
 * clip length at the highest fps, so 64 is far above any honest value
 * and far below a count that could wedge the playback loop.
 */
export const MAX_CLIP_FRAMES = 64;

/**
 * How long the receiver displays a peer's last clip with no new clips
 * arriving before falling back to "no video" (clears the bg-image so
 * the avatar shows through). 5 s is far longer than any clip cadence
 * (≤1 s even at 1 fps) + reasonable jitter, so this only fires when the sender
 * has actually stopped (without managing to send a stop signal — e.g.
 * the sender's tab crashed). Normal stops use the explicit stop
 * payload and clear immediately.
 *
 * This is a display-hold TTL, not a liveness window: liveness is the
 * host's business (Presence: MEDIA_LIVE_WINDOW_MS in presence-policy.ts).
 * It is deliberately longer than that window so the last frame doesn't
 * flicker to the avatar at normal clip cadence.
 */
const RECEIVE_INACTIVITY_TTL_MS = 5000;

export interface FilmstripFrame {
  /** Blob URL of the JPEG filmstrip. Revoked ~10 s after replacement. */
  url: string;
  width: number;
  height: number;
  frameCount: number;
  periodMs: number;
  /**
   * Sender wall-clock ms of the clip's first frame capture (frame i was
   * captured at captureT0Ms + i*periodMs). Derived from ts on legacy
   * clips without t0.
   */
  captureT0Ms: number;
}

/**
 * How long after a stop a clip numbered at or below it is treated as one
 * the stop overtook (review wave 2026-11-26). Signals reorder within tens
 * of ms in the field logs; this is generous. Serves display order; NOT a
 * liveness threshold.
 */
export const FILMSTRIP_STOP_REORDER_MS = 2000;

interface PeerFilmstripState {
  latest: FilmstripFrame | null;
  /** Host-clock ms at which `latest` was set. Null with no frame. Paint, NOT liveness. */
  shownAtMs: number | null;
  lastSeq: number;
  /** Wall-clock ms of the previous arrival (for inter-arrival jitter). */
  lastArrivalMs: number;
  /** EWMA of |inter-arrival - nominal clip span (n × p)|, in ms. */
  jitterEwma: number;
  /** EWMA of (Date.now() - payload.ts), in ms — channel transit time. */
  transitEwma: number;
  /** Bytes received in the current rolling window. */
  bytesReceived: number;
  /** Clips received in the current rolling window. */
  clipsReceived: number;
  /** The newest stop from this sender, while its reorder window runs. */
  stop: { seq: number; atMs: number } | null;
  /** Clips that arrived after a newer one and were not shown.
   *  Cumulative, so two log records subtract. */
  clipsLate: number;
  /** Wall-clock ms of the rolling window start. */
  windowStartMs: number;
  /** Incomplete chunked clips from this sender, by seq (`assembleChunks`). */
  assembly: AssemblyState;
  /**
   * Inactivity TTL timer — clears the display if no clip arrives in time.
   * Typed off `setTimeout` itself rather than as `number` because the
   * package typechecks with and without the Node globals in scope (the test
   * config pulls them in via vitest).
   */
  inactivityTimer: ReturnType<typeof globalThis.setTimeout> | null;
}

/**
 * Per-peer signals-video stats. Updated by the receive side on a 1 s
 * rolling window. Read by a host's stats surface.
 */
export interface VideoSignalsStats {
  /** EWMA of clip inter-arrival deviation from the nominal span (n × p), ms. */
  jitterMs: number | null;
  /** Bandwidth over the rolling window, kilobits per second. */
  kbps: number | null;
  /** Effective frames-per-second (clips/sec × frames/clip) at receive. */
  fpsActual: number | null;
  /** Receiver-side queue depth (frames buffered, set by the display element). */
  bufferDepth: number | null;
  /**
   * EWMA of channel transit time (`Date.now() - payload.ts`), in ms.
   * On a single machine this is approximately the time from the sender's
   * `host.send` call to the receiver's `receiveFrame`. Diagnostic for
   * pinpointing whether the sender pump or the message channel is the
   * bottleneck.
   */
  transitMs: number | null;
  /**
   * Audio/video skew in ms on the SENDER's timebase, measured at frame
   * display time by the display element: (sender-time of the audio
   * currently audible) − (sender capture time of the video frame being
   * shown). Positive = video lags audio. Null when no anchored audio is
   * flowing (peer muted, voice idle, or a legacy sender without
   * timestamps).
   */
  avSkewMs: number | null;
}

export class FilmstripCarrier {
  /**
   * @param profile What kind of picture this carrier sends: geometry,
   *   ladders, start level, bytes model, JPEG quality and `contentHint`
   *   (`filmstrip-profile.ts`). The default is the camera, whose values
   *   are the 0.3.0 behavior (pinned in
   *   `__tests__/filmstrip-profile-carrier.test.ts`).
   */
  constructor(readonly profile: FilmstripProfile = CAMERA_FILMSTRIP_PROFILE) {
    this._linkParams = targetLinkParamsFor(profile);
    this._capturePeriodMs = Math.round(1000 / profile.start.fps);
    this._captureSide = profile.start.side;
    this._rateMode = { mode: 'auto', maxFps: profile.maxFps, maxSide: profile.maxSide };
    this._rateState = initialRateState(profile.maxFps, profile.maxSide, profile);
    this._sendingFps = profile.start.fps;
  }

  /** The profile's target link parameters (`targetLinkParamsFor`). */
  private readonly _linkParams: TargetLinkParams;

  private host: FilmstripHost | null = null;

  /** Host clock while bound (see bind()), with its timers or the
   *  platform's (`timersOf`); wall clock and platform timers otherwise. */
  private _clock: Required<MediaClock> = systemClock;

  /** Send timings when the host shares none (`MediaHost.sendTimings`). */
  private _ownTimings = new SendTimings();

  // ----- send side -----
  private cameraHandle: TrackHandle | null = null;

  /**
   * Web Worker hosting the JPEG encode. We delegate the encode to a
   * worker because `convertToBlob` on the main thread competes with
   * voice's 50/sec encode and the UI render. The sample loop itself
   * lives on the main thread (`FilmstripSampler`) because the portable
   * way to sample a track — a `<video>` element — needs a document. The
   * main thread receives encoded JPEG bytes via postMessage and ships
   * them via `host.send` (the message channel is the host's, on the main
   * thread).
   */
  private worker: Worker | null = null;

  /** The portable capture pump; see filmstrip-sampler.ts. */
  private sampler = new FilmstripSampler();

  private seq = 0;
  /** Start times of the filmstrip sends still unresolved, by token. */
  private _sendsInFlight = new Map<number, number>();
  private _nextSendToken = 0;
  /** The in-flight cap; a field so the cap's negative control can lift it. */
  private _maxSendsInFlight: number = FILMSTRIP_MAX_SENDS_IN_FLIGHT;
  /** Clips dropped by the cap (and abandoned stalls) this stats window. */
  private _droppedThisWindow = 0;
  /** Receive-side feedback window per sender we receive clips from. */
  private _rxWindows = new Map<PeerId, RxWindowState>();
  /**
   * Per target we send clips to: its link policy state, its ledger of
   * unacknowledged clips and its pacer (`filmstrip-targets.ts`).
   */
  private _targets: TargetsState = emptyTargets();
  /** The rate last logged per target, for `shouldLogTargetChange`. */
  private _lastLoggedBps = new Map<PeerId, number>();
  /** Cumulative since the capture started, for the stats log
   *  (`getSendLogState`): clips sent, dropped by the cap, held back
   *  because no target admitted them, suppressed by the signals
   *  cadence, and samples skipped while a chunked clip's parts were
   *  still being sent (not drops: spec 2026-12-14, D4). */
  private _totals = { clipsSent: 0, dropped: 0, heldBack: 0, paced: 0, skipped: 0 };
  /** The worker's last stats window, for the stats log. */
  private _lastWorker: { clipsPerSec: number; maxGapMs: number | null } | null = null;
  /** The last stats window's bitrate on the wire, for display; null when not capturing. */
  private _lastTxKbps: number | null = null;
  /** Clip bytes put on the wire since the last stats window. */
  private _sentBytesThisWindow = 0;
  /** Timer that closes a sender's report window no arrival closed (D7). */
  private _rxIdleTimers = new Map<PeerId, number>();

  /**
   * Inter-frame period in ms for the capture loop, set by the rate mode
   * (`_applyRate`). The sampler runs at it, and the receiver echoes the
   * same period on each frame so playback animates at the original rate.
   */
  private _capturePeriodMs: number;

  /**
   * Capture side (px) of each frame, set by the rate mode (`_applyRate`):
   * the square's edge, or the long edge under the profile's `fit`
   * geometry. It rides every frame message to the worker. Larger =
   * crisper picture but more bytes per clip.
   */
  private _captureSide: number;

  private _rateMode: FilmstripRateMode;
  /** A level the effective maximums may not pass, set by the host
   *  (`setLevelCeiling`); null for none. */
  private _levelCeiling: FilmstripLevel | null = null;
  /** Auto-mode policy state; reset to the start point on each capture start. */
  private _rateState: RateState;
  private _sendingFps: number;

  // ----- receive side -----
  private peers = new Map<PeerId, PeerFilmstripState>();
  /**
   * Subscriber callback receives `FilmstripFrame` on each new clip and
   * `null` when the sender has explicitly stopped or the inactivity TTL
   * has fired — receivers use null to clear their display.
   */
  private subscribers = new Map<PeerId, Set<(frame: FilmstripFrame | null) => void>>();

  // ----- per-peer carrier stats -----

  /**
   * Host-clock ms of the last filmstrip clip we sent TO this peer.
   * Updated per send, per peer. Mirrors VoiceCarrier.peerLastSentMs.
   */
  peerLastSentMs = new Map<PeerId, number>();

  /**
   * Host-clock ms of the last filmstrip clip we received FROM this peer.
   * Updated in receiveFrame.
   */
  peerLastRecvMs = new Map<PeerId, number>();

  /**
   * Peers we have already warned about invalid clip geometry — one line
   * per peer per bind, so a sender emitting bad clips at capture rate
   * cannot flood the console. Cleared in `unbind` with the rest of the
   * receive-side state.
   */
  private _badGeometryLogged = new Set<PeerId>();

  /**
   * Per-peer signals-video stats. Updated by `receiveFrame` on a ~1 s
   * rolling window. A host's stats surface reads this map; display
   * elements publish their buffer depth here via `setBufferDepth`.
   */
  signalsVideoStats = new Map<PeerId, VideoSignalsStats>();

  /**
   * Update the buffer-depth field of a peer's stats. Called by the
   * display element when its queue grows or drains, so a stats surface
   * can surface it without polling the element.
   */
  setBufferDepth(peer: PeerId, depth: number): void {
    const existing = this._statsFor(peer);
    existing.bufferDepth = depth;
    this.signalsVideoStats.set(peer, existing);
  }

  /**
   * Update the A/V-skew field of a peer's stats. Called by the display
   * element each time it displays a frame while anchored audio is
   * flowing (see VideoSignalsStats.avSkewMs).
   */
  setAvSkew(peer: PeerId, skewMs: number | null): void {
    const existing = this._statsFor(peer);
    existing.avSkewMs = skewMs === null ? null : Math.round(skewMs);
    this.signalsVideoStats.set(peer, existing);
  }

  private _statsFor(peer: PeerId): VideoSignalsStats {
    return this.signalsVideoStats.get(peer) ?? {
      jitterMs: null, kbps: null, fpsActual: null,
      bufferDepth: null, transitMs: null, avSkewMs: null,
    };
  }

  bind(host: FilmstripHost) {
    // A rebind without `unbind` would leave the old clock's timers armed.
    if (this.host) this.unbind();
    // Clip numbers are unique per bind (see `stopCapture`).
    this.seq = 0;
    this.host = host;
    // Presence-relevant stamps (peerLastRecvMs) share the host's clock so
    // the host's freshness comparisons read the same timebase, and the
    // report-window timers run on its timers (or the platform's when the
    // host clock has none). Wire-timestamp arithmetic (jitter/transit vs
    // the sender's payload.ts) and the display-hold TTL deliberately stay
    // on wall-clock timers.
    this._clock = timersOf(host.clock);
  }

  unbind() {
    this.stopCapture().catch(() => {});
    for (const [, state] of this.peers) {
      if (state.inactivityTimer !== null) {
        globalThis.clearTimeout(state.inactivityTimer);
        state.inactivityTimer = null;
      }
      if (state.latest) {
        try { URL.revokeObjectURL(state.latest.url); } catch {}
      }
    }
    this.peers.clear();
    this.subscribers.clear();
    this.peerLastSentMs.clear();
    this.peerLastRecvMs.clear();
    this._badGeometryLogged.clear();
    this.signalsVideoStats.clear();
    this._rxWindows.clear();
    this._targets = emptyTargets();
    this._lastLoggedBps.clear();
    // Cleared without re-applying the rate: `getSendingRate()` reads the
    // capped level while unbound, and the next `startCapture` re-applies.
    this._levelCeiling = null;
    this._resetLogState();
    for (const id of this._rxIdleTimers.values()) this._clock.clearTimeout(id);
    this._rxIdleTimers.clear();
    this.host = null;
    this._clock = systemClock;
  }

  get isBound(): boolean {
    return this.host !== null;
  }

  // ----- send side --------------------------------------------------------

  async startCapture(): Promise<boolean> {
    if (!this.host) return false;
    // A start already in flight (it can wait seconds for the camera's first
    // frame) answers for this call too, instead of this call returning
    // `true` on the half-open handle before the first one has failed.
    if (this._starting) return this._starting;
    if (this.cameraHandle || this._clipSource) return true;
    const p: Promise<boolean> = this._startCapture().finally(() => {
      if (this._starting === p) this._starting = null;
    });
    this._starting = p;
    return p;
  }

  /** The in-flight `startCapture`, if any. Cleared by `stopCapture`. */
  private _starting: Promise<boolean> | null = null;

  /**
   * Bumped by every `_startCapture` and every `stopCapture`. A start whose
   * number has moved was stopped (or superseded) while it awaited the camera
   * or the first frame: it must release only what it still holds itself and
   * must not unwind through `stopCapture`, which would tear down a capture
   * started after it.
   */
  private _captureGen = 0;

  private async _startCapture(): Promise<boolean> {
    if (!this.host) return false;
    const gen = ++this._captureGen;

    this._resetRateForNewCapture();
    if (this.host.acquireClipSource) {
      let source: ClipSource | null = null;
      try {
        source = await this.host.acquireClipSource();
      } catch (e) {
        console.error('filmstrip: acquireClipSource failed', e);
      }
      if (source) return this._startFromSource(source, gen);
    }
    let handle: TrackHandle | null;
    try {
      handle = await this.host.acquireVideo((newTrack: MediaStreamTrack) => {
        this.sampler.replaceTrack(newTrack);
      });
    } catch (e) {
      // A host that REJECTS (a denied permission prompt, a host that
      // throws rather than resolving null) must not take `startCapture`
      // with it: the caller's contract is a boolean, and an escaping
      // rejection would skip every caller's own unwind. Nothing is held
      // at this point — no handle, no worker, no sampler — so the null
      // arm's bare `return false` is the whole unwind.
      console.error('filmstrip: acquireVideo failed', e);
      return false;
    }
    if (!handle) {
      console.error('filmstrip: acquireVideo failed');
      return false;
    }
    if (gen !== this._captureGen) {
      // Stopped while the camera was opening: nothing else holds this handle.
      try { handle.release(); } catch {}
      return false;
    }
    this.cameraHandle = handle;

    // The profile's hint: the camera's 'motion' biases the pipeline toward
    // smooth frame rate over per-frame quality; the screen's 'detail'
    // toward sharp text. Default is unset. Declared: the track is the
    // host's, so a host that also sends it over WebRTC (Presence's screen
    // share) gets the hint on that sender too.
    try { (handle.track as any).contentHint = this.profile.contentHint; } catch {}

    // Diagnostic — what did the camera negotiate?
    try {
      const settings = handle.track.getSettings?.();
      console.log('[filmstrip tx] track settings:', settings);
    } catch {}

    if (!this._spawnWorker()) {
      try { handle.release(); } catch {}
      this.cameraHandle = null;
      return false;
    }

    const ok = await this.sampler.start(
      handle.track,
      this._capturePeriodMs,
      (bitmap, t0) => this._postFrameToWorker(bitmap, t0)
    );
    if (!ok) {
      // Stopped during the wait: `stopCapture` already released this
      // capture's camera and worker, and whatever is open now is not ours.
      if (gen !== this._captureGen) return false;
      // The sampler logged why. Unwind rather than leaving the camera
      // open behind a pump that will never produce a frame.
      console.error('filmstrip: sampler failed to start');
      await this.stopCapture();
      return false;
    }
    return true;
  }

  /** The clip source of the running capture, if it has one. */
  private _clipSource: ClipSource | null = null;
  private _statsTimer: number | null = null;
  /** Settles a pending source start as false; set only while one is pending. */
  private _cancelSourceStart: (() => void) | null = null;

  private async _startFromSource(source: ClipSource, gen: number): Promise<boolean> {
    if (gen !== this._captureGen) {
      try { source.stop(); } catch {}
      return false;
    }
    this._clipSource = source;
    // One settle point for the whole start: the first clip (true), a
    // source that says false or throws, the play timeout, or a
    // `stopCapture` through `_cancelSourceStart`. Bounded and cancellable
    // like `FilmstripSampler.start`'s `pendingCancel`.
    let settle: (ok: boolean) => void = () => {};
    const settled = new Promise<boolean>(resolve => {
      settle = resolve;
    });
    const timerId = this._clock.setTimeout(() => settle(false), FILMSTRIP_PLAY_TIMEOUT_MS);
    const cancel = () => settle(false);
    this._cancelSourceStart = cancel;
    const onClip = (clip: SourceClip) => {
      // Only the latest start of this capture delivers: a superseded start
      // (a stop and start of the same source object) is told apart by its
      // generation, not by the source's identity.
      if (gen !== this._captureGen || this._clipSource !== source) return;
      settle(true);
      this._onSourceClip(clip);
    };
    // A source whose `start` throws synchronously settles the start as
    // failed through the same rejection arm, so the timer is cleared and
    // the capture unwound once.
    let starting: Promise<boolean>;
    try {
      starting = source.start(
        {
          periodMs: this._capturePeriodMs,
          side: this._captureSide,
          geometry: this.profile.geometry,
          jpegQuality: this.profile.jpegQuality,
        },
        onClip
      );
    } catch (e) {
      starting = Promise.reject(e);
    }
    starting
      .then(
        started => {
          if (!started) settle(false);
        },
        e => {
          console.error('filmstrip: clip source failed to start', e);
          settle(false);
        }
      );
    const ok = await settled;
    this._clock.clearTimeout(timerId);
    if (this._cancelSourceStart === cancel) this._cancelSourceStart = null;
    if (gen !== this._captureGen) return false;
    if (!ok) {
      console.error('filmstrip: clip source delivered no clip');
      await this.stopCapture();
      return false;
    }
    this._armStatsTimer(gen);
    return true;
  }

  /**
   * The stats window a worker would report, run on the host clock.
   * `SOURCE_STATS_WINDOW_MS` mirrors the worker's 1000 ms window, serves
   * send pacing and is NOT liveness. Unlike the worker's, it fires with no
   * clips; the rate policy's `no-sends` hold absorbs an empty window.
   */
  private _armStatsTimer(gen: number): void {
    const windowMs = SOURCE_STATS_WINDOW_MS;
    this._statsTimer = this._clock.setTimeout(() => {
      this._statsTimer = null;
      if (gen !== this._captureGen || !this._clipSource) return;
      this._lastTxKbps = Math.round((this._sentBytesThisWindow * 8) / windowMs);
      this._sentBytesThisWindow = 0;
      this._onStatsWindow(windowMs);
      this._armStatsTimer(gen);
    }, windowMs);
  }

  private _onSourceClip(clip: SourceClip): void {
    const now = this._clock.now();
    // A native encoder yields even edges; an odd one is a malformed clip
    // (the range check shared with the worker path is in `validEdges`).
    if (clip.w % 2 !== 0 || clip.h % 2 !== 0) {
      this._totals.skipped++;
      return;
    }
    // A chunked clip's parts still going out: no new clip (D4), as for a
    // sampled frame.
    if (this._chunkedFrameBusy(now)) {
      this._totals.skipped++;
      return;
    }
    this._handleClipFromWorker({
      bytes: clip.bytes,
      w: clip.w,
      h: clip.h,
      n: 1,
      p: this._capturePeriodMs,
      t0: now,
      capturedAt: now,
    });
  }

  private _postFrameToWorker(bitmap: ImageBitmap, t0: number): void {
    if (!this.worker) {
      try { bitmap.close(); } catch {}
      return;
    }
    // A chunked clip's parts still going out: no new sample is encoded
    // (spec 2026-12-14, D4). A stalled part does not hold the sampler; the
    // clip it yields abandons the stalled frame (`_handleClipFromWorker`).
    if (this._chunkedFrameBusy(this._clock.now())) {
      try { bitmap.close(); } catch {}
      this._totals.skipped++;
      return;
    }
    this.worker.postMessage(
      {
        type: 'frame',
        bitmap,
        t0,
        capturePeriodMs: this._capturePeriodMs,
        captureSide: this._captureSide,
        geometry: this.profile.geometry,
        jpegQuality: this.profile.jpegQuality,
      },
      [bitmap]
    );
  }

  private _spawnWorker(): boolean {
    try {
      this.worker = this.host?.createWorker?.() ?? defaultWorker();
      this.worker.onmessage = (e) => this._onWorkerMessage(e);
      this.worker.onerror = (e) => {
        console.error('filmstrip worker error:', e.message);
      };
      return true;
    } catch (e) {
      console.error('filmstrip: failed to spawn worker', e);
      return false;
    }
  }

  private _onWorkerMessage(e: MessageEvent): void {
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'clip':
        this._handleClipFromWorker(msg);
        break;
      case 'stats': {
        // No console line (Presence 2026-11-23): `getSendLogState` carries
        // these for a host's stats log.
        const windowMs = typeof msg.windowMs === 'number' ? msg.windowMs : 1000;
        this._lastWorker = {
          clipsPerSec: Math.round(msg.clipsPerSec * 10) / 10,
          maxGapMs: typeof msg.maxGapMs === 'number' ? Math.round(msg.maxGapMs) : null,
        };
        // What went on the wire, not what the worker encoded: held and
        // paced clips are encoded but never sent.
        this._lastTxKbps = Math.round((this._sentBytesThisWindow * 8) / windowMs);
        this._sentBytesThisWindow = 0;
        this._onStatsWindow(windowMs);
        break;
      }
      case 'error':
        console.error('[filmstrip worker]', msg.message);
        break;
    }
  }

  private _handleClipFromWorker(msg: {
    bytes: ArrayBuffer;
    w: number; h: number; n: number; p: number;
    t0: number;
    capturedAt: number;
  }): void {
    if (!this.host) return;
    // One geometry check for both producers (worker and clip source).
    if (!validEdges(msg)) {
      this._totals.skipped++;
      return;
    }
    const targets = this.host.targets();
    if (targets.size === 0) return;
    // Cadence gate (`decideSignalsMediaCadence`, evaluated by the host):
    // filmstrip is the heaviest signals payload, so clips go out only at
    // 'full' cadence — 'voice-only' and 'paused' both drop them. Gates the
    // SEND only: capture teardown stays the host's to decide.
    if (this.host.cadence() !== 'full') {
      this._totals.paced++;
      return;
    }

    // One-in-flight cap (D1). Checked before `seq` is consumed, so a
    // deliberate drop leaves no seq gap at the receiver. A chunked
    // profile's sample that meets its own clip's parts still going out is
    // skipped, not dropped: a drop reads as congestion, and at 1 fps a
    // frame of several parts fills most of the period (spec 2026-12-14, D4).
    const now = this._clock.now();
    if (this._sendsInFlight.size >= this._maxSendsInFlight) {
      const oldest = Math.min(...this._sendsInFlight.values());
      if (now - oldest < FILMSTRIP_SEND_STALL_MS) {
        if (this.profile.chunkBytes !== null) {
          this._totals.skipped++;
          return;
        }
        this._droppedThisWindow++;
        this._totals.dropped++;
        return;
      }
      // Clearing the tokens abandons the stalled frame's remaining parts
      // (`_sendParts` checks its token before each part).
      this._sendsInFlight.clear();
      this._droppedThisWindow++;
      this._totals.dropped++;
    }

    // Each target on its own (spec 2026-12-03, D4 and D5): its window
    // on unacknowledged bytes, then its allowance. The clip goes to the
    // targets that admit it, in one send. Checked before `seq` is
    // consumed: with no admitting target the clip is held back, which
    // is not a policy drop. A chunked clip is admitted once, by the sum
    // of its parts' bodies.
    const buf = new Uint8Array(msg.bytes);
    const header = {
      seq: this.seq,
      ts: msg.capturedAt,
      w: msg.w, h: msg.h, n: msg.n, p: msg.p,
      t0: msg.t0,
    };
    const chunkBytes = this.profile.chunkBytes;
    let bodies: string[] | null = null;
    let admitBytes: number;
    if (chunkBytes === null) {
      admitBytes = Math.ceil(buf.byteLength / 3) * 4 + 120;
    } else {
      bodies = chunkClip(header, bytesToBase64(buf), chunkBytes).map(part => JSON.stringify(part));
      admitBytes = bodies.reduce((sum, b) => sum + b.length, 0);
    }
    this._targets = syncTargets(this._targets, targets, this._linkParams);
    const admission = admitClip(this._targets, admitBytes, now);
    this._targets = admission.state;
    if (admission.admitted.length === 0) {
      this._totals.heldBack++;
      return;
    }
    const admitted = new Set(admission.admitted);
    if (bodies === null) {
      const payload: FilmstripClipPayload = { ...header, data: bytesToBase64(buf) };
      bodies = [JSON.stringify(payload)];
    }
    const seq = this.seq++;
    // Local send stamp on the host's timebase, matching peerLastRecvMs
    // so consumers never compare two clocks (PR #4 F2).
    for (const peer of admitted) {
      this.peerLastSentMs.set(peer, now);
    }
    const totalBytes = bodies.reduce((sum, b) => sum + b.length, 0);
    this._targets = recordClipSent(this._targets, admission.admitted, seq, totalBytes, now);
    this._sentBytesThisWindow += totalBytes;
    this._totals.clipsSent++;
    const token = this._nextSendToken++;
    this._sendsInFlight.set(token, now);
    if (chunkBytes !== null) this._chunkedToken = token;
    void this._sendParts(bodies, admitted, token);
  }

  /**
   * Token of the chunked clip whose parts are going out, if any. Read by
   * `_chunkedFrameBusy`; cleared when the clip's last part settles.
   */
  private _chunkedToken: number | null = null;

  /** A chunked clip's parts are still going out, and none has stalled. */
  private _chunkedFrameBusy(now: number): boolean {
    const t = this._chunkedToken;
    if (t === null) return false;
    const start = this._sendsInFlight.get(t);
    return start !== undefined && now - start < FILMSTRIP_SEND_STALL_MS;
  }

  /**
   * Sends a clip's bodies in order, one in flight, each timed on its own.
   * The clip holds its in-flight token until its last part settles, and
   * each part restarts the token's stall clock. A token gone from
   * `_sendsInFlight` (an abandoned stall, `stopCapture`) or a changed host
   * (`unbind`) ends the clip: its remaining parts are not sent. A whole
   * clip is one body, so the camera's send is the 0.3.0 send.
   */
  private async _sendParts(bodies: string[], targets: Set<PeerId>, token: number): Promise<void> {
    const host = this.host;
    // Held for the settle callback: a send that settles after `unbind` is
    // measured on the clock it was sent on.
    const clock = this._clock;
    if (!host) return;
    const clipBytes = bodies.reduce((sum, b) => sum + b.length, 0);
    for (let i = 0; i < bodies.length; i++) {
      if (i > 0) {
        if (this.host !== host || !this._sendsInFlight.has(token)) break;
        this._sendsInFlight.set(token, clock.now());
      }
      const body = bodies[i];
      const part = bodies.length > 1 ? { clipBytes, last: i === bodies.length - 1 } : undefined;
      await this._timings().timeSend('filmstrip', body.length, () => clock.now(), host.send('filmstrip', body, targets), part);
    }
    this._sendsInFlight.delete(token);
    if (this._chunkedToken === token) this._chunkedToken = null;
  }

  /** The host's shared send timings, else this carrier's own. */
  private _timings(): SendTimings {
    return this.host?.sendTimings?.() ?? this._ownTimings;
  }

  /** The rate of the highest level the mode allows: the link policy's `maxBps`. */
  private _maxBps(): number {
    const ref = this._rateState.estimate.clipBytes;
    return this._rateMode.mode === 'auto'
      ? maxLevelBps(this._effectiveMaxFps(), this._effectiveMaxSide(), ref, this.profile)
      : levelBps(this._effectiveMaxFps(), this._effectiveMaxSide(), ref, this.profile);
  }

  /** The mode's fps (Auto's maximum, or Fixed's level), under the ceiling. */
  private _effectiveMaxFps(): number {
    const m = this._rateMode;
    const fps = m.mode === 'auto' ? m.maxFps : m.fps;
    return this._levelCeiling === null ? fps : Math.min(fps, this._levelCeiling.fps);
  }

  /** The mode's side (Auto's maximum, or Fixed's level), under the ceiling. */
  private _effectiveMaxSide(): number {
    const m = this._rateMode;
    const side = m.mode === 'auto' ? m.maxSide : m.side;
    return this._levelCeiling === null ? side : Math.min(side, this._levelCeiling.side);
  }

  /** Logs the changes the log rule passes (`shouldLogTargetChange`). */
  private _logTargetChanges(changes: TargetChange[]): void {
    for (const c of changes) {
      // The first change of a target is measured from the rate it had.
      if (!this._lastLoggedBps.has(c.peer)) this._lastLoggedBps.set(c.peer, c.fromBps);
      if (!shouldLogTargetChange(this._lastLoggedBps.get(c.peer)!, c)) continue;
      this._lastLoggedBps.set(c.peer, c.toBps);
      this.host?.log(
        `FilmstripTarget [${c.peer.slice(0, 12)}] from=${Math.round(c.fromBps)} to=${Math.round(c.toBps)} ` +
        `phase=${c.phase} reason=${c.reason} ceil=${c.ceilingBps === null ? '-' : Math.round(c.ceilingBps)}`,
      );
    }
  }

  /** Applies a rate decision and logs a changed level. */
  private _applyDecision(from: RateState, decision: RateDecision, window: RateWindow | null): void {
    this._rateState = decision.state;
    if (decision.state.fps === from.fps && decision.state.side === from.side) return;
    this._applyRate(decision.state.fps, decision.state.side);
    const est = decision.state.estimate;
    this.host?.log(
      `FilmstripRateChange from=${from.fps}fps/${from.side}px ` +
      `to=${decision.state.fps}fps/${decision.state.side}px reason=${decision.reason} ` +
      `perSendMs=${est.perSendMs === null ? '-' : Math.round(est.perSendMs)} ` +
      `capacityBps=${est.capacityBytesPerSec === null ? '-' : Math.round(est.capacityBytesPerSec * 8)} ` +
      `busyFraction=${window === null ? '-' : windowBusyFraction(window).toFixed(2)} dropped=${window === null ? '-' : window.dropped}`,
    );
  }

  /**
   * One stats window ended. The targets that went silent get their
   * silence event (`tickTargets`). In Auto mode the rate policy then
   * runs over the window's send timings and the targets' demand.
   */
  private _onStatsWindow(windowMs: number): void {
    const timings = this._timings().drain();
    const window: RateWindow = {
      clips: timings.filmstrip,
      voice: timings.voice,
      dropped: this._droppedThisWindow,
      windowMs,
    };
    this._droppedThisWindow = 0;
    const now = this._clock.now();
    this._targets = syncTargets(this._targets, this.host ? this.host.targets() : [], this._linkParams);
    for (const peer of [...this._lastLoggedBps.keys()]) {
      if (!this._targets.has(peer)) this._lastLoggedBps.delete(peer);
    }
    const ticked = tickTargets(
      this._targets,
      now,
      feedbackStaleMs(this._sendingFps, this.profile.fpsSteps[0]),
      this._maxBps(),
      this._linkParams,
    );
    this._targets = ticked.state;
    this._logTargetChanges(ticked.changes);
    if (this._rateMode.mode !== 'auto') {
      // Fixed mode decides no level, but it measures its clips. Without
      // the measure the targets' highest rate was the model's, and clips
      // of twice the modelled size reached each target at half of the
      // fixed frame rate.
      this._rateState = {
        ...this._rateState,
        estimate: updateEstimate(this._rateState.estimate, window.clips, this._effectiveMaxSide()),
      };
      return;
    }
    const from = this._rateState;
    const decision = decideFilmstripRate({
      window,
      state: from,
      demand: targetDemand(this._targets),
      nowMs: now,
      maxFps: this._effectiveMaxFps(),
      maxSide: this._effectiveMaxSide(),
      profile: this.profile,
    });
    this._applyDecision(from, decision, window);
  }

  /** A receiver's report on the clips we sent it, delivered by the host
   *  on kind `'filmstrip-feedback'`. Reports from peers we do not send
   *  to are ignored, and so is a report older than one already applied
   *  (`applyReport`). A changed target moves the encode level at once. */
  receiveFeedback(peer: PeerId, payload: string): void {
    if (!this.host) return;
    const targets = this.host.targets();
    if (!targets.has(peer)) return;
    const report = parseRxReport(payload);
    if (!report) return;
    const now = this._clock.now();
    this._targets = syncTargets(this._targets, targets, this._linkParams);
    const applied = applyReport(this._targets, peer, report, now, this._maxBps(), this._linkParams);
    this._targets = applied.state;
    if (!applied.change) return;
    this._logTargetChanges([applied.change]);
    if (this._rateMode.mode !== 'auto') return;
    const from = this._rateState;
    const decision = followDemand({
      state: from,
      demand: targetDemand(this._targets),
      nowMs: now,
      maxFps: this._effectiveMaxFps(),
      maxSide: this._effectiveMaxSide(),
      profile: this.profile,
    });
    this._applyDecision(from, decision, null);
  }

  /** Records one received clip and, once per window, reports back to its
   *  sender. `seq` is absent for a part of an incomplete chunked clip: its
   *  bytes count, but the report acknowledges no seq until the clip's last
   *  part arrived (spec 2026-12-14, D4). */
  private _recordArrival(peer: PeerId, bytes: number, transitMs: number, seq?: number): void {
    const { state, report } = recordClipArrival(
      this._rxWindows.get(peer) ?? initialRxWindow(),
      { nowMs: this._clock.now(), bytes, transitMs, seq },
    );
    this._rxWindows.set(peer, state);
    if (report) this._sendReport(peer, report);
    this._armRxIdleTimer(peer);
  }

  private _sendReport(peer: PeerId, report: RxReport): void {
    if (!this.host) return;
    this.host
      .send('filmstrip-feedback', JSON.stringify(report), new Set([peer]))
      .catch(() => {});
  }

  /** Arms the timer that closes this sender's open report window at its
   *  end, so a sender holding clips back still gets its ack (D7). */
  private _armRxIdleTimer(peer: PeerId): void {
    this._clearRxIdleTimer(peer);
    const start = this._rxWindows.get(peer)?.windowStartMs;
    if (start === null || start === undefined) return;
    const delay = Math.max(0, start + FILMSTRIP_FEEDBACK_WINDOW_MS - this._clock.now()) + 50;
    const id = this._clock.setTimeout(() => {
      this._rxIdleTimers.delete(peer);
      const w = this._rxWindows.get(peer);
      if (!w) return;
      const { state, report } = closeIdleWindow(w, this._clock.now());
      this._rxWindows.set(peer, state);
      if (report) this._sendReport(peer, report);
    }, delay);
    this._rxIdleTimers.set(peer, id);
  }

  private _clearRxIdleTimer(peer: PeerId): void {
    const id = this._rxIdleTimers.get(peer);
    if (id === undefined) return;
    this._clock.clearTimeout(id);
    this._rxIdleTimers.delete(peer);
  }

  /**
   * Sets the sampler's period and the capture side. Presence posts
   * `setFps`/`setCaptureSide` to its worker; here the sampler re-arms its
   * interval at the new period and the side rides the next frame message.
   */
  private _applyRate(fps: number, side: number): void {
    const periodMs = Math.round(1000 / fps);
    const changed = periodMs !== this._capturePeriodMs || side !== this._captureSide;
    if (periodMs !== this._capturePeriodMs) {
      this._capturePeriodMs = periodMs;
      this.sampler.setPeriod(periodMs);
    }
    if (side !== this._captureSide) {
      this._captureSide = side;
    }
    if (changed && this._clipSource) this._clipSource.setRate(periodMs, side);
    this._sendingFps = fps;
  }

  private _resetRateForNewCapture(): void {
    // Timings from before this capture (voice while video was off, late
    // clip settles of the previous capture) describe no window of it
    // (final review F3).
    this._timings().drain();
    // Reports of the previous capture can arrive after its stop
    // (`receiveFeedback` takes them whenever the peer is a target): the
    // new capture starts every target in search at the start rate, with
    // no acks and no known rate (`ceilingBps`, the rate a target is known
    // to take; not the host's level cap, `_levelCeiling`, which stays).
    this._targets = emptyTargets();
    this._lastLoggedBps.clear();
    if (this._rateMode.mode === 'auto') {
      this._rateState = initialRateState(this._effectiveMaxFps(), this._effectiveMaxSide(), this.profile);
      this._applyRate(this._rateState.fps, this._rateState.side);
    } else {
      this._applyRate(this._effectiveMaxFps(), this._effectiveMaxSide());
    }
  }

  /** Sets Auto (with maximums) or Fixed. A lowered maximum applies at once. */
  setRateMode(m: FilmstripRateMode): void {
    const prev = this._rateMode;
    this._rateMode = m;
    this._applyLevelLimits(prev.mode);
  }

  /**
   * Caps the level at `level` until it is set to null, whatever the rate
   * mode; `getRateMode()` still reads the user's mode. This level cap
   * (`_levelCeiling`) is the host's; it is not a target's `ceilingBps`
   * (the rate that target is known to take). A lower ceiling
   * applies at once; null restores a Fixed level at once and lets Auto
   * step up again. `unbind()` clears it. Pinned in
   * `__tests__/filmstrip-level-ceiling.test.ts`.
   */
  setLevelCeiling(level: FilmstripLevel | null): void {
    this._levelCeiling = level;
    this._applyLevelLimits(this._rateMode.mode);
  }

  getLevelCeiling(): FilmstripLevel | null {
    return this._levelCeiling;
  }

  /** Applies the effective maximums: Fixed's level at once; Auto from the
   *  start point when it was Fixed, else the current level lowered to them. */
  private _applyLevelLimits(prevMode: FilmstripRateMode['mode']): void {
    const maxFps = this._effectiveMaxFps();
    const maxSide = this._effectiveMaxSide();
    if (this._rateMode.mode === 'fixed') {
      this._applyRate(maxFps, maxSide);
      return;
    }
    if (prevMode !== 'auto') {
      this._rateState = initialRateState(maxFps, maxSide, this.profile);
    } else {
      const fps = Math.min(this._rateState.fps, maxFps);
      const side = Math.min(this._rateState.side, maxSide);
      const { sides, fpsSteps } = this.profile;
      const autoSide = [...sides].reverse().find(s => s <= side) ?? sides[0];
      const autoFps = [...fpsSteps].reverse().find(f => f <= fps) ?? fpsSteps[0];
      this._rateState = { ...this._rateState, fps: autoFps, side: autoSide };
    }
    this._applyRate(this._rateState.fps, this._rateState.side);
  }

  getRateMode(): FilmstripRateMode {
    return this._rateMode;
  }

  /** For display: what the camera's clips cost per second on the wire,
   *  from the last stats window; null when not capturing. */
  getSendKbps(): number | null {
    return this._lastTxKbps;
  }

  /** The fps and size the sampler and worker are set to now. */
  getSendingRate(): { fps: number; side: number } {
    return { fps: this._sendingFps, side: this._captureSide };
  }

  private _resetLogState(): void {
    this._totals = { clipsSent: 0, dropped: 0, heldBack: 0, paced: 0, skipped: 0 };
    this._lastWorker = null;
  }

  /** For the stats log: the rate policy's state and what it did since
   *  the capture started; null while the camera is not sending. */
  getSendLogState(): {
    mode: 'auto' | 'fixed';
    fps: number;
    side: number;
    capacityBps: number | null;
    perSendMs: number | null;
    encodedClipsPerSec: number | null;
    maxGapMs: number | null;
    clipsSent: number;
    dropped: number;
    heldBack: number;
    paced: number;
    skipped: number;
  } | null {
    if (!this.cameraHandle && !this._clipSource) return null;
    const est = this._rateState.estimate;
    return {
      mode: this._rateMode.mode,
      fps: this._sendingFps,
      side: this._captureSide,
      capacityBps: est.capacityBytesPerSec === null ? null : Math.round(est.capacityBytesPerSec * 8),
      perSendMs: est.perSendMs === null ? null : Math.round(est.perSendMs),
      encodedClipsPerSec: this._lastWorker?.clipsPerSec ?? null,
      maxGapMs: this._lastWorker?.maxGapMs ?? null,
      ...this._totals,
    };
  }

  /** For the stats log: what we have queued to `peer` against its
   *  window, and its link policy state; null if `peer` is no target. */
  getAckState(peer: PeerId): {
    unackedBytes: number;
    windowBytes: number;
    acking: boolean;
    allowedBps: number;
    ceilingBps: number | null;
    phase: TargetLinkPhase;
  } | null {
    const t = this._targets.get(peer);
    if (!t || t.ledger.firstSentAtMs === null) return null;
    return {
      unackedBytes: outstandingBytes(t.ledger),
      windowBytes: targetWindowBytes(t.link.allowedBps, ackLagMs(t.ledger)),
      acking: t.ledger.acking,
      allowedBps: t.link.allowedBps,
      ceilingBps: t.link.ceilingBps,
      phase: t.link.phase,
    };
  }

  async stopCapture(): Promise<void> {
    this._captureGen += 1;
    this._starting = null;
    // Send an explicit stop payload to peers we've been transmitting
    // to, so they clear their display immediately rather than waiting
    // for the inactivity TTL to fire. Cadence-gated like the clip send:
    // below 'full' the courtesy stop is skipped (receivers fall back to
    // the TTL) — the condition wraps only the send so the worker/camera
    // teardown below always runs.
    if (
      this.host &&
      this.peerLastSentMs.size > 0 &&
      this.host.cadence() === 'full'
    ) {
      const recentTargets = new Set(this.peerLastSentMs.keys());
      const stopPayload: FilmstripStopPayload = {
        kind: 'stop',
        seq: this.seq++,
        ts: Date.now(),
      };
      this.host
        .send('filmstrip', JSON.stringify(stopPayload), recentTargets)
        .catch(() => {});
    }
    this.peerLastSentMs.clear();

    // Stop sampling before the worker goes away, so no frame message can
    // be posted at a terminated worker.
    this.sampler.stop();
    this._cancelSourceStart?.();
    if (this._statsTimer !== null) {
      this._clock.clearTimeout(this._statsTimer);
      this._statsTimer = null;
    }
    if (this._clipSource) {
      const source = this._clipSource;
      this._clipSource = null;
      try { source.stop(); } catch {}
    }

    // Tell the worker to stop, then terminate it. terminate() is
    // synchronous and abruptly kills the worker, which is fine — the
    // 'stop' message gives it a chance to drop its canvas cleanly first.
    if (this.worker) {
      try { this.worker.postMessage({ type: 'stop' }); } catch {}
      try { this.worker.terminate(); } catch {}
      this.worker = null;
    }
    if (this.cameraHandle) {
      try { this.cameraHandle.release(); } catch {}
      this.cameraHandle = null;
    }
    // `seq` is NOT reset: clip numbers stay unique for the whole bind, so
    // a report from this capture that arrives after the next one starts
    // cannot acknowledge the new capture's clips (review wave
    // 2026-11-26). `bind` resets it.
    this._sendsInFlight.clear();
    this._chunkedToken = null;
    this._droppedThisWindow = 0;
    this._resetLogState();
    this._lastTxKbps = null;
    this._sentBytesThisWindow = 0;
    this._targets = emptyTargets();
    this._lastLoggedBps.clear();
    this._timings().drain();
  }


  // ----- receive side -----------------------------------------------------

  /** For the stats log: clips from `peer` that arrived after a newer one
   *  and were not shown, cumulative; null if we have none from them. */
  getLateClips(peer: PeerId): number | null {
    return this.peers.get(peer)?.clipsLate ?? null;
  }

  receiveFrame(peer: PeerId, chunk: string): void {
    // Unbound: no host to report to and no host clock to arm the report
    // timer on (VoiceCarrier likewise opens no peer without its host).
    if (!this.host) return;
    let payload: FilmstripPayload;
    try {
      payload = JSON.parse(chunk);
    } catch {
      return;
    }

    // Geometry check (design spec decision 8, ruling R20). The Presence
    // receive path this file was copied from had none; Presence runs this
    // file since its adoption round. `payload` is remote input: `n` and `p`
    // reach `FilmstripPlayback`'s frame loop and the CSS step animator
    // untouched, where a non-integer, zero, negative or absurd `n` or a
    // non-positive `p` is an unbounded loop or a division by zero rather
    // than a dropped frame. GUIDE.md promises a malformed payload is
    // dropped; this is where that promise is kept. Geometry is checked
    // before ANY state mutation, so a malformed clip leaves no per-peer
    // record and does not stamp `peerLastRecvMs`.
    // Edges and part fields (spec 2026-12-14, D4): remote input too, and
    // checked before any state like the geometry below, sharing its
    // once-per-peer warning.
    if (payload.kind !== 'stop') {
      const clip = payload as FilmstripClipPayload;
      const badEdges = !validEdges(clip);
      if (badEdges || (isChunkPayload(clip) && !validChunkFields(clip))) {
        if (!this._badGeometryLogged.has(peer)) {
          this._badGeometryLogged.add(peer);
          console.warn(
            `filmstrip: dropping clip with invalid ${badEdges ? 'edges' : 'part fields'} from ${peer.slice(0, 8)} ` +
            (badEdges
              ? `(w=${String(clip.w)}, h=${String(clip.h)})`
              : `(part=${String(clip.part)}, parts=${String(clip.parts)})`)
          );
        }
        return;
      }
    }
    if (payload.kind !== 'stop') {
      const { n, p } = payload as FilmstripClipPayload;
      if (
        !Number.isInteger(n) ||
        n < 1 ||
        n > MAX_CLIP_FRAMES ||
        !Number.isFinite(p) ||
        p <= 0
      ) {
        if (!this._badGeometryLogged.has(peer)) {
          this._badGeometryLogged.add(peer);
          console.warn(
            `filmstrip: dropping clip with invalid geometry from ${peer.slice(0, 8)} ` +
            `(n=${String(n)}, p=${String(p)})`
          );
        }
        return;
      }
    }

    let state = this.peers.get(peer);
    if (!state) {
      state = {
        latest: null,
        shownAtMs: null,
        lastSeq: 0,
        lastArrivalMs: 0,
        jitterEwma: 0,
        transitEwma: 0,
        bytesReceived: 0,
        clipsReceived: 0,
        clipsLate: 0,
        stop: null,
        windowStartMs: Date.now(),
        assembly: emptyAssembly(),
        inactivityTimer: null,
      };
      this.peers.set(peer, state);
    }
    // A part of a chunked clip waits for the rest. Each part's bytes reach
    // the report as they arrive, with no seq, so the report acknowledges
    // nothing of an incomplete clip; the complete clip goes on down the
    // path below as a whole clip, where the final part's bytes are
    // recorded with its seq.
    // How long an assembled frame took to arrive, first part to last, on
    // the host clock. 0 for a whole clip.
    let assemblySpanMs = 0;
    if (payload.kind !== 'stop' && isChunkPayload(payload)) {
      const before = state.assembly.get(payload.seq);
      const assembled = assembleChunks(state.assembly, payload, this._clock.now());
      state.assembly = assembled.state;
      if (assembled.complete === null) {
        this._recordArrival(peer, chunk.length, Date.now() - payload.ts);
        // A part the assembly took, of a frame newer than the one shown,
        // is the sender still sending: it re-arms the inactivity TTL, or
        // on a link where one frame takes longer than the TTL to cross
        // the TTL fires mid-frame and no frame completes again (pinned in
        // filmstrip-chunk-carrier.test.ts, "a frame whose parts span the
        // inactivity TTL"). Only a running timer is re-armed: before the
        // first frame there is nothing to clear.
        const took = assembled.state.get(payload.seq) !== before;
        if (took && payload.seq > state.lastSeq && state.inactivityTimer !== null) {
          globalThis.clearTimeout(state.inactivityTimer);
          this._armInactivityTimer(peer, state);
        }
        return;
      }
      if (before !== undefined) assemblySpanMs = Math.max(0, this._clock.now() - before.firstAtMs);
      payload = assembled.complete;
    }
    // A stop can overtake the clips sent before it. For a short while
    // after one, a clip numbered at or below it is one of those: not
    // shown. A higher number is the camera back on. Past the window any
    // number is taken again (a sender that restarts at 0).
    if (
      state.stop !== null && payload.kind !== 'stop' &&
      payload.seq <= state.stop.seq &&
      this._clock.now() - state.stop.atMs < FILMSTRIP_STOP_REORDER_MS
    ) {
      state.clipsLate += 1;
      return;
    }
    if (payload.seq <= state.lastSeq && state.lastSeq !== 0) {
      // Arrived after a newer clip: the message channel need not keep the
      // order of signals (Holochain direct signals do not; see
      // `voice-reorder.ts`). Not shown, the picture never steps back. But
      // it arrived, so it is counted late and its bytes belong in the
      // report the sender's rate control reads.
      if (payload.kind !== 'stop') {
        state.clipsLate += 1;
        this._recordArrival(peer, chunk.length, Date.now() - payload.ts, payload.seq);
      }
      return;
    }

    // Explicit stop signal — sender turned video off. Clear the
    // display immediately rather than waiting for the inactivity TTL.
    if (payload.kind === 'stop') {
      state.lastSeq = payload.seq;
      this._clearPeerDisplay(peer);
      state.stop = { seq: payload.seq, atMs: this._clock.now() };
      return;
    }
    state.stop = null;

    const now = Date.now();
    this.peerLastRecvMs.set(peer, this._clock.now());

    // --- stats accounting ---
    // No lost-clip count (deleted 2026-12-03): the sender's pacer skips
    // clips for a slow target by design, so a seq gap is not a loss.
    state.clipsReceived += 1;

    // Jitter: EWMA of |inter-arrival - nominal cadence|, where the
    // nominal cadence is this clip's actual span (n × p — at very low
    // fps a clip is longer than CLIP_TARGET_MS because frame count is
    // floored at 1). alpha = 0.2 — slightly faster smoothing than
    // voice's 0.1 because video clips are far slower so we have fewer
    // samples per second to integrate.
    if (state.lastArrivalMs > 0) {
      const interval = now - state.lastArrivalMs;
      const nominalMs = payload.n * payload.p;
      const deviation = Math.abs(interval - nominalMs);
      state.jitterEwma = 0.2 * deviation + 0.8 * state.jitterEwma;
    }
    state.lastArrivalMs = now;

    // Transit time: how long the signal took from the sender's send to
    // the receiver's receiveFrame. Both Date.now() values are wall-clock —
    // on the same machine the clocks are identical so this is
    // approximately the message channel's routing latency. EWMA at
    // alpha = 0.2.
    const transit = now - payload.ts;
    state.transitEwma = state.transitEwma === 0
      ? transit
      : 0.2 * transit + 0.8 * state.transitEwma;

    state.lastSeq = payload.seq;

    const bytes = base64ToBytes(payload.data);
    state.bytesReceived += bytes.byteLength;
    // The chunk is exactly the sender's `body`, the basis of its send
    // timings; the decoded JPEG is about 3/4 of it (second review F1).
    this._recordArrival(peer, chunk.length, transit, payload.seq);
    // A clip that waited in a queue is counted and acknowledged but not
    // shown (D7): showing it puts the picture seconds behind the voice.
    // An assembled frame is judged by when its FIRST part arrived: its own
    // parts' transits are in the window, so its last part, compared with
    // them, would make any frame whose parts take over
    // FILMSTRIP_STALE_DISPLAY_MS to cross stale (pinned in
    // filmstrip-chunk-carrier.test.ts, "a frame whose parts span the
    // inactivity TTL").
    const rxWindow = this._rxWindows.get(peer);
    const stale =
      rxWindow !== undefined &&
      clipStaleMs(rxWindow, transit - assemblySpanMs) > FILMSTRIP_STALE_DISPLAY_MS;

    // Publish stats on a ~1 s cadence (one window per ~fps clip
    // arrivals with per-frame clips).
    if (now - state.windowStartMs >= 1000 && this.host) {
      const elapsedMs = now - state.windowStartMs;
      const kbps = (state.bytesReceived * 8) / elapsedMs;
      const fpsActual = (state.clipsReceived * payload.n * 1000) / elapsedMs;
      const stats: VideoSignalsStats = {
        jitterMs: Math.round(state.jitterEwma * 10) / 10,
        kbps: Math.round(kbps * 10) / 10,
        fpsActual: Math.round(fpsActual * 10) / 10,
        bufferDepth:
          this.signalsVideoStats.get(peer)?.bufferDepth ?? null,
        transitMs: Math.round(state.transitEwma * 10) / 10,
        avSkewMs:
          this.signalsVideoStats.get(peer)?.avSkewMs ?? null,
      };
      this.signalsVideoStats.set(peer, stats);
      // No log line here (Presence 2026-11-23): a host's stats log reads
      // `signalsVideoStats`, replacing the per-second console line and the
      // 30 s `FilmstripRx` line.
      state.bytesReceived = 0;
      state.clipsReceived = 0;
      state.windowStartMs = now;
    }

    if (stale) {
      // Keep the last shown frame up rather than letting the inactivity
      // TTL blank the strip while clips are still arriving.
      if (state.inactivityTimer !== null) globalThis.clearTimeout(state.inactivityTimer);
      this._armInactivityTimer(peer, state);
      return;
    }
    // The cast is TypeScript's, not the runtime's: since TS 5.7 `Uint8Array`
    // is generic over `ArrayBufferLike` while `BlobPart` admits only
    // `ArrayBufferView<ArrayBuffer>`. `base64ToBytes` always allocates a
    // plain ArrayBuffer.
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));

    // Revoke prior URL after a short delay (in case any consumer is
    // mid-read on the old one).
    if (state.latest) {
      const oldUrl = state.latest.url;
      globalThis.setTimeout(() => {
        try { URL.revokeObjectURL(oldUrl); } catch {}
      }, URL_REVOKE_DELAY_MS);
    }

    const frame: FilmstripFrame = {
      url,
      width: payload.w,
      height: payload.h,
      frameCount: payload.n,
      periodMs: payload.p,
      // Legacy clips lack t0; their ts is stamped at clip end, so the
      // first frame was captured ~ (n-1) periods earlier.
      captureT0Ms: payload.t0 ?? payload.ts - (payload.n - 1) * payload.p,
    };
    state.latest = frame;
    state.shownAtMs = this._clock.now();

    // Reset the inactivity TTL on every clip arrival. If the sender
    // genuinely stops without sending an explicit stop payload (e.g.
    // tab closed unexpectedly), the timer fires (`_onReceiveInactivity`).
    if (state.inactivityTimer !== null) {
      globalThis.clearTimeout(state.inactivityTimer);
    }
    this._armInactivityTimer(peer, state);

    const subs = this.subscribers.get(peer);
    if (subs) {
      for (const cb of subs) {
        try { cb(frame); } catch (e) {
          console.error('filmstrip: subscriber callback threw', e);
        }
      }
    }
  }

  private _armInactivityTimer(peer: PeerId, state: PeerFilmstripState): void {
    state.inactivityTimer = globalThis.setTimeout(() => {
      this._onReceiveInactivity(peer);
    }, RECEIVE_INACTIVITY_TTL_MS);
  }

  /**
   * No clip for `RECEIVE_INACTIVITY_TTL_MS`. If the host still expects
   * video from the peer (`FilmstripHost.videoExpected`), the last frame
   * stays up: the sender's pacer sends a slow target a clip only now and
   * then, and a blank tile between two clips reads as a camera that went
   * off (spec `2026-12-03-filmstrip-rate-ceiling-design.md`, D7). The
   * receive state is reset all the same, so a sender that restarted its
   * numbering is shown, and the timer is armed again, so the frame goes
   * within one TTL of the host's answer turning false. A host without the
   * member, or one whose callback throws, gets the clear.
   */
  private _onReceiveInactivity(peer: PeerId): void {
    const state = this.peers.get(peer);
    if (!state) return;
    state.inactivityTimer = null;
    let expected = false;
    try {
      expected = this.host?.videoExpected?.(peer) === true;
    } catch {
      expected = false;
    }
    if (!expected || state.latest === null) {
      this._clearPeerDisplay(peer);
      return;
    }
    this._resetPeerReceiveState(peer);
    this._armInactivityTimer(peer, state);
  }

  /**
   * Everything `_clearPeerDisplay` resets except the frame on screen, its
   * age, the chunk assembly and the subscriber notification: the feedback
   * window, the seq and stop tracking, the jitter and transit averages,
   * the stats window and the published stats row. The assembly is kept so
   * a frame still crossing when the hold fires can complete; its own TTL
   * and cap (`FILMSTRIP_ASSEMBLY_TTL_MS`, `FILMSTRIP_ASSEMBLY_MAX_CLIPS`)
   * bound it.
   */
  private _resetPeerReceiveState(peer: PeerId): void {
    // A gap ends the feedback window too (second review F6).
    this._rxWindows.delete(peer);
    this._clearRxIdleTimer(peer);
    const state = this.peers.get(peer);
    if (!state) return;
    state.lastSeq = 0;
    state.stop = null;
    state.lastArrivalMs = 0;
    state.jitterEwma = 0;
    state.transitEwma = 0;
    state.bytesReceived = 0;
    state.clipsReceived = 0;
    state.windowStartMs = Date.now();
    // Drop the published stats so a stats surface hides its video row.
    this.signalsVideoStats.delete(peer);
  }

  /**
   * How long the frame on screen for `peer` has been there, on the host
   * clock. Null with no frame. Paint, NOT liveness.
   */
  shownFrameAgeMs(peer: PeerId): number | null {
    const at = this.peers.get(peer)?.shownAtMs ?? null;
    return at === null ? null : Math.max(0, this._clock.now() - at);
  }

  /**
   * Clear the receiver-side display state for a peer and notify
   * subscribers with `null`. Called on explicit stop payloads and on
   * inactivity TTL.
   *
   * Also resets seq + jitter tracking so that when the sender restarts
   * its numbering (a 0.1.0 sender resets `seq` to 0 in stopCapture; this
   * one at `bind`), incoming clips with
   * seq=0,1,2,… aren't dropped by the dedup check
   * `payload.seq <= state.lastSeq`. Stats counters are reset too so the
   * first new window doesn't include a phantom 1-second gap left over
   * from the stop.
   */
  private _clearPeerDisplay(peer: PeerId): void {
    this._resetPeerReceiveState(peer);
    const state = this.peers.get(peer);
    if (!state) return;
    state.assembly = emptyAssembly();
    if (state.inactivityTimer !== null) {
      globalThis.clearTimeout(state.inactivityTimer);
      state.inactivityTimer = null;
    }
    if (state.latest) {
      const oldUrl = state.latest.url;
      globalThis.setTimeout(() => {
        try { URL.revokeObjectURL(oldUrl); } catch {}
      }, URL_REVOKE_DELAY_MS);
      state.latest = null;
    }
    state.shownAtMs = null;

    const subs = this.subscribers.get(peer);
    if (subs) {
      for (const cb of subs) {
        try { cb(null); } catch (e) {
          console.error('filmstrip: subscriber callback threw on clear', e);
        }
      }
    }
  }

  /**
   * Subscribe to filmstrip frames for a specific peer. The callback fires
   * once with the latest frame (if any) at subscribe time, and again on
   * every subsequent receive. Returns an unsubscribe function.
   */
  subscribe(
    peer: PeerId,
    callback: (frame: FilmstripFrame | null) => void,
  ): () => void {
    let set = this.subscribers.get(peer);
    if (!set) {
      set = new Set();
      this.subscribers.set(peer, set);
    }
    set.add(callback);
    const state = this.peers.get(peer);
    if (state?.latest) {
      try { callback(state.latest); } catch (e) {
        console.error('filmstrip: replay subscriber callback threw', e);
      }
    }
    return () => {
      const s = this.subscribers.get(peer);
      if (!s) return;
      s.delete(callback);
      if (s.size === 0) this.subscribers.delete(peer);
    };
  }

  /** Most recently received filmstrip for a peer, or null. */
  getLatest(peer: PeerId): FilmstripFrame | null {
    return this.peers.get(peer)?.latest ?? null;
  }
}
