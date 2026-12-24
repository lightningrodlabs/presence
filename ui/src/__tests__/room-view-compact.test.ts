// @vitest-environment jsdom
/**
 * The compact room view: what room-view shows in the minimized call's
 * frame (spec 2026-12-19, section 5, and the "More rules" of section 3).
 * Same style as speaker-view-render.test.ts: a constructed, never-mounted
 * room-view with a fake store; StoreSubscriber fields are replaced by
 * `{ value }` objects.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render } from 'lit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writable } from '@holochain-open-dev/stores';
import { encodeHashToBase64 } from '@holochain/client';
import { selfTilePlacement } from '../room/layout';
import '../room/room-view';
import '../room/room-container';

const myPubKey = new Uint8Array(39).fill(1);
const A = encodeHashToBase64(new Uint8Array(39).fill(2));
const B = encodeHashToBase64(new Uint8Array(39).fill(3));
const OWN = 'my-own-stream';

const env = (moduleId: string, payload: object) => ({
  moduleId,
  active: true,
  payload: JSON.stringify(payload),
  updatedAt: 1,
});

function makeRoomView(present: string[] = [A, B]): any {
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
    peerCameraMayBeOn: () => true,
    ownCameraOn: () => false,
    audioOn: vi.fn(async () => {}),
    audioOff: vi.fn(async () => {}),
  };
  el.roomStore = { client: { client: { myPubKey } } };
  el._host = { kind: 'standalone' };
  el._myModuleStates = { value: {} };
  el._peerModuleStates = { value: {} };
  el._presentPeers = { value: present };
  el._speaker = { value: undefined };
  el._agentJoinedAt = { value: undefined };
  el._localIntent = { value: { mic: { wanted: true, muted: false }, camera: { wanted: false } } };
  return el;
}

/** Stubs every sub-render with a marker, so the full render() runs in jsdom. */
function stubRender(el: any) {
  const marker = (cls: string) => () => {
    const d = document.createElement('div');
    d.className = cls;
    return d;
  };
  el._renderPeerTile = (k: string) => {
    const d = document.createElement('div');
    d.className = `stub-tile ${el.idToLayout(k)}`;
    d.dataset.agent = k;
    return d;
  };
  el._renderSelfTile = marker('stub-self');
  el._renderPhantomTile = () => '';
  el.renderSharedPanel = marker('stub-shares');
  el._renderPhoneToolbar = marker('stub-toolbar');
  el._renderMicButton = marker('stub-mic');
  el._renderCameraButton = marker('stub-camera');
  el._renderModuleToolbarButton = () => '';
  el._renderWalButton = () => '';
  el._renderScreenShareToolbarButton = () => '';
  el._renderHearthToolbarButton = () => '';
  el._renderTranscriptionToolbarButton = () => '';
  el._renderConnectionButton = () => '';
  el._renderSettingsButton = () => '';
  el.renderAttachmentPanel = marker('stub-side-panel');
  el.renderAttachmentButton = marker('stub-panel-button');
  el._renderHearthImage = () => '';
  el._renderTranscriptionPane = marker('stub-transcription-pane');
  el._renderTranscriptionRequestPrompt = marker('stub-transcription-prompt');
  el._carrierBannerText = () => 'carrier down';
  el._systemAudioNoticeText = () => 'system audio';
  el.roomName = () => 'Room';
  el._getActiveShares = () => [];
  el._getVisibleShares = () => [];
  return el;
}

function renderInto(el: any): HTMLElement {
  const host = document.createElement('div');
  render(el.render(), host);
  return host;
}

afterEach(() => window.localStorage.clear());

describe('the compact frame lays out one tile', () => {
  it('the speaker, even with presence:speakerView off', () => {
    window.localStorage.setItem('presence:speakerView', 'false');
    const el = makeRoomView();
    el.compact = true;
    el._speaker = { value: B };
    expect(el._speakerViewOn).toBe(false);
    expect(el.idToLayout(B)).toBe('maximized');
    expect(el.idToLayout(A)).toBe('hidden');
    el.compact = false; // control
    expect(el.idToLayout(B)).not.toBe('maximized');
  });

  it('no speaker: the first tile in tile order', () => {
    const el = makeRoomView([B, A]); // orderTiles sorts by pubkey with no join times
    el.compact = true;
    expect(el._layoutMaximizedDecision()).toEqual({ id: A, source: 'compact-fallback' });
    expect(el.idToLayout(B)).toBe('hidden');
  });

  it('no speaker and alone: the own tile, shown in the frame whatever the self view', () => {
    const el = makeRoomView([]);
    el.compact = true;
    expect(el._layoutMaximizedDecision()).toEqual({ id: OWN, source: 'compact-fallback' });
    expect(el.idToLayout(OWN)).toBe('maximized');
    for (const choice of ['grid', 'thumbnail', 'hidden']) {
      el._selfViewChoice = choice;
      expect(el._selfPlacement()).toBe('grid');
    }
    el.compact = false; // control: the self view decides again
    el._selfViewChoice = 'hidden';
    expect(el._selfPlacement()).toBe('hidden');
  });

  it('a share started while compact does not change the tile, and shows the badge', () => {
    const el = stubRender(makeRoomView());
    el.compact = true;
    el._speaker = { value: A };
    expect(renderInto(el).querySelector('.compact-share-badge')).toBeNull(); // control
    el._getActiveShares = () => [{ key: 'share-wal-' + B }];
    el._getVisibleShares = () => [{ key: 'share-wal-' + B }];
    el._peerModuleStates = { value: { [B]: { wal: env('wal', { weaveUrl: 'weave://x' }) } } };
    expect(el._layoutMaximizedDecision()).toEqual({ id: A, source: 'speaker' });
    const host = renderInto(el);
    const badge = host.querySelector('.compact-share-badge');
    expect(badge?.textContent?.trim()).toBe('Screen shared');
    const tiles = Array.from(host.querySelectorAll<HTMLElement>('.stub-tile'));
    expect(tiles.find(t => t.dataset.agent === A)?.classList.contains('maximized')).toBe(true);
  });

  it('the badge counts visible shares only: a share hidden for me shows none', () => {
    const el = stubRender(makeRoomView());
    el.compact = true;
    el._getActiveShares = () => [{ key: 'share-wal-' + B }];
    el._getVisibleShares = () => [];
    expect(renderInto(el).querySelector('.compact-share-badge')).toBeNull();
  });

  it('a hand-maximized share does not empty the frame: the speaker shows', () => {
    const el = stubRender(makeRoomView());
    const share = 'share-wal-' + B;
    el._speaker = { value: A };
    el._maximizedVideo = share;
    expect(el._layoutMaximizedDecision()).toEqual({ id: share, source: 'hand' }); // control: full view
    el.compact = true;
    expect(el._layoutMaximizedDecision()).toEqual({ id: A, source: 'speaker' });
    const tiles = Array.from(renderInto(el).querySelectorAll<HTMLElement>('.stub-tile'));
    expect(tiles.find(t => t.dataset.agent === A)?.classList.contains('maximized')).toBe(true);
    // The hand state is kept: expanding shows the share again.
    expect(el._maximizedVideo).toBe(share);
  });

  it('a hand-maximized share, no speaker: the first tile', () => {
    const el = makeRoomView([B, A]);
    el._maximizedVideo = 'share-wal-' + B;
    el.compact = true;
    expect(el._layoutMaximizedDecision()).toEqual({ id: A, source: 'compact-fallback' });
  });
});

describe('selfTilePlacement: the own tile as the frame tile', () => {
  it.each([
    ['grid', 0],
    ['thumbnail', 1],
    ['hidden', 0],
  ] as const)('self view %s, %i other tiles: grid', (selfView, otherTileCount) => {
    expect(
      selfTilePlacement({ selfView, otherTileCount, speakerViewActive: false, ownIsFrameTile: true }),
    ).toBe('grid');
  });
});

describe('the compact render', () => {
  it('drops the toolbar, side panel, room name, banners and transcription pane', () => {
    const el = stubRender(makeRoomView());
    el._showAttachmentsPanel = true;
    const full = renderInto(el); // control: all present when not compact
    for (const sel of [
      '.toggles-panel',
      '.stub-side-panel',
      '.room-name',
      '.carrier-banner',
      '.stub-transcription-pane',
      '.stub-transcription-prompt',
    ]) {
      expect(full.querySelector(sel), sel).not.toBeNull();
    }
    expect(full.querySelector('.compact-controls')).toBeNull();

    el.compact = true;
    const compact = renderInto(el);
    for (const sel of [
      '.toggles-panel',
      '.stub-side-panel',
      '.stub-panel-button',
      '.room-name',
      '.carrier-banner',
      '.stub-transcription-pane',
      '.stub-transcription-prompt',
      '.video-off-strip',
    ]) {
      expect(compact.querySelector(sel), sel).toBeNull();
    }
    expect(compact.querySelector('.compact-controls')).not.toBeNull();
  });

  it('the compact controls sit higher in a circle frame', () => {
    const el = stubRender(makeRoomView());
    el.compact = true;
    el._circleView = true;
    expect(renderInto(el).querySelector('.compact-controls')!.classList.contains('circle')).toBe(true);
    el._circleView = false; // control
    expect(renderInto(el).querySelector('.compact-controls')!.classList.contains('circle')).toBe(false);
  });

  it('a filled two-seat circle call minimizes to a circle tile at once, not one rectangle frame first (review M4)', () => {
    const el = stubRender(makeRoomView());
    el._circleView = true;
    el._fillTiles = true; // the full view filled the room with rectangles
    expect(el._tileIsCircle()).toBe(false); // control: the full view
    el.compact = true;
    expect(el._tileIsCircle()).toBe(true);
    expect(renderInto(el).querySelector('.compact-controls')!.classList.contains('circle')).toBe(true);
  });

  it('does not render the video-off strip', () => {
    const el = stubRender(makeRoomView());
    el.streamsStore.peerCameraMayBeOn = (k: string) => k !== B;
    el._videoOffStripOn = true;
    el._renderVideoOffStrip = (strip: string[]) => {
      const d = document.createElement('div');
      d.className = 'video-off-strip';
      d.dataset.n = String(strip.length);
      return d;
    };
    expect(renderInto(el).querySelector('.video-off-strip')).not.toBeNull(); // control
    el.compact = true;
    expect(renderInto(el).querySelector('.video-off-strip')).toBeNull();
  });

  it('the three buttons: mute, expand, leave', async () => {
    const el = stubRender(makeRoomView());
    el.compact = true;
    el.quitRoom = vi.fn();
    const host = renderInto(el);
    const mute = host.querySelector('.compact-mute') as HTMLElement;
    const expand = host.querySelector('.compact-expand') as HTMLElement;
    const leave = host.querySelector('.compact-leave') as HTMLElement;
    expect(mute && expand && leave).toBeTruthy();

    mute.click();
    await Promise.resolve();
    expect(el.streamsStore.audioOff).toHaveBeenCalledTimes(1);
    el._localIntent = { value: { mic: { wanted: true, muted: true }, camera: { wanted: false } } };
    render(el.render(), host);
    mute.click();
    await Promise.resolve();
    expect(el.streamsStore.audioOn).toHaveBeenCalledWith(true);

    const events: Event[] = [];
    const outer = document.createElement('div');
    outer.addEventListener('expand-call', e => events.push(e));
    outer.appendChild(el);
    expand.dispatchEvent(new MouseEvent('click'));
    expect(events.length).toBe(1);
    expect(events[0].bubbles && events[0].composed).toBe(true);

    leave.click();
    expect(el.quitRoom).toHaveBeenCalledTimes(1);
  });
});

describe('the per-tile maximize icons', () => {
  it('do not render in compact (source pin: the tile templates need a full store)', () => {
    const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
    const marker = 'title="${this._maximizedVideo ===';
    const at: number[] = [];
    for (let i = src.indexOf(marker); i >= 0; i = src.indexOf(marker, i + 1)) at.push(i);
    expect(at.length).toBe(4); // two on a peer tile, two on the own tile
    for (const i of at) {
      expect(src.slice(i - 120, i)).toContain('this.compact ? nothing');
    }
  });
});

describe('compact on and off', () => {
  it('asks for minimized tracking when on and releases it when off', () => {
    const el = makeRoomView();
    el.compact = true;
    el.willUpdate(new Map([['compact', false]]));
    expect(el.streamsStore.setSpeakerTracking).toHaveBeenLastCalledWith('minimized', true);
    el.compact = false;
    el.willUpdate(new Map([['compact', true]]));
    expect(el.streamsStore.setSpeakerTracking).toHaveBeenLastCalledWith('minimized', false);
  });

  it('closes the side panel and restores it on expand', () => {
    const el = makeRoomView();
    el._showAttachmentsPanel = true;
    el.compact = true;
    el.willUpdate(new Map([['compact', false]]));
    expect(el._showAttachmentsPanel).toBe(false);
    el.compact = false;
    el.willUpdate(new Map([['compact', true]]));
    expect(el._showAttachmentsPanel).toBe(true);
  });

  it('control: a closed side panel stays closed on expand', () => {
    const el = makeRoomView();
    el.compact = true;
    el.willUpdate(new Map([['compact', false]]));
    el.compact = false;
    el.willUpdate(new Map([['compact', true]]));
    expect(el._showAttachmentsPanel).toBe(false);
  });

  it('disconnectedCallback releases the minimized tracking before the store disconnects', () => {
    const el = makeRoomView();
    const order: string[] = [];
    el.streamsStore.setSpeakerTracking = vi.fn((who: string, on: boolean) => order.push(`${who}:${on}`));
    el.streamsStore.disconnect = vi.fn(() => order.push('disconnect'));
    el.disconnectedCallback();
    expect(order).toContain('minimized:false');
    expect(order.indexOf('minimized:false')).toBeLessThan(order.indexOf('disconnect'));
  });

  it('compact reflects to the attribute', () => {
    const el = makeRoomView();
    // reflect is declared on the property; Lit writes it during update.
    const opts = (el.constructor as any).elementProperties.get('compact');
    expect(opts.reflect).toBe(true);
  });
});

describe('the minimize button', () => {
  function toolbar(el: any) {
    const host = document.createElement('div');
    render(el.renderToggles(), host);
    return host;
  }

  it('renders beside Leave with canMinimize and fires minimize-call', () => {
    const el = stubRender(makeRoomView());
    el.canMinimize = true;
    const host = toolbar(el);
    const btn = host.querySelector('.minimize-call') as HTMLElement;
    expect(btn).not.toBeNull();
    // Right before the Leave button.
    const leave = host.querySelector('.btn-stop') as HTMLElement;
    expect(btn.closest('sl-tooltip')!.nextElementSibling?.contains(leave)).toBe(true);

    const events: Event[] = [];
    const outer = document.createElement('div');
    outer.addEventListener('minimize-call', e => events.push(e));
    outer.appendChild(el);
    btn.dispatchEvent(new MouseEvent('click'));
    expect(events.length).toBe(1);
    expect(events[0].bubbles && events[0].composed).toBe(true);
  });

  it('minimize-call carries the frame shape, the view-shape choice (review M4)', () => {
    const el = stubRender(makeRoomView());
    el.canMinimize = true;
    const events: CustomEvent[] = [];
    const outer = document.createElement('div');
    outer.addEventListener('minimize-call', e => events.push(e as CustomEvent));
    outer.appendChild(el);
    el._circleView = true;
    el._fillTiles = true; // a filled tile: the frame still follows the choice
    (toolbar(el).querySelector('.minimize-call') as HTMLElement).dispatchEvent(new MouseEvent('click'));
    el._circleView = false; // control
    (toolbar(el).querySelector('.minimize-call') as HTMLElement).dispatchEvent(new MouseEvent('click'));
    expect(events.map(e => e.detail?.shape)).toEqual(['circle', 'rectangle']);
  });

  it('renders in the phone toolbar too', () => {
    const el = stubRender(makeRoomView());
    delete el._renderPhoneToolbar;
    el._phone = true;
    el.canMinimize = true;
    expect(toolbar(el).querySelector('.minimize-call')).not.toBeNull();
  });

  it('control: without canMinimize it does not render', () => {
    const el = stubRender(makeRoomView());
    expect(toolbar(el).querySelector('.minimize-call')).toBeNull();
  });
});

describe('room-container passes compact and canMinimize through', () => {
  it('declares both properties, compact reflected', () => {
    const props = (customElements.get('room-container') as any).elementProperties;
    expect(props.get('compact')?.reflect).toBe(true);
    expect(props.get('canMinimize')).toBeTruthy();
  });

  it('renders room-view with both', () => {
    const el = document.createElement('room-container') as any;
    el.loading = false;
    el._host = { kind: 'standalone' };
    el.compact = true;
    el.canMinimize = true;
    const host = document.createElement('div');
    render(el.render(), host);
    const rv = host.querySelector('room-view') as any;
    expect(rv.compact).toBe(true);
    expect(rv.canMinimize).toBe(true);
  });
});
