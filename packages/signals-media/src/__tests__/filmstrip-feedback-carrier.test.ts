// Copied from presence ui/src/room/modules/__tests__/filmstrip-feedback-wiring.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
// Re-targeted: the fake StreamsStore becomes makeFakeHost, the module singleton becomes a FilmstripCarrier, the `video-filmstrip-rx` module id becomes the `filmstrip-feedback` kind and inbound reports go through host.deliver. Presence's "the feedback module is registered with no UI" has no package counterpart (the host routes kinds; there is no module registry). The last describe block is the port's own.
/**
 * Receiver feedback wiring (spec D6): the carrier reports what it
 * received to each clip's sender on kind `filmstrip-feedback`, and feeds
 * its targets' reports into the rate policy.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FilmstripCarrier } from '../filmstrip-carrier.js';
import { makeFakeHost } from './fake-host.js';
import { ManualClock } from './manual-clock.js';

const A = 'uhCAkPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'uhCAkPeerBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

let clock: ManualClock;
let fake: ReturnType<typeof makeFakeHost>;
let carrier: FilmstripCarrier;
let ctl: any;

const clipFrom = (seq: number) =>
  JSON.stringify({ seq, ts: Date.now(), w: 64, h: 64, n: 1, p: 167, t0: Date.now(), data: btoa('jpeg') });

const report = (rxBps: number, delayRiseMs: number, seq?: number) =>
  JSON.stringify({ v: 1, rxBps, delayRiseMs, windowMs: 1000, ...(seq === undefined ? {} : { seq }) });

const reports = () => fake.sent.filter(s => s.kind === 'filmstrip-feedback');
const feedback = (from: string, body: string) => fake.deliver('filmstrip-feedback', from, body);

beforeEach(() => {
  clock = new ManualClock(10_000);
  fake = makeFakeHost({ targets: [A], cadence: 'full', clock });
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:fake');
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
  carrier = new FilmstripCarrier();
  ctl = carrier;
  carrier.bind(fake.host);
  fake.attach({ filmstrip: carrier });
});

afterEach(() => {
  carrier.unbind();
  vi.restoreAllMocks();
});

describe('receiver feedback wiring', () => {
  test('clips one second apart send one report to their sender only', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    clock.advance(1000);
    fake.deliver('filmstrip', A, clipFrom(2));
    expect(reports()).toHaveLength(1);
    expect(reports()[0].targets).toEqual([A]);
    expect(JSON.parse(reports()[0].payload).v).toBe(1);
  });

  test("a current target's report reaches the policy as fresh", () => {
    feedback(A, report(5e6, 0));
    expect(ctl._currentFeedback()).toEqual({ status: 'fresh', rxBps: 5e6, delayRiseMs: 0, unreported: false });
  });

  test('a report from a peer we do not send to is ignored', () => {
    feedback(B, report(5e6, 0));
    expect(ctl._feedbackByPeer.has(B)).toBe(false);
  });

  test('a target that reported, then went silent for 3 s, is stale', () => {
    feedback(A, report(5e6, 0));
    clock.advance(3001);
    expect(ctl._currentFeedback()).toEqual({ status: 'stale' });
  });

  test('a new target with no report is flagged unreported', () => {
    feedback(A, report(5e6, 0));
    fake.setTargets([A, B]);
    expect(ctl._currentFeedback()).toMatchObject({ status: 'fresh', unreported: true });
  });

  test('the report counts the bytes the sender sent (second review F1)', () => {
    const chunk = clipFrom(1);
    fake.deliver('filmstrip', A, chunk);
    clock.advance(1000);
    fake.deliver('filmstrip', A, clipFrom(2));
    const r = JSON.parse(reports()[0].payload);
    // The sender times `body.length`, the whole JSON chunk; the report
    // must use the same basis or the two rates never agree.
    expect(r.rxBps).toBe(chunk.length * 8);
  });

  test('a peer that leaves the targets and returns starts unreported (second review F6)', () => {
    feedback(A, report(5e6, 0));
    fake.setTargets([B]);
    ctl._currentFeedback();
    fake.setTargets([A]);
    expect(ctl._currentFeedback()).toEqual({ status: 'none' });
  });

  test('a window with no sends forgets the feedback (second review F6)', () => {
    feedback(A, report(5e6, 0));
    ctl._onStatsWindow(1000);
    expect(ctl._feedbackByPeer.size).toBe(0);
  });

  test('a stop resets the receive window for that peer (second review F6)', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    fake.deliver('filmstrip', A, JSON.stringify({ kind: 'stop', seq: 2, ts: Date.now() }));
    expect(ctl._rxWindows.has(A)).toBe(false);
  });
});

/**
 * The conductor does not keep the order of direct signals (2026-11-24,
 * see `voice-reorder.ts`). A clip that arrives after a newer one is not
 * shown, because the picture never steps back, but it did arrive: it is
 * not a loss, and its bytes belong in the report the sender's rate
 * control reads.
 */
describe('a clip that arrives after a newer one', () => {
  test('is counted late, not lost', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    fake.deliver('filmstrip', A, clipFrom(3));
    expect(ctl.peers.get(A).clipsLost).toBe(1);
    fake.deliver('filmstrip', A, clipFrom(2));
    expect(ctl.peers.get(A).clipsLost).toBe(0);
    expect(carrier.getLateClips(A)).toBe(1);
    expect(ctl.peers.get(A).lastSeq).toBe(3);
  });

  test('a clip that never arrives stays lost', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    fake.deliver('filmstrip', A, clipFrom(3));
    fake.deliver('filmstrip', A, clipFrom(4));
    expect(ctl.peers.get(A).clipsLost).toBe(1);
    expect(carrier.getLateClips(A)).toBe(0);
  });

  test('its bytes reach the report to the sender', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    fake.deliver('filmstrip', A, clipFrom(3));
    const before = ctl._rxWindows.get(A).bytes;
    fake.deliver('filmstrip', A, clipFrom(2));
    expect(ctl._rxWindows.get(A).bytes).toBe(before + clipFrom(2).length);
  });

  test('a peer we have no clips from has no count', () => {
    expect(carrier.getLateClips(B)).toBeNull();
  });
});

/**
 * Review Focus 1: reports travel as direct signals, which do not keep
 * their order. A report that acknowledges less than one already applied
 * was overtaken on the way; applying it would move the window and the
 * policy's feedback back to an older picture of the link.
 */
describe('reports that arrive out of order', () => {
  async function sendClips(n: number) {
    for (let i = 0; i < n; i++) {
      ctl._handleClipFromWorker({
        bytes: new ArrayBuffer(300), w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: Date.now(),
      });
      await new Promise(r => setTimeout(r, 0));
    }
  }

  test('feedback older than the newest report changes nothing', async () => {
    await sendClips(3); // seqs 0, 1, 2
    feedback(A, report(80_000, 0, 2));
    const ack = carrier.getAckState(A);
    const fb = ctl._currentFeedback();
    expect(ack).toEqual({ unackedBytes: 0, windowBytes: 8000, acking: true });

    // Sent before the report above, delivered after it: a congested
    // picture of an older window.
    feedback(A, report(1_000, 5_000, 1));

    expect(carrier.getAckState(A)).toEqual(ack);
    expect(ctl._currentFeedback()).toEqual(fb);
  });

  test('a report at the same seq (an idle window closing) still applies', async () => {
    await sendClips(1);
    feedback(A, report(80_000, 0, 0));
    feedback(A, report(9_000, 0, 0));
    expect(ctl._currentFeedback()).toMatchObject({ status: 'fresh', rxBps: 9_000 });
  });
});
