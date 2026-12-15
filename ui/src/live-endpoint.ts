/**
 * The wire shapes of the iroh-live carrier: a seat's endpoint as it
 * announces itself in the conversation payload, its media preference, and
 * the receive state it reports in a pong's `peerLinks`.
 *
 * Pure. Uses no clock. Every parser is total: bad input gives `null` or
 * `undefined`, never a throw.
 */
import type { LiveOrigin } from './host/live-media';

/** Bounds the addresses of one endpoint. Payload size only, not liveness. */
export const LIVE_DIRECT_ADDRS_MAX = 8;
/** Bounds the protocol, the relay URL and each address. Payload size only, not liveness. */
export const LIVE_ENDPOINT_TEXT_MAX_CHARS = 256;

export type LiveEndpointV1 = {
  protocol: string;
  endpointId: string;
  relayUrl?: string;
  directAddrs: string[];
};

const ENDPOINT_ID = /^[0-9a-f]{64}$/;

function boundedText(v: unknown): v is string {
  return typeof v === 'string' && v.length <= LIVE_ENDPOINT_TEXT_MAX_CHARS;
}

function keptRelay(v: unknown): string | undefined {
  return boundedText(v) && /^https?:\/\//.test(v) ? v : undefined;
}

function keptAddrs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter(boundedText).slice(0, LIVE_DIRECT_ADDRS_MAX);
}

export function parseLiveEndpoint(raw: unknown): LiveEndpointV1 | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!boundedText(r.protocol) || r.protocol.length === 0) return null;
  if (typeof r.endpointId !== 'string') return null;
  const endpointId = r.endpointId.toLowerCase();
  if (!ENDPOINT_ID.test(endpointId)) return null;
  const out: LiveEndpointV1 = {
    protocol: r.protocol,
    endpointId,
    directAddrs: keptAddrs(r.directAddrs),
  };
  const relayUrl = keptRelay(r.relayUrl);
  if (relayUrl !== undefined) out.relayUrl = relayUrl;
  return out;
}

/** Applies the parser's bounds, so `parseLiveEndpoint` of the result is never null for a valid id and protocol. */
export function liveEndpointOf(protocol: string, origin: LiveOrigin): LiveEndpointV1 {
  const out: LiveEndpointV1 = {
    protocol,
    endpointId: origin.endpointId.toLowerCase(),
    directAddrs: keptAddrs(origin.directAddrs),
  };
  const relayUrl = keptRelay(origin.relayUrl);
  if (relayUrl !== undefined) out.relayUrl = relayUrl;
  return out;
}

export function originOf(e: LiveEndpointV1): LiveOrigin {
  const o: LiveOrigin = { endpointId: e.endpointId, directAddrs: [...e.directAddrs] };
  if (e.relayUrl !== undefined) o.relayUrl = e.relayUrl;
  return o;
}

export type MediaPreference = 'webrtc-first' | 'live-first';
export const DEFAULT_MEDIA_PREFERENCE: MediaPreference = 'webrtc-first';

export function parseMediaPreference(raw: unknown): MediaPreference | undefined {
  return raw === 'webrtc-first' || raw === 'live-first' ? raw : undefined;
}

export type LiveRxState = 'connecting' | 'connected' | 'failed';

export function parseLiveRx(raw: unknown): LiveRxState | undefined {
  return raw === 'connecting' || raw === 'connected' || raw === 'failed' ? raw : undefined;
}
