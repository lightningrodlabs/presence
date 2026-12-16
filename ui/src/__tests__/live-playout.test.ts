/**
 * LivePlayout: schedules received live audio blocks on the audio clock
 * with `decidePlayout`. The fake context records each source's `start`
 * time and whether it was connected to the destination.
 */
import { describe, expect, it } from 'vitest';

import {
  LIVE_PLAYOUT_DRIFT_S,
  LIVE_PLAYOUT_JITTER_S,
  LivePlayout,
} from '../live-playout';

class FakeSource {
  buffer: FakeBuffer | null = null;
  connectedTo: unknown[] = [];
  starts: number[] = [];
  connect(node: unknown): void {
    this.connectedTo.push(node);
  }
  start(at: number): void {
    this.starts.push(at);
  }
}

class FakeBuffer {
  data: Float32Array;
  constructor(
    public channels: number,
    public length: number,
    public sampleRate: number,
  ) {
    this.data = new Float32Array(length);
  }
  copyToChannel(src: Float32Array, channel: number): void {
    expect(channel).toBe(0);
    this.data.set(src);
  }
}

class FakeCtx {
  currentTime = 10;
  destination = { name: 'destination' };
  sources: FakeSource[] = [];
  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    return new FakeBuffer(channels, length, sampleRate);
  }
  createBufferSource(): FakeSource {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }
}

const block = (v = 0.1): Float32Array => new Float32Array(960).fill(v);

function make() {
  const ctx = new FakeCtx();
  const playout = new LivePlayout(() => ctx as unknown as AudioContext);
  return { ctx, playout };
}

describe('LivePlayout', () => {
  it('schedules three blocks in a row 20 ms apart, the first at now plus the jitter', () => {
    const { ctx, playout } = make();
    for (let i = 0; i < 3; i++) playout.play('a', block());
    const starts = ctx.sources.map(s => s.starts[0]);
    expect(starts[0]).toBeCloseTo(10 + LIVE_PLAYOUT_JITTER_S, 9);
    expect(starts[1] - starts[0]).toBeCloseTo(0.02, 9);
    expect(starts[2] - starts[1]).toBeCloseTo(0.02, 9);
    expect(ctx.sources.every(s => s.connectedTo[0] === ctx.destination)).toBe(true);
  });

  it('copies the block: a later change of the caller buffer does not reach the audio buffer', () => {
    const { ctx, playout } = make();
    const b = block(0.5);
    playout.play('a', b);
    b.fill(0);
    expect(ctx.sources[0].buffer!.data[0]).toBeCloseTo(0.5, 6);
    expect(ctx.sources[0].buffer!.sampleRate).toBe(48000);
    expect(ctx.sources[0].buffer!.channels).toBe(1);
  });

  it('a muted peer plays into nothing, and stays muted when its audio starts later', () => {
    const { ctx, playout } = make();
    playout.setMuted('a', true);
    playout.play('a', block());
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0].starts).toHaveLength(1);
    expect(ctx.sources[0].connectedTo).toEqual([]);
    playout.setMuted('a', false);
    playout.play('a', block());
    expect(ctx.sources[1].connectedTo[0]).toBe(ctx.destination);
  });

  it('a muted peer keeps its meter level, with nothing connected to the destination', () => {
    const { ctx, playout } = make();
    playout.setMuted('a', true);
    playout.play('a', block(0.9));
    expect(playout.level('a')).toBeCloseTo(0.9, 6);
    expect(ctx.sources[0].connectedTo).toEqual([]);
  });

  it('negative control: an unmuted peer is connected', () => {
    const { ctx, playout } = make();
    playout.play('b', block());
    expect(ctx.sources[0].connectedTo).toHaveLength(1);
  });

  it('level is the peak of the last block, and undefined before any block', () => {
    const { playout } = make();
    expect(playout.level('a')).toBeUndefined();
    const b = block(0.1);
    b[7] = -0.6;
    playout.play('a', b);
    expect(playout.level('a')).toBeCloseTo(0.6, 6);
    playout.play('a', block(0.2));
    expect(playout.level('a')).toBeCloseTo(0.2, 6);
  });

  it('drop forgets the level and the schedule head', () => {
    const { ctx, playout } = make();
    playout.play('a', block());
    playout.drop('a');
    expect(playout.level('a')).toBeUndefined();
    ctx.currentTime = 10.001;
    playout.play('a', block());
    expect(ctx.sources[1].starts[0]).toBeCloseTo(10.001 + LIVE_PLAYOUT_JITTER_S, 9);
  });

  it('a head more than jitter plus drift ahead drops the block', () => {
    const { ctx, playout } = make();
    // 10 blocks at one instant push the head 0.2 s ahead of the first start.
    let played = 0;
    for (let i = 0; i < 30; i++) {
      playout.play('a', block());
      played = ctx.sources.length;
    }
    const maxAhead = LIVE_PLAYOUT_JITTER_S + LIVE_PLAYOUT_DRIFT_S;
    const last = ctx.sources[played - 1].starts[0];
    expect(last - ctx.currentTime).toBeLessThanOrEqual(maxAhead + 0.02 + 1e-9);
    expect(played).toBeLessThan(30);
  });

  it('blocks one second apart (the silent heartbeat) re-anchor with no error and no backlog', () => {
    const { ctx, playout } = make();
    const starts: number[] = [];
    for (let i = 0; i < 4; i++) {
      playout.play('a', new Float32Array(960));
      starts.push(ctx.sources[i].starts[0]);
      ctx.currentTime += 1;
    }
    expect(ctx.sources).toHaveLength(4);
    starts.forEach((at, i) => expect(at).toBeCloseTo(10 + i + LIVE_PLAYOUT_JITTER_S, 9));
  });

  it('plays nothing without an audio context, and still records the level', () => {
    const playout = new LivePlayout(() => null);
    playout.play('a', block(0.3));
    expect(playout.level('a')).toBeCloseTo(0.3, 6);
  });

  it('peers keep separate heads', () => {
    const { ctx, playout } = make();
    playout.play('a', block());
    playout.play('a', block());
    playout.play('b', block());
    expect(ctx.sources[2].starts[0]).toBeCloseTo(10 + LIVE_PLAYOUT_JITTER_S, 9);
  });
});
