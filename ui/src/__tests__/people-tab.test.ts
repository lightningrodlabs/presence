// @vitest-environment jsdom
/**
 * The people tab of the side panel (2026-12-18). It lists people by the
 * present predicate (`groupPeople`, `room/people-list-policy.ts`), not by
 * the init-handshake `_connectionStatuses`, and the panel button counts
 * present people. Before, a peer on signals only showed as "disconnected"
 * under "No WebRTC link" and was not counted, and a known agent who had
 * left was listed with the others. Drives the template methods directly
 * (room-view has no full jsdom mount harness).
 */
import { describe, expect, it, vi } from 'vitest';

import { render } from 'lit';
import { encodeHashToBase64 } from '@holochain/client';
import { writable } from '@holochain-open-dev/stores';
import '../room/room-view';

const key = (n: number) =>
  encodeHashToBase64(new Uint8Array([132, 32, 36, ...new Array(36).fill(n)]));
const SIGNALS = key(1); // present, no WebRTC slot
const WEBRTC = key(2); // present, connected WebRTC slot
const GONE = key(3); // known, not present, slot still negotiating
const BLOCKED = key(4);

/** The four stores the tab reads are real writables, and the view's own
 *  StoreSubscribers are driven over them, so a subscriber that reads the
 *  wrong store fails here. Each store holds a different list. */
function makeView() {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el.streamsStore = {
    peerTileFor: (k: string) => ({
      statusLine: k === WEBRTC ? 'connecting video…' : undefined,
      reason: 'x',
    }),
    _knownAgents: writable({ [SIGNALS]: {}, [WEBRTC]: {}, [GONE]: {}, [BLOCKED]: {} }),
    _presentPeers: writable([SIGNALS, WEBRTC]),
    blockedAgents: writable([BLOCKED]),
    _openConnections: writable({
      [WEBRTC]: { connected: true },
      [GONE]: { connected: false },
    }),
    _connectionStatuses: writable({
      [SIGNALS]: { type: 'Disconnected' },
      [WEBRTC]: { type: 'Connected' },
      [GONE]: { type: 'SdpExchange' },
      [BLOCKED]: { type: 'Blocked' },
    }),
  };
  for (const sub of [
    el._knownAgents,
    el._presentPeers,
    el._blockedAgents,
    el._openConnections,
    el._connectionStatuses,
  ]) {
    sub.hostUpdate();
  }
  el._host = {};
  el.assetStoreContent = undefined;
  return el;
}

function renderInto(t: unknown) {
  const host = document.createElement('div');
  render(t, host);
  return host;
}

function rows(host: HTMLElement, group: string) {
  return Array.from(host.querySelectorAll(`.people-group.${group} agent-connection-status`)).map(
    (r: any) => ({ key: encodeHashToBase64(r.agentPubKey), line: r.statusLine, present: r.present })
  );
}

describe('the people tab lists people by the present predicate', () => {
  it('puts a signals-only peer and a WebRTC peer under "In the room"', () => {
    const host = renderInto(makeView().renderConnectionStatuses());
    expect(rows(host, 'present')).toEqual(
      [
        { key: SIGNALS, line: 'signals', present: true },
        { key: WEBRTC, line: 'WebRTC · connecting video…', present: true },
      ].sort((a, b) => a.key.localeCompare(b.key))
    );
  });

  it('puts a known agent who is not present under "Not in the room"', () => {
    const host = renderInto(makeView().renderConnectionStatuses());
    expect(rows(host, 'absent')).toEqual([{ key: GONE, line: 'not in the room', present: false }]);
  });

  it('puts a blocked agent under "Blocked"', () => {
    const host = renderInto(makeView().renderConnectionStatuses());
    expect(rows(host, 'blocked')).toEqual([{ key: BLOCKED, line: 'blocked', present: false }]);
  });

  it('shows no init-handshake text and no WebRTC-link headings', () => {
    const text = renderInto(makeView().renderConnectionStatuses()).textContent!;
    expect(text).not.toMatch(/WebRTC link/);
  });
});

describe('the panel button counts present people', () => {
  it('counts the signals-only peer and not the negotiating absent agent', () => {
    const host = renderInto(makeView().renderAttachmentButton());
    expect(host.querySelector('.people-count')!.textContent!.trim()).toBe('2');
  });
});
