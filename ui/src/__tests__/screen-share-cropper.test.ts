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

let good = false;
function setup(opts: { throwOnCrop?: boolean; onFail?: (r: string) => void; rawHint?: string } = {}) {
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
  const genTrack = { stop: vi.fn(), contentHint: '' } as unknown as MediaStreamTrack;
  const raw = { stop: vi.fn(), contentHint: opts.rawHint ?? '' } as unknown as MediaStreamTrack;
  const stream = {} as MediaStream;
  const createStream = vi.fn((_t: MediaStreamTrack[]) => stream);
  const deps: ScreenCropDeps = {
    createProcessor: () => ({ readable }),
    createGenerator: () => ({ track: genTrack, writable }),
    cropFrame: (_f, rect) => {
      if (opts.throwOnCrop && !good) throw new Error('boom');
      return { ...frame(), visibleRect: rect, cropped: rect } as FakeFrame;
    },
    createStream,
  };
  const cropper = new ScreenShareCropper(raw, deps, opts.onFail);
  good = false;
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

  it('the generator track asks for screen-content encoding when the capture has no hint', () => {
    const s = setup({ rawHint: '' });
    expect(s.genTrack.contentHint).toBe('detail');
  });

  it('the generator track keeps the capture\'s own hint', () => {
    const s = setup({ rawHint: 'text' });
    expect(s.genTrack.contentHint).toBe('text');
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

  it('a cropFrame that throws drops the frame while an area is set', async () => {
    const onFail = vi.fn();
    const s = setup({ throwOnCrop: true, onFail });
    s.cropper.setArea({ x: 0, y: 0, width: 0.5, height: 0.5 });
    const a = frame();
    const b = frame();
    s.push(a);
    s.push(b);
    await s.settle();
    expect(s.written).toHaveLength(0);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail.mock.calls[0][0]).toMatch(/^crop-threw: boom/);
    good = true;
    const c = frame();
    s.push(c);
    await s.settle();
    expect(s.written).toHaveLength(1);
    expect(s.written[0]).not.toBe(c);
    expect(c.closed).toBe(true);
  });

  it('a frame too small to crop is dropped, not sent whole', async () => {
    const onFail = vi.fn();
    const s = setup({ onFail });
    s.cropper.setArea({ x: 0, y: 0, width: 0.5, height: 0.5 });
    const f = frame(20, 20);
    s.push(f);
    await s.settle();
    expect(s.written).toHaveLength(0);
    expect(f.closed).toBe(true);
    expect(onFail).toHaveBeenCalledWith('frame-too-small 20x20');
  });
});

describe('browserScreenCropDeps', () => {
  it('is null without the browser APIs', () => {
    expect(browserScreenCropDeps()).toBeNull();
  });
});
