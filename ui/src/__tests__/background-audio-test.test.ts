// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_SESSION_KEY,
  BACKGROUND_TEST_KEY,
  BACKGROUND_TEST_GIVE_UP_MS,
  applyAudioSession,
  initialBackgroundRun,
  isIosWebview,
  stepBackgroundRun,
  type BackgroundRunPhase,
  backgroundTestResumes,
  decideBackgroundTestStep,
  describeBackgroundTest,
  readBackgroundTestStored,
  segmentVerdict,
  type BackgroundSample,
  type BackgroundTestData,
} from '../standalone/background-audio-test';
import '../standalone/background-audio-test-panel';
import { foldRtcAudioStats } from '../standalone/webrtc-loopback-probe';
import {
  BACKGROUND_TEST_DONE_COPY,
  BACKGROUND_TEST_IOS_DONE_COPY,
  BACKGROUND_TEST_NEVER_HIDDEN_COPY,
  BACKGROUND_TEST_PHASE_COPY,
  BACKGROUND_TEST_REOPEN_COPY,
} from '../standalone/background-audio-test-panel';

/** One sample per 250 ms. `rate` is blocks per second, `zero` the share of all-zero blocks. */
/** `rtc` is WebRTC packets per second and received energy per second; absent means no loopback. */
function samplesOf(
  parts: Array<{ visibility: string; seconds: number; rate: number; zero: number; muted?: boolean; rtc?: [number, number] }>
) {
  const out: BackgroundSample[] = [];
  let t = 0;
  let blocks = 0;
  let zeroBlocks = 0;
  let rxPackets = 0;
  let rxEnergy = 0;
  const hasRtc = parts.some(p => p.rtc);
  const push = (visibility: string, muted: boolean) =>
    out.push({
      t,
      visibility,
      trackMuted: muted,
      trackState: 'live',
      ctxState: 'running',
      blocks,
      zeroBlocks,
      rtc: hasRtc ? { rxPackets, rxEnergy, srcEnergy: rxEnergy, txPackets: rxPackets } : null,
    });
  push(parts[0].visibility, false);
  for (const p of parts) {
    for (let i = 0; i < p.seconds * 4; i++) {
      t += 250;
      blocks += p.rate / 4;
      zeroBlocks += (p.rate / 4) * p.zero;
      rxPackets += (p.rtc?.[0] ?? 0) / 4;
      rxEnergy += (p.rtc?.[1] ?? 0) / 4;
      push(p.visibility, !!p.muted);
    }
  }
  return out;
}

const data = (samples: BackgroundSample[]): BackgroundTestData => ({
  samples,
  events: [{ t: 10000, name: 'visibility hidden' }],
  userAgent: 'test-agent',
  version: '0.17.6',
  build: '121',
  mode: 'normal',
});

describe('segmentVerdict', () => {
  const seg = (blocks: number, zeroBlocks: number, seconds = 10) => ({ fromMs: 0, toMs: seconds * 1000, blocks, zeroBlocks });
  it.each([
    ['audio', seg(500, 0)],
    ['silence', seg(500, 500)],
    ['stopped', seg(10, 0)],
    ['partial', seg(500, 300)],
    ['too-short', seg(20, 0, 0.4)],
  ] as const)('%s', (want, s) => expect(segmentVerdict(s)).toBe(want));
});

describe('describeBackgroundTest', () => {
  it('audio through the hidden time reads as kept flowing', () => {
    const text = describeBackgroundTest(
      data(samplesOf([
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
        { visibility: 'hidden', seconds: 10, rate: 50, zero: 0 },
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
      ]))
    );
    expect(text).toContain('RESULT signals voice (AudioContext capture): audio kept flowing while hidden');
    expect(text).toContain('Presence 0.17.6 (build 121)');
    expect(text).toContain('visibility hidden');
  });

  it('a muted track (all-zero blocks) while hidden reads as stopped', () => {
    const text = describeBackgroundTest(
      data(samplesOf([
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
        { visibility: 'hidden', seconds: 10, rate: 50, zero: 1, muted: true },
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
      ]))
    );
    expect(text).toContain('RESULT signals voice (AudioContext capture): audio STOPPED while hidden');
    expect(text).toMatch(/hidden\s+10\.0\s+50\s+100\s+100/);
  });

  it('no blocks while hidden reads as stopped', () => {
    const text = describeBackgroundTest(
      data(samplesOf([
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
        { visibility: 'hidden', seconds: 10, rate: 0, zero: 0 },
      ]))
    );
    expect(text).toContain('RESULT signals voice (AudioContext capture): audio STOPPED while hidden');
  });

  it('a run that was never hidden says so', () => {
    const text = describeBackgroundTest(data(samplesOf([{ visibility: 'visible', seconds: 10, rate: 50, zero: 0 }])));
    expect(text).toContain('never hidden');
  });
});

describe('the WebRTC half', () => {
  it('build 121 on an iPhone: capture stopped while hidden, WebRTC kept flowing', () => {
    const text = describeBackgroundTest(
      data(samplesOf([
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0, rtc: [50, 1e-3] },
        { visibility: 'hidden', seconds: 9, rate: 0, zero: 0, rtc: [50, 1e-3] },
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0, rtc: [50, 1e-3] },
      ]))
    );
    expect(text).toContain('RESULT signals voice (AudioContext capture): audio STOPPED while hidden');
    expect(text).toContain('RESULT WebRTC (track sent over a loopback): audio kept flowing while hidden');
    expect(text).toMatch(/hidden\s+9\.0\s+50\s+1\.0e-3\s+1\.0e-3\s+audio/);
  });

  it('packets that carry silence read as stopped, and no packets too', () => {
    for (const rtc of [[50, 0], [0, 0]] as Array<[number, number]>) {
      const text = describeBackgroundTest(
        data(samplesOf([
          { visibility: 'visible', seconds: 10, rate: 50, zero: 0, rtc: [50, 1e-3] },
          { visibility: 'hidden', seconds: 9, rate: 50, zero: 0, rtc },
        ]))
      );
      expect(text).toContain('RESULT WebRTC (track sent over a loopback): audio STOPPED while hidden');
    }
  });

  it('says why WebRTC was not measured', () => {
    const d = data(samplesOf([
      { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
      { visibility: 'hidden', seconds: 9, rate: 50, zero: 0 },
    ]));
    d.rtcUnavailable = 'this webview has no WebRTC';
    expect(describeBackgroundTest(d)).toContain('RESULT WebRTC: not measured, this webview has no WebRTC');
  });

  it('foldRtcAudioStats reads the audio fields of both peers and nothing else', () => {
    const sender = [
      { type: 'outbound-rtp', kind: 'audio', packetsSent: 100 },
      { type: 'media-source', kind: 'audio', totalAudioEnergy: 0.5 },
      { type: 'outbound-rtp', kind: 'video', packetsSent: 999 },
    ];
    const receiver = [
      { type: 'inbound-rtp', kind: 'audio', packetsReceived: 98, totalAudioEnergy: 0.4 },
      { type: 'candidate-pair', packetsReceived: 999 },
    ];
    expect(foldRtcAudioStats(sender, receiver)).toEqual({ rxPackets: 98, rxEnergy: 0.4, srcEnergy: 0.5, txPackets: 100 });
    expect(foldRtcAudioStats([], [])).toEqual({ rxPackets: null, rxEnergy: null, srcEnergy: null, txPackets: null });
  });
});

describe('the audio session choice', () => {
  it('the report names the session asked for and what the webview answered', () => {
    const hidden = samplesOf([
      { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
      { visibility: 'hidden', seconds: 10, rate: 50, zero: 0 },
    ]);
    expect(describeBackgroundTest({ ...data(hidden), audioSession: { asked: 'play-and-record', got: 'play-and-record' } })).toContain(
      'audio session: asked play-and-record, got play-and-record'
    );
    expect(describeBackgroundTest({ ...data(hidden), audioSession: { asked: 'play-and-record', got: null } })).toContain(
      'audio session: asked play-and-record, not supported by this webview'
    );
    // Control: a run that asked for nothing says so, and an older stored report has no line.
    expect(describeBackgroundTest({ ...data(hidden), audioSession: { asked: 'auto', got: 'auto' } })).toContain(
      'audio session: asked auto, got auto'
    );
    expect(describeBackgroundTest(data(hidden))).not.toContain('audio session');
  });

  it('applyAudioSession sets the type, reports what the webview holds, and restores the old type', () => {
    const session = { type: 'auto' };
    const applied = applyAudioSession({ audioSession: session }, 'play-and-record');
    expect(session.type).toBe('play-and-record');
    expect(applied.got).toBe('play-and-record');
    applied.restore();
    expect(session.type).toBe('auto');
  });

  it('applyAudioSession on a webview without the API changes nothing and says so', () => {
    const applied = applyAudioSession({}, 'play-and-record');
    expect(applied.got).toBeNull();
    applied.restore();
  });

  it('applyAudioSession reports a type the webview refused', () => {
    // A webview that ignores an unknown type keeps its old one.
    const session = Object.defineProperty({} as { type: string }, 'type', { get: () => 'auto', set: () => undefined });
    expect(applyAudioSession({ audioSession: session }, 'play-and-record').got).toBe('auto');
  });
});

describe('stepBackgroundRun', () => {
  /** Feeds readings `[t, visible]` and returns the phase after each. */
  const phases = (readings: Array<[number, boolean]>): BackgroundRunPhase[] => {
    let state = initialBackgroundRun();
    return readings.map(([t, visible]) => {
      const step = stepBackgroundRun(state, t, visible);
      state = step.state;
      return step.phase;
    });
  };

  it('waits for the tester, measures the time away, then ends 5 s after the return', () => {
    expect(
      phases([
        [0, true],
        [3000, true],
        [3100, false],
        [14000, false],
        [14100, true],
        [19000, true],
        [19100, true],
      ])
    ).toEqual(['switch-away', 'switch-away', 'away', 'away', 'wrap-up', 'wrap-up', 'done']);
  });

  it('a return before 10 s away does not end the run: it asks again', () => {
    expect(
      phases([
        [0, true],
        [1000, false],
        [10900, true],
        [16000, true],
        [17000, false],
        [27000, true],
        [32000, true],
      ])
    ).toEqual(['switch-away', 'away', 'too-short', 'too-short', 'away', 'wrap-up', 'done']);
  });

  it('never ends while hidden, however long', () => {
    expect(phases([[0, true], [1000, false], [10 * BACKGROUND_TEST_GIVE_UP_MS, false]]).pop()).toBe('away');
  });

  it('gives up when nobody switches away, counted from the last short return', () => {
    expect(phases([[0, true], [BACKGROUND_TEST_GIVE_UP_MS - 1, true], [BACKGROUND_TEST_GIVE_UP_MS, true]])).toEqual([
      'switch-away',
      'switch-away',
      'gave-up',
    ]);
    expect(
      phases([
        [0, true],
        [100_000, false],
        [101_000, true],
        [BACKGROUND_TEST_GIVE_UP_MS + 1000, true],
        [101_000 + BACKGROUND_TEST_GIVE_UP_MS, true],
      ])
    ).toEqual(['switch-away', 'away', 'too-short', 'too-short', 'gave-up']);
  });
});

describe('isIosWebview', () => {
  it('an iPhone, and an iPad that names itself a Mac, but not a Mac or Android', () => {
    expect(isIosWebview({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)' })).toBe(true);
    expect(isIosWebview({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 })).toBe(true);
    expect(isIosWebview({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 })).toBe(false);
    expect(isIosWebview({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7 Pro)', maxTouchPoints: 5 })).toBe(false);
  });
});

describe('decideBackgroundTestStep', () => {
  it.each([
    [{ supported: false, mode: 'normal', hasPart1: false }, 'single'],
    [{ supported: true, mode: 'normal', hasPart1: false }, 'part1'],
    [{ supported: true, mode: 'normal', hasPart1: true }, 'restart'],
    [{ supported: true, mode: 'throttling-off', hasPart1: true }, 'part2'],
    [{ supported: true, mode: 'throttling-off', hasPart1: false }, 'part2'],
  ] as const)('%o -> %s', (input, want) => expect(decideBackgroundTestStep(input)).toBe(want));
});

describe('<background-audio-test>', () => {
  type Panel = HTMLElement & { updateComplete: Promise<unknown> } & Record<string, unknown>;
  const memory = (): Storage => {
    const m = new Map<string, string>();
    return {
      getItem: k => m.get(k) ?? null,
      setItem: (k, v) => void m.set(k, v),
      removeItem: k => void m.delete(k),
      clear: () => m.clear(),
      key: () => null,
      get length() {
        return m.size;
      },
    };
  };
  const mount = async (props: Record<string, unknown>) => {
    const el = document.createElement('background-audio-test') as Panel;
    Object.assign(el, { storage: memory(), ...props });
    document.body.appendChild(el);
    await vi.waitFor(() => expect(el.shadowRoot!.querySelector('#bg-title')).not.toBeNull());
    return el;
  };
  const $ = (el: Panel, sel: string) => el.shadowRoot!.querySelector(sel) as HTMLElement | null;
  const visible = () => data(samplesOf([{ visibility: 'visible', seconds: 10, rate: 50, zero: 0 }]));
  /** A runner that finishes at once. */
  const instant = () => vi.fn(async () => ({ done: Promise.resolve(visible()), stop: vi.fn() }));
  const control = (mode: { disabled: boolean; supported: boolean }, restarts = true) => ({
    mode: vi.fn(async () => mode),
    armNextLaunch: vi.fn(async () => undefined),
    restart: vi.fn(async () => restarts),
  });

  it('with no throttling policy: one run, the instruction, the report, the copy', async () => {
    let finish!: (d: BackgroundTestData) => void;
    const start = vi.fn(async () => ({ done: new Promise<BackgroundTestData>(r => (finish = r)), stop: vi.fn() }));
    const copy = vi.fn(async () => undefined);
    const el = await mount({ start, copy, version: '0.17.6', build: '121' });
    expect($(el, '#bg-title')!.textContent).toBe('Background audio test');
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-status')!.textContent).toBe(BACKGROUND_TEST_PHASE_COPY['switch-away']));
    // No Stop button and no Run button while it runs: the run ends by itself.
    expect($(el, 'button')).toBeNull();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ version: '0.17.6', build: '121', mode: 'normal' }));
    finish(visible());
    await vi.waitFor(() => expect($(el, '#bg-report')!.textContent).toContain('mode: normal'));
    expect($(el, '#bg-restart')).toBeNull();
    $(el, '#bg-copy')!.click();
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith($(el, '#bg-report')!.textContent));
    el.remove();
  });

  it('where the webview has an audio session, the choice is passed to the run and kept across a restart', async () => {
    const storage = memory();
    const start = instant();
    const el = await mount({ start, storage, audioSessionSupported: true });
    const select = $(el, '#bg-session') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    select.value = 'play-and-record';
    select.dispatchEvent(new Event('change'));
    expect(storage.getItem(AUDIO_SESSION_KEY)).toBe('play-and-record');
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ audioSession: 'play-and-record' })));
    el.remove();
    const again = await mount({ start: instant(), storage, audioSessionSupported: true });
    expect(($(again, '#bg-session') as HTMLSelectElement).value).toBe('play-and-record');
    again.remove();
  });

  it('where the webview has no audio session, there is no choice and the run asks for auto', async () => {
    const start = instant();
    const el = await mount({ start, audioSessionSupported: false });
    expect($(el, '#bg-session')).toBeNull();
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ audioSession: 'auto' })));
    el.remove();
  });

  it('part 1 stores its report and offers only the restart, which arms the next launch first', async () => {
    const storage = memory();
    const throttling = control({ disabled: false, supported: true });
    const el = await mount({ storage, throttling, start: instant() });
    expect($(el, '#bg-title')!.textContent).toContain('part 1 of 2');
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-restart')).not.toBeNull());
    expect($(el, '#bg-start')).toBeNull();
    expect(readBackgroundTestStored(storage)).toEqual({ part1: expect.stringContaining('mode: normal'), armed: false });
    expect(backgroundTestResumes(storage)).toBe(false);
    $(el, '#bg-restart')!.click();
    await vi.waitFor(() => expect(throttling.restart).toHaveBeenCalled());
    expect(throttling.armNextLaunch.mock.invocationCallOrder[0]).toBeLessThan(throttling.restart.mock.invocationCallOrder[0]);
    expect(backgroundTestResumes(storage)).toBe(true);
    el.remove();
  });

  it('where the app cannot restart itself (a phone) it says to close and reopen', async () => {
    const el = await mount({ throttling: control({ disabled: false, supported: true }, false), start: instant() });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-restart')).not.toBeNull());
    $(el, '#bg-restart')!.click();
    await vi.waitFor(() => expect($(el, '#bg-note')!.textContent).toBe(BACKGROUND_TEST_REOPEN_COPY));
    expect($(el, '#bg-restart')).toBeNull();
    el.remove();
  });

  it('part 2 (the launch with throttling off) joins both reports and forgets the stored one', async () => {
    const storage = memory();
    storage.setItem(BACKGROUND_TEST_KEY, JSON.stringify({ part1: 'PART ONE TEXT', armed: true }));
    const start = instant();
    const el = await mount({ storage, throttling: control({ disabled: true, supported: true }), start });
    // The dialog is open, so the opener must not open it again.
    expect(backgroundTestResumes(storage)).toBe(false);
    expect($(el, '#bg-title')!.textContent).toContain('part 2 of 2');
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-note')!.textContent).toBe(BACKGROUND_TEST_DONE_COPY));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ mode: 'throttling-off' }));
    const report = $(el, '#bg-report')!.textContent!;
    expect(report).toContain('=== PART 1 ===\nPART ONE TEXT');
    expect(report).toContain('=== PART 2 ===');
    expect(readBackgroundTestStored(storage)).toBeNull();
    expect($(el, '#bg-start')).toBeNull();
    el.remove();
  });

  it('stops a run when it is removed (the microphone is released)', async () => {
    const stop = vi.fn();
    const start = vi.fn(async () => ({ done: new Promise<BackgroundTestData>(() => undefined), stop }));
    const el = await mount({ start });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-status')).not.toBeNull());
    el.remove();
    expect(stop).toHaveBeenCalled();
  });

  it('a run that ended without a long enough time away shows why and no report', async () => {
    const start = vi.fn(async () => ({ done: Promise.resolve({ ...visible(), complete: false }), stop: vi.fn() }));
    const storage = memory();
    const el = await mount({ start, storage, throttling: control({ disabled: false, supported: true }) });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-error')!.textContent).toBe(BACKGROUND_TEST_NEVER_HIDDEN_COPY));
    expect($(el, '#bg-report')).toBeNull();
    // Part 1 is not counted: the same step is offered again.
    expect(readBackgroundTestStored(storage)).toBeNull();
    expect($(el, '#bg-start')).not.toBeNull();
    expect($(el, '#bg-restart')).toBeNull();
    el.remove();
  });

  it('the status follows the phase the run reports', async () => {
    let progress!: (phase: BackgroundRunPhase) => void;
    const start = vi.fn(async (opts: { onProgress?: (phase: BackgroundRunPhase, sample: BackgroundSample) => void }) => {
      progress = phase => opts.onProgress!(phase, {} as BackgroundSample);
      return { done: new Promise<BackgroundTestData>(() => undefined), stop: vi.fn() };
    });
    const el = await mount({ start });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-status')).not.toBeNull());
    for (const phase of ['too-short', 'wrap-up'] as const) {
      progress(phase);
      await el.updateComplete;
      expect($(el, '#bg-status')!.textContent).toBe(BACKGROUND_TEST_PHASE_COPY[phase]);
    }
    el.remove();
  });

  describe('on iOS', () => {
    const ios = { ios: true, audioSessionSupported: true };

    it('two runs, auto then play-and-record, with no choice, no restart and one report', async () => {
      const start = instant();
      const copy = vi.fn(async () => undefined);
      // A throttling policy exists on iOS. The flow does not use it.
      const throttling = control({ disabled: false, supported: true });
      const el = await mount({ ...ios, start, copy, throttling });
      expect($(el, '#bg-title')!.textContent).toBe('Background audio test, step 1 of 2');
      expect($(el, '#bg-session')).toBeNull();
      expect($(el, '#bg-start')!.textContent).toBe('Run');
      $(el, '#bg-start')!.click();
      await vi.waitFor(() => expect($(el, '#bg-start')?.textContent).toBe('Run step 2'));
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ audioSession: 'auto' }));
      // One step alone is not a report to send.
      expect($(el, '#bg-report')).toBeNull();
      expect($(el, '#bg-restart')).toBeNull();
      expect($(el, '#bg-title')!.textContent).toBe('Background audio test, step 2 of 2');
      $(el, '#bg-start')!.click();
      await vi.waitFor(() => expect($(el, '#bg-note')?.textContent).toBe(BACKGROUND_TEST_IOS_DONE_COPY));
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ audioSession: 'play-and-record' }));
      const report = $(el, '#bg-report')!.textContent!;
      expect(report.indexOf('=== AUTO ===')).toBe(0);
      expect(report).toContain('=== PLAY-AND-RECORD ===');
      expect($(el, '#bg-start')).toBeNull();
      expect($(el, '#bg-restart')).toBeNull();
      $(el, '#bg-copy')!.click();
      await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(report));
      expect(throttling.restart).not.toHaveBeenCalled();
      $(el, '#bg-again')!.click();
      await vi.waitFor(() => expect($(el, '#bg-start')?.textContent).toBe('Run'));
      el.remove();
    });

    it('a step that ended without a time away is repeated, not counted', async () => {
      const start = vi.fn(async () => ({ done: Promise.resolve({ ...visible(), complete: false }), stop: vi.fn() }));
      const el = await mount({ ...ios, start });
      $(el, '#bg-start')!.click();
      await vi.waitFor(() => expect($(el, '#bg-error')!.textContent).toBe(BACKGROUND_TEST_NEVER_HIDDEN_COPY));
      expect($(el, '#bg-start')!.textContent).toBe('Run');
      el.remove();
    });

    it('without the audio session API the iOS flow does not apply', async () => {
      const el = await mount({ ios: true, audioSessionSupported: false, start: instant() });
      expect($(el, '#bg-title')!.textContent).toBe('Background audio test');
      el.remove();
    });
  });

  it('a start that fails shows why', async () => {
    const el = await mount({ start: vi.fn(async () => Promise.reject(new Error('Permission denied'))) });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-error')!.textContent).toContain('Permission denied'));
    el.remove();
  });
});
