/**
 * `warmMediaEngine` (`ui/src/host/media-engine-warmup.ts`): the stand-alone
 * app starts WebKitGTK's GStreamer from a worker, once per page, so the
 * plugin scan does not run on the page's main thread at the first media
 * call of a room.
 */
import { describe, expect, it, vi } from 'vitest';
import { createMediaEngineWarmup, type WarmupWorker } from '../media-engine-warmup';

function fakeWorker() {
  const w: WarmupWorker & { posted: unknown[]; terminated: number } = {
    posted: [],
    terminated: 0,
    onmessage: null,
    onerror: null,
    postMessage(m: unknown) { this.posted.push(m); },
    terminate() { this.terminated += 1; },
  };
  return w;
}

describe('media engine warm-up', () => {
  it('starts one worker, asks it once, and ends it when it answers', () => {
    const w = fakeWorker();
    const create = vi.fn(() => w);
    const warm = createMediaEngineWarmup(create);
    expect(warm()).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.posted).toHaveLength(1);
    expect(w.terminated).toBe(0);
    w.onmessage!({ data: { ok: true } } as MessageEvent);
    expect(w.terminated).toBe(1);
  });

  it('a second call in the same page starts nothing', () => {
    const create = vi.fn(() => fakeWorker());
    const warm = createMediaEngineWarmup(create);
    warm();
    expect(warm()).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('a worker that fails is ended, and a page with no worker support does not throw', () => {
    const w = fakeWorker();
    const warm = createMediaEngineWarmup(() => w);
    warm();
    w.onerror!(new Event('error'));
    expect(w.terminated).toBe(1);

    const throwing = createMediaEngineWarmup(() => { throw new Error('no Worker'); });
    expect(throwing()).toBe(false);
    const absent = createMediaEngineWarmup(() => null);
    expect(absent()).toBe(false);
  });
});
