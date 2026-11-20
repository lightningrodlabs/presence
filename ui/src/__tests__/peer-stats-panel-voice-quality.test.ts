// @vitest-environment jsdom
/**
 * The tile stats line shows how late a signals peer's audio arrives and
 * how many audible gaps it had in the last minute (2026-11-20): jitter
 * and loss stay low during the stalls that make a call unusable.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import '../room/elements/peer-stats-panel';
import { voiceController } from '../room/modules/voice';

function fakeStore(carrier: 'webrtc' | 'signals') {
  return {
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
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, gaps: 3 });
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: 1720, held: 12 });
    const text = await mount('signals');
    expect(text).toContain('rtt 194ms');
    expect(text).toMatch(/↓ RCV jit 31ms loss 0% late 0\.4s gaps 3/);
    expect(text).toMatch(/↑ SND queue 1\.7s held 12/);
  });

  it('before their first ack the queue is unknown', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue(null);
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: null, held: 0 });
    expect(await mount('signals')).toMatch(/↑ SND queue - held 0/);
  });

  it('a WebRTC peer: RCV without late and gaps, and no SND row (the signals send window does not carry it)', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, gaps: 3 });
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue({ queueMs: 1720, held: 12 });
    const text = await mount('webrtc');
    expect(text).toMatch(/↓ RCV jit 31ms loss 0%/);
    expect(text).not.toContain('late');
    expect(text).not.toContain('SND');
  });

  it('no voice sent to them yet: no SND row', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue(null);
    vi.spyOn(voiceController, 'getSendQuality').mockReturnValue(null);
    const text = await mount('signals');
    expect(text).not.toContain('SND');
    expect(text).not.toContain('gaps');
  });
});
