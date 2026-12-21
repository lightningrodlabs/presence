/**
 * A field probe, not a product feature: what happens to microphone capture
 * when this window is hidden or the app goes to the background. Run from the
 * About dialog (`background-audio-test-panel.ts`), on every platform a build
 * exists for, so the answer comes from the real webview and not from a guess.
 *
 * Root: the 2026-12-20 field export, where a seat's audio stopped for every
 * peer for the 7 s and 9 s its page was hidden
 * (`PageLifecycle visibilitychange state=hidden`, tracks `muted`).
 *
 * The capture path is the production one for signals voice: `VoiceCapture`
 * (`@lightningrodlabs/signals-media`) on a 48 kHz `AudioContext`. A muted
 * track still delivers blocks, all zeros, so the probe counts blocks whose
 * samples are all exactly zero apart from blocks that hold sound.
 *
 * Clock: `performance.now()` through the injected `now`. Every interval here
 * is a measurement cadence. None is a liveness predicate.
 */
import { VoiceCapture, voiceCaptureWorkletUrl, VOICE_SAMPLE_RATE } from '@lightningrodlabs/signals-media';

/** How long one run lasts. A measurement length, not liveness. */
export const BACKGROUND_TEST_DURATION_MS = 40_000;
/** How often the probe reads the page, the track and the context. */
export const BACKGROUND_TEST_SAMPLE_MS = 250;
/** One capture block is 20 ms of audio. */
const BLOCK_MS = 20;

export interface BackgroundSample {
  /** Milliseconds since the run started. */
  t: number;
  visibility: string;
  trackMuted: boolean;
  trackState: string;
  ctxState: string;
  /** Cumulative capture blocks delivered to the page. */
  blocks: number;
  /** Cumulative blocks whose samples were all exactly zero. */
  zeroBlocks: number;
}

export interface BackgroundEvent {
  t: number;
  name: string;
}

export interface BackgroundTestData {
  samples: BackgroundSample[];
  events: BackgroundEvent[];
  userAgent: string;
  version: string;
  build: string;
  mode: BackgroundTestMode;
}

/** What the window of this launch was built with (`throttling.rs`). */
export type BackgroundTestMode = 'normal' | 'throttling-off';

/**
 * The two-part run's memory across the restart between its parts, in
 * `localStorage`: part 1's report, and `armed` from the moment the tester
 * asked for the restart until the dialog opens again.
 */
export const BACKGROUND_TEST_KEY = 'presence:backgroundAudioTest';

export interface BackgroundTestStored {
  part1: string;
  armed: boolean;
}

export function readBackgroundTestStored(storage: Storage): BackgroundTestStored | null {
  try {
    const v = JSON.parse(storage.getItem(BACKGROUND_TEST_KEY) ?? 'null');
    return v && typeof v.part1 === 'string' ? { part1: v.part1, armed: v.armed === true } : null;
  } catch {
    return null;
  }
}

export function writeBackgroundTestStored(storage: Storage, stored: BackgroundTestStored | null): void {
  if (stored) storage.setItem(BACKGROUND_TEST_KEY, JSON.stringify(stored));
  else storage.removeItem(BACKGROUND_TEST_KEY);
}

/** True when the app was restarted for part 2: the opener shows the About dialog. */
export function backgroundTestResumes(storage: Storage): boolean {
  return readBackgroundTestStored(storage)?.armed === true;
}

/** Which step the panel shows. One authority, so the tester sees one button. */
export type BackgroundTestStep = 'single' | 'part1' | 'restart' | 'part2';

export function decideBackgroundTestStep(input: {
  /** The platform has the throttling policy (macOS, iOS). */
  supported: boolean;
  mode: BackgroundTestMode;
  hasPart1: boolean;
}): BackgroundTestStep {
  if (input.mode === 'throttling-off') return 'part2';
  if (!input.supported) return 'single';
  return input.hasPart1 ? 'restart' : 'part1';
}

interface Segment {
  visibility: string;
  fromMs: number;
  toMs: number;
  blocks: number;
  zeroBlocks: number;
  mutedSamples: number;
  samples: number;
  ctxStates: string[];
  maxGapMs: number;
}

function segmentsOf(samples: BackgroundSample[]): Segment[] {
  const out: Segment[] = [];
  let prev: BackgroundSample | undefined;
  for (const s of samples) {
    let seg = out[out.length - 1];
    if (!seg || seg.visibility !== s.visibility) {
      seg = {
        visibility: s.visibility,
        fromMs: prev ? prev.t : 0,
        toMs: s.t,
        blocks: 0,
        zeroBlocks: 0,
        mutedSamples: 0,
        samples: 0,
        ctxStates: [],
        maxGapMs: 0,
      };
      out.push(seg);
    }
    if (prev) {
      seg.blocks += s.blocks - prev.blocks;
      seg.zeroBlocks += s.zeroBlocks - prev.zeroBlocks;
      seg.maxGapMs = Math.max(seg.maxGapMs, s.t - prev.t);
    }
    seg.toMs = s.t;
    seg.samples += 1;
    if (s.trackMuted) seg.mutedSamples += 1;
    if (!seg.ctxStates.includes(s.ctxState)) seg.ctxStates.push(s.ctxState);
    prev = s;
  }
  return out;
}

/** What one segment says about capture, in one word. */
export function segmentVerdict(seg: {
  fromMs: number;
  toMs: number;
  blocks: number;
  zeroBlocks: number;
}): 'audio' | 'silence' | 'stopped' | 'partial' | 'too-short' {
  const expected = (seg.toMs - seg.fromMs) / BLOCK_MS;
  if (expected < 25) return 'too-short';
  const sound = seg.blocks - seg.zeroBlocks;
  if (seg.blocks < expected * 0.1) return 'stopped';
  if (sound < expected * 0.1) return 'silence';
  if (sound < expected * 0.8) return 'partial';
  return 'audio';
}

/**
 * The report a tester copies into a message. Plain text. It holds no audio
 * and no device label.
 */
export function describeBackgroundTest(data: BackgroundTestData): string {
  const lines: string[] = [];
  lines.push(`Background audio test, Presence ${data.version} (${data.build ? `build ${data.build}` : 'local build'})`);
  lines.push(`mode: ${data.mode === 'throttling-off' ? 'background throttling OFF' : 'normal'}`);
  lines.push(data.userAgent);
  const segments = segmentsOf(data.samples);
  const hidden = segments.filter(s => s.visibility !== 'visible');
  if (hidden.length === 0) {
    lines.push('RESULT: the window was never hidden, so the test says nothing. Run it again and switch away.');
  } else {
    const verdicts = hidden.map(segmentVerdict).filter(v => v !== 'too-short');
    const result =
      verdicts.length === 0
        ? 'hidden for too short a time to tell'
        : verdicts.every(v => v === 'audio')
          ? 'audio kept flowing while hidden'
          : verdicts.every(v => v === 'stopped' || v === 'silence')
            ? 'audio STOPPED while hidden'
            : 'audio was partly lost while hidden';
    lines.push(`RESULT: ${result}`);
  }
  lines.push('');
  lines.push('segment        seconds  blocks/s  zero%  muted%  maxGapMs  context   verdict');
  for (const seg of segments) {
    const seconds = (seg.toMs - seg.fromMs) / 1000;
    const perSecond = seconds > 0 ? seg.blocks / seconds : 0;
    const zero = seg.blocks > 0 ? (100 * seg.zeroBlocks) / seg.blocks : 0;
    const muted = seg.samples > 0 ? (100 * seg.mutedSamples) / seg.samples : 0;
    lines.push(
      [
        seg.visibility.padEnd(14),
        seconds.toFixed(1).padStart(7),
        perSecond.toFixed(0).padStart(9),
        zero.toFixed(0).padStart(6),
        muted.toFixed(0).padStart(7),
        String(Math.round(seg.maxGapMs)).padStart(9),
        `  ${seg.ctxStates.join('+').padEnd(9)}`,
        segmentVerdict(seg),
      ].join(' ')
    );
  }
  lines.push('');
  lines.push('A healthy segment has about 50 blocks/s and a low zero%.');
  lines.push('maxGapMs is the longest wait between two 250 ms timer ticks.');
  if (data.events.length > 0) {
    lines.push('');
    lines.push('events:');
    for (const e of data.events) lines.push(`  ${(e.t / 1000).toFixed(1).padStart(5)}s ${e.name}`);
  }
  return lines.join('\n');
}

export interface BackgroundTestRun {
  /** Resolves with the data when the run ends or `stop` is called. */
  done: Promise<BackgroundTestData>;
  stop(): void;
}

export interface BackgroundTestOptions {
  version: string;
  build: string;
  mode: BackgroundTestMode;
  /** Called on every sample with the milliseconds left. */
  onProgress?: (remainingMs: number, sample: BackgroundSample) => void;
}

/**
 * Starts one run. Call it from a click, because it opens the microphone and
 * resumes an `AudioContext`. Rejects when the microphone or the capture graph
 * cannot start. Always releases the microphone and closes its context.
 */
export async function startBackgroundAudioTest(opts: BackgroundTestOptions): Promise<BackgroundTestRun> {
  const now = () => performance.now();
  // The context is built and resumed before the permission prompt: on iOS a
  // resume after the prompt is no longer inside the click.
  const ctx = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
  const resumed = ctx.resume().catch(() => undefined);
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    ctx.close().catch(() => undefined);
    throw e;
  }
  const track = stream.getAudioTracks()[0];
  const capture = new VoiceCapture();
  const release = () => {
    capture.stop();
    stream.getTracks().forEach(t => t.stop());
    ctx.close().catch(() => undefined);
  };

  let blocks = 0;
  let zeroBlocks = 0;
  try {
    await resumed;
    if (ctx.state !== 'running') await ctx.resume().catch(() => undefined);
    const ok = await capture.start(
      ctx,
      track,
      pcm => {
        blocks += 1;
        let silent = true;
        for (let i = 0; i < pcm.length; i++) {
          if (pcm[i] !== 0) {
            silent = false;
            break;
          }
        }
        if (silent) zeroBlocks += 1;
      },
      voiceCaptureWorkletUrl()
    );
    if (!ok) throw new Error('The capture graph did not start.');
  } catch (e) {
    release();
    throw e;
  }

  const t0 = now();
  const samples: BackgroundSample[] = [];
  const events: BackgroundEvent[] = [];
  const event = (name: string) => events.push({ t: now() - t0, name });
  const read = (): BackgroundSample => ({
    t: now() - t0,
    visibility: document.visibilityState,
    trackMuted: track.muted,
    trackState: track.readyState,
    ctxState: ctx.state,
    blocks,
    zeroBlocks,
  });

  const listeners: Array<() => void> = [];
  const listen = (target: EventTarget, type: string, name: () => string) => {
    const fn = () => event(name());
    target.addEventListener(type, fn);
    listeners.push(() => target.removeEventListener(type, fn));
  };
  // A sample on each visibility change, so a segment starts where the page
  // says it does and not at the next (possibly throttled) timer tick.
  const onVisibility = () => {
    event(`visibility ${document.visibilityState}`);
    samples.push(read());
  };
  document.addEventListener('visibilitychange', onVisibility);
  listeners.push(() => document.removeEventListener('visibilitychange', onVisibility));
  listen(track, 'mute', () => 'track mute');
  listen(track, 'unmute', () => 'track unmute');
  listen(track, 'ended', () => 'track ended');
  listen(ctx, 'statechange', () => `context ${ctx.state}`);
  listen(window, 'pagehide', () => 'pagehide');
  listen(window, 'pageshow', () => 'pageshow');
  listen(window, 'blur', () => 'window blur');
  listen(window, 'focus', () => 'window focus');
  listen(document, 'freeze', () => 'freeze');
  listen(document, 'resume', () => 'resume');

  let finish!: (data: BackgroundTestData) => void;
  const done = new Promise<BackgroundTestData>(resolve => (finish = resolve));
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    samples.push(read());
    listeners.forEach(off => off());
    release();
    finish({ samples, events, userAgent: navigator.userAgent, version: opts.version, build: opts.build, mode: opts.mode });
  };
  samples.push(read());
  const timer = setInterval(() => {
    const sample = read();
    samples.push(sample);
    const remaining = BACKGROUND_TEST_DURATION_MS - sample.t;
    opts.onProgress?.(Math.max(0, remaining), sample);
    // Never end while hidden: the return to the foreground is part of the run.
    if (remaining <= 0 && sample.visibility === 'visible') end();
  }, BACKGROUND_TEST_SAMPLE_MS);

  return { done, stop: end };
}
