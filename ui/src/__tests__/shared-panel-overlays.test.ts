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

vi.mock('../room/logs-graph', () => ({}));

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

describe('share chrome that is gone (source pins)', () => {
  const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');
  it('no floating stop buttons and no floating maximize icon', () => {
    expect(src).not.toMatch(/stop-share/);
    expect(src).not.toMatch(/maximize-icon/);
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
    expect(css).toMatch(/\.videos-container\.split-mode \{[^}]*padding-bottom: 90px/);
    expect(css).toMatch(/\.videos-container:not\(\.split-mode\) \.screen-share-panel \{[^}]*padding-bottom: 90px/);
  });
});
