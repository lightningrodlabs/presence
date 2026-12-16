/**
 * Starts the browser's media engine off the page's main thread, once per
 * page, in the stand-alone app.
 *
 * WebKitGTK starts GStreamer lazily, on the thread of the first call that
 * needs it, and GStreamer then checks its plugin registry. The AppImage
 * mounts at a new random path on every launch, so every cached plugin
 * path is stale and GStreamer rescans all of its bundled plugins: 7.0 to
 * 7.4 s on the 2026-12-14 test machine. Before this module, the first
 * call was `ondevicechange` or `enumerateDevices` at a room's start, on the
 * main thread, and the room drew nothing for those seconds. A WebCodecs
 * query from a worker starts GStreamer on the worker's thread instead
 * (measured: main-thread timer gap 28 ms during the scan, and
 * `enumerateDevices` 21 ms after it). In Chromium and on macOS the query is
 * cheap and changes nothing.
 */
export interface WarmupWorker {
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

/** A warm-up over `createWorker`. Returns true when it started a worker. */
export function createMediaEngineWarmup(createWorker: () => WarmupWorker | null): () => boolean {
  let started = false;
  return () => {
    if (started) return false;
    started = true;
    let worker: WarmupWorker | null;
    try {
      worker = createWorker();
    } catch {
      return false;
    }
    if (!worker) return false;
    const w = worker;
    const end = () => w.terminate();
    w.onmessage = end;
    w.onerror = end;
    w.postMessage('warm');
    return true;
  };
}

/** The page's one warm-up. The worker ships as its own file, which the
 *  release CSP (`script-src 'self'`) allows. */
export const warmMediaEngine = createMediaEngineWarmup(() =>
  typeof Worker === 'function'
    ? (new Worker(new URL('./media-engine-warmup-worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as WarmupWorker)
    : null
);
