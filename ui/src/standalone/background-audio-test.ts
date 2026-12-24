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
import { startRtcLoopback, type RtcAudioTotals, type RtcLoopback } from './webrtc-loopback-probe';

/**
 * A run ends by what the tester did, not by a countdown: it waits until the
 * page was hidden for `BACKGROUND_TEST_MIN_HIDDEN_MS` in one stretch, then
 * measures `BACKGROUND_TEST_TAIL_MS` more after the return. A run nobody
 * switches away from is given up after `BACKGROUND_TEST_GIVE_UP_MS`, so the
 * microphone is not held. Measurement lengths, not liveness.
 */
export const BACKGROUND_TEST_MIN_HIDDEN_MS = 10_000;
export const BACKGROUND_TEST_TAIL_MS = 5_000;
export const BACKGROUND_TEST_GIVE_UP_MS = 120_000;

/** Where a run is. `done` and `gave-up` end it. */
export type BackgroundRunPhase = 'switch-away' | 'away' | 'too-short' | 'wrap-up' | 'done' | 'gave-up';

export interface BackgroundRunState {
  /** When the current hidden stretch began; null while visible. */
  hiddenSince: number | null;
  /** When the page came back from a stretch that was long enough. */
  returnedAt: number | null;
  /** The last return came too early. */
  tooShort: boolean;
  /** Since when the run waits for the tester to switch away. */
  waitingSince: number;
}

export const initialBackgroundRun = (): BackgroundRunState => ({
  hiddenSince: null,
  returnedAt: null,
  tooShort: false,
  waitingSince: 0,
});

/** The one decision of a run's phase, from one reading of the page. */
export function stepBackgroundRun(
  prev: BackgroundRunState,
  t: number,
  visible: boolean
): { state: BackgroundRunState; phase: BackgroundRunPhase } {
  const state = { ...prev };
  if (!visible) {
    // Never end while hidden: the return to the foreground is part of the run.
    if (state.hiddenSince === null) state.hiddenSince = t;
    return { state, phase: 'away' };
  }
  if (state.hiddenSince !== null) {
    const hiddenFor = t - state.hiddenSince;
    state.hiddenSince = null;
    if (state.returnedAt === null) {
      if (hiddenFor >= BACKGROUND_TEST_MIN_HIDDEN_MS) state.returnedAt = t;
      else {
        state.tooShort = true;
        state.waitingSince = t;
      }
    }
  }
  if (state.returnedAt !== null) {
    return { state, phase: t - state.returnedAt >= BACKGROUND_TEST_TAIL_MS ? 'done' : 'wrap-up' };
  }
  if (t - state.waitingSince >= BACKGROUND_TEST_GIVE_UP_MS) return { state, phase: 'gave-up' };
  return { state, phase: state.tooShort ? 'too-short' : 'switch-away' };
}

/**
 * True in the iOS webview. An iPad can name itself a Mac, so a Mac with a
 * touch screen counts too.
 */
export function isIosWebview(nav: { userAgent: string; maxTouchPoints?: number } = navigator): boolean {
  return /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1);
}

/** The audio sessions the iOS run goes through, one background trip each. */
export const IOS_SESSION_STEPS: readonly AudioSessionChoice[] = ['auto', 'play-and-record'];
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
  /** The WebRTC loopback's latest totals (`webrtc-loopback-probe.ts`); null without one. */
  rtc: RtcAudioTotals | null;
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
  /** Why the report has no WebRTC rows, when it has none. */
  rtcUnavailable?: string;
  /** The audio session the run asked for; `got` is null where the webview has none. */
  audioSession?: { asked: AudioSessionChoice; got: string | null };
  /** False when the run ended before the page was hidden long enough. Absent is true. */
  complete?: boolean;
}

/**
 * The WebKit audio session types the test offers (`navigator.audioSession`,
 * Safari 16.4 and later). `auto` is the webview's default.
 */
export const AUDIO_SESSION_CHOICES = ['auto', 'play-and-record', 'playback'] as const;
export type AudioSessionChoice = (typeof AUDIO_SESSION_CHOICES)[number];
/** The tester's choice, kept in `localStorage` so it survives the restart for part 2. */
export const AUDIO_SESSION_KEY = 'presence:backgroundAudioTestSession';

export function readAudioSessionChoice(storage: Storage): AudioSessionChoice {
  const v = storage.getItem(AUDIO_SESSION_KEY);
  return (AUDIO_SESSION_CHOICES as readonly string[]).includes(v ?? '') ? (v as AudioSessionChoice) : 'auto';
}

export function audioSessionSupported(nav: object = navigator): boolean {
  return 'audioSession' in nav && !!(nav as { audioSession?: unknown }).audioSession;
}

/**
 * Sets the page's audio session type for one run. `got` is the type the
 * webview holds afterwards (it can refuse one), null where it has no audio
 * session. `restore` puts the earlier type back.
 */
export function applyAudioSession(
  nav: { audioSession?: { type: string } },
  asked: AudioSessionChoice
): { got: string | null; restore: () => void } {
  const session = nav.audioSession;
  if (!session) return { got: null, restore: () => undefined };
  const before = session.type;
  try {
    session.type = asked;
  } catch {
    // A webview that throws on a type it does not know keeps its old one.
  }
  return {
    got: session.type,
    restore: () => {
      try {
        session.type = before;
      } catch {
        // Nothing to restore to.
      }
    },
  };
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
  /** WebRTC deltas over the segment; null where a total was never reported. */
  rxPackets: number | null;
  rxEnergy: number | null;
  srcEnergy: number | null;
}

const delta = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined || b === null || b === undefined ? null : b - a;
const addNullable = (acc: number | null, d: number | null) => (d === null ? acc : (acc ?? 0) + d);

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
        rxPackets: null,
        rxEnergy: null,
        srcEnergy: null,
      };
      out.push(seg);
    }
    if (prev) {
      seg.blocks += s.blocks - prev.blocks;
      seg.zeroBlocks += s.zeroBlocks - prev.zeroBlocks;
      seg.maxGapMs = Math.max(seg.maxGapMs, s.t - prev.t);
      seg.rxPackets = addNullable(seg.rxPackets, delta(prev.rtc?.rxPackets, s.rtc?.rxPackets));
      seg.rxEnergy = addNullable(seg.rxEnergy, delta(prev.rtc?.rxEnergy, s.rtc?.rxEnergy));
      seg.srcEnergy = addNullable(seg.srcEnergy, delta(prev.rtc?.srcEnergy, s.rtc?.srcEnergy));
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
 * Below this much received audio energy per second the WebRTC audio is
 * silence. Quiet speech measures far above it; a muted track sends exact zeros.
 */
export const RTC_SILENCE_ENERGY_PER_S = 1e-6;
/** Audio RTP packets per second when audio flows (20 ms Opus frames). */
const RTC_PACKETS_PER_S = 50;

/** What one segment says about the WebRTC audio, in one word. */
export function rtcSegmentVerdict(seg: {
  fromMs: number;
  toMs: number;
  rxPackets: number | null;
  rxEnergy: number | null;
}): 'audio' | 'silence' | 'stopped' | 'partial' | 'too-short' | 'n/a' {
  if (seg.rxPackets === null) return 'n/a';
  const seconds = (seg.toMs - seg.fromMs) / 1000;
  if (seconds < 0.5) return 'too-short';
  const expected = seconds * RTC_PACKETS_PER_S;
  if (seg.rxPackets < expected * 0.1) return 'stopped';
  if (seg.rxEnergy !== null && seg.rxEnergy / seconds < RTC_SILENCE_ENERGY_PER_S) return 'silence';
  if (seg.rxPackets < expected * 0.8) return 'partial';
  return 'audio';
}

function overallResult(verdicts: string[]): string {
  const known = verdicts.filter(v => v !== 'too-short' && v !== 'n/a');
  if (known.length === 0) return 'hidden for too short a time to tell';
  if (known.every(v => v === 'audio')) return 'audio kept flowing while hidden';
  if (known.every(v => v === 'stopped' || v === 'silence')) return 'audio STOPPED while hidden';
  return 'audio was partly lost while hidden';
}

const energy = (e: number | null, seconds: number) =>
  e === null || seconds <= 0 ? '-' : (e / seconds).toExponential(1);

/**
 * The report a tester copies into a message. Plain text. It holds no audio
 * and no device label.
 */
export function describeBackgroundTest(data: BackgroundTestData): string {
  const lines: string[] = [];
  lines.push(`Background audio test, Presence ${data.version} (${data.build ? `build ${data.build}` : 'local build'})`);
  lines.push(`mode: ${data.mode === 'throttling-off' ? 'background throttling OFF' : 'normal'}`);
  if (data.audioSession) {
    const { asked, got } = data.audioSession;
    lines.push(`audio session: asked ${asked}, ${got === null ? 'not supported by this webview' : `got ${got}`}`);
  }
  lines.push(data.userAgent);
  const segments = segmentsOf(data.samples);
  const hidden = segments.filter(s => s.visibility !== 'visible');
  if (hidden.length === 0) {
    lines.push('RESULT: the window was never hidden, so the test says nothing. Run it again and switch away.');
  } else {
    lines.push(`RESULT signals voice (AudioContext capture): ${overallResult(hidden.map(segmentVerdict))}`);
    lines.push(
      data.rtcUnavailable
        ? `RESULT WebRTC: not measured, ${data.rtcUnavailable}`
        : `RESULT WebRTC (track sent over a loopback): ${overallResult(hidden.map(rtcSegmentVerdict))}`
    );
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
  lines.push('segment        seconds  rtcPk/s  rxEnergy/s  micEnergy/s  webrtc');
  for (const seg of segments) {
    const seconds = (seg.toMs - seg.fromMs) / 1000;
    lines.push(
      [
        seg.visibility.padEnd(14),
        seconds.toFixed(1).padStart(7),
        (seg.rxPackets === null || seconds <= 0 ? '-' : (seg.rxPackets / seconds).toFixed(0)).padStart(8),
        energy(seg.rxEnergy, seconds).padStart(11),
        energy(seg.srcEnergy, seconds).padStart(12),
        ` ${rtcSegmentVerdict(seg)}`,
      ].join(' ')
    );
  }
  lines.push('');
  lines.push('A healthy segment has about 50 blocks/s and a low zero%.');
  lines.push('WebRTC: about 50 packets/s; energy near 0 is silence.');
  lines.push('maxGapMs is the longest wait between two 250 ms timer ticks.');
  if (data.events.length > 0) {
    lines.push('');
    lines.push('events:');
    for (const e of data.events) lines.push(`  ${(e.t / 1000).toFixed(1).padStart(5)}s ${e.name}`);
  }
  return lines.join('\n');
}

export interface BackgroundTestRun {
  /** Resolves with the data when the run ends (`stepBackgroundRun`) or `stop` is called. */
  done: Promise<BackgroundTestData>;
  stop(): void;
}

export interface BackgroundTestOptions {
  version: string;
  build: string;
  mode: BackgroundTestMode;
  /** The audio session type to run under. Absent is `auto`. */
  audioSession?: AudioSessionChoice;
  /** Called on every sample with the run's phase. */
  onProgress?: (phase: BackgroundRunPhase, sample: BackgroundSample) => void;
}

/**
 * Starts one run. Call it from a click, because it opens the microphone and
 * resumes an `AudioContext`. Rejects when the microphone or the capture graph
 * cannot start. Always releases the microphone and closes its context.
 */
export async function startBackgroundAudioTest(opts: BackgroundTestOptions): Promise<BackgroundTestRun> {
  const now = () => performance.now();
  // The session type is set before the context exists, so the context and
  // the capture start under it.
  const asked = opts.audioSession ?? 'auto';
  const session = applyAudioSession(navigator as { audioSession?: { type: string } }, asked);
  // The context is built and resumed before the permission prompt: on iOS a
  // resume after the prompt is no longer inside the click.
  const ctx = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
  const resumed = ctx.resume().catch(() => undefined);
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    ctx.close().catch(() => undefined);
    session.restore();
    throw e;
  }
  const track = stream.getAudioTracks()[0];
  const capture = new VoiceCapture();
  const release = () => {
    capture.stop();
    stream.getTracks().forEach(t => t.stop());
    ctx.close().catch(() => undefined);
    session.restore();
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

  // The WebRTC half. A failure leaves the capture half running.
  const loop = await startRtcLoopback(track).catch(e => `the WebRTC loopback failed: ${String(e)}`);
  const rtc: RtcLoopback | null = typeof loop === 'string' ? null : loop;
  const rtcUnavailable = typeof loop === 'string' ? loop : undefined;
  let rtcTotals: RtcAudioTotals | null = null;
  let rtcReading = false;
  const pollRtc = () => {
    if (!rtc || rtcReading) return;
    rtcReading = true;
    void rtc.read().then(t => {
      rtcReading = false;
      if (t) rtcTotals = t;
    });
  };
  if (rtc) rtcTotals = await rtc.read();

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
    rtc: rtcTotals,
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
    take();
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
  const pageSession = (navigator as { audioSession?: EventTarget & { state?: string } }).audioSession;
  if (pageSession) listen(pageSession, 'statechange', () => `audio session ${pageSession.state ?? 'changed'}`);

  let finish!: (data: BackgroundTestData) => void;
  const done = new Promise<BackgroundTestData>(resolve => (finish = resolve));
  let ended = false;
  let phaseState = initialBackgroundRun();
  let complete = false;
  /** One reading: a sample, the phase it puts the run in, and the end where that is due. */
  const take = () => {
    if (ended) return;
    const sample = read();
    samples.push(sample);
    const step = stepBackgroundRun(phaseState, sample.t, sample.visibility === 'visible');
    phaseState = step.state;
    opts.onProgress?.(step.phase, sample);
    if (step.phase === 'done') complete = true;
    if (step.phase === 'done' || step.phase === 'gave-up') end();
  };
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    samples.push(read());
    listeners.forEach(off => off());
    rtc?.close();
    release();
    finish({
      samples,
      events,
      userAgent: navigator.userAgent,
      version: opts.version,
      build: opts.build,
      mode: opts.mode,
      rtcUnavailable,
      audioSession: { asked, got: session.got },
      complete,
    });
  };
  const timer = setInterval(() => {
    pollRtc();
    take();
  }, BACKGROUND_TEST_SAMPLE_MS);
  take();

  return { done, stop: end };
}
