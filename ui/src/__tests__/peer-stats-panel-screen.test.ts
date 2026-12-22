// @vitest-environment jsdom
/**
 * The share's status (2026-12-17): the share frame's details overlay
 * mounts the tile's `<peer-stats-panel>` on the screen carrier, video row
 * only. While the screen comes over signals the row shows the screen's
 * receive stats; over WebRTC the "webrtc ↓ screen" row shows what the
 * incoming screen link delivers (`StreamsStore.screenRecvStatsFor`).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import '../room/elements/peer-stats-panel';
import { filmstripController } from '../room/modules/video-filmstrip';
import { screenFilmstripController } from '../room/modules/screen-filmstrip';

const PEER = 'peerA';

let screenRtc: any = undefined;

function fakeStore() {
  return {
    peerBuildFor: (_peer: string) => undefined as unknown,
    screenRecvStatsFor: () => screenRtc,
    webrtcSendFor: () => undefined,
    signalsRttFor: () => ({ rttMs: 9, atLeast: false }),
    clock: { now: () => 1_000 },
    statsFor: () => ({ carrier: 'signals', rttMs: 9, jitterMs: 1, lossPercent: 0 }),
    openConnectionInfo: () => undefined,
    signalsLastSent: new Map<string, number>(),
    signalsLastRecv: new Map<string, number>(),
    audioLinkFor: () => 'down',
    voiceEncoderRunning: false,
  };
}

const screenStats = {
  fpsActual: 5,
  jitterMs: 12,
  transitMs: 15,
  bufferDepth: 0,
  avSkewMs: null,
} as any;

const mounted: HTMLElement[] = [];
afterEach(() => {
  screenRtc = undefined;
  screenFilmstripController.signalsVideoStats.delete(PEER);
  filmstripController.signalsVideoStats.delete(PEER);
  for (const el of mounted.splice(0)) el.remove();
});

async function mount(props: Record<string, unknown>) {
  const el = document.createElement('peer-stats-panel') as any;
  el.streamsStore = fakeStore();
  el.agentPubKeyB64 = PEER;
  Object.assign(el, props);
  document.body.appendChild(el);
  mounted.push(el);
  await el.updateComplete;
  return el.shadowRoot!.textContent!.replace(/\s+/g, ' ');
}

describe('peer-stats-panel on the screen carrier, video row only', () => {
  it('shows the screen receive stats under its label, and no voice rows', async () => {
    screenFilmstripController.signalsVideoStats.set(PEER, screenStats);
    const text = await mount({
      filmstrip: screenFilmstripController,
      videoOnly: true,
      videoLabel: 'signals ↓ screen',
    });
    expect(text).toMatch(/signals ↓ screen fps 5 jit 12ms tr 15ms buf 0/);
    expect(text).not.toContain('RCV');
    expect(text).not.toContain('rtt');
  });

  it('with no screen frames over signals (WebRTC, or nothing yet) it renders nothing', async () => {
    await mount({ filmstrip: screenFilmstripController, videoOnly: true });
    expect(mounted[0].shadowRoot!.querySelectorAll('.panel')).toHaveLength(0);
  });

  it('over WebRTC it shows the screen link row', async () => {
    screenRtc = { width: 1920, height: 1080, fps: 15, kbps: 2400, lossPercent: 0, jitterMs: 3.5, atMs: 1, bytesReceived: 1, counters: { received: 1, lost: 0 } };
    const text = await mount({ filmstrip: screenFilmstripController, videoOnly: true });
    expect(text).toMatch(/webrtc ↓ screen 1920x1080 fps 15 2400kbps loss 0% jit 3.5ms/);
    expect(text).not.toContain('signals');
  });

  it('a tile panel does not show the screen link row', async () => {
    screenRtc = { width: 1920, height: 1080, fps: 15, kbps: 2400, lossPercent: 0, jitterMs: 3.5 };
    const text = await mount({});
    expect(text).not.toContain('screen');
  });

  it('negative control: a tile panel reads the camera carrier, not the screen', async () => {
    screenFilmstripController.signalsVideoStats.set(PEER, screenStats);
    const text = await mount({});
    expect(text).toContain('rtt');
    expect(text).not.toContain('VID');
  });
});

describe('the share frame mounts it (source pin)', () => {
  const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
  it("a viewer's screen share overlay has a video-only panel on screenFilmstripController", () => {
    expect(src).toMatch(
      /<peer-stats-panel[^>]*\.filmstrip=\$\{screenFilmstripController\}[^>]*\.videoOnly=\$\{true\}/s,
    );
  });
});
