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

describe('peer-stats-panel voice quality', () => {
  it('a signals peer shows lateness and gaps', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, gaps: 3 });
    const text = await mount('signals');
    expect(text).toContain('late 0.4s');
    expect(text).toContain('gaps 3');
  });

  it('a WebRTC peer does not (the voice controller does not carry its audio)', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, gaps: 3 });
    const text = await mount('webrtc');
    expect(text).not.toContain('late');
    expect(text).not.toContain('gaps');
  });

  it('no voice from the peer shows nothing extra', async () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue(null);
    const text = await mount('signals');
    expect(text).not.toContain('gaps');
  });
});
