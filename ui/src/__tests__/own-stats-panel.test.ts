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

function store(over: Partial<{ cadence: string; voiceRunning: boolean }> = {}) {
  return {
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
  it('shows what our voice and video send', async () => {
    vi.spyOn(voiceController, 'getSendStats').mockReturnValue({ kbps: 38, dropped: 2, holding: 0 });
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 6, side: 192 });
    const text = await mount(store());
    expect(text).toContain('38kbps');
    expect(text).toContain('dropped 2');
    expect(text).toContain('6fps');
    expect(text).toContain('192px');
    expect(text).toContain('212kbps');
  });

  it('names a cadence that is not full (signals media held back)', async () => {
    vi.spyOn(voiceController, 'getSendStats').mockReturnValue({ kbps: 38, dropped: 0, holding: 0 });
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    expect(await mount(store({ cadence: 'voice-only' }))).toContain('voice-only');
  });

  it('with neither voice on signals nor the camera, shows no sending line', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    const text = await mount(store({ voiceRunning: false }));
    expect(text).not.toContain('kbps');
  });
});
