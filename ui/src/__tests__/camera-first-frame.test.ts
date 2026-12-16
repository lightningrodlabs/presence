// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { awaitFirstFrame, CAMERA_FIRST_FRAME_TIMEOUT_MS } from '../camera-first-frame';
import { ManualClock } from '../clock.testing';

/**
 * jsdom has no MediaStream and its `play()` is not implemented, so both are
 * stubbed: the test decides how `play()` settles, which is the one piece of
 * evidence `awaitFirstFrame` reads.
 */
describe('awaitFirstFrame', () => {
  const realPlay = HTMLMediaElement.prototype.play;

  function stub(play: () => Promise<void>): void {
    (globalThis as { MediaStream?: unknown }).MediaStream = class {
      constructor(public tracks: unknown[]) {}
    };
    HTMLMediaElement.prototype.play = play;
    HTMLMediaElement.prototype.pause = () => {};
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      configurable: true,
      writable: true,
      value: null,
    });
  }

  afterEach(() => {
    HTMLMediaElement.prototype.play = realPlay;
    delete (globalThis as { MediaStream?: unknown }).MediaStream;
  });

  const track = (readyState = 'live') => ({ readyState }) as unknown as MediaStreamTrack;

  it('play() settles: frame, and the probe element is gone', async () => {
    stub(async () => {});
    const clock = new ManualClock(0);
    expect(await awaitFirstFrame(track(), clock)).toBe('frame');
    expect(document.querySelectorAll('video').length).toBe(0);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('play() never settles: no-frame after the timeout, not before', async () => {
    stub(() => new Promise<void>(() => {}));
    const clock = new ManualClock(0);
    let outcome: string | undefined;
    const p = awaitFirstFrame(track(), clock).then(o => (outcome = o));
    await Promise.resolve();
    expect(document.querySelectorAll('video').length).toBe(1);
    clock.advance(CAMERA_FIRST_FRAME_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(outcome).toBeUndefined();
    clock.advance(1);
    await p;
    expect(outcome).toBe('no-frame');
    expect(document.querySelectorAll('video').length).toBe(0);
  });

  it('the engine refuses to play: unknown (the camera is not failed)', async () => {
    stub(async () => {
      throw new Error('NotAllowedError');
    });
    expect(await awaitFirstFrame(track(), new ManualClock(0))).toBe('unknown');
  });

  it('play() rejects because the track ended: no-frame', async () => {
    stub(async () => {
      throw new Error('AbortError');
    });
    expect(await awaitFirstFrame(track('ended'), new ManualClock(0))).toBe('no-frame');
  });
});
