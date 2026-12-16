// `liveMediaOver` against a fake socket. The request and reply JSON comes
// from the fixture that also pins the bridge
// (crates/weave-live-bridge/src/control.rs).
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { liveMediaOver, LIVE_CLOSE_TIMEOUT_MS, LIVE_SEND_BUFFER_MAX_BYTES } from '../live-media-client.js';
import { FakeLiveSocket } from '../live-media.testing.js';
import { LiveError, type LiveSession, type LiveState } from '../live-media.js';
import { encodeAudio, encodeVideo, decodeMedia } from '../live-wire.js';

type Named = { name: string; json: Record<string, any> };
const FIXTURE: { requests: Named[]; replies: Named[]; events: Named[] } = JSON.parse(
  readFileSync(new URL('../../../../crates/weave-live-bridge/fixtures/control.json', import.meta.url), 'utf8'),
);
const request = (name: string) => FIXTURE.requests.find(c => c.name === name)!.json;
const reply = (name: string) => FIXTURE.replies.find(c => c.name === name)!.json;
const event = (name: string) => FIXTURE.events.find(c => c.name === name)!.json;
const noId = ({ id: _id, ...rest }: Record<string, any>) => rest;
/** Lets the promise chain of the client run. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const NO_PAGE_COUNTS = { pageBadMessages: 0, pageUnknownSub: 0, pageSkippedPushes: 0 };
const VIDEO = { width: 640, height: 360, fps: 15 };
const ORIGIN = request('subscribe').origin;

function start(timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout }) {
  const sockets: FakeLiveSocket[] = [];
  const urls: string[] = [];
  const api = liveMediaOver({
    ...(timers ? { timers } : {}),
    url: 'ws://127.0.0.1:1234',
    token: 't0',
    openSocket: url => {
      urls.push(url);
      const s = new FakeLiveSocket();
      sockets.push(s);
      return s;
    },
  });
  return { api, sockets, urls };
}

/** The merged answer of `session.stats()`, with the bridge replying as in the fixture. */
async function statsOf(session: LiveSession, socket: FakeLiveSocket) {
  const stats = session.stats();
  socket.ok('stats', reply('stats').ok);
  return stats;
}

/** A session whose hello and open were answered with the fixture's replies. */
async function opened(
  timers?: Parameters<typeof start>[0],
): Promise<{ session: LiveSession; socket: FakeLiveSocket }> {
  const { api, sockets } = start(timers);
  const pending = api.open({ roomKey: 'room', video: VIDEO });
  const socket = sockets[0];
  socket.deliverOpen();
  await settle();
  socket.ok('hello');
  await settle();
  socket.ok('open', reply('opened').ok);
  return { session: await pending, socket };
}

describe('liveMediaOver: open', () => {
  it('says hello with the token, then opens, and resolves with the reply', async () => {
    const { api, sockets, urls } = start();
    const pending = api.open({ roomKey: 'room', video: VIDEO });
    const socket = sockets[0];
    expect(urls).toEqual(['ws://127.0.0.1:1234']);
    expect(socket.binaryType).toBe('arraybuffer');
    expect(socket.sent).toEqual([]);
    socket.deliverOpen();
    await settle();
    expect(socket.sentJson()).toEqual([request('hello')]);
    socket.ok('hello');
    await settle();
    expect(socket.sentJson()).toEqual([request('hello'), request('open')]);
    socket.deliver(reply('opened'));
    const session = await pending;
    expect(session.endpointId).toBe('aa');
    expect(session.protocol).toBe('p1');
  });

  it('rejects and closes the socket if the hello is refused', async () => {
    const { api, sockets } = start();
    const pending = api.open({ roomKey: 'room', video: VIDEO });
    sockets[0].deliverOpen();
    await settle();
    sockets[0].err('hello', 'bad-token');
    await expect(pending).rejects.toMatchObject({ code: 'bad-token' });
    expect(sockets[0].closeCalls).toBe(1);
  });

  it('rejects with the code if open is refused, and with closed if the socket never opens', async () => {
    const a = start();
    const refused = a.api.open({ roomKey: 'room', video: VIDEO });
    a.sockets[0].deliverOpen();
    await settle();
    a.sockets[0].ok('hello');
    await settle();
    a.sockets[0].err('open', 'bind', 'could not bind the endpoint');
    const error = await refused.catch(e => e);
    expect(error).toBeInstanceOf(LiveError);
    expect(error).toMatchObject({ code: 'bind', message: 'could not bind the endpoint' });

    const b = start();
    const never = b.api.open({ roomKey: 'room', video: VIDEO });
    b.sockets[0].deliverClose();
    await expect(never).rejects.toMatchObject({ code: 'closed' });
  });

  it('opens one socket for each session', async () => {
    const { api, sockets } = start();
    void api.open({ roomKey: 'a', video: VIDEO }).catch(() => {});
    void api.open({ roomKey: 'b', video: VIDEO }).catch(() => {});
    expect(sockets.length).toBe(2);
  });
});

describe('liveMediaOver: requests', () => {
  it('sends each call as the fixture request, ids apart', async () => {
    const { session, socket } = await opened();
    const origin = session.origin();
    expect(noId(socket.last('origin'))).toEqual(noId(request('origin')));
    socket.ok('origin', reply('origin without a relay').ok);
    expect(await origin).toEqual({ endpointId: 'aa', directAddrs: [] });

    const audience = session.setAudience(['aa', 'bb']);
    expect(noId(socket.last('setAudience'))).toEqual(noId(request('setAudience')));
    socket.deliver({ id: socket.last('setAudience').id, ok: {} });
    // A bridge that names no skipped ids: none were skipped.
    expect(await audience).toEqual({ skipped: [] });

    const publishing = session.setPublishing({ audio: true, video: false });
    expect(noId(socket.last('setPublishing'))).toEqual(noId(request('setPublishing')));
    socket.ok('setPublishing');
    expect(await publishing).toBeUndefined();

    const stats = session.stats();
    expect(noId(socket.last('stats'))).toEqual(noId(request('stats')));
    socket.ok('stats', reply('stats').ok);
    expect(await stats).toEqual({ ...reply('stats').ok, ...NO_PAGE_COUNTS });

    const ids = socket.sentJson().map(m => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('setAudience answers the ids the bridge skipped, strings only (final review I3)', async () => {
    const { session, socket } = await opened();
    const audience = session.setAudience(['aa', 'bad']);
    socket.deliver({ id: socket.last('setAudience').id, ok: { skipped: ['bad', 7, null] } });
    expect(await audience).toEqual({ skipped: ['bad'] });
  });

  it('rejects with a LiveError that carries the code', async () => {
    const { session, socket } = await opened();
    const audience = session.setAudience(['garbage']);
    socket.deliver({ ...reply('error'), id: socket.last('setAudience').id });
    const error = await audience.catch(e => e);
    expect(error).toBeInstanceOf(LiveError);
    expect(error).toMatchObject({ code: 'bad-id', message: 'not an endpoint id: garbage' });
  });

  it('resolves two calls in flight by id, in either order of reply (the fake can reorder)', async () => {
    const { session, socket } = await opened();
    const first = session.origin();
    const second = session.stats();
    const [originId, statsId] = [socket.last('origin').id, socket.last('stats').id];
    // The later request is answered first.
    socket.deliver({ id: statsId, ok: reply('stats').ok });
    socket.deliver({ id: originId, ok: reply('origin without a relay').ok });
    expect(await first).toEqual({ endpointId: 'aa', directAddrs: [] });
    expect(await second).toEqual({ ...reply('stats').ok, ...NO_PAGE_COUNTS });
  });

  it('ignores a reply to no request and a message that is not JSON', async () => {
    const { session, socket } = await opened();
    socket.deliver({ id: 999, ok: {} });
    socket.deliver('not json');
    socket.deliver({ ev: 'state', sub: 42, state: 'connected' });
    const stats = session.stats();
    socket.ok('stats', reply('stats').ok);
    expect(await stats).toEqual({ ...reply('stats').ok, ...NO_PAGE_COUNTS });
  });
});

describe('liveMediaOver: subscriptions', () => {
  it('subscribes at once with sub 1 and routes state, video and audio to it', async () => {
    const { session, socket } = await opened();
    const sub = session.subscribe(ORIGIN, { maxHeight: 360 });
    expect(noId(socket.last('subscribe'))).toEqual(noId(request('subscribe')));
    const states: LiveState[] = [];
    const frames: { width: number; height: number; bytes: number }[] = [];
    const blocks: number[] = [];
    sub.on('state', s => states.push(s));
    sub.on('video', f => frames.push({ width: f.width, height: f.height, bytes: f.data.length }));
    sub.on('audio', a => blocks.push(a.length));
    socket.ok('subscribe');

    for (const name of ['connecting', 'connected']) socket.deliver({ ...event(name), sub: 1 });
    socket.deliver(withSub(encodeVideo({ width: 4, height: 2, data: new Uint8Array(12) }), 1));
    socket.deliver(withSub(encodeAudio(new Float32Array(960)), 1));
    // Another subscription's media and state reach no callback of this one.
    socket.deliver(withSub(encodeVideo({ width: 4, height: 2, data: new Uint8Array(12) }), 2));
    socket.deliver({ ...event('connected'), sub: 2 });
    socket.deliver(new ArrayBuffer(3));

    expect(states).toEqual([{ state: 'connecting' }, { state: 'connected' }]);
    expect(frames).toEqual([{ width: 4, height: 2, bytes: 12 }]);
    expect(blocks).toEqual([960]);

    socket.deliver({ ...event('failed'), sub: 1 });
    expect(states[2]).toEqual({ state: 'failed', reason: 'the broadcast ended' });
  });

  it('a subStats reply with no rttMs, or one that is not a number, reads rttMs as null', async () => {
    for (const rttMs of [undefined, 'fast', NaN]) {
      const { session, socket } = await opened();
      const sub = session.subscribe(ORIGIN, { maxHeight: 360 });
      const stats = sub.stats();
      const rest = { ...(reply('subStats').ok as Record<string, unknown>) };
      delete rest.rttMs;
      socket.ok('subStats', rttMs === undefined ? rest : { ...rest, rttMs });
      expect(await stats).toEqual({ ...rest, rttMs: null });
    }
  });

  it('numbers a second subscription 2 and sends setMaxHeight and subStats for the right one', async () => {
    const { session, socket } = await opened();
    session.subscribe(ORIGIN, { maxHeight: 360 });
    const second = session.subscribe(ORIGIN, { maxHeight: 180 });
    expect(socket.last('subscribe')).toMatchObject({ sub: 2, maxHeight: 180 });
    second.setMaxHeight(720);
    expect(noId(socket.last('setMaxHeight'))).toEqual({ op: 'setMaxHeight', sub: 2, maxHeight: 720 });
    const stats = second.stats();
    expect(noId(socket.last('subStats'))).toEqual({ op: 'subStats', sub: 2 });
    socket.ok('subStats', reply('subStats').ok);
    expect(await stats).toEqual(reply('subStats').ok);
  });

  it('reports a refused subscribe as failed', async () => {
    const { session, socket } = await opened();
    const sub = session.subscribe({ endpointId: 'aa', directAddrs: ['nowhere'] }, { maxHeight: 360 });
    const states: LiveState[] = [];
    sub.on('state', s => states.push(s));
    socket.err('subscribe', 'bad-request', 'an address does not parse');
    await settle();
    expect(states).toEqual([{ state: 'failed', reason: 'an address does not parse' }]);
  });

  it('close sends unsubscribe, and later messages for it reach no callback', async () => {
    const { session, socket } = await opened();
    const sub = session.subscribe(ORIGIN, { maxHeight: 360 });
    const seen = vi.fn();
    sub.on('state', seen);
    sub.on('video', seen);
    sub.close();
    expect(noId(socket.last('unsubscribe'))).toEqual(noId(request('unsubscribe')));
    socket.deliver({ ...event('closed'), sub: 1 });
    socket.deliver(withSub(encodeVideo({ width: 4, height: 2, data: new Uint8Array(12) }), 1));
    expect(seen).not.toHaveBeenCalled();
    // A refused unsubscribe is not an unhandled rejection.
    socket.err('unsubscribe', 'unknown-sub');
    await settle();
  });
});

describe('liveMediaOver: numbers the bridge reads as whole', () => {
  // The bridge parses these as unsigned integers and refuses the whole
  // request otherwise. A camera reports 29.97 fps, and a tile's height times
  // the pixel ratio is seldom whole.
  it('open sends a whole size and rate', async () => {
    const { api, sockets } = start();
    void api.open({ roomKey: 'room', video: { width: 640.4, height: 359.6, fps: 29.97 } }).catch(() => {});
    sockets[0].deliverOpen();
    await settle();
    sockets[0].ok('hello');
    await settle();
    expect(sockets[0].last('open').video).toEqual({ width: 640, height: 360, fps: 30 });
  });

  it('subscribe and setMaxHeight send a whole height of at least 1', async () => {
    const { session, socket } = await opened();
    const sub = session.subscribe(ORIGIN, { maxHeight: 202.5 });
    expect(socket.last('subscribe').maxHeight).toBe(203);
    sub.setMaxHeight(0.2);
    expect(socket.last('setMaxHeight').maxHeight).toBe(1);
    sub.setMaxHeight(359.4);
    expect(socket.last('setMaxHeight').maxHeight).toBe(359);
  });

  it('open rejects a size or rate that is not a number, and opens no socket', async () => {
    const { api, sockets } = start();
    await expect(api.open({ roomKey: 'room', video: { width: NaN, height: 360, fps: 15 } })).rejects.toMatchObject({
      code: 'bad-request',
    });
    await expect(api.open({ roomKey: 'room', video: { width: 640, height: 360, fps: 0 } })).rejects.toMatchObject({
      code: 'bad-request',
    });
    expect(sockets).toEqual([]);
  });
});

describe('liveMediaOver: media out', () => {
  it('sends one binary message for each push, in the wire format', async () => {
    const { session, socket } = await opened();
    session.pushVideo({ width: 4, height: 2, data: new Uint8Array(12).fill(7) });
    session.pushAudio(new Float32Array(960).fill(0.5));
    const sent = socket.sentBinary().map(decodeMedia);
    expect(sent.map(m => [m.kind, m.kind === 'bad' ? -1 : m.sub])).toEqual([['video', 0], ['audio', 0]]);
    expect(sent[0].kind === 'video' && Array.from(sent[0].frame.data)).toEqual(new Array(12).fill(7));
    expect(sent[1].kind === 'audio' && sent[1].samples[959]).toBe(0.5);
  });

  it('does not throw for media of the wrong size, and sends nothing', async () => {
    const { session, socket } = await opened();
    expect(() => session.pushVideo({ width: 4, height: 2, data: new Uint8Array(5) })).not.toThrow();
    expect(() => session.pushAudio(new Float32Array(10))).not.toThrow();
    expect(socket.sentBinary()).toEqual([]);
  });

  it('counts a push it could not send in the push errors of stats', async () => {
    const { session, socket } = await opened();
    session.pushVideo({ width: 4, height: 2, data: new Uint8Array(5) });
    session.pushAudio(new Float32Array(10));
    const stats = session.stats();
    socket.ok('stats', reply('stats').ok);
    expect((await stats).pushErrors).toBe(reply('stats').ok.pushErrors + 2);
  });
});

describe('liveMediaOver: the end of a session', () => {
  it('close sends close, closes the socket, tells the subscriptions, and onLost does not run', async () => {
    const { session, socket } = await opened();
    const lost = vi.fn();
    const states: LiveState[] = [];
    session.onLost(lost);
    session.subscribe(ORIGIN, { maxHeight: 360 }).on('state', s => states.push(s));
    const closing = session.close();
    expect(noId(socket.last('close'))).toEqual(noId(request('close')));
    socket.ok('close');
    await closing;
    expect(socket.closeCalls).toBe(1);
    expect(lost).not.toHaveBeenCalled();
    expect(states).toEqual([{ state: 'closed' }]);
    // A second close does nothing.
    await session.close();
    expect(socket.closeCalls).toBe(1);
  });

  it('close resolves even if the socket ends before the reply', async () => {
    const { session, socket } = await opened();
    const lost = vi.fn();
    session.onLost(lost);
    const closing = session.close();
    socket.deliverClose();
    await closing;
    expect(lost).not.toHaveBeenCalled();
  });

  it('after close, every call rejects with closed and a push sends nothing', async () => {
    const { session, socket } = await opened();
    const closing = session.close();
    socket.ok('close');
    await closing;
    const sentBefore = socket.sent.length;
    await expect(session.stats()).rejects.toMatchObject({ code: 'closed' });
    await expect(session.setAudience([])).rejects.toMatchObject({ code: 'closed' });
    await expect(session.setPublishing({ audio: true, video: true })).rejects.toMatchObject({ code: 'closed' });
    await expect(session.origin()).rejects.toMatchObject({ code: 'closed' });
    expect(() => session.pushVideo({ width: 4, height: 2, data: new Uint8Array(12) })).not.toThrow();
    expect(() => session.pushAudio(new Float32Array(960))).not.toThrow();
    const late: LiveState[] = [];
    session.subscribe(ORIGIN, { maxHeight: 360 }).on('state', s => late.push(s));
    await settle();
    expect(late).toEqual([{ state: 'failed', reason: 'the session ended' }]);
    expect(socket.sent.length).toBe(sentBefore);
  });

  it('a socket that closes under the session fails everything once', async () => {
    const { session, socket } = await opened();
    const lost = vi.fn();
    session.onLost(lost);
    const states: LiveState[] = [];
    const sub = session.subscribe(ORIGIN, { maxHeight: 360 });
    sub.on('state', s => states.push(s));
    const done: LiveState[] = [];
    const finished = session.subscribe(ORIGIN, { maxHeight: 360 });
    finished.on('state', s => done.push(s));
    socket.deliver({ ...event('failed'), sub: 2 });
    const inFlight = session.stats();

    socket.deliverClose();
    await expect(inFlight).rejects.toMatchObject({ code: 'closed' });
    await expect(session.stats()).rejects.toMatchObject({ code: 'closed' });
    await expect(sub.stats()).rejects.toMatchObject({ code: 'closed' });
    expect(() => session.pushVideo({ width: 4, height: 2, data: new Uint8Array(12) })).not.toThrow();
    expect(states).toEqual([{ state: 'failed', reason: 'the session ended' }]);
    // A subscription that already failed is not told again.
    expect(done).toEqual([{ state: 'failed', reason: 'the broadcast ended' }]);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledWith('the session ended');
    socket.deliverClose();
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe('liveMediaOver: what the page drops', () => {
  const frame = { width: 4, height: 2, data: new Uint8Array(12) };

  it('counts a bad binary message and media for an unknown subscription', async () => {
    const { session, socket } = await opened();
    socket.deliver(new ArrayBuffer(3));
    socket.deliver(withSub(encodeAudio(new Float32Array(960)), 99));
    expect(await statsOf(session, socket)).toMatchObject({ pageBadMessages: 1, pageUnknownSub: 1 });
  });

  it('counts a video message of an odd size as a bad message', async () => {
    const { session, socket } = await opened();
    // The encoder refuses an odd width, so the message is made even and patched.
    const odd = encodeVideo({ width: 4, height: 2, data: new Uint8Array(12) });
    new DataView(odd).setUint16(2, 3, true);
    socket.deliver(withSub(odd, 1));
    expect(await statsOf(session, socket)).toMatchObject({ pageBadMessages: 1, pageUnknownSub: 0 });
  });

  it('media for a known subscription counts as neither', async () => {
    const { session, socket } = await opened();
    session.subscribe(ORIGIN, { maxHeight: 360 });
    socket.deliver(withSub(encodeAudio(new Float32Array(960)), 1));
    expect(await statsOf(session, socket)).toMatchObject(NO_PAGE_COUNTS);
  });

  it('skips a video push above the send buffer limit and counts it, and sends audio', async () => {
    const { session, socket } = await opened();
    socket.bufferedAmount = LIVE_SEND_BUFFER_MAX_BYTES + 1;
    session.pushVideo(frame);
    session.pushAudio(new Float32Array(960));
    expect(socket.sentBinary()).toHaveLength(1);
    expect(decodeMedia(socket.sentBinary()[0]).kind).toBe('audio');
    expect(await statsOf(session, socket)).toMatchObject({ pageSkippedPushes: 1 });
  });

  it('sends a video push at the limit (negative control: nothing is skipped under it)', async () => {
    const { session, socket } = await opened();
    session.pushVideo(frame);
    session.pushAudio(new Float32Array(960));
    expect(socket.sentBinary()).toHaveLength(2);
    socket.bufferedAmount = LIVE_SEND_BUFFER_MAX_BYTES;
    session.pushVideo(frame);
    expect(socket.sentBinary()).toHaveLength(3);
    expect(await statsOf(session, socket)).toMatchObject({ pageSkippedPushes: 0 });
  });
});

describe('liveMediaOver: callbacks that throw', () => {
  it('a state callback that throws at session end does not stop the others', async () => {
    const { session, socket } = await opened();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lost: string[] = [];
    session.onLost(r => lost.push(r));
    const first = session.subscribe(ORIGIN, { maxHeight: 360 });
    first.on('state', () => {
      throw new Error('boom');
    });
    const secondStates: LiveState[] = [];
    session.subscribe(ORIGIN, { maxHeight: 360 }).on('state', s => secondStates.push(s));
    socket.deliverClose();
    expect(secondStates[secondStates.length - 1]).toEqual({ state: 'failed', reason: 'the session ended' });
    expect(lost).toEqual(['the session ended']);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('a lost callback that throws does not stop the next one', async () => {
    const { session, socket } = await opened();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const second = vi.fn();
    session.onLost(() => {
      throw new Error('boom');
    });
    session.onLost(second);
    socket.deliverClose();
    expect(second).toHaveBeenCalledWith('the session ended');
    error.mockRestore();
  });

  it('a video and an audio callback that throw do not stop the next ones or the message loop', async () => {
    const { session, socket } = await opened();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sub = session.subscribe(ORIGIN, { maxHeight: 360 });
    const audio = vi.fn();
    const video = vi.fn();
    sub.on('audio', () => {
      throw new Error('boom');
    });
    sub.on('audio', audio);
    sub.on('video', () => {
      throw new Error('boom');
    });
    sub.on('video', video);
    expect(() => socket.deliver(withSub(encodeAudio(new Float32Array(960)), 1))).not.toThrow();
    expect(() => socket.deliver(withSub(encodeVideo({ width: 4, height: 2, data: new Uint8Array(12) }), 1))).not.toThrow();
    expect(audio).toHaveBeenCalledTimes(1);
    expect(video).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('onLost registered after the loss runs at once with the reason', async () => {
    const { session, socket } = await opened();
    socket.deliverClose();
    const late = vi.fn();
    session.onLost(late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith('the session ended');
  });

  it('onLost registered after our own close does not run', async () => {
    const { session, socket } = await opened();
    const closing = session.close();
    socket.ok('close');
    await closing;
    const late = vi.fn();
    session.onLost(late);
    expect(late).not.toHaveBeenCalled();
  });
});

/** Timers that run only when the test says so. */
function manualTimers() {
  const pending = new Map<number, { cb: () => void; ms: number }>();
  let next = 1;
  return {
    pending,
    timers: {
      setTimeout: ((cb: () => void, ms: number) => {
        pending.set(next, { cb, ms });
        return next++;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => void pending.delete(id)) as unknown as typeof clearTimeout,
    },
  };
}

describe('liveMediaOver: close without a reply', () => {
  it('resolves when LIVE_CLOSE_TIMEOUT_MS runs out and closes the socket', async () => {
    const { pending, timers } = manualTimers();
    const { session, socket } = await opened(timers);
    const lost = vi.fn();
    session.onLost(lost);
    let done = false;
    void session.close().then(() => (done = true));
    await settle();
    expect([...pending.values()].map(t => t.ms)).toEqual([LIVE_CLOSE_TIMEOUT_MS]);
    expect(done).toBe(false);
    expect(socket.closeCalls).toBe(0);
    [...pending.values()][0].cb();
    await settle();
    expect(done).toBe(true);
    expect(socket.closeCalls).toBe(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('a reply in time clears the timer', async () => {
    const { pending, timers } = manualTimers();
    const { session, socket } = await opened(timers);
    const closing = session.close();
    socket.ok('close');
    await closing;
    expect(pending.size).toBe(0);
  });
});

/** The same media message as the bridge sends it for subscription `sub`. */
function withSub(message: ArrayBuffer, sub: number): ArrayBuffer {
  new DataView(message).setUint32(8, sub, true);
  return message;
}
