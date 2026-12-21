// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  describeBackgroundTest,
  segmentVerdict,
  type BackgroundSample,
  type BackgroundTestData,
} from '../standalone/background-audio-test';
import '../standalone/background-audio-test-panel';
import { BACKGROUND_TEST_INSTRUCTION } from '../standalone/background-audio-test-panel';

/** One sample per 250 ms. `rate` is blocks per second, `zero` the share of all-zero blocks. */
function samplesOf(parts: Array<{ visibility: string; seconds: number; rate: number; zero: number; muted?: boolean }>) {
  const out: BackgroundSample[] = [];
  let t = 0;
  let blocks = 0;
  let zeroBlocks = 0;
  const push = (visibility: string, muted: boolean) =>
    out.push({ t, visibility, trackMuted: muted, trackState: 'live', ctxState: 'running', blocks, zeroBlocks });
  push(parts[0].visibility, false);
  for (const p of parts) {
    for (let i = 0; i < p.seconds * 4; i++) {
      t += 250;
      blocks += p.rate / 4;
      zeroBlocks += (p.rate / 4) * p.zero;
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
    expect(text).toContain('RESULT: audio kept flowing while hidden');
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
    expect(text).toContain('RESULT: audio STOPPED while hidden');
    expect(text).toMatch(/hidden\s+10\.0\s+50\s+100\s+100/);
  });

  it('no blocks while hidden reads as stopped', () => {
    const text = describeBackgroundTest(
      data(samplesOf([
        { visibility: 'visible', seconds: 10, rate: 50, zero: 0 },
        { visibility: 'hidden', seconds: 10, rate: 0, zero: 0 },
      ]))
    );
    expect(text).toContain('RESULT: audio STOPPED while hidden');
  });

  it('a run that was never hidden says so', () => {
    const text = describeBackgroundTest(data(samplesOf([{ visibility: 'visible', seconds: 10, rate: 50, zero: 0 }])));
    expect(text).toContain('never hidden');
  });
});

describe('<background-audio-test>', () => {
  type Panel = HTMLElement & { updateComplete: Promise<unknown>; start: unknown; copy: unknown; version: string; build: string };
  const mount = async (props: Partial<Panel>) => {
    const el = document.createElement('background-audio-test') as Panel;
    Object.assign(el, props);
    document.body.appendChild(el);
    await el.updateComplete;
    return el;
  };
  const $ = (el: Panel, sel: string) => el.shadowRoot!.querySelector(sel) as HTMLElement | null;

  it('runs, shows the instruction, then the report, and copies it', async () => {
    let finish!: (d: BackgroundTestData) => void;
    const stop = vi.fn();
    const start = vi.fn(async () => ({ done: new Promise<BackgroundTestData>(r => (finish = r)), stop }));
    const copy = vi.fn(async () => undefined);
    const el = await mount({ start, copy, version: '0.17.6', build: '121' });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-instruction')!.textContent).toBe(BACKGROUND_TEST_INSTRUCTION));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ version: '0.17.6', build: '121' }));
    finish(data(samplesOf([{ visibility: 'visible', seconds: 10, rate: 50, zero: 0 }])));
    await vi.waitFor(() => expect($(el, '#bg-report')!.textContent).toContain('Background audio test'));
    $(el, '#bg-copy')!.click();
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith($(el, '#bg-report')!.textContent));
    el.remove();
  });

  it('stops a run when it is removed (the microphone is released)', async () => {
    const stop = vi.fn();
    const start = vi.fn(async () => ({ done: new Promise<BackgroundTestData>(() => undefined), stop }));
    const el = await mount({ start });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-stop')).not.toBeNull());
    el.remove();
    expect(stop).toHaveBeenCalled();
  });

  it('a start that fails shows why', async () => {
    const el = await mount({ start: vi.fn(async () => Promise.reject(new Error('Permission denied'))) });
    $(el, '#bg-start')!.click();
    await vi.waitFor(() => expect($(el, '#bg-report')!.textContent).toContain('Permission denied'));
    el.remove();
  });
});
