// @vitest-environment jsdom
/**
 * The connection panel (2026-11-20): one icon button opens a panel with
 * the tile-stats switch, the carrier choice, video quality and audio
 * quality, instead of a row of controls drawn over the tiles. Drives the
 * template methods directly (room-view has no full jsdom mount harness).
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
  };
  return el;
}

function renderInto(t: unknown) {
  const host = document.createElement('div');
  render(t, host);
  return { host, text: host.textContent!.replace(/\s+/g, ' ') };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the connection button', () => {
  it('is a toolbar button with a "Connection" tooltip, without the old long label', () => {
    const el = makeView();
    const { host, text } = renderInto(el._renderConnectionButton());
    expect(host.querySelector('sl-tooltip')!.getAttribute('content')).toBe('Connection');
    expect(host.querySelector('.toggle-btn.connection-button')).not.toBeNull();
    expect(text).not.toMatch(/connection details/i);
  });

  it('sits in the bottom toolbar, just before the settings gear (source pin)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/room/room-view.ts', 'utf8');
    const toolbar = src.slice(src.indexOf('<div class="toggles-panel">'));
    const button = toolbar.indexOf('${this._renderConnectionButton()}');
    const gear = toolbar.indexOf("<sl-tooltip content=\"${msg('Call Settings')}\"");
    expect(button).toBeGreaterThan(-1);
    expect(gear - button).toBeGreaterThan(0);
    expect(toolbar.slice(button, gear)).not.toContain('<sl-tooltip');
  });

  it('opens and closes the panel, and an outside click (closeClosables) closes it', () => {
    const el = makeView();
    const { host } = renderInto(el._renderConnectionButton());
    (host.querySelector('.connection-button') as HTMLElement).click();
    expect(el._showConnectionPanel).toBe(true);
    el.closeClosables();
    expect(el._showConnectionPanel).toBe(false);
  });
});

describe('the connection panel', () => {
  it('has the tile-stats switch, which drives the tile overlays', () => {
    const el = makeView();
    const { host, text } = renderInto(el._renderConnectionPanel());
    expect(text).toContain('Show stats per person');
    const box = host.querySelector('input[type=checkbox]') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(el._showConnectionDetails).toBe(true);
  });

  it('has the carrier choice and the video quality controls', () => {
    const el = makeView();
    const { host, text } = renderInto(el._renderConnectionPanel());
    expect(text).toContain('WebRTC');
    expect(text).toContain('Signals');
    expect(host.querySelector('select[title^="Filmstrip quality"]')).not.toBeNull();
  });
});

describe('the two panes share one look', () => {
  it('the connection panel has the shared container, a title with an icon, and the shared close button', () => {
    const { host } = renderInto(makeView()._renderConnectionPanel());
    const pane = host.querySelector('.connection-panel')!;
    expect(pane.classList.contains('floating-pane')).toBe(true);
    const title = pane.querySelector('.floating-pane-title')!;
    expect(title.firstElementChild!.tagName).toBe('SL-ICON');
    expect(title.lastElementChild!.classList.contains('floating-pane-close')).toBe(true);
  });

  it('the transcript pane uses the same classes (source pin; it has no node render harness)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/room/room-view.ts', 'utf8');
    const fn = src.slice(src.indexOf('  private _renderTranscriptionPane() {'));
    const body = fn.slice(0, fn.indexOf('\n  }\n'));
    expect(body).toMatch(/class="transcription-pane floating-pane"/);
    expect(body).toMatch(/class="floating-pane-title"/);
    expect(body).toMatch(/class="floating-pane-close"/);
  });

  it('the close button sits at the right edge of every title (shared CSS)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/room/room-view.ts', 'utf8');
    const rule = src.slice(src.indexOf('.floating-pane-close {'));
    expect(rule.slice(0, rule.indexOf('}'))).toContain('margin-left: auto');
  });
});

describe('the panel holds settings and logging, not data', () => {
  it('has no sending or per-person rows: those are on the tiles (own-stats-panel, peer-stats-panel)', () => {
    const { text } = renderInto(makeView()._renderConnectionPanel());
    expect(text).not.toContain('Sending');
    expect(text).not.toContain('jitter');
  });

  it('our own tile carries own-stats-panel under "Show stats per person" (source pin)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/room/room-view.ts', 'utf8');
    const at = src.indexOf('<own-stats-panel');
    expect(at).toBeGreaterThan(-1);
    const before = src.slice(0, at);
    expect(before.slice(before.lastIndexOf('${this._show')).startsWith('${this._showConnectionDetails')).toBe(true);
  });
});

describe('the live transcript is its own choice', () => {
  it('"Show live transcript" toggles the transcript pane without the tile stats, and the reverse', () => {
    const el = makeView();
    const { host } = renderInto(el._renderConnectionPanel());
    const boxes = Array.from(host.querySelectorAll('input[type=checkbox]')) as HTMLInputElement[];
    const byLabel = (t: string) => boxes.find(b => b.closest('label')!.textContent!.includes(t))!;
    byLabel('Show live transcript').checked = true;
    byLabel('Show live transcript').dispatchEvent(new Event('change'));
    expect(el._showTranscriptPane).toBe(true);
    expect(el._showConnectionDetails).toBe(false);
    byLabel('Show stats per person').checked = true;
    byLabel('Show stats per person').dispatchEvent(new Event('change'));
    expect(el._showTranscriptPane).toBe(true);
    expect(el._showConnectionDetails).toBe(true);
  });

  it('the transcript pane renders nothing while it is not chosen, even with tile stats on', () => {
    const el = makeView();
    el._showConnectionDetails = true;
    expect(renderInto(el._renderTranscriptionPane()).host.querySelector('.transcription-pane')).toBeNull();
  });
});

describe('dragging the connection panel', () => {
  function mountPanel() {
    const el = makeView();
    const { host } = renderInto(el._renderConnectionPanel());
    document.body.appendChild(host);
    return { el, host, header: host.querySelector('.floating-pane-title') as HTMLElement };
  }
  const pointer = (type: string, x: number, y: number) =>
    new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }) as unknown as PointerEvent;

  it('follows the pointer from its title bar, and stops on release', () => {
    const { el, header, host } = mountPanel();
    el._connectionPanelPos = { x: 10, y: 54 };
    header.dispatchEvent(pointer('pointerdown', 100, 100));
    document.dispatchEvent(pointer('pointermove', 130, 80));
    expect(el._connectionPanelPos).toEqual({ x: 40, y: 34 });
    document.dispatchEvent(pointer('pointerup', 130, 80));
    document.dispatchEvent(pointer('pointermove', 300, 300));
    expect(el._connectionPanelPos).toEqual({ x: 40, y: 34 });
    host.remove();
  });

  it('teardown mid-drag releases the document listeners', () => {
    const { el, header, host } = mountPanel();
    header.dispatchEvent(pointer('pointerdown', 100, 100));
    el._releasePanelDrag();
    document.dispatchEvent(pointer('pointermove', 130, 80));
    expect(el._connectionPanelPos).toBeNull();
    host.remove();
  });

  it('the title bar\'s close button closes the panel', () => {
    const { el, host } = mountPanel();
    el._showConnectionPanel = true;
    (host.querySelector('.floating-pane-close') as HTMLButtonElement).click();
    expect(el._showConnectionPanel).toBe(false);
    host.remove();
  });
});

describe('the logging buttons live in the panel', () => {
  function logsView(diag: { received?: object; pending?: object; failed?: object }) {
    const el = makeView();
    el.streamsStore.requestDiagnosticLogs = vi.fn();
    el.streamsStore.exportMergedLogsAll = vi.fn(() => ({}));
    el.streamsStore.clearReceivedDiagnostics = vi.fn();
    el._receivedDiagnosticLogs = { value: diag.received ?? {} };
    el._pendingDiagnosticRequests = { value: diag.pending ?? {} };
    el._failedDiagnosticRequests = { value: diag.failed ?? {} };
    el.openCustomEventLogDialog = vi.fn();
    const { host, text } = renderInto(el._renderConnectionPanel());
    const button = (label: string) =>
      Array.from(host.querySelectorAll('button')).find(b => b.textContent!.includes(label)) as HTMLButtonElement;
    return { el, text, button };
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

  it('the toolbar no longer carries them, and the tile "log stream info" buttons stay with the tile stats (source pin)', async () => {
    const { readFileSync } = await import('node:fs');
    // vitest runs from ui/; jsdom's import.meta.url is not a file URL.
    const src = readFileSync('src/room/room-view.ts', 'utf8');
    const toolbar = src.slice(src.indexOf('<div class="toggles-panel">'), src.indexOf('<div class="toggles-panel">') + 4000);
    expect(toolbar).not.toContain('_receivedDiagnosticLogs');
    expect(toolbar).not.toContain('openCustomEventLogDialog');
    const before = src.split('content="log stream info"').slice(0, -1);
    expect(before.map(b => b.slice(b.lastIndexOf('${this._show')).match(/\$\{this\.(_show\w+)/)![1]))
      .toEqual(['_showConnectionDetails', '_showConnectionDetails']);
  });
});
