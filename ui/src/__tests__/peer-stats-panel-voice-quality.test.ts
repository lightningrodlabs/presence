// @vitest-environment jsdom
/**
 * The tile stats line shows how late a signals peer's audio arrives and
 * how many audible gaps it had in the last minute (2026-11-20): jitter
 * and loss stay low during the stalls that make a call unusable.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import '../room/elements/peer-stats-panel';
import { voiceController } from '../room/modules/voice';

let webrtcSend: unknown = undefined;
let peerBuild: unknown = undefined;
let signalsRtt: { rttMs: number | null; atLeast: boolean } = { rttMs: 194, atLeast: false };

function fakeStore(carrier: 'webrtc' | 'signals') {
  return {
    peerBuildFor: (_peer: string) => peerBuild,
    webrtcSendFor: () => webrtcSend,
    signalsRttFor: () => signalsRtt,
    clock: { now: () => 1_000 },
    statsFor: () => ({ carrier, rttMs: 194, jitterMs: 31, lossPercent: 0 }),
    openConnectionInfo: () => undefined,
    signalsLastSent: new Map<string, number>(),
    signalsLastRecv: new Map<string, number>(),
    audioLinkFor: () => 'down',
    voiceEncoderRunning: false,
  };
}

const mounted: HTMLElement[] = [];
afterEach(() => {
  webrtcSend = undefined;
  peerBuild = undefined;
  signalsRtt = { rttMs: 194, atLeast: false };
  for (const el of mounted.splice(0)) el.remove();
  vi.restoreAllMocks();
});

async function mount(carrier: 'webrtc' | 'signals') {
  const el = document.createElement('peer-stats-panel') as any;
  el.streamsStore = fakeStore(carrier);
  el.agentPubKeyB64 = 'peerA';
  document.body.appendChild(el);
  mounted.push(el);
  await el.updateComplete;
  return el.shadowRoot!.textContent!.replace(/\s+/g, ' ');
}

describe('peer-stats-panel: one row per direction', () => {
  it('a signals peer: the link row, ↓ RCV (their voice reaching us) and ↑ SND (ours reaching them)', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, bufMs: 80, gaps: 3 });
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: 1720, held: 12 });
    const text = await mount('signals');
    expect(text).toContain('rtt 194ms');
    // delay = how late it arrived (420) + the playout buffer (80).
    // "miss", not "loss": on signals a missing frame was mostly withheld by its sender.
    expect(text).toMatch(/↓ RCV jit 31ms miss 0% delay 0\.5s gaps 3/);
    expect(text).not.toContain('loss');
    expect(text).toMatch(/↑ SND queue 1\.7s held 12/);
  });

  it('a signals peer that stopped answering pings: the round trip is the unanswered ping\'s age, marked +', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue(null);
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue(null);
    signalsRtt = { rttMs: 4200, atLeast: true };
    expect(await mount('signals')).toContain('rtt 4200ms+');
  });

  it('a WebRTC peer shows its own round trip, never the signals ping age', async () => {
    signalsRtt = { rttMs: 4200, atLeast: true };
    const text = await mount('webrtc');
    expect(text).toContain('rtt 194ms');
    expect(text).not.toContain('4200');
  });

  it('before their first ack the queue is unknown', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue(null);
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: null, held: 0 });
    expect(await mount('signals')).toMatch(/↑ SND queue - held 0/);
  });

  it('a WebRTC peer with no send sample yet: RCV without late and gaps, and no SND row', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, bufMs: 80, gaps: 3 });
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: 1720, held: 12 });
    const text = await mount('webrtc');
    expect(text).toMatch(/↓ RCV jit 31ms loss 0%/);
    expect(text).not.toContain('delay');
    expect(text).not.toContain('miss');
    expect(text).not.toContain('SND');
  });

  it('a WebRTC peer: ↑ SND is what we send them and how it reaches them, not the signals voice queue', async () => {
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: 1720, held: 12 });
    webrtcSend = {
      kbps: 1000,
      video: { width: 640, height: 360, fps: 30 },
      limitation: 'cpu',
      remoteLossPercent: 1,
      remoteJitterMs: 4,
    };
    const text = await mount('webrtc');
    expect(text).toMatch(/↑ SND 1000kbps vid 640×360 30fps loss 1% jit 4ms lim cpu/);
    expect(text).not.toContain('queue');
  });

  it('a WebRTC peer before the second poll, with audio only and no receiver report: unknowns show as -', async () => {
    webrtcSend = { kbps: null, video: null, limitation: null, remoteLossPercent: null, remoteJitterMs: null };
    const text = await mount('webrtc');
    expect(text).toMatch(/↑ SND -kbps loss - jit -/);
    expect(text).not.toContain('vid');
    expect(text).not.toContain('lim');
  });

  it('no voice sent to them yet: no SND row', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue(null);
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue(null);
    const text = await mount('signals');
    expect(text).not.toContain('SND');
    expect(text).not.toContain('gaps');
  });
});

describe('peer-stats-panel: their build', () => {
  it('names the build their profile carries', async () => {
    peerBuild = { host: 'moss', platform: 'windows', version: '0.17.7' };
    const text = await mount('webrtc');
    expect(text).toContain('moss: v0.17.7-local windows');
    expect(text).not.toContain('Presence');
    const title = (mounted[mounted.length - 1] as any).shadowRoot.querySelector('.build').title;
    expect(title).toContain('0.17.7 (local build), in Moss on Windows');
    expect(title).not.toContain('Presence');
  });

  it('shows no build line when they do not share it', async () => {
    expect(await mount('webrtc')).not.toContain('v0.17.7');
  });
});
