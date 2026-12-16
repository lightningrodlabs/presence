/**
 * Portable filmstrip capture pump (design spec decision 5): camera track →
 * an unseen one-pixel `<video>` element → `createImageBitmap` at the sample
 * period. This REPLACES Presence's `MediaStreamTrackProcessor` +
 * transferred-`ReadableStream` pump (`video-filmstrip.ts`'s
 * `_sendTrackToWorker`), which WebKitGTK does not implement.
 *
 * An `ImageBitmap` — not a stream — is what crosses into the worker, so the
 * worker's protocol is one `frame` message per sample.
 *
 * Timer-driven: a tick samples whatever frame the element shows, so the
 * rate change of the carrier's rate policy is one `setPeriod` call. For that
 * reason Presence's `filmstrip-sampling-policy.ts` (`decideSample`, which
 * schedules samples on frame ARRIVALS in its worker and fixed samples being
 * held back up to a whole period after a rate change) is not ported: that
 * defect cannot arise here.
 *
 * Constrains: src/filmstrip-carrier.ts (its only caller in this package).
 */

/**
 * Injectable interval timers. The default is `globalThis`, so production
 * uses the platform timers and a test can install fake ones (the lookup
 * happens at call time).
 */
export interface SamplerTimers {
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/**
 * How long `start` waits for the `<video>` to begin playing before
 * it gives up and resolves false. It serves capture start only — it is NOT
 * a liveness predicate, and nothing reads it once sampling runs.
 *
 * `play()` on a MediaStream element settles when the first frame arrives.
 * A camera that opens and then never delivers a frame leaves it pending for
 * ever: WebKitGTK 2.52 does that to a camera whose first V4L2 format is a
 * DMABuf one (testbed/README.md, "Cameras WebKitGTK cannot read"). Without
 * this bound `FilmstripCarrier.startCapture` never returned and the camera
 * stayed open behind a pump that would never produce a frame.
 */
export const FILMSTRIP_PLAY_TIMEOUT_MS = 5000;

export class FilmstripSampler {
  private video: HTMLVideoElement | null = null;

  /**
   * The live interval id. Typed off `setInterval` itself rather than as
   * `number` because the package typechecks with and without the Node
   * globals in scope (the test config pulls them in via vitest).
   */
  private timer: ReturnType<typeof globalThis.setInterval> | null = null;

  private periodMs = 167;

  /**
   * True while a `createImageBitmap` is in flight — a tick that lands on a
   * busy sampler is skipped rather than queued, so a slow capture cannot
   * build a backlog.
   */
  private busy = false;

  private onSample: ((bitmap: ImageBitmap, t0: number) => void) | null = null;

  /**
   * Ends the wait of a `start` that has not settled yet. Set while `start`
   * awaits the first frame, called by `stop()`.
   */
  private pendingCancel: (() => void) | null = null;

  /**
   * Why the last `start` resolved false, and the element's `readyState`
   * when it gave up (null where no element was made). Null after a start
   * that played. For the caller's log only: nothing here reads it.
   */
  lastStartFailure: {
    why: 'unsupported' | 'refused' | 'timeout' | 'cancelled';
    readyState: number | null;
    /** The track's `readyState` and `muted`, and the page's
     *  `visibilityState` and `hasFocus()`, when the start gave up. */
    track?: string;
    muted?: boolean;
    page?: string;
    focused?: boolean;
  } | null = null;

  /**
   * Open the track in an unseen `<video>` and start sampling it every
   * `periodMs`. Resolves false (never rejects) when the environment cannot
   * sample, the element refuses to play, it has not started playing after
   * `FILMSTRIP_PLAY_TIMEOUT_MS`, or `stop()` (or another `start`) was called
   * during the wait — the caller's failure arm is what releases the camera
   * handle, and a rejection or a hang would skip it. The wait always runs on
   * `timers` (the platform's by default), never on a host clock.
   */
  async start(
    track: MediaStreamTrack,
    periodMs: number,
    onSample: (bitmap: ImageBitmap, t0: number) => void,
    timers: SamplerTimers = globalThis
  ): Promise<boolean> {
    if (typeof document === 'undefined' || !globalThis.createImageBitmap) {
      console.error('filmstrip: needs a document and createImageBitmap');
      this.lastStartFailure = { why: 'unsupported', readyState: null };
      return false;
    }
    this.stop(timers);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    // In the page, unseen, BEFORE `play()`: WebKitGTK 2.52 suspends a muted
    // video that is not in the viewport ("Muted video player not visible in
    // viewport", then "Play (state change saved due to suspend)" in its
    // GStreamer log), so a detached element's `play()` never settled and the
    // sampler timed out on a camera that was delivering frames (stand-alone
    // app, 2026-12-11). Becoming visible after `play()` did not resume it.
    // One transparent pixel counts as visible; no browser this runs in
    // refuses a muted, attached element.
    Object.assign(v.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '1px',
      height: '1px',
      opacity: '0',
      pointerEvents: 'none',
    });
    document.body?.appendChild(v);
    v.srcObject = new MediaStream([track]);
    // One settle for the four ways the wait can end. `stop()` (and so a
    // second `start`, which stops first) cancels through `pendingCancel`:
    // without that a `stop()` during the wait was a no-op, and when
    // `play()` then resolved the sampler armed an interval on a capture
    // its owner had already torn down.
    let p: Promise<void>;
    try {
      // `Promise.resolve`: an engine whose `play()` returns nothing still
      // counts as playing, as it did under a bare `await`.
      p = Promise.resolve(v.play());
    } catch (e) {
      p = Promise.reject(e);
    }
    const outcome = await new Promise<'playing' | 'refused' | 'timeout' | 'cancelled'>(resolve => {
      let done = false;
      const finish = (o: 'playing' | 'refused' | 'timeout' | 'cancelled'): void => {
        if (done) return;
        done = true;
        timers.clearTimeout(giveUp);
        if (this.pendingCancel === cancel) this.pendingCancel = null;
        resolve(o);
      };
      const cancel = (): void => finish('cancelled');
      const giveUp = timers.setTimeout(() => finish('timeout'), FILMSTRIP_PLAY_TIMEOUT_MS);
      this.pendingCancel = cancel;
      p.then(
        () => finish('playing'),
        e => {
          // A rejection after the wait already ended (the element was
          // released on timeout or cancel) is expected, not a diagnosis.
          if (!done) console.error('filmstrip: video.play failed', e);
          finish('refused');
        }
      );
    });
    if (outcome !== 'playing') {
      // Before the release below: `srcObject = null` resets it.
      this.lastStartFailure = {
        why: outcome,
        readyState: v.readyState ?? null,
        track: track.readyState,
        muted: track.muted,
        page: document.visibilityState,
        focused: typeof document.hasFocus === 'function' ? document.hasFocus() : undefined,
      };
      if (outcome === 'timeout') {
        console.error(
          `filmstrip: video.play did not start within ${FILMSTRIP_PLAY_TIMEOUT_MS} ms (the camera delivered no frame)`
        );
      }
      // Release the element on every failure: a late first frame must not
      // leave a playing <video> nobody samples.
      try { v.pause(); } catch {}
      v.srcObject = null;
      v.remove();
      return false;
    }
    this.lastStartFailure = null;
    this.video = v;
    this.periodMs = periodMs;
    this.onSample = onSample;
    this.timer = timers.setInterval(() => this._tick(), this.periodMs);
    return true;
  }

  /** Re-arm the running interval at a new period. No-op when not started. */
  setPeriod(ms: number, timers: SamplerTimers = globalThis): void {
    this.periodMs = ms;
    if (this.timer === null) return;
    timers.clearInterval(this.timer);
    this.timer = timers.setInterval(() => this._tick(), this.periodMs);
  }

  /**
   * Device change: re-point the SAME element at the new track. The interval,
   * the period and the callback all continue uninterrupted.
   */
  replaceTrack(track: MediaStreamTrack): void {
    if (!this.video) return;
    this.video.srcObject = new MediaStream([track]);
    this.video.play().catch(() => {});
  }

  stop(timers: SamplerTimers = globalThis): void {
    this.pendingCancel?.();
    if (this.timer !== null) {
      timers.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video.remove();
      this.video = null;
    }
    this.onSample = null;
    this.busy = false;
  }

  private _tick(): void {
    if (this.busy || !this.video || this.video.videoWidth === 0) return;
    const onSample = this.onSample;
    if (!onSample) return;
    this.busy = true;
    // Wall clock, deliberately: `t0` is the cross-carrier sender timebase
    // that voice frames stamp as `wts` (see FilmstripClipPayload.t0).
    const t0 = Date.now();
    createImageBitmap(this.video).then(
      b => {
        this.busy = false;
        onSample(b, t0);
      },
      () => {
        this.busy = false;
      }
    );
  }
}
