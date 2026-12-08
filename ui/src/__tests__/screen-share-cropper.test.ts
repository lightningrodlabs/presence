import { describe, it, expect, vi } from 'vitest';
import {
  ScreenShareCropper,
  browserScreenCropDeps,
  type CropFrame,
  type ScreenCropDeps,
} from '../screen-share-crop';
import type { PixelRect } from '../screen-share-crop';

interface FakeFrame extends CropFrame {
  closed: boolean;
  cropped?: PixelRect;
}

const frame = (w = 1000, h = 500): FakeFrame => ({
  visibleRect: { x: 0, y: 0, width: w, height: h },
  closed: false,
  close() {
    this.closed = true;
  },
});

function setup(opts: { throwOnCrop?: boolean } = {}) {
  let push!: (f: FakeFrame) => void;
  let end!: () => void;
  const readable = new ReadableStream<CropFrame>({
    start(c) {
      push = (f) => c.enqueue(f);
      end = () => c.close();
    },
  });
  const written: FakeFrame[] = [];
  const writable = new WritableStream<CropFrame>({
    write(f) {
      written.push(f as FakeFrame);
    },
  });
  const genTrack = { stop: vi.fn() } as unknown as MediaStreamTrack;
  const raw = { stop: vi.fn() } as unknown as MediaStreamTrack;
  const stream = {} as MediaStream;
  const createStream = vi.fn((_t: MediaStreamTrack[]) => stream);
  const deps: ScreenCropDeps = {
    createProcessor: () => ({ readable }),
    createGenerator: () => ({ track: genTrack, writable }),
    cropFrame: (_f, rect) => {
      if (opts.throwOnCrop) throw new Error('boom');
      return { ...frame(), visibleRect: rect, cropped: rect } as FakeFrame;
    },
    createStream,
  };
  const cropper = new ScreenShareCropper(raw, deps);
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { cropper, push, end, written, genTrack, raw, createStream, stream, settle };
}

describe('ScreenShareCropper', () => {
  it('passes frames through with no area', async () => {
    const s = setup();
    const fs = [frame(), frame(), frame()];
    fs.forEach(s.push);
    await s.settle();
    expect(s.written).toEqual(fs);
    expect(s.written.every((f, i) => f === fs[i])).toBe(true);
    expect(fs.some((f) => f.closed)).toBe(false);
  });

  it('crops after setArea', async () => {
    const s = setup();
    s.cropper.setArea({ x: 0, y: 0, width: 0.5, height: 0.5 });
    const f = frame(1000, 500);
    s.push(f);
    await s.settle();
    expect(s.written).toHaveLength(1);
    expect(s.written[0].visibleRect).toEqual({ x: 0, y: 0, width: 500, height: 250 });
    expect(f.closed).toBe(true);
  });

  it('setArea(null) returns to pass-through', async () => {
    const s = setup();
    s.cropper.setArea({ x: 0, y: 0, width: 0.5, height: 0.5 });
    expect(s.cropper.area).not.toBeNull();
    s.cropper.setArea(null);
    expect(s.cropper.area).toBeNull();
    const f = frame();
    s.push(f);
    await s.settle();
    expect(s.written[0]).toBe(f);
    expect(f.closed).toBe(false);
  });

  it('stream holds the generator track only', () => {
    const s = setup();
    expect(s.createStream).toHaveBeenCalledTimes(1);
    expect(s.createStream).toHaveBeenCalledWith([s.genTrack]);
    expect(s.cropper.stream).toBe(s.stream);
    expect(s.cropper.rawTrack).toBe(s.raw);
  });

  it('stop ends both tracks and the pipe', async () => {
    const s = setup();
    s.cropper.stop();
    expect(s.raw.stop).toHaveBeenCalled();
    expect(s.genTrack.stop).toHaveBeenCalled();
    const f = frame();
    s.push(f);
    await s.settle();
    expect(s.written).toHaveLength(0);
    expect(f.closed).toBe(true);
  });

  it('a cropFrame that throws passes the frame through', async () => {
    const s = setup({ throwOnCrop: true });
    s.cropper.setArea({ x: 0, y: 0, width: 0.5, height: 0.5 });
    const a = frame();
    const b = frame();
    s.push(a);
    s.push(b);
    await s.settle();
    expect(s.written).toEqual([a, b]);
    expect(a.closed).toBe(false);
  });
});

describe('browserScreenCropDeps', () => {
  it('is null without the browser APIs', () => {
    expect(browserScreenCropDeps()).toBeNull();
  });
});
