// @vitest-environment jsdom
/**
 * Our own tile's stats line (2026-11-20): what we send, shown where the
 * other people's numbers are, on a tile, when "Show stats per person" is on.
 * It used to be "Sending" rows in the connection panel.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../room/elements/own-stats-panel';
import { voiceController } from '../room/modules/voice';
import { filmstripController } from '../room/modules/video-filmstrip';

function store(over: Partial<{ cadence: string; voiceRunning: boolean; rtc: unknown }> = {}) {
  return {
    ownWebrtcSend: () => over.rtc ?? null,
    signalsCadence: () => ({ mode: over.cadence ?? 'full' }),
    voiceEncoderRunning: over.voiceRunning ?? true,
  };
}

const mounted: HTMLElement[] = [];
afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  vi.restoreAllMocks();
});

async function mount(s: ReturnType<typeof store>) {
  const el = document.createElement('own-stats-panel') as any;
  el.streamsStore = s;
  document.body.appendChild(el);
  mounted.push(el);
  await el.updateComplete;
  return el.shadowRoot!.textContent!.replace(/\s+/g, ' ');
}

describe('own-stats-panel', () => {
  it('shows the video we send, which is the same to everyone, under ↑ SND', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 6, side: 192 });
    const text = await mount(store());
    expect(text).toMatch(/↑ SND vid 6fps 192px 212kbps/);
  });

  it('no audio row: our voice to each person is on their tile (peer-stats-panel ↑ SND)', async () => {
    vi.spyOn(voiceController, 'getSendStats').mockReturnValue({ kbps: 38, dropped: 2, holding: 0 });
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    const text = await mount(store());
    expect(text).not.toContain('aud');
    expect(text).not.toContain('dropped');
  });

  it('names a cadence that is not full, even with the camera off', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    expect(await mount(store({ cadence: 'voice-only' }))).toMatch(/↑ SND cadence voice-only/);
  });

  it('in WebRTC: our total upload over every person, and a limit the encoder reports', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    const text = await mount(store({ rtc: { kbps: 1500, peers: 2, limitation: 'cpu' } }));
    expect(text).toMatch(/↑ SND rtc 1500kbps lim cpu/);
  });

  it('in WebRTC with no limit, no lim item; beside the signals video when both run', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 6, side: 192 });
    const text = await mount(store({ rtc: { kbps: 900, peers: 1, limitation: null } }));
    expect(text).toMatch(/↑ SND vid 6fps 192px 212kbps rtc 900kbps/);
    expect(text).not.toContain('lim');
  });

  it('camera off and cadence full: no line', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    expect(await mount(store())).not.toContain('SND');
  });
});
