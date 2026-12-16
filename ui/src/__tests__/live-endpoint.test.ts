import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEDIA_PREFERENCE,
  LIVE_DIRECT_ADDRS_MAX,
  LIVE_ENDPOINT_TEXT_MAX_CHARS,
  liveEndpointOf,
  originOf,
  parseLiveEndpoint,
  parseLiveRx,
  parseMediaPreference,
} from '../live-endpoint';

const ID = 'ab12'.repeat(16);
const valid = {
  protocol: 'iroh-live/1',
  endpointId: ID,
  relayUrl: 'https://relay.example/',
  directAddrs: ['1.2.3.4:5', '[::1]:6'],
};

describe('parseLiveEndpoint', () => {
  it('keeps a valid endpoint', () => {
    expect(parseLiveEndpoint(valid)).toEqual(valid);
  });
  it('lower-cases the id', () => {
    expect(parseLiveEndpoint({ ...valid, endpointId: ID.toUpperCase() })?.endpointId).toBe(ID);
  });
  it.each([
    ['63 characters', { ...valid, endpointId: ID.slice(1) }],
    ['a non-hex character', { ...valid, endpointId: 'g' + ID.slice(1) }],
    ['a non-string id', { ...valid, endpointId: 5 }],
    ['an empty protocol', { ...valid, protocol: '' }],
    ['a protocol of 257 characters', { ...valid, protocol: 'p'.repeat(LIVE_ENDPOINT_TEXT_MAX_CHARS + 1) }],
    ['null', null],
    ['a string', 'x'],
    ['an array', [valid]],
  ])('refuses %s', (_n, raw) => {
    expect(parseLiveEndpoint(raw)).toBeNull();
  });
  it.each([
    ['ftp', 'ftp://x'],
    ['a number', 5],
    ['too long', 'https://' + 'x'.repeat(LIVE_ENDPOINT_TEXT_MAX_CHARS)],
  ])('leaves out a relayUrl that is %s', (_n, relayUrl) => {
    const e = parseLiveEndpoint({ ...valid, relayUrl })!;
    expect('relayUrl' in e).toBe(false);
  });
  it('accepts an http relay', () => {
    expect(parseLiveEndpoint({ ...valid, relayUrl: 'http://r' })?.relayUrl).toBe('http://r');
  });
  it('keeps the first 8 of 12 addresses', () => {
    const addrs = Array.from({ length: 12 }, (_, i) => `1.1.1.${i}:1`);
    expect(parseLiveEndpoint({ ...valid, directAddrs: addrs })!.directAddrs).toEqual(
      addrs.slice(0, LIVE_DIRECT_ADDRS_MAX),
    );
  });
  it('leaves out non-strings and over-long addresses', () => {
    const e = parseLiveEndpoint({
      ...valid,
      directAddrs: [5, 'x'.repeat(300), '1.1.1.1:1'],
    })!;
    expect(e.directAddrs).toEqual(['1.1.1.1:1']);
  });
  it('reads absent addresses as []', () => {
    const { directAddrs: _d, ...rest } = valid;
    expect(parseLiveEndpoint(rest)!.directAddrs).toEqual([]);
  });
});

describe('liveEndpointOf and originOf', () => {
  it('round-trips an origin within the bounds', () => {
    const o = { endpointId: ID, relayUrl: 'https://r/', directAddrs: ['1.1.1.1:1'] };
    expect(originOf(liveEndpointOf('iroh-live/1', o))).toEqual(o);
  });
  it('round-trips an origin with no relay', () => {
    const o = { endpointId: ID, directAddrs: [] };
    expect(originOf(liveEndpointOf('p', o))).toEqual(o);
  });
  it('applies the parser bounds, so the result always parses', () => {
    const o = {
      endpointId: ID.toUpperCase(),
      relayUrl: 'ftp://x',
      directAddrs: [...Array.from({ length: 12 }, (_, i) => `1.1.1.${i}:1`), 'y'.repeat(300)],
    };
    const e = liveEndpointOf('p', o);
    expect(e.directAddrs).toHaveLength(LIVE_DIRECT_ADDRS_MAX);
    expect(e.relayUrl).toBeUndefined();
    expect(parseLiveEndpoint(e)).toEqual(e);
  });
});

describe('parseMediaPreference and parseLiveRx', () => {
  it('parses the two preferences only', () => {
    expect(parseMediaPreference('live-first')).toBe('live-first');
    expect(parseMediaPreference('webrtc-first')).toBe('webrtc-first');
    expect(parseMediaPreference('x')).toBeUndefined();
    expect(parseMediaPreference(undefined)).toBeUndefined();
    expect(DEFAULT_MEDIA_PREFERENCE).toBe('webrtc-first');
  });
  it('parses the three live states only', () => {
    for (const s of ['connecting', 'connected', 'failed']) expect(parseLiveRx(s)).toBe(s);
    expect(parseLiveRx('closed')).toBeUndefined();
    expect(parseLiveRx(1)).toBeUndefined();
  });
});
