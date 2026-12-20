// @vitest-environment jsdom
/**
 * renderSharedPanel mounts every registered `shareOverlayElement` into
 * every share tile (spec "Two new module aspects"). Same style as
 * intent-diff-surfaces.test.ts: a constructed, never-mounted room-view
 * with a fake store, rendering the template method into a detached host.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { render } from 'lit';
import { writable } from '@holochain-open-dev/stores';
import '../room/room-view';

const myPubKey = new Uint8Array(39).fill(1);
const PEER = 'uhCAkpeer';

function makeRoomView(mine: Record<string, unknown>, peers: Record<string, Record<string, unknown>>): any {
  const el = document.createElement('room-view') as any;
  el.streamsStore = {
    _myModuleStates: writable(mine),
    _peerModuleStates: writable(peers),
    _screenShareConnectionsIncoming: writable({}),
    clock: { now: () => 0 },
    phantomAgents: () => [],
    disconnect: vi.fn(),
  };
  el.roomStore = { client: { client: { myPubKey } } };
  el._myModuleStates = { value: mine };
  el._peerModuleStates = { value: peers };
  el._presentPeers = { value: [] };
  el._showConnectionDetails = false;
  return el;
}

const env = (moduleId: string, payload: object) => ({ moduleId, active: true, payload: JSON.stringify(payload), updatedAt: 1 });

describe('renderSharedPanel share overlays', () => {
  it('mounts the annotations overlay into an own screen-share tile and a peer wal tile', () => {
    const el = makeRoomView(
      { 'screen-share': env('screen-share', { annotationsEpoch: 1 }) },
      { [PEER]: { wal: env('wal', { weaveUrl: 'weave://x', annotationsEpoch: 1 }) } },
    );
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    const frames = Array.from(host.querySelectorAll('.shared-panel-frame'));
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      const overlay = frame.querySelector('module-annotations-share-overlay') as any;
      expect(overlay).not.toBeNull();
      // Inside the content box, under the header: the overlay's strip
      // positions itself relative to .share-body (modules/annotations.ts).
      expect(overlay.parentElement!.classList.contains('share-body')).toBe(true);
    }
    const own = frames[0].querySelector('module-annotations-share-overlay') as any;
    expect(own.shareModuleId).toBe('screen-share');
    expect(own.context.isMe).toBe(true);
    const theirs = frames[1].querySelector('module-annotations-share-overlay') as any;
    expect(theirs.shareModuleId).toBe('wal');
    expect(theirs.sharerPubKeyB64).toBe(PEER);
    expect(theirs.context.isMe).toBe(false);
  });

  it('negative control: with no share active nothing is mounted', () => {
    const el = makeRoomView({}, {});
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    expect(host.querySelector('module-annotations-share-overlay')).toBeNull();
  });
});

describe('the share header', () => {
  const own = { 'screen-share': env('screen-share', { annotationsEpoch: 1 }) };
  const peers = { [PEER]: { wal: env('wal', { weaveUrl: 'weave://x', annotationsEpoch: 1 }) } };

  it('every frame has the kind icon, maximize and hide; only the own frame has stop', () => {
    const el = makeRoomView(own, peers);
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    const [mine, theirs] = Array.from(host.querySelectorAll('.shared-panel-frame')) as HTMLElement[];
    for (const frame of [mine, theirs]) {
      const header = frame.querySelector('.share-header')!;
      expect(header.querySelector('.share-kind-icon')).not.toBeNull();
      expect(header.querySelector('.share-maximize')).not.toBeNull();
      expect(header.querySelector('.share-hide')).not.toBeNull();
      expect(header.querySelector('.share-header-sharer avatar-with-nickname')).not.toBeNull();
      // The header is the first child: nothing of it lies over the content.
      expect(frame.firstElementChild).toBe(header);
    }
    expect(mine.querySelector('.share-stop')).not.toBeNull();
    expect(theirs.querySelector('.share-stop')).toBeNull();
  });

  it('a screen and an asset have different frame colors', () => {
    const el = makeRoomView(own, peers);
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    const [mine, theirs] = Array.from(host.querySelectorAll('.shared-panel-frame')) as HTMLElement[];
    const a = mine.style.getPropertyValue('--share-accent');
    const b = theirs.style.getPropertyValue('--share-accent');
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a).not.toBe(b);
  });

  it('the own stop button stops the share', () => {
    const el = makeRoomView(own, peers);
    el.streamsStore.stopScreenShare = vi.fn(async () => {});
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    (host.querySelector('.share-stop') as HTMLElement).click();
    expect(el.streamsStore.stopScreenShare).toHaveBeenCalledTimes(1);
  });

  it('hide turns the frame into a chip, takes it out of the layout count, and the chip shows it again', () => {
    const el = makeRoomView(own, peers);
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    expect(host.querySelector('.hidden-share-chip')).toBeNull();
    expect(el._getVisibleShares()).toHaveLength(2);

    (host.querySelectorAll('.share-hide')[1] as HTMLElement).click();
    render(el.renderSharedPanel(), host);
    const frames = Array.from(host.querySelectorAll('.shared-panel-frame')) as HTMLElement[];
    // Still mounted (a peer screen <video> must keep its stream), not shown.
    expect(frames).toHaveLength(2);
    expect(frames[1].classList.contains('hidden')).toBe(true);
    expect(frames[0].classList.contains('hidden')).toBe(false);
    expect(el._getVisibleShares()).toHaveLength(1);
    const chips = host.querySelectorAll('.hidden-share-chip');
    expect(chips).toHaveLength(1);

    (chips[0] as HTMLElement).click();
    render(el.renderSharedPanel(), host);
    expect(host.querySelector('.hidden-share-chip')).toBeNull();
    expect(el._getVisibleShares()).toHaveLength(2);
  });

  it('hiding the maximized share clears the maximize', () => {
    const el = makeRoomView(own, peers);
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    (host.querySelector('.share-maximize') as HTMLElement).click();
    expect(el._maximizedVideo).toBeTruthy();
    render(el.renderSharedPanel(), host);
    (host.querySelector('.share-hide') as HTMLElement).click();
    expect(el._maximizedVideo).toBeUndefined();
  });

  it('a hidden key is forgotten when its share ends', () => {
    const el = makeRoomView(own, peers);
    const host = document.createElement('div');
    render(el.renderSharedPanel(), host);
    (host.querySelectorAll('.share-hide')[1] as HTMLElement).click();
    expect(el._hiddenShares.size).toBe(1);
    el._peerModuleStates = { value: {} };
    el._pruneHiddenShares();
    expect(el._hiddenShares.size).toBe(0);
  });
});

describe('hidden shares and the room layout (review I3, I4)', () => {
  const own = { 'screen-share': env('screen-share', { annotationsEpoch: 1 }) };
  const peers = { [PEER]: { wal: env('wal', { weaveUrl: 'weave://x', annotationsEpoch: 1 }) } };
  const PEER_WAL = 'share-wal-' + PEER;

  /** A room-view whose updated() can run with no DOM. */
  function updatable(mine: Record<string, unknown>, others: Record<string, Record<string, unknown>>): any {
    const el = makeRoomView(mine, others);
    el._updateGrid = vi.fn();
    el._ensurePeerVideoStreams = vi.fn();
    el._applyAudioOutput = vi.fn();
    el._requestNewSpeakerLabels = vi.fn();
    el._reapplyVideoStreams = vi.fn();
    return el;
  }

  it('updated() forgets a hidden key whose share ended', () => {
    const el = updatable(own, peers);
    el.toggleShareHidden(PEER_WAL);
    el.updated(new Map());
    expect(el._hiddenShares.has(PEER_WAL)).toBe(true); // control: still shared
    el._peerModuleStates = { value: {} };
    el.updated(new Map());
    expect(el._hiddenShares.size).toBe(0);
  });

  it('updated() ends the maximize of a share that ended, and of nothing else', () => {
    const el = updatable(own, peers);
    el.toggleMaximized(PEER_WAL);
    el.updated(new Map());
    expect(el._maximizedVideo).toBe(PEER_WAL); // control: still shared
    el._peerModuleStates = { value: {} };
    el.updated(new Map());
    expect(el._maximizedVideo).toBeUndefined();
    // A maximized people tile is not a share key and is left alone.
    el.toggleMaximized(PEER);
    el.updated(new Map());
    expect(el._maximizedVideo).toBe(PEER);
  });

  it('a change of the hidden set re-applies the video streams', () => {
    vi.useFakeTimers();
    try {
      const el = updatable(own, peers);
      el.updated(new Map());
      vi.runAllTimers();
      expect(el._reapplyVideoStreams).not.toHaveBeenCalled();
      el.updated(new Map([['_hiddenShares', new Set()]]));
      vi.runAllTimers();
      expect(el._reapplyVideoStreams).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('idToLayout sizes a share by the shares that are visible', () => {
    const el = makeRoomView(own, peers);
    expect(el.idToLayout('share-screen-share-me', true)).toBe('double');
    el.toggleShareHidden(PEER_WAL);
    expect(el.idToLayout('share-screen-share-me', true)).toBe('single');
  });

  it('_updateGrid leaves the people grid alone only while a share is visible', () => {
    const el = makeRoomView({}, peers);
    el._gridCols = 3;
    el._updateGrid();
    expect(el._gridCols).toBe(0); // a visible share: no people grid
    el._gridCols = 3;
    el.toggleShareHidden(PEER_WAL);
    el._updateGrid();
    expect(el._gridCols).toBe(3); // all hidden: not reset (no container here, so not computed)
  });

  it('no chips while a tile is maximized', () => {
    const el = makeRoomView(own, peers);
    el.toggleShareHidden(PEER_WAL);
    const host = document.createElement('div');
    render(el._renderHiddenShareChips(), host);
    expect(host.querySelector('.hidden-share-chip')).not.toBeNull(); // control
    el._maximizedVideo = PEER;
    render(el._renderHiddenShareChips(), host);
    expect(host.querySelector('.hidden-share-chip')).toBeNull();
  });

  it('split mode counts visible shares (source pin)', () => {
    const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');
    expect(src).toMatch(/const splitMode = this\._getVisibleShares\(\)\.length > 0 && !layoutMaximized;/);
  });
});

describe('share chrome that is gone (source pins)', () => {
  const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');
  it('no floating stop buttons and no floating maximize icon', () => {
    expect(src).not.toMatch(/stop-share/);
    expect(src).not.toMatch(/maximize-icon/);
  });
  it('no share kind draws the sharer a second time: the header names them', () => {
    for (const f of ['timer.ts', 'screen-share.ts', 'wal.ts']) {
      const mod = readFileSync(join(__dirname, '..', 'room', 'modules', f), 'utf8');
      expect(mod, f).not.toMatch(/<avatar-with-nickname/);
    }
  });
  it('a narrow frame drops the sharer\'s name and keeps the avatar', () => {
    const css = src.replace(/\s+/g, ' ');
    expect(css).toMatch(/@container \(max-width: 420px\) \{ \.share-header-sharer \{ --nickname-display: none; \} \}/);
    expect(css).toMatch(/\.shared-panel-frame \{[^}]*container-type: inline-size/);
    const avatar = readFileSync(join(__dirname, '..', 'room', 'elements', 'avatar-with-nickname.ts'), 'utf8');
    expect(avatar).toMatch(/display: var\(--nickname-display, inline\)/);
  });
  it('split mode and a maximized share end above the toolbar', () => {
    const css = src.replace(/\s+/g, ' ');
    expect(css).toMatch(/\.videos-container\.split-mode \{[^}]*padding-bottom: calc\(var\(--toolbar-reserve, 90px\) \+ var\(--video-off-strip-reserve, 0px\)\)/);
    expect(css).toMatch(/\.videos-container:not\(\.split-mode\) \.screen-share-panel \{[^}]*padding-bottom: calc\(var\(--toolbar-reserve, 90px\) \+ var\(--video-off-strip-reserve, 0px\)\)/);
  });
});
