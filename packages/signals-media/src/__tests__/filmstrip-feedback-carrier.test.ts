// Copied from presence ui/src/room/modules/__tests__/filmstrip-feedback-wiring.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
// Re-targeted: the fake StreamsStore becomes makeFakeHost, the module singleton becomes a FilmstripCarrier, the `video-filmstrip-rx` module id becomes the `filmstrip-feedback` kind and inbound reports go through host.deliver. Presence's "the feedback module is registered with no UI" has no package counterpart (the host routes kinds; there is no module registry). The last describe block is the port's own.
/**
 * Receiver feedback wiring (spec D6): the carrier reports what it
 * received to each clip's sender on kind `filmstrip-feedback`, and feeds
 * its targets' reports into each target's own state (`filmstrip-targets.ts`,
 * spec 2026-12-03).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FilmstripCarrier } from '../filmstrip-carrier.js';
import { FILMSTRIP_START_BPS, initialTargetLink } from '../filmstrip-target-link.js';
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
/** Sends one clip from our side, as the worker would hand it over. */
async function sendClip(bytes = 300) {
  ctl._handleClipFromWorker({
    bytes: new ArrayBuffer(bytes), w: 64, h: 64, n: 1, p: 167, t0: 0, capturedAt: Date.now(),
  });
  await new Promise(r => setTimeout(r, 0));
}
/** Drives target A into an episode: a first report, then one with a large delay rise. */
async function congestA() {
  await sendClip();
  feedback(A, report(5e6, 0, 0));
  clock.advance(500);
  await sendClip();
  clock.advance(500);
  feedback(A, report(20_000, 1200, 1));
  // Two congested reports in a row cut.
  clock.advance(500);
  await sendClip();
  clock.advance(500);
  feedback(A, report(20_000, 1200, 2));
}
const targetLines = () => fake.logs.filter(l => l.startsWith('FilmstripTarget'));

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

  test("a current target's report reaches that target's state", async () => {
    await sendClip();
    feedback(A, report(5e6, 0, 0));
    const t = ctl._targets.get(A);
    expect(t.lastReportAtMs).toBe(clock.now());
    expect(t.ledger.acking).toBe(true);
    expect(carrier.getAckState(A)).toMatchObject({ unackedBytes: 0, acking: true, phase: 'search' });
  });

  test('a report from a peer we do not send to is ignored', () => {
    feedback(B, report(5e6, 0));
    expect(ctl._targets.has(B)).toBe(false);
  });

  test('a target that reported, then stayed silent through two stale bounds with a clip unacknowledged, gets a silence cut', async () => {
    await sendClip();
    feedback(A, report(5e6, 0, 0));
    await sendClip();
    clock.advance(3001);
    ctl._onStatsWindow(1000);
    // The first silence only gives up the clip (a lost report looks the same).
    expect(carrier.getAckState(A)).toMatchObject({ phase: 'search', allowedBps: FILMSTRIP_START_BPS, unackedBytes: 0 });
    expect(targetLines()).toEqual([]);
    await sendClip();
    clock.advance(3001);
    ctl._onStatsWindow(1000);
    expect(carrier.getAckState(A)).toMatchObject({ phase: 'search', allowedBps: FILMSTRIP_START_BPS / 2 });
    expect(targetLines()).toHaveLength(1);
    expect(targetLines()[0]).toMatch(/reason=silence-cut/);
  });

  test('negative control: with nothing unacknowledged the same silence cuts nothing', async () => {
    await sendClip();
    feedback(A, report(5e6, 0, 0));
    clock.advance(3001);
    ctl._onStatsWindow(1000);
    expect(carrier.getAckState(A)).toMatchObject({ phase: 'search', allowedBps: FILMSTRIP_START_BPS });
    expect(targetLines()).toEqual([]);
  });

  test('a new target starts in search at the start rate, whatever the others do', async () => {
    await congestA();
    fake.setTargets([A, B]);
    clock.advance(1000);
    await sendClip();
    expect(ctl._targets.get(A).link.phase).toBe('track');
    expect(ctl._targets.get(B).link).toEqual(initialTargetLink());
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

  // Review Focus 3.
  test('a peer that leaves the targets and returns starts again in search at the start rate', async () => {
    await congestA();
    expect(ctl._targets.get(A).link.phase).toBe('track');
    fake.setTargets([B]);
    ctl._onStatsWindow(1000);
    expect(ctl._targets.has(A)).toBe(false);
    fake.setTargets([A]);
    ctl._onStatsWindow(1000);
    expect(ctl._targets.get(A).link).toEqual(initialTargetLink());
    expect(carrier.getAckState(A)).toBeNull();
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
 * counted late, and its bytes belong in the report the sender's rate
 * control reads.
 */
describe('a clip that arrives after a newer one', () => {
  test('is counted late', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    fake.deliver('filmstrip', A, clipFrom(3));
    fake.deliver('filmstrip', A, clipFrom(2));
    expect(carrier.getLateClips(A)).toBe(1);
    expect(ctl.peers.get(A).lastSeq).toBe(3);
  });

  test('a clip that never arrives is not counted late', () => {
    fake.deliver('filmstrip', A, clipFrom(1));
    fake.deliver('filmstrip', A, clipFrom(3));
    fake.deliver('filmstrip', A, clipFrom(4));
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
  test('feedback older than the newest report changes nothing', async () => {
    await sendClip(); // seq 0
    feedback(A, report(80_000, 0, 0));
    await sendClip(); // seq 1
    await sendClip(); // seq 2
    feedback(A, report(80_000, 0, 2));
    const before = ctl._targets;
    expect(carrier.getAckState(A)).toMatchObject({ unackedBytes: 0, acking: true, phase: 'search' });

    // Sent before the report above, delivered after it: a congested
    // picture of an older window.
    feedback(A, report(1_000, 5_000, 1));

    expect(ctl._targets).toBe(before);
    expect(targetLines()).toEqual([]);
  });

  test('a report at the same seq (an idle window closing) still applies', async () => {
    await sendClip();
    feedback(A, report(80_000, 0, 0));
    clock.advance(500);
    feedback(A, report(9_000, 0, 0));
    expect(ctl._targets.get(A).lastReportAtMs).toBe(clock.now());
  });
});
