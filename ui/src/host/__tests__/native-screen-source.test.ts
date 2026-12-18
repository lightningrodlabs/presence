import { describe, expect, it } from 'vitest';
import { FILMSTRIP_PLAY_TIMEOUT_MS } from '@lightningrodlabs/signals-media';
import { ManualClock } from '../../clock.testing';
import type { StandaloneBridge } from '../standalone-host';
import {
  describeNativeCaptureError,
  effectiveSpec,
  NATIVE_ENDED_BEFORE_FIRST_DETAIL,
  NATIVE_NO_FRAME_DETAIL,
  NativeScreenSource,
  NATIVE_PREVIEW_SPEC,
  parseFrameHeader,
  type NativeSpec,
} from '../native-screen-source';

function frame(seq: number, repeat = false, w = 1280, h = 800): ArrayBuffer {
  const b = new Uint8Array(12);
  const v = new DataView(b.buffer);
  b[0] = 1;
  b[1] = repeat ? 1 : 0;
  v.setUint16(2, w, true);
  v.setUint16(4, h, true);
  v.setUint32(6, seq, true);
  b[10] = 0x78;
  b[11] = 0x79;
  return b.buffer;
}

/** A bridge whose `next_frame` calls wait until the test pushes a frame or an end. */
function fake(startReject?: unknown, opts: { bad?: boolean; gateFirstSpec?: boolean; specFails?: number } = {}) {
  let specCalls = 0;
  let specFails = opts.specFails ?? 0;
  let serverSpec: unknown = null;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>(r => { releaseGate = r; });
  let badCalls = 0;
  const calls: { cmd: string; args: any }[] = [];
  let open = 0;
  let maxOpen = 0;
  let waiter: { resolve: (b: ArrayBuffer) => void; reject: (e: unknown) => void } | null = null;
  const queue: Array<ArrayBuffer | { err: unknown }> = [];
  const pump = () => {
    if (!waiter || queue.length === 0) return;
    const w = waiter;
    waiter = null;
    const item = queue.shift()!;
    if ('err' in (item as object) && !(item instanceof ArrayBuffer)) w.reject((item as any).err);
    else w.resolve(item as ArrayBuffer);
  };
  const bridge: StandaloneBridge = {
    async invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === 'screen_capture_start') {
        if (startReject) throw startReject;
        return { id: 5, width: 1920, height: 1080, format: 'BGRx', sourceType: 'monitor' };
      }
      if (cmd === 'screen_capture_set_spec') {
        const n = specCalls;
        specCalls += 1;
        if (specFails > 0) { specFails -= 1; throw { reason: 'failed' }; }
        if (opts.gateFirstSpec && n === 0) await gate;
        serverSpec = (args as any).spec;
        return undefined;
      }
      if (cmd === 'screen_capture_next_frame' && opts.bad) {
        // The Rust slot answers at once while it holds a seq above afterSeq.
        badCalls += 1;
        if (badCalls > 50) throw { reason: 'ended' };
        return new ArrayBuffer(4);
      }
      if (cmd === 'screen_capture_next_frame') {
        open += 1;
        maxOpen = Math.max(maxOpen, open);
        try {
          return await new Promise<ArrayBuffer>((resolve, reject) => {
            waiter = { resolve, reject };
            pump();
          });
        } finally {
          open -= 1;
        }
      }
      return undefined;
    },
  };
  return {
    bridge,
    calls,
    maxOpen: () => maxOpen,
    push: (b: ArrayBuffer) => { queue.push(b); pump(); },
    serverSpec: () => serverSpec,
    releaseGate: () => releaseGate(),
    badCalls: () => badCalls,
    fail: (err: unknown) => { queue.push({ err }); pump(); },
    end: () => { queue.push({ err: { reason: 'ended' } }); pump(); },
    count: (cmd: string) => calls.filter(c => c.cmd === cmd).length,
  };
}
const tick = () => new Promise(r => setTimeout(r, 0));

describe('effectiveSpec', () => {
  const carrier: NativeSpec = { periodMs: 250, maxSide: 1280, jpegQuality: 0.7 };
  it('is the preview with no carrier and the carrier unchanged otherwise', () => {
    expect(effectiveSpec(NATIVE_PREVIEW_SPEC, null)).toEqual(NATIVE_PREVIEW_SPEC);
    expect(effectiveSpec(NATIVE_PREVIEW_SPEC, carrier)).toEqual(carrier);
  });
});

describe('parseFrameHeader', () => {
  it('parses the bytes of the Rust header test', () => {
    const bytes = new Uint8Array([1, 1, 0x00, 0x05, 0x20, 0x03, 7, 0, 0, 0, 0x78, 0x79]).buffer;
    const f = parseFrameHeader(bytes)!;
    expect({ w: f.w, h: f.h, seq: f.seq, repeat: f.repeat }).toEqual({ w: 1280, h: 800, seq: 7, repeat: true });
    expect([...new Uint8Array(f.jpeg)]).toEqual([0x78, 0x79]);
  });
  it('refuses another version and short input', () => {
    const v2 = new Uint8Array([2, 1, 0, 5, 0x20, 3, 7, 0, 0, 0, 1]).buffer;
    expect(parseFrameHeader(v2)).toBeNull();
    expect(parseFrameHeader(new ArrayBuffer(9))).toBeNull();
  });
});

describe('NativeScreenSource.open', () => {
  it('starts at the preview spec and resolves on the first frame', async () => {
    const f = fake();
    const p = NativeScreenSource.open(f.bridge, new ManualClock());
    await tick();
    expect(f.calls[0]).toEqual({ cmd: 'screen_capture_start', args: { spec: NATIVE_PREVIEW_SPEC } });
    f.push(frame(1));
    const src = await p;
    expect(src.sourceType).toBe('monitor');
    expect(src.latest()?.w).toBe(1280);
    src.close();
  });

  it('passes a cancelled rejection through', async () => {
    const f = fake({ reason: 'cancelled' });
    await expect(NativeScreenSource.open(f.bridge, new ManualClock())).rejects.toEqual({ reason: 'cancelled' });
  });

  it('with no frame in time stops the session and rejects failed', async () => {
    const f = fake();
    const clock = new ManualClock();
    const p = NativeScreenSource.open(f.bridge, clock);
    const assertion = expect(p).rejects.toMatchObject({ reason: 'failed' });
    await tick();
    clock.advance(FILMSTRIP_PLAY_TIMEOUT_MS);
    await assertion;
    expect(f.count('screen_capture_stop')).toBe(1);
  });

  it('a rejection during open fails at once and stops once', async () => {
    const f = fake();
    const p = NativeScreenSource.open(f.bridge, new ManualClock());
    const assertion = expect(p).rejects.toMatchObject({ reason: 'failed' });
    await tick();
    f.fail({ reason: 'failed' });
    await assertion;
    expect(f.count('screen_capture_stop')).toBe(1);
  });

  it('negative control: a frame at 100 ms resolves', async () => {
    const f = fake();
    const clock = new ManualClock();
    const p = NativeScreenSource.open(f.bridge, clock);
    await tick();
    clock.advance(100);
    f.push(frame(1));
    const src = await p;
    clock.advance(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(f.count('screen_capture_stop')).toBe(0);
    src.close();
  });
});

describe('NativeScreenSource frames and spec', () => {
  async function opened() {
    const f = fake();
    const p = NativeScreenSource.open(f.bridge, new ManualClock());
    await tick();
    f.push(frame(1));
    const src = await p;
    await tick();
    return { f, src };
  }

  it('delivers to the carrier and tile, afterSeq follows, one call open', async () => {
    const { f, src } = await opened();
    const carrier: unknown[] = [];
    const tile: unknown[] = [];
    src.subscribe(c => tile.push(c.repeat));
    await src.start({ periodMs: 500, side: 1280, geometry: 'fit', jpegQuality: 0.6 }, c => carrier.push(c.w));
    f.push(frame(2, true));
    await tick();
    f.push(frame(3));
    await tick();
    expect(carrier).toEqual([1280, 1280]);
    expect(tile).toEqual([true, false]);
    const afters = f.calls.filter(c => c.cmd === 'screen_capture_next_frame').map(c => c.args.afterSeq);
    expect(afters).toEqual([0, 1, 2, 3]);
    expect(f.maxOpen()).toBe(1);
    src.close();
  });

  it('calls set_spec only when the effective spec changes', async () => {
    const { f, src } = await opened();
    const n = () => f.count('screen_capture_set_spec');
    await src.start({ periodMs: 500, side: 1280, geometry: 'fit', jpegQuality: 0.6 }, () => {});
    expect(n()).toBe(1);
    src.setRate(500, 1280);
    src.setRate(1000, 1280);
    await tick();
    expect(n()).toBe(2);
    src.stop();
    await tick();
    expect(n()).toBe(3);
    expect(f.calls.filter(c => c.cmd === 'screen_capture_set_spec').pop()!.args.spec).toEqual(NATIVE_PREVIEW_SPEC);
    src.stop();
    await tick();
    expect(n()).toBe(3);
    src.close();
  });

  it('a carrier stop does not stop the session; close does, once', async () => {
    const { f, src } = await opened();
    await src.start({ periodMs: 500, side: 1280, geometry: 'fit', jpegQuality: 0.6 }, () => {});
    src.stop();
    expect(f.count('screen_capture_stop')).toBe(0);
    src.close();
    src.close();
    expect(f.count('screen_capture_stop')).toBe(1);
  });

  it('ended fires onEnded once and stops the loop', async () => {
    const { f, src } = await opened();
    let ended = 0;
    src.onEnded = () => { ended += 1; };
    f.end();
    await tick();
    await tick();
    expect(ended).toBe(1);
    const calls = f.count('screen_capture_next_frame');
    await tick();
    expect(f.count('screen_capture_next_frame')).toBe(calls);
    src.close();
    expect(ended).toBe(1);
    expect(f.count('screen_capture_stop')).toBe(0);
  });

  it('a rejection other than ended stops the session once and fires onEnded once', async () => {
    const { f, src } = await opened();
    let ended = 0;
    src.onEnded = () => { ended += 1; };
    f.fail({ reason: 'failed' });
    await tick();
    await tick();
    expect(ended).toBe(1);
    expect(f.count('screen_capture_stop')).toBe(1);
    src.close();
    expect(f.count('screen_capture_stop')).toBe(1);
    expect(ended).toBe(1);
  });

  it('a bad header ends the session without spinning', async () => {
    const f = fake(undefined, { bad: true });
    const p = NativeScreenSource.open(f.bridge, new ManualClock());
    await expect(p).rejects.toMatchObject({ reason: 'failed' });
    expect(f.badCalls()).toBeLessThan(5);
    expect(f.count('screen_capture_stop')).toBe(1);
  });

  it('a bad header after the first frame ends the session once', async () => {
    const { f, src } = await opened();
    let ended = 0;
    src.onEnded = () => { ended += 1; };
    f.push(new ArrayBuffer(4));
    await tick();
    await tick();
    expect(ended).toBe(1);
    expect(f.count('screen_capture_stop')).toBe(1);
    src.close();
    expect(f.count('screen_capture_stop')).toBe(1);
  });

  it('set_spec invokes are ordered: the fake ends on the later spec', async () => {
    const f = fake(undefined, { gateFirstSpec: true });
    const p = NativeScreenSource.open(f.bridge, new ManualClock());
    await tick();
    f.push(frame(1));
    const src = await p;
    const specA = { periodMs: 250, side: 1280, geometry: 'fit' as const, jpegQuality: 0.6 };
    const specB = { periodMs: 500, side: 960, geometry: 'fit' as const, jpegQuality: 0.6 };
    const s1 = src.start(specA, () => {});
    src.stop();
    const s2 = src.start(specB, () => {});
    await tick();
    f.releaseGate();
    await Promise.all([s1, s2]);
    expect(f.serverSpec()).toEqual({ periodMs: 500, maxSide: 960, jpegQuality: 0.6 });
    src.close();
  });

  it('a failed start clears the carrier, and the spec is retried on the next start', async () => {
    const f = fake(undefined, { specFails: 1 });
    const p = NativeScreenSource.open(f.bridge, new ManualClock());
    await tick();
    f.push(frame(1));
    const src = await p;
    await tick();
    const got: number[] = [];
    const spec = { periodMs: 500, side: 1280, geometry: 'fit' as const, jpegQuality: 0.6 };
    expect(await src.start(spec, c => got.push(c.w))).toBe(false);
    f.push(frame(2));
    await tick();
    expect(got).toEqual([]);
    expect(await src.start(spec, c => got.push(c.w))).toBe(true);
    expect(f.serverSpec()).toEqual({ periodMs: 500, maxSide: 1280, jpegQuality: 0.6 });
    src.close();
  });
});

describe('describeNativeCaptureError (the copy of a refused native start)', () => {
  it.each([
    // The user's own Cancel in the portal dialog: no copy.
    [{ reason: 'cancelled' }, null],
    [{ reason: 'cancelled', detail: 'x' }, null],
    // A start while the previous capture is still closing.
    [{ reason: 'failed', detail: 'busy' }, 'Screen capture is still closing. Try again in a few seconds.'],
    [{ reason: 'busy' }, 'Screen capture is still closing. Try again in a few seconds.'],
    [{ reason: 'unavailable' }, 'Screen capture is not available on this desktop.'],
    [{ reason: 'unavailable', detail: 'portal text' }, 'Screen capture is not available on this desktop.'],
    [{ reason: 'failed', detail: NATIVE_NO_FRAME_DETAIL }, 'No picture arrived from the screen. Try sharing again.'],
    [
      { reason: 'failed', detail: NATIVE_ENDED_BEFORE_FIRST_DETAIL },
      'The screen capture stopped before its first picture. Try sharing again.',
    ],
    [{ reason: 'ended' }, 'The screen capture stopped before its first picture. Try sharing again.'],
    // Any other detail is not shown: it is the portal's or GStreamer's text.
    [{ reason: 'failed' }, 'Screen capture failed. Try sharing again.'],
    [{ reason: 'failed', detail: 'Window "Secret plans" went away' }, 'Screen capture failed. Try sharing again.'],
    [{ reason: 'something-new' }, 'Screen capture failed. Try sharing again.'],
  ])('%j -> %j', (e, want) => {
    expect(describeNativeCaptureError(e)).toBe(want);
  });

  it('is undefined for anything that is not a native `{ reason }` rejection', () => {
    expect(describeNativeCaptureError(new Error('Selection canceled by user'))).toBeUndefined();
    expect(describeNativeCaptureError(null)).toBeUndefined();
    expect(describeNativeCaptureError('failed')).toBeUndefined();
    expect(describeNativeCaptureError({ reason: 3 })).toBeUndefined();
  });

  it('the start rejections carry the details the copy names', async () => {
    const clock = new ManualClock();
    const { bridge } = fake();
    const opening = NativeScreenSource.open(bridge, clock).catch(e => e);
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(FILMSTRIP_PLAY_TIMEOUT_MS);
    expect(await opening).toEqual({ reason: 'failed', detail: NATIVE_NO_FRAME_DETAIL });
  });
});
