// @vitest-environment jsdom
/**
 * The connection button (2026-11-21): it follows the toolbar's one
 * metaphor. Its click toggles "Show stats per person" and it is lit while
 * the stats show; its chevron opens a menu with the carrier, video quality
 * and logging, which stays open while its controls are used. It replaced
 * a draggable floating panel. Drives the template methods directly
 * (room-view has no full jsdom mount harness).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../room/logs-graph', () => ({}));

import { render } from 'lit';
import '../room/room-view';

function makeView(carrier: 'webrtc' | 'signals' = 'signals') {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el.streamsStore = {
    carrierMode: () => 'signals',
    setCarrierMode: vi.fn(async () => {}),
    statsFor: () => ({ carrier, rttMs: 194, jitterMs: 31, lossPercent: 0 }),
    signalsCadence: () => ({ mode: 'full' }),
    voiceEncoderRunning: true,
    previousCallRange: () => null,
  };
  el._receivedDiagnosticLogs = { value: {} };
  el._pendingDiagnosticRequests = { value: {} };
  el._failedDiagnosticRequests = { value: {} };
  return el;
}

function renderInto(t: unknown) {
  const host = document.createElement('div');
  render(t, host);
  return { host, text: host.textContent!.replace(/\s+/g, ' ') };
}

function renderButton(el: any) {
  return renderInto(el._renderConnectionButton());
}

const src = async () => (await import('node:fs')).readFileSync('src/room/room-view.ts', 'utf8');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the connection button toggles the stats per person', () => {
  it('is off-styled while the stats are hidden, and lit while they show', () => {
    const el = makeView();
    expect(renderButton(el).host.querySelector('.connection-button')!.classList.contains('btn-off')).toBe(true);
    el._showConnectionDetails = true;
    expect(renderButton(el).host.querySelector('.connection-button')!.classList.contains('btn-off')).toBe(false);
  });

  it('its tooltip says what a click will do', () => {
    const el = makeView();
    expect(renderButton(el).host.querySelector('sl-tooltip')!.getAttribute('content')).toBe('Show stats per person');
    el._showConnectionDetails = true;
    expect(renderButton(el).host.querySelector('sl-tooltip')!.getAttribute('content')).toBe('Hide stats per person');
  });

  it('a click on the button toggles the stats and opens no menu', () => {
    const el = makeView();
    (renderButton(el).host.querySelector('.connection-button') as HTMLElement).click();
    expect(el._showConnectionDetails).toBe(true);
    expect(el._showConnectionMenu).toBe(false);
    (renderButton(el).host.querySelector('.connection-button') as HTMLElement).click();
    expect(el._showConnectionDetails).toBe(false);
  });

  it('sits in the bottom toolbar, just before the settings gear (source pin)', async () => {
    const s = await src();
    const toolbar = s.slice(s.indexOf('<div class="toggles-panel">'));
    const button = toolbar.indexOf('${this._renderConnectionButton()}');
    const gear = toolbar.indexOf("<sl-tooltip content=\"${msg('Call Settings')}\"");
    expect(button).toBeGreaterThan(-1);
    expect(gear - button).toBeGreaterThan(0);
    expect(toolbar.slice(button, gear)).not.toContain('<sl-tooltip');
  });
});

describe('toolbar order and menu placement', () => {
  it('the transcription button sits just left of the stats button (source pin)', async () => {
    const s = await src();
    const toolbar = s.slice(s.indexOf('<div class="toggles-panel">'));
    const tx = toolbar.indexOf('${this._renderTranscriptionToolbarButton()}');
    const stats = toolbar.indexOf('${this._renderConnectionButton()}');
    expect(tx).toBeGreaterThan(-1);
    expect(stats - tx).toBeGreaterThan(0);
    expect(toolbar.slice(tx, stats).trim()).toBe('${this._renderTranscriptionToolbarButton()}');
  });

  it('both menus open leftward: their rule follows .audio-input-sources, whose left it overrides (source pin)', async () => {
    const s = await src();
    const base = s.indexOf('      .audio-input-sources {');
    const menus = s.indexOf('      .connection-menu,\n      .transcription-menu {');
    expect(base).toBeGreaterThan(-1);
    expect(menus).toBeGreaterThan(base);
    const rule = s.slice(menus, s.indexOf('}', menus));
    expect(rule).toContain('left: auto');
  });
});

describe('the chevron opens the connection menu', () => {
  function openMenu() {
    const el = makeView();
    (renderButton(el).host.querySelector('.connection-button .toggle-sub-btn') as HTMLElement).click();
    return el;
  }

  it('the chevron opens the menu without touching the stats', () => {
    const el = openMenu();
    expect(el._showConnectionMenu).toBe(true);
    expect(el._showConnectionDetails).toBe(false);
  });

  it('the menu renders only while open, and closeClosables (outside click, Escape) closes it', () => {
    const el = makeView();
    expect(renderButton(el).host.querySelector('.connection-menu')).toBeNull();
    el._showConnectionMenu = true;
    expect(renderButton(el).host.querySelector('.connection-menu')).not.toBeNull();
    el.closeClosables();
    expect(el._showConnectionMenu).toBe(false);
  });

  it('holds the carrier choice, the video quality and logging, and no display switches', () => {
    const el = openMenu();
    const { host, text } = renderButton(el);
    expect(text).toContain('WebRTC');
    expect(text).toContain('Signals');
    expect(host.querySelector('select[title^="Filmstrip quality"]')).not.toBeNull();
    expect(text).toContain('Request logs from everyone');
    expect(text).toContain('Log a custom event');
    expect(text).not.toContain('Show stats per person');
    expect(text).not.toContain('Show live transcript');
  });

  it('stays open while its controls are used: their clicks neither close it nor toggle the stats', () => {
    const el = openMenu();
    const { host } = renderButton(el);
    document.body.appendChild(host);
    const outside = vi.fn();
    host.addEventListener('click', outside);
    const signals = Array.from(host.querySelectorAll('.connection-menu button')).find(b =>
      b.textContent!.includes('Signals'),
    ) as HTMLButtonElement;
    signals.click();
    expect(outside).not.toHaveBeenCalled();
    expect(el._showConnectionMenu).toBe(true);
    expect(el._showConnectionDetails).toBe(false);
    host.remove();
  });

  it('negative control: a click on the button itself does reach the room (so it closes other menus)', () => {
    const el = makeView();
    const { host } = renderButton(el);
    const outside = vi.fn();
    host.addEventListener('click', outside);
    (host.querySelector('.connection-button') as HTMLElement).click();
    expect(outside).toHaveBeenCalled();
  });
});

describe('logging in the connection menu', () => {
  function logsView(diag: { received?: object; pending?: object; failed?: object }) {
    const el = makeView();
    el.streamsStore.requestDiagnosticLogs = vi.fn();
    el.streamsStore.exportMergedLogsAll = vi.fn(() => ({}));
    el.streamsStore.clearReceivedDiagnostics = vi.fn();
    el._receivedDiagnosticLogs = { value: diag.received ?? {} };
    el._pendingDiagnosticRequests = { value: diag.pending ?? {} };
    el._failedDiagnosticRequests = { value: diag.failed ?? {} };
    el.openCustomEventLogDialog = vi.fn();
    el._showConnectionMenu = true;
    const { host, text } = renderButton(el);
    const button = (label: string) =>
      Array.from(host.querySelectorAll('button')).find(b => b.textContent!.includes(label)) as HTMLButtonElement;
    return { el, host, text, button };
  }

  it('with nothing requested, one button asks every peer for its logs', () => {
    const { el, button } = logsView({});
    button('Request logs from everyone').click();
    expect(el.streamsStore.requestDiagnosticLogs).toHaveBeenCalled();
  });

  it('while requests are out, the button says so and does nothing', () => {
    const { el, button } = logsView({ pending: { p1: 1, p2: 1 } });
    button('Requesting logs from 2').click();
    expect(el.streamsStore.requestDiagnosticLogs).not.toHaveBeenCalled();
  });

  it('once logs arrived, the button downloads them and resets', () => {
    const { el, button } = logsView({ received: { p1: {} } });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    button('Download logs (1 peer + local)').click();
    expect(el.streamsStore.exportMergedLogsAll).toHaveBeenCalled();
    expect(el.streamsStore.clearReceivedDiagnostics).toHaveBeenCalled();
    click.mockRestore();
  });

  it('"Log a custom event" opens the dialog', () => {
    const { el, button } = logsView({});
    button('Log a custom event').click();
    expect(el.openCustomEventLogDialog).toHaveBeenCalled();
  });

  it('with the menu closed, the button shows a dot while logs are requested or ready, and none otherwise', () => {
    const dot = (diag: object) => {
      const el = makeView();
      Object.assign(el, {
        _receivedDiagnosticLogs: { value: (diag as any).received ?? {} },
        _pendingDiagnosticRequests: { value: (diag as any).pending ?? {} },
      });
      return renderButton(el).host.querySelector('.connection-button .logs-status-dot');
    };
    expect(dot({})).toBeNull();
    expect(dot({ pending: { p1: 1 } })!.classList.contains('pending')).toBe(true);
    expect(dot({ received: { p1: {} } })!.classList.contains('ready')).toBe(true);
  });

  it('the toolbar does not carry them, and the tile "log stream info" buttons stay with the tile stats (source pin)', async () => {
    const s = await src();
    const toolbar = s.slice(s.indexOf('<div class="toggles-panel">'), s.indexOf('<div class="toggles-panel">') + 4000);
    expect(toolbar).not.toContain('_receivedDiagnosticLogs');
    expect(toolbar).not.toContain('openCustomEventLogDialog');
    const before = s.split('content="log stream info"').slice(0, -1);
    expect(before.map(b => b.slice(b.lastIndexOf('${this._show')).match(/\$\{this\.(_show\w+)/)![1]))
      .toEqual(['_showConnectionDetails', '_showConnectionDetails']);
  });
});

describe('the stats per person', () => {
  it('our own tile carries own-stats-panel under "Show stats per person" (source pin)', async () => {
    const s = await src();
    const at = s.indexOf('<own-stats-panel');
    expect(at).toBeGreaterThan(-1);
    const before = s.slice(0, at);
    expect(before.slice(before.lastIndexOf('${this._show')).startsWith('${this._showConnectionDetails')).toBe(true);
  });

  it('the floating connection panel is gone (source pin)', async () => {
    const s = await src();
    expect(s).not.toContain('_renderConnectionPanel');
    expect(s).not.toContain('_connectionPanelPos');
    expect(s).not.toContain('connection-panel');
  });
});

describe('the previous call\'s logs (2026-11-23)', () => {
  function view(previous: { fromMs: number; untilMs: number } | null, diag: { pending?: object; received?: object } = {}) {
    const el = makeView();
    el.streamsStore.previousCallRange = vi.fn(() => previous);
    el.streamsStore.requestPreviousCallLogs = vi.fn(async () => {});
    el._pendingDiagnosticRequests = { value: diag.pending ?? {} };
    el._receivedDiagnosticLogs = { value: diag.received ?? {} };
    // Open the menu through its chevron: that is when the lookup runs.
    (renderButton(el).host.querySelector('.connection-button .toggle-sub-btn') as HTMLElement).click();
    const { host } = renderButton(el);
    const button = Array.from(host.querySelectorAll('button')).find(b =>
      b.textContent!.includes('previous call'),
    ) as HTMLButtonElement | undefined;
    return { el, button };
  }

  it('with a previous call stored, a second button asks everyone for its logs', () => {
    const { el, button } = view({ fromMs: 1, untilMs: 2 });
    expect(button!.textContent).toContain("Request previous call's logs");
    button!.click();
    expect(el.streamsStore.requestPreviousCallLogs).toHaveBeenCalled();
  });

  it('with none stored there is no such button', () => {
    expect(view(null).button).toBeUndefined();
  });

  it('it is hidden while a request is out or logs wait to be downloaded: one request at a time', () => {
    expect(view({ fromMs: 1, untilMs: 2 }, { pending: { p1: 1 } }).button).toBeUndefined();
    expect(view({ fromMs: 1, untilMs: 2 }, { received: { p1: {} } }).button).toBeUndefined();
  });

  it('the stored logs are looked up when the menu opens, not on every render', () => {
    const { el } = view({ fromMs: 1, untilMs: 2 });
    renderButton(el);
    renderButton(el);
    expect(el.streamsStore.previousCallRange).toHaveBeenCalledTimes(1);
  });
});
