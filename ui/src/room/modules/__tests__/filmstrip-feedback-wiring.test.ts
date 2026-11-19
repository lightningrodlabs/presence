/**
 * @vitest-environment jsdom
 *
 * Receiver feedback wiring (spec D6): the controller reports what it
 * received to each clip's sender on module id `video-filmstrip-rx`, and
 * feeds its targets' reports into the rate policy.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { writable } from 'svelte/store';
import { filmstripController } from '../video-filmstrip';
import { getModule } from '../registry';
import type { StreamsStore } from '../../../streams-store';

const A = 'uhCAkPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'uhCAkPeerBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

let now: number;
let sent: Array<{ moduleId: string; body: string; targets: string[] }>;
let targets: ReturnType<typeof writable<Set<string>>>;
let logs: string[];

function makeFakeStore(): StreamsStore {
  return {
    logger: { logCustomMessage: (m: string) => logs.push(m) },
    clock: { now: () => now, setTimeout: () => 0, clearTimeout: () => {} },
    _signalsTargets: { subscribe: targets.subscribe },
    signalsCadence: () => ({ mode: 'full' }),
    sendModuleData: async (moduleId: string, body: string, t?: Iterable<string>) => {
      sent.push({ moduleId, body, targets: [...(t ?? [])] });
    },
  } as unknown as StreamsStore;
}

const ctl = filmstripController as any;

const clipFrom = (seq: number) =>
  JSON.stringify({ seq, ts: Date.now(), w: 64, h: 64, n: 1, p: 167, t0: Date.now(), data: btoa('jpeg') });

const report = (rxBps: number, delayRiseMs: number) =>
  JSON.stringify({ v: 1, rxBps, delayRiseMs, windowMs: 1000 });

beforeEach(() => {
  now = 10_000;
  sent = [];
  logs = [];
  targets = writable(new Set([A]));
  URL.createObjectURL = vi.fn(() => 'blob:fake');
  URL.revokeObjectURL = vi.fn();
  filmstripController.bind(makeFakeStore());
});

afterEach(() => {
  filmstripController.unbind();
});

describe('receiver feedback wiring', () => {
  test('clips one second apart send one report to their sender only', () => {
    filmstripController.receiveFrame(A, clipFrom(1));
    now += 1000;
    filmstripController.receiveFrame(A, clipFrom(2));
    const reports = sent.filter(s => s.moduleId === 'video-filmstrip-rx');
    expect(reports).toHaveLength(1);
    expect(reports[0].targets).toEqual([A]);
    expect(JSON.parse(reports[0].body).v).toBe(1);
  });

  test("a current target's report reaches the policy as fresh", () => {
    filmstripController.receiveFeedback(A, report(5e6, 0));
    expect(ctl._currentFeedback()).toEqual({ status: 'fresh', rxBps: 5e6, delayRiseMs: 0, unreported: false });
  });

  test('a report from a peer we do not send to is ignored', () => {
    filmstripController.receiveFeedback(B, report(5e6, 0));
    expect(ctl._feedbackByPeer.has(B)).toBe(false);
  });

  test('a target that reported, then went silent for 3 s, is stale', () => {
    filmstripController.receiveFeedback(A, report(5e6, 0));
    now += 3001;
    expect(ctl._currentFeedback()).toEqual({ status: 'stale' });
  });

  test('a new target with no report is flagged unreported', () => {
    filmstripController.receiveFeedback(A, report(5e6, 0));
    targets.set(new Set([A, B]));
    expect(ctl._currentFeedback()).toMatchObject({ status: 'fresh', unreported: true });
  });

  test('the report counts the bytes the sender sent (second review F1)', () => {
    const chunk = clipFrom(1);
    filmstripController.receiveFrame(A, chunk);
    now += 1000;
    filmstripController.receiveFrame(A, clipFrom(2));
    const r = JSON.parse(sent.find(s => s.moduleId === 'video-filmstrip-rx')!.body);
    // The sender times `body.length`, the whole JSON chunk; the report
    // must use the same basis or the two rates never agree.
    expect(r.rxBps).toBe(chunk.length * 8);
  });

  test('a peer that leaves the targets and returns starts unreported (second review F6)', () => {
    filmstripController.receiveFeedback(A, report(5e6, 0));
    targets.set(new Set([B]));
    ctl._currentFeedback();
    targets.set(new Set([A]));
    expect(ctl._currentFeedback()).toEqual({ status: 'none' });
  });

  test('a window with no sends forgets the feedback (second review F6)', () => {
    filmstripController.receiveFeedback(A, report(5e6, 0));
    ctl._onStatsWindow(1000);
    expect(ctl._feedbackByPeer.size).toBe(0);
  });

  test('a stop resets the receive window for that peer (second review F6)', () => {
    filmstripController.receiveFrame(A, clipFrom(1));
    filmstripController.receiveFrame(A, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    expect(ctl._rxWindows.has(A)).toBe(false);
  });

  test('the feedback module is registered with no UI', () => {
    const mod = getModule('video-filmstrip-rx')!;
    expect(mod).toBeDefined();
    expect(mod.overlayElement).toBeUndefined();
    expect(mod.shareElement).toBeUndefined();
    expect((mod as any).renderToolbarButton).toBeUndefined();
  });
});
