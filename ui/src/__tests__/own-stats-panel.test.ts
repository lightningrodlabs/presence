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
  const s = {
    ownWebrtcSend: () => over.rtc ?? null,
    signalsCadence: () => ({ mode: over.cadence ?? 'full' }),
    voiceEncoderRunning: over.voiceRunning ?? true,
    /** Test controls for the signals upload rate. */
    bytes: 0,
    nowMs: 1_000,
    clock: { now: () => s.nowMs },
    signalsTraffic: { txBytesTotal: () => s.bytes },
    ownBuild: { host: 'standalone', platform: 'macos', version: '0.17.7', build: '120' } as const,
  };
  return s;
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
  /** Mounts, then advances one second in which `bytes` went out over signals. */
  async function mountSending(s: ReturnType<typeof store>, bytes: number) {
    const el = document.createElement('own-stats-panel') as any;
    el.streamsStore = s;
    document.body.appendChild(el);
    mounted.push(el);
    s.bytes += bytes;
    s.nowMs += 1000;
    el._sample();
    await el.updateComplete;
    return el.shadowRoot!.textContent!.replace(/\s+/g, ' ');
  }

  it('shows everything we upload over signals, every kind and every copy, as sig kbps', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    // 25,000 characters in one second = 200 kbps.
    expect(await mountSending(store(), 25_000)).toMatch(/↑ SND sig 200kbps/);
  });

  it('shows the video rate we send beside it, without a second kbps figure', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 6, side: 192 });
    const text = await mountSending(store(), 25_000);
    expect(text).toMatch(/↑ SND sig 200kbps vid 6fps 192px/);
    expect(text).not.toContain('212');
  });

  it('no audio row: our voice to each person is on their tile (peer-stats-panel ↑ SND)', async () => {
    vi.spyOn(voiceController, 'getSendStats').mockReturnValue({ kbps: 38, dropped: 2, holding: 0 });
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 6, side: 192 });
    const text = await mountSending(store(), 25_000);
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

  it('signals and WebRTC upload side by side, in the same unit', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    const text = await mountSending(store({ rtc: { kbps: 900, peers: 1, limitation: null } }), 2_500);
    expect(text).toMatch(/↑ SND sig 20kbps rtc 900kbps/);
    expect(text).not.toContain('lim');
  });

  it('before the first full second, and with nothing sent: no sig item, and no line at all when nothing else shows', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    expect(await mount(store())).not.toContain('SND');
    expect(await mountSending(store(), 0)).not.toContain('SND');
  });

  it('sends every other second read as a steady sig, and the line never goes away (2026-12-17)', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    const s = store();
    const el = document.createElement('own-stats-panel') as any;
    el.streamsStore = s;
    document.body.appendChild(el);
    mounted.push(el);
    const seen: string[] = [];
    for (let i = 1; i <= 10; i++) {
      // 2500 characters every two seconds = 10 kbps.
      if (i % 2 === 0) s.bytes += 2500;
      s.nowMs += 1000;
      el._sample();
      await el.updateComplete;
      seen.push(el.shadowRoot!.textContent!.replace(/\s+/g, ' '));
    }
    for (const text of seen.slice(1)) expect(text).toMatch(/↑ SND sig \d+kbps/);
    for (const text of seen.slice(5)) expect(text).toMatch(/↑ SND sig (8|9|10|11|12)kbps/);
  });

  it('a counter that went back (a new store) gives no rate', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    expect(await mountSending(store(), -5)).not.toContain('sig');
  });

  it('names our build on its own line, also when nothing is being sent', async () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(null);
    const text = await mount(store());
    expect(text).toContain('app: v0.17.7-120 macos');
    expect(text).not.toContain('Presence');
    expect(text).not.toContain('SND');
    const title = (mounted[mounted.length - 1] as any).shadowRoot.querySelector('.build').title;
    expect(title).toContain('0.17.7 (build 120), stand-alone app on macOS');
    expect(title).not.toContain('Presence');
  });
});
