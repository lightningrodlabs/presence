// @vitest-environment jsdom
/**
 * The filmstrip quality controls in the settings row (spec 2026-11-19,
 * D4): Auto by default with fps and px maximums and a readout of what is
 * sent now; Fixed shows the fps and px selectors. Drives the template
 * method directly, in the audio-output-rows style (room-view has no full
 * jsdom mount harness).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../room/logs-graph', () => ({}));

import { render } from 'lit';
import '../room/room-view';
import { filmstripController } from '../room/modules/video-filmstrip';

function renderControls() {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  const host = document.createElement('div');
  render(el._renderFilmstripRateControls(), host);
  const selects = Array.from(host.querySelectorAll('select')) as HTMLSelectElement[];
  const byTitle = (t: string) => selects.find(s => s.title.startsWith(t))!;
  return { host, selects, byTitle };
}

function choose(select: HTMLSelectElement, value: string) {
  select.value = value;
  select.dispatchEvent(new Event('change'));
}

afterEach(() => {
  vi.restoreAllMocks();
  filmstripController.setRateMode({ mode: 'auto', maxFps: 15, maxSide: 384 });
});

describe('filmstrip quality controls', () => {
  it('Auto is selected by default, with max selects at 15 fps and 384 px', () => {
    const { byTitle } = renderControls();
    expect(byTitle('Filmstrip quality').value).toBe('auto');
    expect(byTitle('Most frames').value).toBe('15');
    expect(byTitle('Largest capture').value).toBe('384');
  });

  it('shows what is sent now', () => {
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 8, side: 192 });
    const { host } = renderControls();
    expect(host.textContent?.replace(/\s+/g, ' ')).toContain('now 8 fps · 192 px');
  });

  it('choosing Fixed calls setRateMode with mode fixed', () => {
    const spy = vi.spyOn(filmstripController, 'setRateMode');
    const { byTitle } = renderControls();
    choose(byTitle('Filmstrip quality'), 'fixed');
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ mode: 'fixed' }));
  });

  it('in Fixed, the fps and px selects set the fixed rate', () => {
    filmstripController.setRateMode({ mode: 'fixed', fps: 6, side: 192 });
    const spy = vi.spyOn(filmstripController, 'setRateMode');
    const { byTitle } = renderControls();
    choose(byTitle('Frames per second'), '12');
    expect(spy).toHaveBeenLastCalledWith({ mode: 'fixed', fps: 12, side: 192 });
    choose(byTitle('Capture size'), '320');
    expect(spy).toHaveBeenLastCalledWith({ mode: 'fixed', fps: 6, side: 320 });
  });

  it('changing a max select calls setRateMode with the new max', () => {
    const spy = vi.spyOn(filmstripController, 'setRateMode');
    const { byTitle } = renderControls();
    choose(byTitle('Most frames'), '8');
    expect(spy).toHaveBeenLastCalledWith({ mode: 'auto', maxFps: 8, maxSide: 384 });
  });

  it('the selects use a plain UI font, not the decorative secondary font', () => {
    const { selects } = renderControls();
    for (const s of selects) {
      expect(s.classList.contains('secondary-font')).toBe(false);
      expect(s.style.fontFamily).toContain('system-ui');
    }
  });
});
