/**
 * Soft mute: this user stops hearing one peer, on this device only.
 * Constrains StreamsStore.toggleSoftMute / isSoftMuted / _softMutedPeers
 * (streams-store.ts), the conversation module's mic icon
 * (room/modules/conversation.ts, getStateIcons) and the peer tile's
 * `<video>.muted` binding (room/room-view.ts, source pin).
 * The carrier half is pinned in the package:
 * packages/signals-media/src/__tests__/voice-carrier-lifecycle.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from '@holochain-open-dev/stores';
import { StreamsStore } from '../streams-store';
import { ManualClock } from '../clock.testing';
import { makeFakeDeps, FakeLogger } from '../store-deps.testing';
import { voiceController } from '../room/modules/voice';
import { getModule } from '../room/modules/registry';
import '../room/modules/conversation';

const PEER = 'uhCAkpeer';
const OTHER = 'uhCAkother';

function makeStore() {
  const clock = new ManualClock(1_000_000);
  const { deps, bus } = makeFakeDeps({ clock, myPubKey: new Uint8Array(39).fill(1) });
  const logger = new FakeLogger();
  return { store: new StreamsStore(deps, logger.asPresenceLogger()), logger, bus };
}

afterEach(() => {
  voiceController.setPeerMuted(PEER, false);
  vi.restoreAllMocks();
});

describe('StreamsStore soft mute', () => {
  it('toggles one peer, tells the voice carrier, and sends nothing', () => {
    const { store, logger, bus } = makeStore();
    const spy = vi.spyOn(voiceController, 'setPeerMuted');
    expect(store.isSoftMuted(PEER)).toBe(false);

    store.toggleSoftMute(PEER);
    expect(store.isSoftMuted(PEER)).toBe(true);
    expect(store.isSoftMuted(OTHER)).toBe(false);
    expect(get(store._softMutedPeers).has(PEER)).toBe(true);
    expect(spy).toHaveBeenLastCalledWith(PEER, true);

    store.toggleSoftMute(PEER);
    expect(store.isSoftMuted(PEER)).toBe(false);
    expect(spy).toHaveBeenLastCalledWith(PEER, false);

    // Nothing on the wire, and nothing in the logs: custom logs and agent
    // events are sent to any peer that requests diagnostics (review I1).
    expect(bus.sent).toEqual([]);
    expect(logger.customMessages).toEqual([]);
    expect(logger.agentEvents).toEqual([]);
  });

  it('each toggle is a new set, so subscribers are told', () => {
    const { store } = makeStore();
    const seen: number[] = [];
    const unsub = store._softMutedPeers.subscribe(s => seen.push(s.size));
    store.toggleSoftMute(PEER);
    store.toggleSoftMute(PEER);
    unsub();
    expect(seen).toEqual([0, 1, 0]);
  });
});

describe('the mic icon on a peer tile', () => {
  const icons = (store: StreamsStore, micMuted: boolean) =>
    getModule('conversation')!.getStateIcons!(
      PEER,
      { moduleId: 'conversation', active: true, payload: JSON.stringify({ micMuted }), updatedAt: 1 } as any,
      { isMe: false, connected: true, circleView: true, streamsStore: store, myPubKeyB64: 'me' } as any,
    );

  it('shows the peer\'s microphone until this user mutes them, then "muted by you"; a click toggles', () => {
    const { store } = makeStore();
    let mic = icons(store, false)[0];
    expect(mic.states[mic.currentState!].tooltip).toMatch(/^Mic on/);

    mic.onSelect!(mic.currentState!);
    expect(store.isSoftMuted(PEER)).toBe(true);
    mic = icons(store, false)[0];
    expect(mic.states[mic.currentState!].tooltip).toMatch(/^Muted by you/);
    // The soft mute shows whatever the peer's own microphone does.
    const whilePeerMuted = icons(store, true)[0];
    expect(whilePeerMuted.states[whilePeerMuted.currentState!].tooltip).toMatch(/^Muted by you/);

    mic.onSelect!(mic.currentState!);
    expect(store.isSoftMuted(PEER)).toBe(false);
    mic = icons(store, true)[0];
    expect(mic.states[mic.currentState!].tooltip).toMatch(/^Muted —/);
  });
});

describe('the own tile', () => {
  it('has no mic icon to click, so nobody soft-mutes themselves', () => {
    const { store } = makeStore();
    const own = getModule('conversation')!.getStateIcons!(
      'me',
      { moduleId: 'conversation', active: true, payload: JSON.stringify({ micMuted: false }), updatedAt: 1 } as any,
      { isMe: true, connected: true, circleView: true, streamsStore: store, myPubKeyB64: 'me' } as any,
    );
    expect(own.filter(i => i.onSelect)).toEqual([]);
  });
});

describe('the voice carrier mute set (source pin)', () => {
  it('has one writer, which reads the soft-mute set, so the two cannot disagree', () => {
    const src = readFileSync(join(__dirname, '..', 'streams-store.ts'), 'utf8');
    const writes = src.match(/\.setPeerMuted\(/g) ?? [];
    expect(writes).toHaveLength(1);
    const body = src.slice(src.indexOf('private _syncSignalsVoiceMute('));
    const end = body.indexOf('\n  }\n');
    expect(body.slice(0, end)).toMatch(/softMuted: get\(this\._softMutedPeers\)\.has\(peer\)/);
    expect(body.slice(0, end)).toContain('voiceController.setPeerMuted(peer, muted)');
    const toggle = src.slice(src.indexOf('toggleSoftMute(peer: AgentPubKeyB64): void {'));
    expect(toggle.slice(0, toggle.indexOf('\n  }\n'))).toContain('this._syncSignalsVoiceMute([peer])');
  });
});

describe('WebRTC audio (source pin)', () => {
  it('the peer tile <video> is muted from the soft-mute set', () => {
    const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');
    expect(src).toMatch(/\.muted=\$\{!!this\._softMutedPeers\.value\?\.has\(pubkeyB64\) \|\|\s*this\.streamsStore\.livePlayoutFor\(pubkeyB64\)\}/);
  });
});
