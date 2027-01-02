// @vitest-environment jsdom
/**
 * room-view's half of the playback logging (macOS audio-drop handoff,
 * 2026-12-23): the probe it registers with the store, and the
 * `VideoPlayRefused` line at each of the three peer bind sites. A
 * constructed, never-mounted room-view with a fake store and a fake
 * shadow root, as in room-view-compact.test.ts.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { encodeHashToBase64 } from '@holochain/client';
import '../room/room-view';
import { PLAY_REFUSED_LOG_EVERY, PLAY_REFUSED_LOG_FIRST } from '../room/room-view';
import { STREAM_EVENT_DOM_SETTLE_MS } from '../room/video-bind';

const A = encodeHashToBase64(new Uint8Array(39).fill(2));
const B = encodeHashToBase64(new Uint8Array(39).fill(3));

const refusal = (name: string, message = 'The request is not allowed by the user agent') =>
  Object.assign(new Error(message), { name });

/** A <video> stand-in whose play() is rejected. */
const video = (error: unknown, over: object = {}) => ({
  srcObject: null as unknown,
  autoplay: false,
  paused: true,
  readyState: 1,
  play: vi.fn(() => Promise.reject(error)),
  ...over,
});

function makeRoomView(elements: Record<string, unknown>) {
  const el = document.createElement('room-view') as any;
  const lines: string[] = [];
  const streams: Record<string, object> = {
    [A]: { id: 'stream-a', getTracks: () => [] },
    [B]: { id: 'stream-b', getTracks: () => [] },
  };
  el.streamsStore = {
    logger: { logCustomMessage: (m: string) => lines.push(m) },
    _peerRecord: (k: string) => (streams[k] ? { videoStream: streams[k] } : undefined),
    mainStream: null,
    screenShareStream: null,
  };
  Object.defineProperty(el, 'shadowRoot', {
    value: { getElementById: (id: string) => elements[id] ?? null },
  });
  el._openConnections = { value: { [A]: { connected: true }, [B]: { connected: true } } };
  el._screenShareConnectionsIncoming = { value: {} };
  return { el, lines, streams };
}

const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

afterEach(() => { vi.useRealTimers(); });

describe('the playback probe', () => {
  it('reads the state of that peer\'s tile <video>, and null when there is none', () => {
    const { el } = makeRoomView({
      [`video-${A}`]: { paused: false, readyState: 4, srcObject: {} },
      'my-own-stream': { paused: true, readyState: 0, srcObject: null },
    });
    expect(el._peerPlaybackState(A)).toEqual({ paused: false, readyState: 4, hasSource: true });
    expect(el._peerPlaybackState(B)).toBeNull();
    // The values are read, not assumed: an element that plays nothing.
    const silent = makeRoomView({ [`video-${B}`]: { paused: true, readyState: 1, srcObject: null } });
    expect(silent.el._peerPlaybackState(B)).toEqual({ paused: true, readyState: 1, hasSource: false });
  });

  it('firstUpdated registers that same function with the store', async () => {
    const { el } = makeRoomView({});
    const setPlaybackProbe = vi.fn();
    // Stop firstUpdated right after the registration.
    el.streamsStore.onEvent = vi.fn();
    el.streamsStore.setPlaybackProbe = setPlaybackProbe;
    el._syncSpeakerTracking = () => { throw new Error('stop here'); };
    el._updateGrid = () => {};
    await Promise.resolve(el.firstUpdated()).catch(() => { /* stopped */ });
    window.removeEventListener('resize', el._onWindowResize);
    expect(setPlaybackProbe).toHaveBeenCalledTimes(1);
    expect(setPlaybackProbe.mock.calls[0][0]).toBe(el._peerPlaybackState);
  });
});

describe('a rejected play() on a peer <video> is logged at each bind site', () => {
  it('ensure (after a render): one line, the peer shortened, the browser\'s name and message', async () => {
    const { el, lines } = makeRoomView({ [`video-${A}`]: video(refusal('NotAllowedError')) });
    el._ensurePeerVideoStreams();
    await settle();
    expect(lines).toEqual([
      `VideoPlayRefused peer=${A.slice(0, 8)} site=ensure name=NotAllowedError n=1 message=The request is not allowed by the user agent`,
    ]);
    // Already bound: a later render asks for no play and logs nothing.
    el._ensurePeerVideoStreams();
    await settle();
    expect(lines).toHaveLength(1);
  });

  it('restore (a layout change): one line per peer whose play() was rejected', async () => {
    const { el, lines } = makeRoomView({
      [`video-${A}`]: video(refusal('AbortError', 'interrupted')),
      [`video-${B}`]: video(refusal('NotAllowedError', 'no')),
    });
    el._reapplyVideoStreams();
    await settle();
    expect(lines.sort()).toEqual([
      `VideoPlayRefused peer=${A.slice(0, 8)} site=restore name=AbortError n=1 message=interrupted`,
      `VideoPlayRefused peer=${B.slice(0, 8)} site=restore name=NotAllowedError n=1 message=no`,
    ].sort());
  });

  it('peer-stream (the store event)', async () => {
    vi.useFakeTimers();
    const { el, lines, streams } = makeRoomView({ [`video-${A}`]: video(refusal('NotAllowedError', 'no')) });
    el._onStoreEvent({ type: 'peer-stream', pubKeyB64: A, stream: streams[A] });
    await vi.advanceTimersByTimeAsync(STREAM_EVENT_DOM_SETTLE_MS + 1);
    expect(lines).toEqual([`VideoPlayRefused peer=${A.slice(0, 8)} site=peer-stream name=NotAllowedError n=1 message=no`]);
  });

  it('a browser that refuses every time: the first few, then one in sixteen, each with the count', async () => {
    const { el, lines } = makeRoomView({ [`video-${A}`]: video(refusal('NotAllowedError', 'no')) });
    el._openConnections = { value: { [A]: { connected: true } } };
    const times = 2 * PLAY_REFUSED_LOG_EVERY;
    for (let i = 0; i < times; i++) {
      el._reapplyVideoStreams();
      await settle();
    }
    const counts = lines.map(l => Number(/ n=(\d+) /.exec(l)![1]));
    expect(counts).toEqual([
      ...Array.from({ length: PLAY_REFUSED_LOG_FIRST }, (_, i) => i + 1),
      PLAY_REFUSED_LOG_EVERY,
      2 * PLAY_REFUSED_LOG_EVERY,
    ]);
    // Another error name is counted on its own.
    const other = makeRoomView({ [`video-${A}`]: video(refusal('AbortError', 'x')) });
    other.el._playRefusedCounts = el._playRefusedCounts;
    other.el._openConnections = { value: { [A]: { connected: true } } };
    other.el._reapplyVideoStreams();
    await settle();
    expect(other.lines).toHaveLength(1);
    expect(other.lines[0]).toContain(' name=AbortError n=1 ');
  });

  it('a flood from one peer at one site hides neither another peer nor another site', async () => {
    const { el, lines } = makeRoomView({ [`video-${A}`]: video(refusal('NotAllowedError', 'no')) });
    const refused = refusal('NotAllowedError', 'no');
    for (let i = 0; i < PLAY_REFUSED_LOG_FIRST + 1; i++) el._peerPlayRefused(A, 'restore')(refused);
    expect(lines).toHaveLength(PLAY_REFUSED_LOG_FIRST);
    el._peerPlayRefused(B, 'restore')(refused);
    el._peerPlayRefused(A, 'ensure')(refused);
    expect(lines.slice(PLAY_REFUSED_LOG_FIRST)).toEqual([
      `VideoPlayRefused peer=${B.slice(0, 8)} site=restore name=NotAllowedError n=1 message=no`,
      `VideoPlayRefused peer=${A.slice(0, 8)} site=ensure name=NotAllowedError n=1 message=no`,
    ]);
  });

  it('a long message is cut, and an error with no name reads `-`', async () => {
    const { el, lines } = makeRoomView({ [`video-${A}`]: video({ message: 'm'.repeat(400) }) });
    el._openConnections = { value: { [A]: { connected: true } } };
    el._reapplyVideoStreams();
    await settle();
    expect(lines).toEqual([`VideoPlayRefused peer=${A.slice(0, 8)} site=restore name=- n=1 message=${'m'.repeat(160)}`]);
  });
});
