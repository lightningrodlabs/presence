import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import { ManualClock } from '../../clock.testing.js';
import { FileShares } from '../hearth-file-shares.js';
import {
  HEARTH_FILE_QUEUE_MAX,
  HEARTH_FILE_REQUEST_TIMEOUT_MS,
  HEARTH_FILE_TRANSFERS_MAX,
} from '../hearth-file-pacing.js';
import { makeFakeHearthHost, wirePair, type FakeHearthHost } from '../hearth-host.testing.js';
import { RoomHearth } from '../room-hearth.js';

const ANA = 'uhCAkana';
const BEN = 'uhCAkben';
const CARO = 'uhCAkcaro';
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function bytesOf(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + 7) % 251;
  return out;
}
function fileOf(bytes: Uint8Array, name = 'a.bin'): File {
  return new File([bytes as BlobPart], name);
}

/** Runs the fake clock in steps, letting the async reads and sends settle between them. */
async function run(clock: ManualClock, ms: number, step = 10): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    await flush();
    clock.advance(step);
  }
  await flush();
}

async function setup(opts: { aOnSignals?: boolean; bOnSignals?: boolean; delayMs?: number } = {}) {
  const clock = new ManualClock(1_700_000_000_000);
  const hostA = makeFakeHearthHost({ myPubKey: ANA, clock, agents: [ANA, BEN] });
  const hostB = makeFakeHearthHost({ myPubKey: BEN, clock, agents: [ANA, BEN] });
  if (opts.aOnSignals) hostA.signalsMediaTargets = () => [BEN];
  if (opts.bOnSignals) hostB.signalsMediaTargets = () => [ANA];
  wirePair(hostA, hostB, { delayMs: opts.delayMs });
  const a = new RoomHearth(hostA);
  const b = new RoomHearth(hostB);
  a.start();
  b.start();
  await flush();
  return { clock, hostA, hostB, a, b };
}

const stateOf = (b: RoomHearth, created: number) => get(b.downloads)[created];
const offeredCreated = (b: RoomHearth) => get(b.stream.messages).find(m => m.attachment)!.created;
const chunksOf = (h: FakeHearthHost, t: string) => h.sent.filter(s => s.chunk.t === t);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('file transfer between two RoomHearths', () => {
  it('delivers a 300 KiB file whole', async () => {
    const { clock, a, b } = await setup();
    const bytes = bytesOf(300 * 1024);
    await a.offerFile(fileOf(bytes), 'here');
    await flush();
    const created = offeredCreated(b);
    expect(stateOf(b, created)).toBeUndefined();
    b.download(created);
    await run(clock, 200);
    const state = stateOf(b, created);
    expect(state).toMatchObject({ state: 'done' });
    expect((state as { bytes: Uint8Array }).bytes).toEqual(bytes);
  });

  it('with B on signals, every request is at most 16 KiB and one is open at a time', async () => {
    const { clock, hostA, hostB, a, b } = await setup({ bOnSignals: true });
    await a.offerFile(fileOf(bytesOf(100_000)));
    await flush();
    let open = 0;
    let peak = 0;
    hostB.afterSend.push(s => {
      if (s.chunk.t === 'FileReq') peak = Math.max(peak, ++open);
    });
    hostA.afterSend.push(s => {
      if (s.chunk.t === 'FileChunk') open--;
    });
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 300);
    expect(stateOf(b, created)).toMatchObject({ state: 'done' });
    const reqs = chunksOf(hostB, 'FileReq').map(s => s.chunk as { length: number });
    expect(reqs.length).toBe(Math.ceil(100_000 / 16_384));
    for (const r of reqs) expect(r.length).toBeLessThanOrEqual(16_384);
    expect(peak).toBe(1);
  });

  it('with A seeing B on signals, A sends chunks at least 250 ms apart', async () => {
    const { clock, hostA, a, b } = await setup({ aOnSignals: true });
    await a.offerFile(fileOf(bytesOf(4 * 131_072)));
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 3000, 10);
    expect(stateOf(b, created)).toMatchObject({ state: 'done' });
    const times = chunksOf(hostA, 'FileChunk').map(s => s.at);
    expect(times.length).toBe(4);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(250);
  });

  it('with both on signals and delivery after the send settles, A still sends chunks at least 250 ms apart (final review B1)', async () => {
    const { clock, hostA, a, b } = await setup({ aOnSignals: true, bOnSignals: true, delayMs: 20 });
    await run(clock, 100, 10); // the first pings arrive: each side reaches the other
    await a.offerFile(fileOf(bytesOf(4 * 16_384)));
    await run(clock, 100, 10);
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 3000, 10);
    expect(stateOf(b, created)).toMatchObject({ state: 'done' });
    const times = chunksOf(hostA, 'FileChunk').map(s => s.at);
    expect(times.length).toBe(4);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(250);
  });

  it("'slow' says that our call media is on signals (final review B3)", async () => {
    const { a, b } = await setup({ bOnSignals: true });
    await a.offerFile(fileOf(bytesOf(100_000)));
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    expect(stateOf(b, created)).toMatchObject({ state: 'downloading', slow: true });
  });

  it("'slow' is not set by a retried request off signals (final review B3)", async () => {
    const { clock, hostA, a, b } = await setup();
    await a.offerFile(fileOf(bytesOf(100_000)));
    await flush();
    const created = offeredCreated(b);
    hostA.blocked.add(BEN); // A answers nothing, so B's first requests time out and are retried
    b.download(created);
    clock.advance(HEARTH_FILE_REQUEST_TIMEOUT_MS);
    expect(stateOf(b, created)).toMatchObject({ state: 'downloading', slow: false });
  });

  it('gives up with timeout after two tries, and download again restarts it', async () => {
    const { clock, hostB, a, b } = await setup();
    const bytes = bytesOf(300 * 1024);
    await a.offerFile(fileOf(bytes));
    await flush();
    let cut = false;
    const deliver = hostB.deliver.bind(hostB);
    hostB.deliver = (from, chunk) => {
      if ((chunk as { t?: string }).t === 'FileChunk') {
        if (cut) return;
        cut = true;
      }
      deliver(from, chunk);
    };
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 2 * HEARTH_FILE_REQUEST_TIMEOUT_MS + 1000, 500);
    expect(stateOf(b, created)).toEqual({ state: 'error', reason: 'timeout' });
    expect(clock.pendingTimerCount).toBe(2); // the two ping intervals only
    hostB.deliver = deliver;
    b.download(created);
    await run(clock, 300);
    expect(stateOf(b, created)).toMatchObject({ state: 'done' });
  });

  it('reports hash-mismatch for a tampered chunk', async () => {
    const { clock, hostB, a, b } = await setup();
    await a.offerFile(fileOf(bytesOf(1000)));
    await flush();
    const deliver = hostB.deliver.bind(hostB);
    hostB.deliver = (from, chunk) => {
      const c = chunk as { t?: string; bytes?: string };
      if (c.t === 'FileChunk' && c.bytes) {
        deliver(from, { ...c, bytes: (c.bytes[0] === 'A' ? 'B' : 'A') + c.bytes.slice(1) });
      } else deliver(from, chunk);
    };
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 100);
    expect(stateOf(b, created)).toEqual({ state: 'error', reason: 'hash-mismatch' });
  });

  it('answers a request for an unknown file with FileGone', async () => {
    const { clock, hostA, a, b } = await setup();
    await a.sendText('x', {
      kind: 'file',
      fileId: 'nope',
      name: 'a',
      size: 10,
      sha256: 'a'.repeat(64),
    });
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 100);
    expect(chunksOf(hostA, 'FileGone').length).toBe(1);
    expect(stateOf(b, created)).toEqual({ state: 'error', reason: 'gone' });
  });

  it('ignores chunks from a third agent, for a wrong offset, a wrong length and zero bytes', async () => {
    const { clock, hostB, a, b } = await setup();
    const bytes = bytesOf(2000);
    await a.offerFile(fileOf(bytes));
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    const req = chunksOf(hostB, 'FileReq')[0].chunk as { transferId: string; length: number };
    const junk = (offset: number, b64: string) => ({
      t: 'FileChunk',
      transferId: req.transferId,
      offset,
      bytes: b64,
    });
    const ok = btoa(String.fromCharCode(...new Uint8Array(req.length).fill(9)));
    hostB.deliver(CARO, junk(0, ok)); // a third agent
    hostB.deliver(ANA, junk(5, ok)); // an offset nobody asked for
    hostB.deliver(ANA, junk(0, btoa('abc'))); // wrong length
    hostB.deliver(ANA, junk(0, '')); // zero bytes: the parser lets it pass
    hostB.deliver(ANA, { ...junk(0, ok), transferId: 'unknown' });
    await run(clock, 100);
    const state = stateOf(b, created) as { state: string; bytes: Uint8Array };
    expect(state.state).toBe('done');
    expect(state.bytes).toEqual(bytes);
  });

  it('stop leaves no timer armed and no download acting', async () => {
    const { clock, hostB, a, b } = await setup();
    await a.offerFile(fileOf(bytesOf(300 * 1024)));
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    expect(clock.pendingTimerCount).toBeGreaterThan(2);
    b.stop();
    const sentBefore = hostB.sent.length;
    expect(stateOf(b, created)).toEqual({ state: 'error', reason: 'cancelled' });
    a.stop();
    clock.advance(200_000);
    await flush();
    expect(clock.pendingTimerCount).toBe(0);
    expect(hostB.sent.length).toBe(sentBefore);
  });

  it('cancelDownload ends a download and later chunks are dropped', async () => {
    const { clock, a, b } = await setup();
    await a.offerFile(fileOf(bytesOf(300 * 1024)));
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    b.cancelDownload(created);
    await run(clock, 200);
    expect(stateOf(b, created)).toEqual({ state: 'error', reason: 'cancelled' });
  });

  it('a stopped sender leaves no timer armed', async () => {
    const { clock, a, b } = await setup({ aOnSignals: true });
    await a.offerFile(fileOf(bytesOf(4 * 131_072)));
    await flush();
    b.download(offeredCreated(b));
    await run(clock, 100);
    a.stop();
    b.stop();
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('an empty file is refused by offerFile and sends nothing', async () => {
    const { hostA, a } = await setup();
    await expect(a.offerFile(fileOf(new Uint8Array(0)))).rejects.toThrow();
    expect(get(a.stream.messages)).toEqual([]);
    expect(chunksOf(hostA, 'Msg')).toEqual([]);
  });

  it('a received offer of size 0 ends in done when the hash is the empty hash', async () => {
    const { clock, a, b } = await setup();
    await a.sendText('x', {
      kind: 'file',
      fileId: 'empty',
      name: 'a',
      size: 0,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
    await flush();
    const created = offeredCreated(b);
    b.download(created);
    await run(clock, 50);
    expect(stateOf(b, created)).toMatchObject({ state: 'done' });
  });
});

describe('several downloads from one sender', () => {
  async function offers(a: RoomHearth, b: RoomHearth, n: number) {
    for (let i = 0; i < n; i++) await a.offerFile(fileOf(bytesOf(300 * 1024 + i), `f${i}.bin`));
    await flush();
    return get(b.stream.messages).filter(m => m.attachment).map(m => m.created);
  }

  it('three concurrent downloads all finish with no request timing out', async () => {
    const { clock, a, b } = await setup();
    const createds = await offers(a, b, 3);
    for (const c of createds) b.download(c);
    await run(clock, 300);
    for (const c of createds) expect(stateOf(b, c)).toMatchObject({ state: 'done' });
  });

  it('a download past the cap waits without a timer, and starts when another finishes', async () => {
    const { clock, hostB, a, b } = await setup();
    const n = HEARTH_FILE_TRANSFERS_MAX + 2;
    const createds = await offers(a, b, n);
    for (const c of createds) b.download(c);
    const ids = () => new Set(chunksOf(hostB, 'FileReq').map(s => (s.chunk as { transferId: string }).transferId));
    expect(ids().size).toBe(HEARTH_FILE_TRANSFERS_MAX);
    for (const c of createds.slice(HEARTH_FILE_TRANSFERS_MAX)) {
      expect(stateOf(b, c)).toEqual({ state: 'downloading', done: 0, total: expect.any(Number), slow: false });
    }
    await run(clock, 600);
    for (const c of createds) expect(stateOf(b, c)).toMatchObject({ state: 'done' });
    expect(ids().size).toBe(n);
  });

  it('cancel and stop end a waiting download with no timer left', async () => {
    const { clock, hostB, a, b } = await setup();
    const createds = await offers(a, b, HEARTH_FILE_TRANSFERS_MAX + 2);
    for (const c of createds) b.download(c);
    const [w1, w2] = createds.slice(HEARTH_FILE_TRANSFERS_MAX);
    b.cancelDownload(w1);
    expect(stateOf(b, w1)).toEqual({ state: 'error', reason: 'cancelled' });
    b.stop();
    expect(stateOf(b, w2)).toEqual({ state: 'error', reason: 'cancelled' });
    a.stop();
    const sent = hostB.sent.length;
    await run(clock, 100);
    expect(clock.pendingTimerCount).toBe(0);
    expect(hostB.sent.length).toBe(sent);
  });
});

describe('sends that do not settle', () => {
  async function stalled() {
    const env = await setup();
    await env.a.offerFile(fileOf(bytesOf(100_000)));
    const fileId = (get(env.a.stream.messages)[0].attachment as { fileId: string }).fileId;
    const settlers: Array<() => void> = [];
    let outstanding = 0;
    let peak = 0;
    const real = env.hostA.send.bind(env.hostA);
    env.hostA.send = (to, chunk) => {
      void real(to, chunk);
      if (chunk.t !== 'FileChunk') return Promise.resolve();
      peak = Math.max(peak, ++outstanding);
      return new Promise<void>(resolve =>
        settlers.push(() => {
          outstanding--;
          resolve();
        }),
      );
    };
    const req = (transferId: string, offset: number) =>
      env.hostA.deliver(BEN, { t: 'FileReq', fileId, transferId, offset, length: 100 });
    return { ...env, settlers, req, peak: () => peak, outstanding: () => outstanding };
  }
  const total = HEARTH_FILE_TRANSFERS_MAX * HEARTH_FILE_QUEUE_MAX;

  it('keeps reads and unsettled sends at or under the total, and serves again after they settle', async () => {
    const { clock, req, settlers, peak, outstanding } = await stalled();
    const read = vi.spyOn(FileShares.prototype, 'read');
    for (let i = 0; i < 100; i++) {
      req(`t-${i % HEARTH_FILE_TRANSFERS_MAX}`, i * 100);
      await flush();
      expect(read.mock.calls.length).toBeLessThanOrEqual(total);
    }
    await run(clock, 1000, 50);
    expect(read.mock.calls.length).toBeLessThanOrEqual(total);
    expect(peak()).toBeLessThanOrEqual(total);
    expect(outstanding()).toBeLessThanOrEqual(total);
    const before = read.mock.calls.length;
    for (const settle of settlers.splice(0)) settle();
    await run(clock, 100, 10);
    req('t-0', 50_000);
    await run(clock, 100, 10);
    expect(read.mock.calls.length).toBe(before + 1);
  });

  it('refuses a repeat of a request that is being sent', async () => {
    const { clock, req } = await stalled();
    const read = vi.spyOn(FileShares.prototype, 'read');
    req('t-1', 0);
    await run(clock, 50, 10);
    req('t-1', 0);
    await run(clock, 50, 10);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('what the sender reads', () => {
  it('does not read for hostile requests, and does for a valid one (negative control)', async () => {
    const { clock, hostA, a } = await setup();
    await a.offerFile(fileOf(bytesOf(1000)));
    const fileId = (get(a.stream.messages)[0].attachment as { fileId: string }).fileId;
    const read = vi.spyOn(FileShares.prototype, 'read');
    const req = { t: 'FileReq', fileId, transferId: 't-1', offset: 0, length: 100 };
    for (const bad of [
      { ...req, offset: -1 },
      { ...req, length: 50_000_000 },
      { ...req, fileId: '../etc/passwd' },
      { ...req, length: 0 },
    ]) {
      hostA.deliver(BEN, bad);
    }
    await run(clock, 50);
    expect(read).not.toHaveBeenCalled();
    expect(chunksOf(hostA, 'FileChunk')).toEqual([]);
    expect(chunksOf(hostA, 'FileGone')).toEqual([]); // the parser dropped them, not the sender
    hostA.deliver(BEN, req);
    await run(clock, 50);
    expect(read).toHaveBeenCalledTimes(1);
    expect(chunksOf(hostA, 'FileChunk').length).toBe(1);
  });

  it('answers nobody who is blocked', async () => {
    const { clock, hostA, a } = await setup();
    await a.offerFile(fileOf(bytesOf(1000)));
    const fileId = (get(a.stream.messages)[0].attachment as { fileId: string }).fileId;
    hostA.blocked.add(BEN);
    hostA.deliver(BEN, { t: 'FileReq', fileId, transferId: 't-1', offset: 0, length: 100 });
    hostA.deliver(BEN, { t: 'FileReq', fileId: 'other', transferId: 't-2', offset: 0, length: 100 });
    await run(clock, 50);
    expect(chunksOf(hostA, 'FileChunk')).toEqual([]);
    expect(chunksOf(hostA, 'FileGone')).toEqual([]);
  });

  it('holds at most HEARTH_FILE_QUEUE_MAX requests per transfer', async () => {
    const { clock, hostA, a } = await setup({ aOnSignals: true });
    await a.offerFile(fileOf(bytesOf(100_000)));
    const fileId = (get(a.stream.messages)[0].attachment as { fileId: string }).fileId;
    const read = vi.spyOn(FileShares.prototype, 'read');
    for (let i = 0; i < 40; i++) {
      hostA.deliver(BEN, { t: 'FileReq', fileId, transferId: 't-1', offset: i * 100, length: 100 });
    }
    await run(clock, 20_000, 50);
    expect(chunksOf(hostA, 'FileChunk').length).toBe(HEARTH_FILE_QUEUE_MAX);
    expect(read).toHaveBeenCalledTimes(HEARTH_FILE_QUEUE_MAX);
  });

  it('dropped requests are logged as one count per queue, not one line each (final review B4)', async () => {
    const { clock, hostA, a } = await setup({ aOnSignals: true });
    await a.offerFile(fileOf(bytesOf(100_000)));
    const fileId = (get(a.stream.messages)[0].attachment as { fileId: string }).fileId;
    for (let i = 0; i < 40; i++) {
      hostA.deliver(BEN, { t: 'FileReq', fileId, transferId: 't-1', offset: i * 100, length: 100 });
    }
    await run(clock, 20_000, 50);
    const lines = hostA.logs.filter(l => l.includes('dropped'));
    expect(lines).toEqual([`HearthFile requests dropped count=${40 - HEARTH_FILE_QUEUE_MAX}`]);
  });

  it('a queue still open at stop logs its drops', async () => {
    const { hostA, a } = await setup({ aOnSignals: true });
    await a.offerFile(fileOf(bytesOf(100_000)));
    const fileId = (get(a.stream.messages)[0].attachment as { fileId: string }).fileId;
    for (let i = 0; i < 10; i++) {
      hostA.deliver(BEN, { t: 'FileReq', fileId, transferId: 't-1', offset: i * 100, length: 100 });
    }
    a.stop();
    expect(hostA.logs.filter(l => l.includes('dropped'))).toEqual([
      `HearthFile requests dropped count=${10 - HEARTH_FILE_QUEUE_MAX}`,
    ]);
  });

  it('a requester with more transfers than the cap gets nothing for the extra ones', async () => {
    const { clock, hostA, a } = await setup({ aOnSignals: true });
    await a.offerFile(fileOf(bytesOf(100_000)));
    const fileId = (get(a.stream.messages)[0].attachment as { fileId: string }).fileId;
    const total = HEARTH_FILE_TRANSFERS_MAX * HEARTH_FILE_QUEUE_MAX; // the most we hold for one requester
    for (let t = 0; t < HEARTH_FILE_TRANSFERS_MAX + 2; t++) {
      for (let i = 0; i < 20; i++) {
        hostA.deliver(BEN, { t: 'FileReq', fileId, transferId: `t-${t}`, offset: i * 100, length: 100 });
      }
    }
    await run(clock, 30_000, 50);
    const chunks = chunksOf(hostA, 'FileChunk').map(s => (s.chunk as { transferId: string }).transferId);
    expect(chunks.length).toBeLessThanOrEqual(total);
    expect(new Set(chunks).size).toBe(HEARTH_FILE_TRANSFERS_MAX);
    expect(chunks.includes(`t-${HEARTH_FILE_TRANSFERS_MAX}`)).toBe(false);
    expect(chunks.includes(`t-${HEARTH_FILE_TRANSFERS_MAX + 1}`)).toBe(false);
  });
});

describe('releasing a saved file', () => {
  it('markFileSaved turns done into saved and drops the bytes; other states are untouched', async () => {
    const { clock, a, b } = await setup();
    await a.offerFile(fileOf(bytesOf(1000)));
    await flush();
    const created = offeredCreated(b);
    b.markFileSaved(created);
    expect(stateOf(b, created)).toBeUndefined();
    b.download(created);
    b.markFileSaved(created);
    expect(stateOf(b, created)).toMatchObject({ state: 'downloading' });
    await run(clock, 200);
    expect(stateOf(b, created)).toMatchObject({ state: 'done' });
    b.markFileSaved(created);
    expect(stateOf(b, created)).toEqual({ state: 'saved' });
  });
});
