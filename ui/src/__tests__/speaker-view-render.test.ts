// @vitest-environment jsdom
/**
 * The speaker view setting in the room view (spec 2026-12-19, section 3).
 * Same style as shared-panel-overlays.test.ts: a constructed, never-mounted
 * room-view with a fake store; StoreSubscriber fields are replaced by
 * `{ value }` objects.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'lit';
import { writable } from '@holochain-open-dev/stores';
import { encodeHashToBase64 } from '@holochain/client';
import '../room/room-view';

const myPubKey = new Uint8Array(39).fill(1);
// Real encodings: the hidden-share chip decodes the sharer's key.
const A = encodeHashToBase64(new Uint8Array(39).fill(2));
const B = encodeHashToBase64(new Uint8Array(39).fill(3));

function makeRoomView(): any {
  const el = document.createElement('room-view') as any;
  el.streamsStore = {
    _myModuleStates: writable({}),
    _peerModuleStates: writable({}),
    _screenShareConnectionsIncoming: writable({}),
    clock: { now: () => 0 },
    phantomAgents: () => [],
    disconnect: vi.fn(),
    setSpeakerTracking: vi.fn(),
    setPlaybackProbe: vi.fn(),
  };
  el.roomStore = { client: { client: { myPubKey } } };
  el._host = { kind: 'standalone' };
  el._myModuleStates = { value: {} };
  el._peerModuleStates = { value: {} };
  el._presentPeers = { value: [A, B] };
  el._speaker = { value: undefined };
  return el;
}

afterEach(() => window.localStorage.clear());

describe('the speaker view row of the view settings menu', () => {
  it('toggles presence:speakerView and the store tracking', () => {
    const el = makeRoomView();
    const host = document.createElement('div');
    render(el._renderViewSettingsMenu(), host);
    const row = host.querySelector('.speaker-view-option') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.getAttribute('aria-checked')).toBe('false');

    row.click();
    expect(window.localStorage.getItem('presence:speakerView')).toBe('true');
    expect(el._speakerViewOn).toBe(true);
    expect(el.streamsStore.setSpeakerTracking).toHaveBeenLastCalledWith('speaker-view', true);
    render(el._renderViewSettingsMenu(), host);
    expect(row.getAttribute('aria-checked')).toBe('true');

    row.click();
    expect(window.localStorage.getItem('presence:speakerView')).toBe('false');
    expect(el._speakerViewOn).toBe(false);
    expect(el.streamsStore.setSpeakerTracking).toHaveBeenLastCalledWith('speaker-view', false);
  });

  it('reads the stored setting', () => {
    window.localStorage.setItem('presence:speakerView', 'true');
    expect(makeRoomView()._speakerViewOn).toBe(true);
    window.localStorage.setItem('presence:speakerView', 'false');
    expect(makeRoomView()._speakerViewOn).toBe(false);
  });
});

describe('the speaker view lays out the speaker', () => {
  function speakerView() {
    const el = makeRoomView();
    el._speakerViewOn = true;
    el._speaker = { value: A };
    return el;
  }

  it('maximizes the speaker and hides the rest', () => {
    const el = speakerView();
    expect(el.idToLayout(A)).toBe('maximized');
    expect(el.idToLayout(B)).toBe('hidden');
  });

  it('control: with the setting off the speaker is not maximized', () => {
    const el = speakerView();
    el._speakerViewOn = false;
    expect(el.idToLayout(A)).not.toBe('maximized');
    expect(el.idToLayout(B)).not.toBe('hidden');
  });

  it('a hand-maximized tile wins, and un-maximizing returns to the speaker', () => {
    const el = speakerView();
    el.toggleMaximized(B);
    expect(el.idToLayout(B)).toBe('maximized');
    expect(el.idToLayout(A)).toBe('hidden');
    el.toggleMaximized(B);
    expect(el._maximizedVideo).toBeUndefined();
    expect(el.idToLayout(A)).toBe('maximized');
    expect(el.idToLayout(B)).toBe('hidden');
  });

  it('a hand-maximized peer leaving clears the hand and the speaker is maximized again', async () => {
    const el = speakerView();
    el.toggleMaximized(B);
    await el._onStoreEvent({ type: 'peer-leave', pubKeyB64: B });
    expect(el._maximizedVideo).toBeUndefined();
    expect(el.idToLayout(A)).toBe('maximized');
  });

  it('the own full-size tile shows as a thumbnail while the speaker is maximized', () => {
    const el = speakerView();
    el._selfViewChoice = 'grid';
    expect(el._selfPlacement()).toBe('thumbnail');
    el._speakerViewOn = false; // control
    expect(el._selfPlacement()).toBe('grid');
  });

  it('a hand-maximized tile leaves the own tile where the self view puts it', () => {
    const el = speakerView();
    el._selfViewChoice = 'grid';
    el.toggleMaximized(B);
    expect(el._selfPlacement()).toBe('grid');
  });
});

const env = (moduleId: string, payload: object) => ({ moduleId, active: true, payload: JSON.stringify(payload), updatedAt: 1 });
const B_WAL = 'share-wal-' + B;

describe('the speaker view with shares', () => {
  function speakerViewWithShare() {
    const el = makeRoomView();
    el._speakerViewOn = true;
    el._speaker = { value: A };
    el._peerModuleStates = { value: { [B]: { wal: env('wal', { weaveUrl: 'weave://x', annotationsEpoch: 1 }) } } };
    return el;
  }

  it('a visible share stands the speaker view down', () => {
    const el = speakerViewWithShare();
    expect(el.idToLayout(A)).not.toBe('maximized');
    expect(el.idToLayout(B)).not.toBe('hidden');
  });

  it('a hidden share keeps its chip under the speaker view, and the chip shows it again', () => {
    const el = speakerViewWithShare();
    el.toggleShareHidden(B_WAL);
    expect(el.idToLayout(A)).toBe('maximized'); // hidden shares do not stop the speaker view
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    const chip = host.querySelector('.hidden-share-chip') as HTMLElement;
    expect(chip).not.toBeNull();
    chip.click();
    expect(el._hiddenShares.size).toBe(0);
    expect(el.idToLayout(A)).not.toBe('maximized');
  });

  it('control: a hand maximize still hides the chips', () => {
    const el = speakerViewWithShare();
    el.toggleShareHidden(B_WAL);
    el.toggleMaximized(A);
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    expect(host.querySelector('.hidden-share-chip')).toBeNull();
  });
});

describe('a speaker change re-applies the video streams', () => {
  it('updated() re-applies when the maximized id in effect changes, with no property change', () => {
    vi.useFakeTimers();
    try {
      const el = makeRoomView();
      el._updateGrid = vi.fn();
      el._ensurePeerVideoStreams = vi.fn();
      el._applyAudioOutput = vi.fn();
      el._requestNewSpeakerLabels = vi.fn();
      el._reapplyVideoStreams = vi.fn();
      el._speakerViewOn = true;
      el.updated(new Map());
      vi.runAllTimers();
      expect(el._reapplyVideoStreams).not.toHaveBeenCalled(); // control: nothing changed
      el._speaker = { value: A };
      el.updated(new Map());
      vi.runAllTimers();
      expect(el._reapplyVideoStreams).toHaveBeenCalledTimes(1);
      el.updated(new Map());
      vi.runAllTimers();
      expect(el._reapplyVideoStreams).toHaveBeenCalledTimes(1); // same speaker: no re-apply
      el._speaker = { value: B };
      el.updated(new Map());
      vi.runAllTimers();
      expect(el._reapplyVideoStreams).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('speaker tracking follows the element', () => {
  it('disconnectedCallback turns tracking off before the store disconnects', () => {
    const el = makeRoomView();
    const order: string[] = [];
    el.streamsStore.setSpeakerTracking = vi.fn(() => order.push('tracking'));
    el.streamsStore.disconnect = vi.fn(() => order.push('disconnect'));
    el.disconnectedCallback();
    expect(el.streamsStore.setSpeakerTracking).toHaveBeenCalledWith('speaker-view', false);
    expect(order).toEqual(['tracking', 'tracking', 'disconnect']); // speaker-view, minimized
  });

  it('_syncSpeakerTracking asks for tracking when the setting is on', () => {
    const el = makeRoomView();
    el._speakerViewOn = true;
    el._syncSpeakerTracking();
    expect(el.streamsStore.setSpeakerTracking).toHaveBeenLastCalledWith('speaker-view', true);
  });

  it('firstUpdated syncs the tracking (source pin: jsdom cannot run its full body)', () => {
    const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
    const start = src.indexOf('  async firstUpdated() {');
    const body = src.slice(start, src.indexOf('\n  }\n', start));
    expect(body).toContain('this._syncSpeakerTracking()');
  });
});

describe('the speaker subscription', () => {
  it('reads the holder id, re-renders only when it changes, and is released on disconnect', () => {
    const el = document.createElement('room-view') as any;
    const speaker = writable<{ speaker: string | undefined; confidence: Record<string, number> }>({
      speaker: A,
      confidence: { [A]: 0.5 },
    });
    let active = 0;
    el.streamsStore = {
      disconnect: vi.fn(),
      setSpeakerTracking: vi.fn(),
      setPlaybackProbe: vi.fn(),
      speaker: {
        subscribe(cb: (v: any) => void) {
          active += 1;
          const un = speaker.subscribe(cb);
          return () => {
            active -= 1;
            un();
          };
        },
      },
    };
    el.requestUpdate = vi.fn();
    el._speaker.hostUpdate();
    expect(el._speaker.value).toBe(A);
    expect(active).toBe(1);
    const updates = el.requestUpdate.mock.calls.length;
    speaker.set({ speaker: A, confidence: { [A]: 0.9 } });
    expect(el.requestUpdate.mock.calls.length).toBe(updates);
    speaker.set({ speaker: B, confidence: { [B]: 0.1 } });
    expect(el._speaker.value).toBe(B);
    expect(el.requestUpdate.mock.calls.length).toBeGreaterThan(updates);
    el.disconnectedCallback();
    expect(active).toBe(0);
  });
});
