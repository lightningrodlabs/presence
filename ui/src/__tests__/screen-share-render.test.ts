// @vitest-environment jsdom
/**
 * The peer side of the screen-share module's `renderShare`: while the
 * peer's incoming WebRTC screen slot is not connected it mounts
 * `<peer-screen-filmstrip>` beside the hidden `<video>`; once the slot is
 * connected only the video shows. `held` is computed here, at render time,
 * from `screenFilmstripController.shownFrameAgeMs` against
 * `FILMSTRIP_HELD_NOTICE_MS` (spec D8).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import '../room/modules/screen-share';
import type { PeerScreenFilmstrip } from '../room/elements/peer-screen-filmstrip';
import { getModule } from '../room/modules/registry';
import type { ModuleRenderContext } from '../room/modules/types';
import { screenFilmstripController } from '../room/modules/screen-filmstrip';
import { FILMSTRIP_HELD_NOTICE_MS } from '../peer-tile-policy';
import { StreamsStore } from '../streams-store';
import { makeFakeDeps } from '../store-deps.testing';
import type { PresenceLogger } from '../logging';

const PEER = 'uhCAkscreenpeer';

function setup(slot: { connected: boolean } | null) {
  const { deps } = makeFakeDeps();
  const store = new StreamsStore(deps, {} as PresenceLogger);
  if (slot) {
    store._screenShareConnectionsIncoming.set({
      [PEER]: { connectionId: 'c1', connected: slot.connected } as any,
    });
  }
  const context: ModuleRenderContext = {
    isMe: false,
    connected: true,
    circleView: false,
    streamsStore: store,
    myPubKeyB64: 'uhCAkme',
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const mod = getModule('screen-share')!;
  render(mod.renderShare!(PEER, null, context), container);
  return container;
}

/** The share header's action slot for the same peer and slot. */
function setupHeaderActions(slot: { connected: boolean } | null) {
  const { deps } = makeFakeDeps();
  const store = new StreamsStore(deps, {} as PresenceLogger);
  if (slot) {
    store._screenShareConnectionsIncoming.set({
      [PEER]: { connectionId: 'c1', connected: slot.connected } as any,
    });
  }
  const context: ModuleRenderContext = {
    isMe: false,
    connected: true,
    circleView: false,
    streamsStore: store,
    myPubKeyB64: 'uhCAkme',
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  render(getModule('screen-share')!.renderShareHeaderActions!(PEER, null, context), container);
  return container;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('screen-share renderShare, peer side', () => {
  it('with no slot: a peer-screen-filmstrip and a hidden video', () => {
    const c = setup(null);
    const el = c.querySelector('peer-screen-filmstrip') as PeerScreenFilmstrip | null;
    expect(el).not.toBeNull();
    expect(el!.agentPubKeyB64).toBe(PEER);
    const video = c.querySelector('video')!;
    expect(video.style.display).toBe('none');
  });

  it('with a slot that is not connected: the filmstrip too', () => {
    const c = setup({ connected: false });
    expect(c.querySelector('peer-screen-filmstrip')).not.toBeNull();
    expect(c.querySelector('video')!.style.display).toBe('none');
  });

  it('with a connected slot: no filmstrip and a shown video', () => {
    const c = setup({ connected: true });
    expect(c.querySelector('peer-screen-filmstrip')).toBeNull();
    expect(c.querySelector('video')!.style.display).toBe('');
  });

  it('the module no longer renders its own establishing line', () => {
    const c = setup(null);
    const own = Array.from(c.children).filter(
      n => n.tagName !== 'PEER-SCREEN-FILMSTRIP' && n.textContent?.includes('establishing'),
    );
    expect(own).toEqual([]);
  });

  it('held reflects shownFrameAgeMs over FILMSTRIP_HELD_NOTICE_MS', () => {
    const age = vi.spyOn(screenFilmstripController, 'shownFrameAgeMs');
    const held = () =>
      (setup(null).querySelector('peer-screen-filmstrip') as PeerScreenFilmstrip).held;

    age.mockReturnValue(FILMSTRIP_HELD_NOTICE_MS + 1);
    expect(held()).toBe(true);
    expect(age).toHaveBeenCalledWith(PEER);

    age.mockReturnValue(FILMSTRIP_HELD_NOTICE_MS);
    expect(held()).toBe(false);

    age.mockReturnValue(null);
    expect(held()).toBe(false);
  });
});

describe('room-view CSS for the signals screen canvas (source pins)', () => {
  const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');
  it('the hide rule outranks the display: block rule', () => {
    // `.video-container.screen-share .share-canvas { display: block }` is
    // (0,3,0); a hide rule without the same prefix, (0,2,1), loses to it and
    // a blank canvas shows before the first paint and after a stop.
    expect(src).toMatch(/\.video-container\.screen-share \.share-canvas \{[^}]*display: block;/);
    expect(src).toMatch(
      /\.video-container\.screen-share peer-screen-filmstrip:not\(\[painted\]\) \.share-canvas \{\s*display: none;/,
    );
    expect(src).not.toMatch(/^\s*peer-screen-filmstrip:not\(\[painted\]\)/m);
  });
  it('the canvas fills its box under object-fit: contain, as .video-el does', () => {
    // With max-width/max-height only, a clip smaller than the frame renders
    // at its own size while the annotations overlay assumes it fills the
    // frame (surfaceBox 'contained-video'); the browser case with a frame
    // larger than the clip is in harness/screen-share-signals.spec.ts.
    const rule = src.match(/\.video-container\.screen-share \.share-canvas \{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/\bwidth: 100%;/);
    expect(rule).toMatch(/\bheight: 100%;/);
    expect(rule).toMatch(/object-fit: contain;/);
    expect(rule).not.toMatch(/max-width|max-height/);
  });
  it('the element is a bounded flex box in the share body', () => {
    expect(src).toMatch(
      /\.video-container\.screen-share peer-screen-filmstrip \{[^}]*flex: 1;[^}]*min-height: 0;[^}]*display: flex;/,
    );
  });
});

describe('screen-share header actions: reconnect only with a WebRTC link (2026-12-17)', () => {
  it('a share that comes over signals alone (no slot) has no reconnect button', () => {
    expect(setupHeaderActions(null).querySelector('.phone-refresh')).toBeNull();
  });

  it('a WebRTC slot still establishing has one', () => {
    expect(setupHeaderActions({ connected: false }).querySelector('.phone-refresh')).not.toBeNull();
  });

  it('control: a connected WebRTC slot has one', () => {
    expect(setupHeaderActions({ connected: true }).querySelector('.phone-refresh')).not.toBeNull();
  });
});

describe('screen-share renderShare, our own share', () => {
  function own(native: boolean) {
    const { deps } = makeFakeDeps();
    const store = new StreamsStore(deps, {} as PresenceLogger);
    if (native) store.nativeScreenSource = { subscribe: () => () => {}, latest: () => null } as any;
    const context: ModuleRenderContext = {
      isMe: true,
      connected: true,
      circleView: false,
      streamsStore: store,
      myPubKeyB64: 'uhCAkme',
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(getModule('screen-share')!.renderShare!('uhCAkme', null, context), container);
    return { container, store };
  }

  it('our own native share renders the canvas element and no my-own-screen video', () => {
    const { container, store } = own(true);
    const el = container.querySelector('peer-screen-filmstrip') as PeerScreenFilmstrip | null;
    expect(el).not.toBeNull();
    expect(el!.nativeSource).toBe(store.nativeScreenSource);
    expect(container.querySelector('#my-own-screen')).toBeNull();
  });

  it('a stream share still renders the my-own-screen video (negative control)', () => {
    const { container } = own(false);
    expect(container.querySelector('#my-own-screen')).not.toBeNull();
    expect(container.querySelector('peer-screen-filmstrip')).toBeNull();
  });
});
