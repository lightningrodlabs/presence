// @vitest-environment jsdom
/**
 * The video-off strip (spec 2026-12-19, section 4). `partitionVideoOff`
 * (room/layout.ts) is the ONE decision of which peers leave the grid for
 * the strip; the room view renders it and counts only the grid.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { render } from 'lit';
import { writable } from '@holochain-open-dev/stores';
import { encodeHashToBase64 } from '@holochain/client';
import { partitionVideoOff } from '../room/layout';
import '../room/room-view';

describe('partitionVideoOff', () => {
  const table: Array<{
    name: string;
    input: Parameters<typeof partitionVideoOff>[0];
    want: ReturnType<typeof partitionVideoOff>;
  }> = [
    {
      name: 'strip off: every peer stays in the grid',
      input: { tiles: ['A', 'B'], cameraMayBeOn: { A: true, B: false }, stripOn: false, keepInGrid: undefined },
      want: { grid: ['A', 'B'], strip: [] },
    },
    {
      name: 'on, A has video, B off: B goes to the strip',
      input: { tiles: ['A', 'B'], cameraMayBeOn: { A: true, B: false }, stripOn: true, keepInGrid: undefined },
      want: { grid: ['A'], strip: ['B'] },
    },
    {
      name: 'on, nobody has video: the normal grid and no strip',
      input: { tiles: ['A', 'B'], cameraMayBeOn: { A: false, B: false }, stripOn: true, keepInGrid: undefined },
      want: { grid: ['A', 'B'], strip: [] },
    },
    {
      name: 'on, the kept (maximized) peer B with the camera off stays in the grid; the other camera-off peers go to the strip',
      input: { tiles: ['A', 'B', 'C'], cameraMayBeOn: { A: false, B: false, C: false }, stripOn: true, keepInGrid: 'B' },
      want: { grid: ['B'], strip: ['A', 'C'] },
    },
    {
      name: 'the kept peer with video and another peer with video: both in the grid',
      input: { tiles: ['A', 'B', 'C'], cameraMayBeOn: { A: true, B: true, C: false }, stripOn: true, keepInGrid: 'B' },
      want: { grid: ['A', 'B'], strip: ['C'] },
    },
    {
      name: 'unknown cameraOn (peerCameraMayBeOn true) stays in the grid',
      input: { tiles: ['A', 'B'], cameraMayBeOn: { A: true, B: false }, stripOn: true, keepInGrid: undefined },
      want: { grid: ['A'], strip: ['B'] },
    },
    {
      name: 'a peer missing from cameraMayBeOn counts as may-be-on',
      input: { tiles: ['A', 'B'], cameraMayBeOn: { B: false }, stripOn: true, keepInGrid: undefined },
      want: { grid: ['A'], strip: ['B'] },
    },
    {
      name: 'order inside each list follows tiles',
      input: {
        tiles: ['D', 'A', 'C', 'B'],
        cameraMayBeOn: { A: false, B: true, C: true, D: false },
        stripOn: true,
        keepInGrid: undefined,
      },
      want: { grid: ['C', 'B'], strip: ['D', 'A'] },
    },
    {
      name: 'own video on screen, the only peer has the camera off: the peer goes to the strip',
      input: { tiles: ['A'], cameraMayBeOn: { A: false }, stripOn: true, keepInGrid: undefined, selfHasVideo: true },
      want: { grid: [], strip: ['A'] },
    },
    {
      name: 'own video not on screen, the only peer has the camera off: nobody moves',
      input: { tiles: ['A'], cameraMayBeOn: { A: false }, stripOn: true, keepInGrid: undefined, selfHasVideo: false },
      want: { grid: ['A'], strip: [] },
    },
    {
      name: 'a kept id that is not a grid peer (e.g. the own tile) does not keep the strip on',
      input: { tiles: ['A', 'B'], cameraMayBeOn: { A: false, B: false }, stripOn: true, keepInGrid: 'Z' },
      want: { grid: ['A', 'B'], strip: [] },
    },
  ];

  it.each(table)('$name', ({ input, want }) => {
    expect(partitionVideoOff(input)).toEqual(want);
  });
});

const myPubKey = new Uint8Array(39).fill(1);
const ME = encodeHashToBase64(myPubKey);
const A = encodeHashToBase64(new Uint8Array(39).fill(2));
const B = encodeHashToBase64(new Uint8Array(39).fill(3));
const C = encodeHashToBase64(new Uint8Array(39).fill(4));

const conv = (micMuted: boolean) => ({
  conversation: { moduleId: 'conversation', active: true, payload: JSON.stringify({ micMuted }), updatedAt: 1 },
});

function makeRoomView(cameraOn: Record<string, boolean>): any {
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
    peerCameraMayBeOn: (k: string) => cameraOn[k] !== false,
    ownCameraOn: () => false,
    isSoftMuted: () => false,
    toggleSoftMute: vi.fn(),
    peerTileFor: () => ({ audio: 'flowing', quality: 'good' }),
  };
  el.roomStore = { client: { client: { myPubKey } } };
  el._host = { kind: 'standalone' };
  el._myModuleStates = { value: {} };
  el._peerModuleStates = { value: { [A]: conv(false), [B]: conv(true), [C]: conv(false) } };
  el._presentPeers = { value: [A, B, C] };
  el._speaker = { value: undefined };
  el._agentJoinedAt = { value: undefined };
  el._openConnections = { value: {} };
  el._softMutedPeers = { value: new Set() };
  return el;
}

afterEach(() => window.localStorage.clear());

describe('the video-off strip row of the view settings menu', () => {
  it('toggles presence:videoOffStrip', () => {
    const el = makeRoomView({});
    const host = document.createElement('div');
    render(el._renderViewSettingsMenu(), host);
    const row = host.querySelector('.video-off-strip-option') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.getAttribute('aria-checked')).toBe('false');
    row.click();
    expect(window.localStorage.getItem('presence:videoOffStrip')).toBe('true');
    expect(el._videoOffStripOn).toBe(true);
    render(el._renderViewSettingsMenu(), host);
    expect(row.getAttribute('aria-checked')).toBe('true');
    row.click();
    expect(window.localStorage.getItem('presence:videoOffStrip')).toBe('false');
    expect(el._videoOffStripOn).toBe(false);
  });

  it('reads the stored setting (default off)', () => {
    expect(makeRoomView({})._videoOffStripOn).toBe(false);
    window.localStorage.setItem('presence:videoOffStrip', 'true');
    expect(makeRoomView({})._videoOffStripOn).toBe(true);
  });
});

describe('the Layout section of the view settings menu (review M8)', () => {
  it('titles and rows in order: Layout (Circle, Rectangle, Speaker view, the strip), Self View, Auto-join', () => {
    const el = makeRoomView({});
    const host = document.createElement('div');
    render(el._renderViewSettingsMenu(), host);
    const titles = Array.from(host.querySelectorAll('.input-source-title')).map(t => t.textContent!.trim());
    expect(titles.slice(0, 3)).toEqual(['Layout', 'Self View', 'Auto-join']);
    const shapes = Array.from(host.querySelectorAll<HTMLElement>('.view-shape-option'));
    expect(shapes.map(r => r.dataset.shape)).toEqual(['circle', 'rectangle']);
    // The view shape rows are a radio pair, like the Self View rows.
    expect(shapes.map(r => r.getAttribute('role'))).toEqual(['menuitemradio', 'menuitemradio']);
    expect(shapes.map(r => r.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    const all = Array.from(host.querySelectorAll<HTMLElement>('.audio-source, .input-source-title'));
    const idx = (sel: string) => all.findIndex(n => n.matches(sel));
    expect(idx('.view-shape-option')).toBeLessThan(idx('.speaker-view-option'));
    expect(idx('.speaker-view-option')).toBeLessThan(idx('.video-off-strip-option'));
    expect(idx('.video-off-strip-option')).toBeLessThan(idx('.self-view-option'));
  });
});

describe('the video-off strip in the room', () => {
  function stripRoom() {
    // A has video, B and C have the camera off.
    const el = makeRoomView({ [A]: true, [B]: false, [C]: false });
    el._videoOffStripOn = true;
    el._selfViewChoice = 'grid';
    return el;
  }

  it('renders one avatar, the mute icon and a level meter per strip peer', () => {
    const el = stripRoom();
    const host = document.createElement('div');
    render(el._renderVideoOffStrip(), host);
    const strip = host.querySelector('.video-off-strip') as HTMLElement;
    expect(strip).not.toBeNull();
    const items = Array.from(strip.querySelectorAll<HTMLElement>('.video-off-strip-item'));
    expect(items.map(i => i.dataset.agent)).toEqual([B, C]);
    expect(strip.querySelectorAll('agent-avatar').length).toBe(2);
    // The strip's avatars carry no name: hover shows it.
    for (const a of Array.from(strip.querySelectorAll('agent-avatar'))) expect((a as any).nameTooltip).toBe(true);
    // The conversation module's mic icon (muted for B, on for C).
    const micTitle = (i: HTMLElement) => i.querySelector('sl-icon')?.getAttribute('title') ?? '';
    expect(micTitle(items[0])).toMatch(/^Muted/);
    expect(micTitle(items[1])).toMatch(/^Mic on/);
    // Only the mic icon: no connection controls in the strip.
    expect(items[0].querySelectorAll('sl-icon').length).toBe(1);
    expect(strip.querySelectorAll('audio-level-meter').length).toBe(2);
    // The own tile is never in the strip.
    expect(items.some(i => i.dataset.agent === ME)).toBe(false);
  });

  describe('the element that plays a strip peer\'s WebRTC audio', () => {
    const mount = (el: any) => {
      const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
      const host = document.createElement('div');
      root.appendChild(host);
      render(el._renderVideoOffStrip(), host);
      return host;
    };
    const videoOf = (host: HTMLElement, k: string) =>
      host.querySelector(`#${CSS_ESCAPE(`video-${k}`)}`) as HTMLVideoElement | null;
    const CSS_ESCAPE = (id: string) => id.replace(/[^\w-]/g, c => `\\${c}`);

    it('a peer with a link has its hidden <video>, which the room binds to their stream and plays', () => {
      const el = stripRoom();
      el._openConnections = { value: { [B]: { connected: true } } };
      const stream = { id: 'b-stream' } as unknown as MediaStream;
      el.streamsStore._peerRecord = (k: string) => (k === B ? { videoStream: stream } : undefined);
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      try {
        const host = mount(el);
        const video = videoOf(host, B)!;
        expect(video).not.toBeNull();
        expect(video.style.display).toBe('none');
        expect(video.muted).toBe(false);
        // Control: no link (C is on signals), no element.
        expect(videoOf(host, C)).toBeNull();

        let bound: unknown = null;
        Object.defineProperty(video, 'srcObject', { get: () => bound, set: v => { bound = v; }, configurable: true });
        el._ensurePeerVideoStreams();
        expect(bound).toBe(stream);
        expect(play).toHaveBeenCalledTimes(1);
        // The playback probe sees it, so an export no longer says `el none`.
        expect(el._peerPlaybackState(B)).toMatchObject({ hasSource: true });
      } finally {
        play.mockRestore();
      }
    });

    it('the room binds peer elements after every render (source pin)', () => {
      // A peer who crosses between the grid and the strip gets a new
      // element, and no event follows: this call is what binds it.
      const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');
      const start = src.search(/\n  (protected |override )*updated\(/);
      expect(start).toBeGreaterThan(-1);
      const body = src.slice(start, src.indexOf('\n  }\n', start));
      expect(body).toMatch(/\n    this\._ensurePeerVideoStreams\(\);/);
    });

    it('a peer this user muted for themselves stays muted in the strip', () => {
      const el = stripRoom();
      el._openConnections = { value: { [B]: { connected: true }, [C]: { connected: true } } };
      el._softMutedPeers = { value: new Set([B]) };
      const host = mount(el);
      expect(videoOf(host, B)!.muted).toBe(true);
      expect(videoOf(host, C)!.muted).toBe(false); // control
    });
  });

  it('the grid holds only the grid peers, and _tileCount counts them', () => {
    const el = stripRoom();
    expect(el._gridPeers()).toEqual([A]);
    // A + the own tile.
    expect(el._tileCount()).toBe(2);
    el._videoOffStripOn = false; // control
    expect(el._gridPeers()).toEqual([A, B, C]);
    expect(el._tileCount()).toBe(4);
  });

  it('nobody has video: no strip, the normal grid', () => {
    const el = makeRoomView({ [A]: false, [B]: false, [C]: false });
    el._videoOffStripOn = true;
    const host = document.createElement('div');
    render(el._renderVideoOffStrip(), host);
    expect(host.querySelector('.video-off-strip')).toBeNull();
    expect(el._gridPeers()).toEqual([A, B, C]);
  });

  it('the speaker (from the speaker view) stays in the grid with the camera off', () => {
    const el = makeRoomView({ [A]: false, [B]: false, [C]: false });
    el._videoOffStripOn = true;
    el._speakerViewOn = true;
    el._speaker = { value: B };
    expect(el._gridPeers()).toEqual([B]);
    expect(el._videoOffPartition().strip).toEqual([A, C]);
  });

  it('a hand-maximized peer whose camera goes off stays maximized, not in the strip', () => {
    const cam: Record<string, boolean> = { [A]: true, [B]: true, [C]: false };
    const el = makeRoomView(cam);
    el.streamsStore.peerCameraMayBeOn = (k: string) => cam[k] !== false;
    el._videoOffStripOn = true;
    el.toggleMaximized(B);
    cam[B] = false; // B's camera turns off
    expect(el.idToLayout(B)).toBe('maximized');
    expect(el._videoOffPartition()).toEqual({ grid: [A, B], strip: [C] });
    el.toggleMaximized(B); // control: un-maximized, B goes by its camera
    expect(el._videoOffPartition()).toEqual({ grid: [A], strip: [B, C] });
  });

  it('the own tile maximized keeps nobody in the grid by its id', () => {
    const el = makeRoomView({ [A]: true, [B]: false, [C]: false });
    el._videoOffStripOn = true;
    el.toggleMaximized('my-own-stream');
    expect(el._videoOffPartition()).toEqual({ grid: [A], strip: [B, C] });
  });

  /** Render the room with stub tiles: each grid tile and the own tile is
   *  a div carrying its agent, so a test reads where each one landed. */
  function renderStubbed(el: any): HTMLElement {
    el._renderPeerTile = (k: string) => {
      const d = document.createElement('div');
      d.className = 'stub-tile';
      d.dataset.agent = k;
      return d;
    };
    el._renderSelfTile = () => {
      const d = document.createElement('div');
      d.className = 'stub-self';
      return d;
    };
    el._renderPhantomTile = () => '';
    el.renderToggles = () => '';
    el.renderAttachmentPanel = () => '';
    el.renderAttachmentButton = () => '';
    el._renderHearthImage = () => '';
    el._renderTranscriptionPane = () => '';
    el._renderTranscriptionRequestPrompt = () => '';
    el._carrierBannerText = () => '';
    el._systemAudioNoticeText = () => '';
    el.roomName = () => '';
    el._getActiveShares = () => [];
    el._getVisibleShares = () => [];
    const host = document.createElement('div');
    render(el.render(), host);
    return host;
  }

  describe('two seats, the self view a thumbnail, the peer camera off (review I1)', () => {
    function twoSeats(ownCameraOn: boolean, peerCameraOn: boolean) {
      const el = makeRoomView({ [A]: peerCameraOn });
      el._presentPeers = { value: [A] };
      el._peerModuleStates = { value: { [A]: conv(false) } };
      el._videoOffStripOn = true;
      el._selfViewChoice = 'thumbnail';
      el._localIntent = { value: { camera: { wanted: ownCameraOn }, mic: { wanted: true, muted: false } } };
      el.streamsStore.ownCameraOn = () => ownCameraOn;
      return el;
    }

    it('our camera on: the peer goes to the strip and the own tile takes the grid, not a thumbnail', () => {
      const el = twoSeats(true, false);
      expect(el._videoOffPartition()).toEqual({ grid: [], strip: [A] });
      expect(el._selfPlacement()).toBe('grid');
      const host = renderStubbed(el);
      const container = host.querySelector('.videos-container') as HTMLElement;
      expect(container.querySelector('.stub-self')).not.toBeNull();
      expect(host.querySelectorAll('.stub-self').length).toBe(1);
      expect(el._tileCount()).toBe(1);
    });

    it('control: the peer camera on, the own tile stays a thumbnail outside the grid', () => {
      const el = twoSeats(true, true);
      expect(el._videoOffPartition()).toEqual({ grid: [A], strip: [] });
      expect(el._selfPlacement()).toBe('thumbnail');
      const host = renderStubbed(el);
      const container = host.querySelector('.videos-container') as HTMLElement;
      expect(container.querySelector('.stub-self')).toBeNull();
      expect(host.querySelectorAll('.stub-self').length).toBe(1);
    });

    it('our camera wanted but not live (a refused or pending acquire): nobody moves (review M1)', () => {
      const el = twoSeats(true, false);
      // The intent says wanted; the capture is not live, so we broadcast
      // cameraOn false and the room reads the same fact for us.
      el.streamsStore.ownCameraOn = () => false;
      expect(el._videoOffPartition()).toEqual({ grid: [A], strip: [] });
      const host = renderStubbed(el);
      expect(host.querySelector('.video-off-strip')).toBeNull();
    });

    it('our camera off: nobody has video, nobody moves (selfHasVideo reads the store)', () => {
      const el = twoSeats(false, false);
      expect(el._videoOffPartition()).toEqual({ grid: [A], strip: [] });
      const host = renderStubbed(el);
      expect(host.querySelector('.video-off-strip')).toBeNull();
    });
  });

  it('the room renders the strip under .videos-container and grid tiles only for grid peers', () => {
    const el = stripRoom();
    el._renderPeerTile = (k: string) => {
      const d = document.createElement('div');
      d.className = 'stub-tile';
      d.dataset.agent = k;
      return d;
    };
    el._renderSelfTile = () => '';
    el._renderPhantomTile = () => '';
    el.renderToggles = () => '';
    el.renderAttachmentPanel = () => '';
    el.renderAttachmentButton = () => '';
    el._renderHearthImage = () => '';
    el._renderTranscriptionPane = () => '';
    el._renderTranscriptionRequestPrompt = () => '';
    el._carrierBannerText = () => '';
    el._systemAudioNoticeText = () => '';
    el.roomName = () => '';
    el._getActiveShares = () => [];
    el._getVisibleShares = () => [];
    const host = document.createElement('div');
    render(el.render(), host);
    const tiles = Array.from(host.querySelectorAll<HTMLElement>('.videos-container .stub-tile'));
    expect(tiles.map(t => t.dataset.agent)).toEqual([A]);
    const container = host.querySelector('.videos-container') as HTMLElement;
    const strip = host.querySelector('.video-off-strip') as HTMLElement;
    expect(strip).not.toBeNull();
    expect(container.contains(strip)).toBe(false);
    expect(container.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.classList.contains('with-video-off-strip')).toBe(true);
  });
});

describe("the strip's name tooltip colors (review M7)", () => {
  it('are the one .tooltip-filled definition, not a second copy', () => {
    const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
    // One definition of the tooltip variables in the file...
    expect(src.match(/--sl-tooltip-background-color:/g)?.length).toBe(1);
    // ...whose selector list carries the strip item, so the variables
    // inherit into agent-avatar's shadow root.
    const rule = src.match(/([^{}]*)\{[^{}]*--sl-tooltip-background-color:/);
    const selectors = rule![1].replace(/\/\*[\s\S]*?\*\//g, '').split(',').map(t => t.trim());
    expect(selectors).toContain('.tooltip-filled');
    expect(selectors).toContain('.video-off-strip-item');
  });
});
