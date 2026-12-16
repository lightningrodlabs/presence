import { describe, it, expect } from 'vitest';
import {
  computeLiveAudience,
  decideLiveSubscription,
  foldLiveSubState,
  decideLiveFrozen,
  decideLiveRx,
  formatLiveLinkLine,
  liveRxReport,
  LIVE_VIDEO,
  LIVE_VIEW_MAX_HEIGHT,
} from '../live-link-policy';
import type { LiveEndpointV1 } from '../live-endpoint';
import { STALE_CYCLES_REFRESH_THRESHOLD } from '../transport/track-health-policy';

const ep = (endpointId: string, protocol = 'p1'): LiveEndpointV1 => ({
  protocol,
  endpointId,
  directAddrs: [],
});

describe('live constants', () => {
  it('sizes', () => {
    expect(LIVE_VIDEO).toEqual({ width: 640, height: 360, fps: 15 });
    expect(LIVE_VIEW_MAX_HEIGHT).toBe(360);
  });
});

describe('computeLiveAudience', () => {
  const table: Array<[string, string[], Record<string, LiveEndpointV1 | null>, string[]]> = [
    ['no endpoint is left out', ['a', 'b'], { a: ep('aa'), b: null }, ['aa']],
    ['other protocol is left out', ['a', 'b'], { a: ep('aa'), b: ep('bb', 'p2') }, ['aa']],
    ['one id twice gives one entry', ['a', 'b'], { a: ep('aa'), b: ep('aa') }, ['aa']],
    ['sorted', ['a', 'b', 'c'], { a: ep('cc'), b: ep('aa'), c: ep('bb') }, ['aa', 'bb', 'cc']],
    ['empty', [], {}, []],
  ];
  it.each(table)('%s', (_n, presentPeers, map, expected) => {
    expect(
      computeLiveAudience({
        presentPeers,
        endpointOf: (p) => map[p] ?? null,
        sessionProtocol: 'p1',
      })
    ).toEqual(expected);
  });
});

describe('decideLiveSubscription', () => {
  const base = {
    sessionOpen: true,
    attempt: 'live' as 'webrtc' | 'live' | 'none',
    peerEndpointId: 'aa' as string | undefined,
    subEndpointId: undefined as string | undefined,
    rx: undefined as 'connecting' | 'connected' | 'failed' | undefined,
  };
  const table: Array<[string, Partial<typeof base>, unknown]> = [
    ['subscribe', {}, { action: 'subscribe', reason: 'attempt-live' }],
    ['resubscribe', { subEndpointId: 'bb' }, { action: 'resubscribe', reason: 'endpoint-changed' }],
    ['hold subscribed', { subEndpointId: 'aa', rx: 'connected' }, { action: 'hold', reason: 'subscribed' }],
    ['close attempt-moved', { attempt: 'webrtc', subEndpointId: 'aa' }, { action: 'close', reason: 'attempt-moved' }],
    ['close attempt-moved (none)', { attempt: 'none', subEndpointId: 'aa' }, { action: 'close', reason: 'attempt-moved' }],
    ['close no-endpoint', { peerEndpointId: undefined, subEndpointId: 'aa' }, { action: 'close', reason: 'no-endpoint' }],
    ['close no-session', { sessionOpen: false, subEndpointId: 'aa' }, { action: 'close', reason: 'no-session' }],
    ['hold not-attempting (no session, no handle)', { sessionOpen: false }, { action: 'hold', reason: 'not-attempting' }],
    ['hold not-attempting (webrtc)', { attempt: 'webrtc' }, { action: 'hold', reason: 'not-attempting' }],
    ['hold not-attempting (no endpoint, no handle)', { peerEndpointId: undefined }, { action: 'hold', reason: 'not-attempting' }],
    ['hold failed-awaiting-attempt', { rx: 'failed' }, { action: 'hold', reason: 'failed-awaiting-attempt' }],
    ['no handle, connecting rx still subscribes', { rx: 'connecting' }, { action: 'subscribe', reason: 'attempt-live' }],
  ];
  it.each(table)('%s', (_n, over, expected) => {
    expect(decideLiveSubscription({ ...base, ...over })).toEqual(expected);
  });
});

describe('foldLiveSubState', () => {
  it.each([
    [{ state: 'connecting' as const }, { action: 'set-rx', rx: 'connecting' }],
    [{ state: 'connected' as const }, { action: 'set-rx', rx: 'connected' }],
    [{ state: 'failed' as const, reason: 'boom' }, { action: 'fail', reason: 'boom' }],
    [{ state: 'closed' as const }, { action: 'ignore', reason: 'closed-by-us' }],
  ])('%j', (state, expected) => {
    expect(foldLiveSubState(state)).toEqual(expected);
  });
});

describe('decideLiveFrozen', () => {
  const now = 100_000;
  const base = {
    rx: 'connected' as 'connected' | 'connecting' | 'failed' | undefined,
    subscribedAtMs: now - 61_000 as number | undefined,
    connectedSinceMs: now - 60_000 as number | undefined,
    lastAudioMs: now - 1000 as number | undefined,
    staleCycles: 0,
    now,
    windowMs: 3000,
  };
  const table: Array<[string, Partial<typeof base>, unknown]> = [
    ['audio flowing', {}, { action: 'ok', staleCycles: 0, reason: 'flowing' }],
    ['audio 4 s old, 0 cycles', { lastAudioMs: now - 4000 }, { action: 'count', staleCycles: 1, reason: 'audio-stale' }],
    ['audio 4 s old, 1 cycle', { lastAudioMs: now - 4000, staleCycles: 1 }, { action: 'teardown', reason: 'audio-frozen' }],
    ['connected 1 s ago, nothing received', { connectedSinceMs: now - 1000, lastAudioMs: undefined }, { action: 'ok', staleCycles: 0, reason: 'flowing' }],
    ['connected 4 s ago, nothing received', { connectedSinceMs: now - 4000, lastAudioMs: undefined }, { action: 'count', staleCycles: 1, reason: 'audio-stale' }],
    ['age equal to window is not stale', { lastAudioMs: now - 3000 }, { action: 'ok', staleCycles: 0, reason: 'flowing' }],
    ['connecting, subscribed 1 s ago', { rx: 'connecting', subscribedAtMs: now - 1000 }, { action: 'ok', staleCycles: 0, reason: 'flowing' }],
    ['connecting, subscribed 4 s ago, 0 cycles', { rx: 'connecting', subscribedAtMs: now - 4000 }, { action: 'count', staleCycles: 1, reason: 'connect-stale' }],
    ['connecting, subscribed 4 s ago, 1 cycle', { rx: 'connecting', subscribedAtMs: now - 4000, staleCycles: 1 }, { action: 'teardown', reason: 'connect-timeout' }],
    ['connecting reads the subscribe time, not old audio', { rx: 'connecting', subscribedAtMs: now - 1000, lastAudioMs: 0 }, { action: 'ok', staleCycles: 0, reason: 'flowing' }],
    ['connecting with no subscribe time', { rx: 'connecting', subscribedAtMs: undefined }, { action: 'ok', staleCycles: 0, reason: 'flowing' }],
    ['failed', { rx: 'failed', lastAudioMs: 0 }, { action: 'ok', staleCycles: 0, reason: 'not-connected' }],
    ['no half', { rx: undefined, lastAudioMs: 0 }, { action: 'ok', staleCycles: 0, reason: 'not-connected' }],
  ];
  it.each(table)('%s', (_n, over, expected) => {
    expect(decideLiveFrozen({ ...base, ...over })).toEqual(expected);
  });

  it('counts up to the imported threshold', () => {
    const r = decideLiveFrozen({ ...base, lastAudioMs: 0, staleCycles: STALE_CYCLES_REFRESH_THRESHOLD - 2 });
    expect(r).toEqual({ action: 'count', staleCycles: STALE_CYCLES_REFRESH_THRESHOLD - 1, reason: 'audio-stale' });
    const t = decideLiveFrozen({ ...base, lastAudioMs: 0, staleCycles: STALE_CYCLES_REFRESH_THRESHOLD - 1 });
    expect(t).toEqual({ action: 'teardown', reason: 'audio-frozen' });
  });
});

describe('decideLiveRx: our half is connected only once audio arrived on the handle', () => {
  const table: Array<[boolean, boolean, unknown]> = [
    [false, false, { rx: 'connecting', reason: 'awaiting-handle' }],
    [false, true, { rx: 'connecting', reason: 'awaiting-handle' }],
    [true, false, { rx: 'connecting', reason: 'awaiting-audio' }],
    [true, true, { rx: 'connected', reason: 'audio-arrived' }],
  ];
  it.each(table)('handle connected %s, audio arrived %s', (handleConnected, audioArrived, expected) => {
    expect(decideLiveRx({ handleConnected, audioArrived })).toEqual(expected);
  });
});

describe('formatLiveLinkLine (final review I5)', () => {
  it('names the peer by its first 8 characters and prints - for a missing half', () => {
    expect(formatLiveLinkLine({ peer: 'uhCAkABCDEFGHIJ', attempt: 'live', rx: 'connecting', peerRx: undefined }))
      .toBe('LiveLink peer=uhCAkABC att=live rx=connecting prx=-');
    expect(formatLiveLinkLine({ peer: 'p', attempt: undefined, rx: undefined, peerRx: 'failed' }))
      .toBe('LiveLink peer=p att=- rx=- prx=failed');
  });
});

describe('liveRxReport', () => {
  it.each([undefined, 'connecting', 'connected', 'failed'] as const)('%s passes through', (rx) => {
    expect(liveRxReport({ rx })).toBe(rx);
  });
});
