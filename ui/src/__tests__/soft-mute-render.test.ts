// @vitest-environment jsdom
/**
 * The WebRTC half of soft mute, rendered: the peer tile's <video> is
 * muted iff the peer is in StreamsStore._softMutedPeers
 * (room/room-view.ts, _renderPeerTile). Same style as
 * shared-panel-overlays.test.ts: a constructed, never-mounted room-view
 * over a fake store.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../room/logs-graph', () => ({}));

import { render } from 'lit';
import '../room/room-view';

const myPubKey = new Uint8Array(39).fill(1);
const PEER = 'uhCAkpeer';
const OTHER = 'uhCAkother';

function tileVideo(muted: Set<string>, peer: string, livePlayout = false): HTMLVideoElement | null {
  const el = document.createElement('room-view') as any;
  el.streamsStore = {
    peerTileFor: () => ({ background: 'video', videoHeld: false, statusLine: null, meter: { show: false } }),
    livePlayoutFor: () => livePlayout,
    clock: { now: () => 0 },
    phantomAgents: () => [],
    disconnect: vi.fn(),
  };
  el.roomStore = { client: { client: { myPubKey } } };
  el._openConnections = { value: { [peer]: { connected: true, connectionId: 'c1' } } };
  el._softMutedPeers = { value: muted };
  el._peerModuleStates = { value: {} };
  el._myModuleStates = { value: {} };
  el._presentPeers = { value: [peer] };
  const host = document.createElement('div');
  render(el._renderPeerTile(peer), host);
  return host.querySelector('video.video-el');
}

describe('the peer tile <video> and soft mute', () => {
  it('is muted for a soft-muted peer', () => {
    const v = tileVideo(new Set([PEER]), PEER);
    expect(v).not.toBeNull();
    expect(v!.muted).toBe(true);
  });

  it('negative control: plays for a peer that is not muted, and another peer\'s mute does not reach it', () => {
    expect(tileVideo(new Set(), PEER)!.muted).toBe(false);
    expect(tileVideo(new Set([OTHER]), PEER)!.muted).toBe(false);
  });
});

describe('the peer tile <video> and live playout (decideLivePlayout)', () => {
  it('is muted while we play the peer live, so the peer is heard once (soft mute off)', () => {
    expect(tileVideo(new Set(), PEER, true)!.muted).toBe(true);
  });

  it('negative control: plays when we do not play the peer live', () => {
    expect(tileVideo(new Set(), PEER, false)!.muted).toBe(false);
  });
});
