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
import { StreamsStore } from '../streams-store';

const key = (n: number) =>
  encodeHashToBase64(new Uint8Array([132, 32, 36, ...new Array(36).fill(n)]));
const SIGNALS = key(1); // present, no WebRTC slot
const WEBRTC = key(2); // present, connected WebRTC slot
const GONE = key(3); // known, not present, slot still negotiating
const BLOCKED = key(4);
const ME = key(5);

/** The four stores the tab reads are real writables, and the view's own
 *  StoreSubscribers are driven over them, so a subscriber that reads the
 *  wrong store fails here. Each store holds a different list. */
const NOW = 10_000_000;
const env = (payload: object) => ({
  active: true,
  payload: JSON.stringify(payload),
  updatedAt: 1,
});

function makeView() {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el.streamsStore = {
    myPubKeyB64: ME,
    // The real gather, over the writables below.
    personBadgesFor: StreamsStore.prototype.personBadgesFor,
    peerTileFor: (k: string) => ({
      statusLine: k === WEBRTC ? 'connecting video…' : undefined,
      reason: 'x',
    }),
    clock: { now: () => NOW },
    _knownAgents: writable({
      [SIGNALS]: {},
      [WEBRTC]: {},
      [GONE]: { lastSeen: NOW - 5 * 60_000 },
      [BLOCKED]: {},
    }),
    _myModuleStates: writable({
      'screen-share': env({}),
      transcription: env({ enabled: true }),
    }),
    _peerModuleStates: writable({
      [SIGNALS]: {
        conversation: env({ micMuted: true, cameraOn: false }),
        'raise-hand': env({}),
      },
      [WEBRTC]: { conversation: env({ micMuted: false, cameraOn: true }) },
      [GONE]: { conversation: env({ micMuted: true }) },
    }),
    _softMutedPeers: writable(new Set([SIGNALS])),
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
    el._myModuleStates,
    el._peerModuleStates,
    el._softMutedPeers,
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
    (r: any) => ({
      key: encodeHashToBase64(r.agentPubKey),
      line: r.statusLine,
      present: r.present,
      isSelf: r.isSelf,
      badges: r.badges,
    })
  );
}

describe('the people tab lists people by the present predicate', () => {
  it('lists this user first, then a signals-only peer and a WebRTC peer, under "In the room"', () => {
    const host = renderInto(makeView().renderConnectionStatuses());
    const others = [
      {
        key: SIGNALS,
        line: 'Signals',
        present: true,
        isSelf: false,
        badges: ['mic-muted', 'camera-off', 'hand-raised', 'muted-by-you'],
      },
      { key: WEBRTC, line: 'WebRTC · connecting video…', present: true, isSelf: false, badges: [] },
    ].sort((a, b) => a.key.localeCompare(b.key));
    expect(rows(host, 'present')).toEqual([
      { key: ME, line: 'You', present: true, isSelf: true, badges: ['sharing-screen', 'transcribing'] },
      ...others,
    ]);
    expect(host.textContent).not.toMatch(/Nobody else is here/);
  });

  it('says nobody else is here when only this user is present', () => {
    const el = makeView();
    el.streamsStore._presentPeers.set([]);
    const host = renderInto(el.renderConnectionStatuses());
    expect(rows(host, 'present').map(r => r.key)).toEqual([ME]);
    expect(host.textContent).toMatch(/Nobody else is here/);
  });

  it('puts a known agent who is not present under "Not in the room", with when they were last seen', () => {
    const host = renderInto(makeView().renderConnectionStatuses());
    expect(rows(host, 'absent')).toEqual([{ key: GONE, line: 'last seen 5 min ago', present: false, isSelf: false, badges: [] }]);
  });

  it('puts a blocked agent under "Blocked"', () => {
    const host = renderInto(makeView().renderConnectionStatuses());
    expect(rows(host, 'blocked')).toEqual([{ key: BLOCKED, line: 'blocked', present: false, isSelf: false, badges: [] }]);
  });

  it('shows no init-handshake text and no WebRTC-link headings', () => {
    const text = renderInto(makeView().renderConnectionStatuses()).textContent!;
    expect(text).not.toMatch(/WebRTC link/);
  });
});

describe('the panel button counts the people in the room', () => {
  it('counts this user and the two present peers, not the negotiating absent agent', () => {
    const host = renderInto(makeView().renderAttachmentButton());
    expect(host.querySelector('.people-count')!.textContent!.trim()).toBe('3');
  });
});

describe('a person row', () => {
  it('draws one labelled icon per badge', async () => {
    const { AgentConnectionStatus } = await import('../room/elements/agent-connection-status');
    const el = new AgentConnectionStatus() as any;
    el._isAgentBlocked = { value: false };
    el.agentPubKey = new Uint8Array(39);
    el.badges = ['mic-muted', 'muted-by-you'];
    const host = renderInto(el.renderProfile(undefined));
    expect(
      Array.from(host.querySelectorAll('.badges sl-icon')).map(i => i.getAttribute('aria-label'))
    ).toEqual(['Microphone muted', 'Muted by you']);
  });

  it('has no block button on this user\'s own row', async () => {
    const { AgentConnectionStatus } = await import('../room/elements/agent-connection-status');
    const el = new AgentConnectionStatus() as any;
    el._isAgentBlocked = { value: false };
    el.agentPubKey = new Uint8Array(39);
    el.isSelf = true;
    const own = renderInto(el.renderProfile(undefined));
    expect(own.querySelector('sl-icon-button')).toBeNull();
    el.isSelf = false;
    const other = renderInto(el.renderProfile(undefined));
    expect(other.querySelector('sl-icon-button')).not.toBeNull();
  });

  it('fills its row, so the block button sits at the right edge (source pin)', async () => {
    const src = (await import('node:fs')).readFileSync(
      'src/room/elements/agent-connection-status.ts',
      'utf8'
    );
    expect(src).toMatch(/:host \{\s*display: block;\s*width: 100%;/);
    expect(src).toMatch(/\.person-row \{\s*width: 100%;/);
  });

  it('the status line sits under the name in any font (no negative margin; source pin)', async () => {
    // The name had margin-bottom: -12px, tuned to Baloo 2's tall line box
    // (classic .secondary-font). Under the Resonance skin the panel's font
    // is Plus Jakarta Sans, whose lines are shorter, and the status line
    // overlapped the name (owner report 2026-12-19; measured in Chromium,
    // which showed the overlap in sans-serif too). Explicit line heights
    // space the two lines the same in any font.
    const src = (await import('node:fs')).readFileSync(
      'src/room/elements/agent-connection-status.ts',
      'utf8'
    );
    expect(src).not.toMatch(/margin-bottom:\s*-\d+px/);
    expect(src).toMatch(/class="person-name"[^>]*line-height: 1\.15/);
    expect(src).toMatch(/class="person-status"[^>]*line-height: 1\.25/);
  });
});

describe('the people tab scrolls (owner report 2026-12-19, both looks)', () => {
  it('fills the panel below its header and scrolls its own overflow (source pin; jsdom has no layout)', async () => {
    // It was height: 100% with no overflow under the panel's header, so a
    // long list ran past the panel's bottom and the dock's overflow: hidden
    // clipped it with no scrollbar. The Hearth panel beside it already
    // takes the rest of the column this way (.hearth-panel).
    const src = (await import('node:fs')).readFileSync('src/room/room-view.ts', 'utf8');
    const at = src.indexOf('class="column people-tab"');
    expect(at).toBeGreaterThan(-1);
    const style = src.slice(at, src.indexOf('>', at)).match(/style="([^"]*)"/)![1];
    expect(style).toMatch(/flex: 1 1 auto;/);
    expect(style).toMatch(/min-height: 0;/);
    expect(style).toMatch(/overflow-y: auto;/);
    expect(style).not.toMatch(/height: 100%/);
  });
});

describe('the side panel opens on the people tab', () => {
  it('people is the default tab', () => {
    expect(makeView()._panelMode).toBe('people');
  });

  it('people is the leftmost tab, before assets and the Hearth (source pin)', async () => {
    const src = (await import('node:fs')).readFileSync('src/room/room-view.ts', 'utf8');
    const tabs = src.slice(src.indexOf('<div class="row sidepanel-tabs">'));
    const people = tabs.indexOf("this._panelMode = 'people'");
    const assets = tabs.indexOf("this._panelMode = 'assets'");
    const hearth = tabs.indexOf("this._panelMode = 'hearth'");
    expect(people).toBeGreaterThan(-1);
    expect(people).toBeLessThan(assets);
    expect(assets).toBeLessThan(hearth);
  });
});
