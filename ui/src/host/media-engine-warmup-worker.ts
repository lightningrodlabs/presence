/**
 * The worker half of `media-engine-warmup.ts`. One WebCodecs query makes
 * WebKitGTK start GStreamer on this worker's thread; the answer itself is
 * not used.
 */
self.onmessage = async () => {
  let ok = false;
  try {
    const g = self as unknown as { AudioDecoder?: { isConfigSupported(c: unknown): Promise<{ supported?: boolean }> } };
    if (g.AudioDecoder) {
      ok = !!(await g.AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 })).supported;
    }
  } catch {
    // Nothing to warm: the main thread starts GStreamer when it needs it.
  }
  (self as unknown as { postMessage(m: unknown): void }).postMessage({ ok });
};
