// The page's client (`src/host/live-media-client.ts`) against two real bridge
// processes (`crates/weave-live-bridge/examples/bridge.rs`), with Node's own
// WebSocket. Seat A publishes, seat B reads. Every wait is for a condition
// with a limit, never for a fixed time.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { liveMediaOver, type LiveSocket } from '../src/host/live-media-client.js';
import type { LiveMediaApi, LiveSession, LiveState } from '../src/host/live-media.js';

const MANIFEST = fileURLToPath(new URL('../../crates/weave-live-bridge/Cargo.toml', import.meta.url));
const WIDTH = 320;
const HEIGHT = 180;
const FRAME_BYTES = (WIDTH * HEIGHT * 3) / 2;
const LIMIT_MS = 90_000;

type Seat = { process: ChildProcess; api: LiveMediaApi };

async function startBridge(): Promise<Seat> {
  const child = spawn('cargo', ['run', '--quiet', '--manifest-path', MANIFEST, '--example', 'bridge'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout! }).once('line', resolve);
    child.once('exit', code => reject(new Error(`the bridge exited with ${code} before it printed its endpoint`)));
    child.once('error', reject);
  });
  const { url, token } = JSON.parse(line) as { url: string; token: string };
  const openSocket = (u: string) => new WebSocket(u) as unknown as LiveSocket;
  return { process: child, api: liveMediaOver({ url, token, openSocket }) };
}

async function until(what: string, done: () => boolean): Promise<void> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > LIMIT_MS) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** A frame whose luma moves with `n`, so the encoder has something to send. */
function pattern(n: number): Uint8Array {
  const data = new Uint8Array(FRAME_BYTES).fill(128);
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) data[y * WIDTH + x] = (x + y + n * 7) & 0xff;
  return data;
}

function tone(block: number): Float32Array {
  const samples = new Float32Array(960);
  for (let i = 0; i < 960; i++) samples[i] = 0.3 * Math.sin((2 * Math.PI * 440 * (block * 960 + i)) / 48_000);
  return samples;
}

/** Pushes 15 fps video and real-time audio until the returned function is called. */
function pump(session: LiveSession): () => void {
  const start = Date.now();
  let frames = 0;
  let blocks = 0;
  const timer = setInterval(() => {
    const elapsed = Date.now() - start;
    while (frames * (1000 / 15) <= elapsed) session.pushVideo({ width: WIDTH, height: HEIGHT, data: pattern(frames++) });
    while (blocks * 20 <= elapsed) session.pushAudio(tone(blocks++));
  }, 10);
  return () => clearInterval(timer);
}

describe('the live media client against two real bridges', () => {
  let a: Seat;
  let b: Seat;

  beforeAll(async () => {
    // One after the other: the first run also builds the example.
    a = await startBridge();
    b = await startBridge();
  });

  afterAll(() => {
    // Closing stdin is how the example is told to stop.
    for (const seat of [a, b]) seat?.process.stdin?.end();
  });

  it('carries video and audio from one seat to the other, and reports the end', async () => {
    const video = { width: WIDTH, height: HEIGHT, fps: 15 };
    const publisher = await a.api.open({ roomKey: 'e2e', video });
    const reader = await b.api.open({ roomKey: 'e2e', video });
    expect(publisher.endpointId).toMatch(/^[0-9a-f]{64}$/);
    expect(reader.endpointId).not.toBe(publisher.endpointId);
    expect(reader.protocol).toBe(publisher.protocol);

    await publisher.setAudience([reader.endpointId]);
    await publisher.setPublishing({ audio: true, video: true });
    const stop = pump(publisher);

    const states: LiveState[] = [];
    const frames: { width: number; height: number; bytes: number }[] = [];
    const audio: number[] = [];
    const sub = reader.subscribe(await publisher.origin(), { maxHeight: HEIGHT });
    sub.on('state', s => states.push(s));
    sub.on('video', f => frames.push({ width: f.width, height: f.height, bytes: f.data.length }));
    sub.on('audio', s => audio.push(s.length));

    try {
      await until('30 frames and 100 audio blocks', () => frames.length >= 30 && audio.length >= 100);
    } catch (e) {
      throw new Error(`${(e as Error).message}: states ${JSON.stringify(states)}, frames ${frames.length}, audio ${audio.length}`);
    }
    expect(states).toEqual([{ state: 'connecting' }, { state: 'connected' }]);
    expect(new Set(frames.map(f => `${f.width}x${f.height}:${f.bytes}`))).toEqual(new Set([`${WIDTH}x${HEIGHT}:${FRAME_BYTES}`]));
    expect(new Set(audio)).toEqual(new Set([960]));

    const subStats = await sub.stats();
    expect(subStats.path).toBe('direct');
    expect(subStats.videoFrames).toBeGreaterThanOrEqual(30);
    const pubStats = await publisher.stats();
    expect(pubStats.videoFramesPushed).toBeGreaterThanOrEqual(30);
    expect(pubStats.pushErrors).toBe(0);
    expect(pubStats.badMessages).toBe(0);

    stop();
    await publisher.close();
    await until('the reader to see the end', () => states.length > 2);
    expect(states[2].state).toBe('failed');
    await reader.close();
  });

  it('an audio-only origin that pushes nothing connects a reader', async () => {
    const video = { width: WIDTH, height: HEIGHT, fps: 15 };
    const publisher = await a.api.open({ roomKey: 'e2e-audio-only', video });
    const reader = await b.api.open({ roomKey: 'e2e-audio-only', video });
    await publisher.setAudience([reader.endpointId]);
    await publisher.setPublishing({ audio: true, video: false });

    const states: LiveState[] = [];
    const sub = reader.subscribe(await publisher.origin(), { maxHeight: HEIGHT });
    sub.on('state', s => states.push(s));
    try {
      await until('the reader to connect with nothing pushed', () => states.some(s => s.state === 'connected'));
    } finally {
      // Whatever happened, say what the reader saw.
      console.info(`audio-only origin, nothing pushed: states ${JSON.stringify(states)}`);
    }
    expect(states.map(s => s.state)).toEqual(['connecting', 'connected']);
    await publisher.close();
    await reader.close();
  }, LIMIT_MS + 30_000);

  it('an audio-only origin that pushes silence blocks connects a reader (the live heartbeat)', async () => {
    const video = { width: WIDTH, height: HEIGHT, fps: 15 };
    const publisher = await a.api.open({ roomKey: 'e2e-silence', video });
    const reader = await b.api.open({ roomKey: 'e2e-silence', video });
    await publisher.setAudience([reader.endpointId]);
    await publisher.setPublishing({ audio: true, video: false });
    // The heartbeat of LiveCapture: one silent block per LIVE_AUDIO_HEARTBEAT_MS.
    const beat = setInterval(() => publisher.pushAudio(new Float32Array(960)), 1000);
    publisher.pushAudio(new Float32Array(960));

    const states: LiveState[] = [];
    const sub = reader.subscribe(await publisher.origin(), { maxHeight: HEIGHT });
    sub.on('state', s => states.push(s));
    try {
      await until('the reader to connect on silence blocks', () => states.some(s => s.state === 'connected'));
    } finally {
      clearInterval(beat);
      console.info(`audio-only origin, silence blocks: states ${JSON.stringify(states)}`);
    }
    expect(states.map(s => s.state)).toEqual(['connecting', 'connected']);
    await publisher.close();
    await reader.close();
  }, LIMIT_MS + 30_000);
});
