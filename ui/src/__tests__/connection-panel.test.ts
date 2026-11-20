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
import { voiceController } from '../room/modules/voice';
import { filmstripController } from '../room/modules/video-filmstrip';

const A = 'uhCAkPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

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
  el._connectionPanelPeers = () => [A];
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
  it('is an icon button with a tooltip, without the old long label', () => {
    const el = makeView();
    const { host, text } = renderInto(el._renderConnectionButton());
    const button = host.querySelector('button.connection-button') as HTMLButtonElement;
    expect(button.title).toBe('Connection');
    expect(text).not.toMatch(/connection details/i);
  });

  it('opens and closes the panel, and an outside click (closeClosables) closes it', () => {
    const el = makeView();
    const { host } = renderInto(el._renderConnectionButton());
    (host.querySelector('button.connection-button') as HTMLButtonElement).click();
    expect(el._showConnectionPanel).toBe(true);
    el.closeClosables();
    expect(el._showConnectionPanel).toBe(false);
  });

  it('refreshes once a second while open and stops when closed', () => {
    vi.useFakeTimers();
    const el = makeView();
    el._setConnectionPanel(true);
    el.requestUpdate.mockClear(); // the @state write itself requests one
    vi.advanceTimersByTime(3000);
    expect(el.requestUpdate).toHaveBeenCalledTimes(3);
    el._setConnectionPanel(false);
    el.requestUpdate.mockClear();
    vi.advanceTimersByTime(3000);
    expect(el.requestUpdate).not.toHaveBeenCalled();
  });

  it('disconnecting the view stops the refresh', () => {
    vi.useFakeTimers();
    const el = makeView();
    el._setConnectionPanel(true);
    el._stopConnectionPanelTimer();
    el.requestUpdate.mockClear();
    vi.advanceTimersByTime(3000);
    expect(el.requestUpdate).not.toHaveBeenCalled();
  });
});

describe('the connection panel', () => {
  it('has the tile-stats switch, which drives the tile overlays', () => {
    const el = makeView();
    const { host, text } = renderInto(el._renderConnectionPanel());
    expect(text).toContain('Show stats on tiles');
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

  it('shows what our voice sends, and what was dropped as too old', () => {
    vi.spyOn(voiceController, 'getSendStats').mockReturnValue({ kbps: 38, dropped: 2, holding: 0 });
    const { text } = renderInto(makeView()._renderConnectionPanel());
    expect(text).toContain('38 kbps · 2 dropped');
  });

  it('shows each signals peer\'s audio: round trip, jitter, loss, lateness and gaps', () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, gaps: 3 });
    const { text } = renderInto(makeView('signals')._renderConnectionPanel());
    expect(text).toContain('194 ms · jitter 31 ms · loss 0% · late 0.4 s · 3 gaps');
  });

  it('a WebRTC peer shows round trip, jitter and loss only', () => {
    vi.spyOn(voiceController, 'getReceiveQuality').mockReturnValue({ lateMs: 420, gaps: 3 });
    const { text } = renderInto(makeView('webrtc')._renderConnectionPanel());
    expect(text).toContain('194 ms · jitter 31 ms · loss 0%');
    expect(text).not.toContain('gaps');
  });

  it('shows each peer\'s incoming video and what we send', () => {
    vi.spyOn(filmstripController, 'getSendKbps').mockReturnValue(212);
    vi.spyOn(filmstripController, 'getSendingRate').mockReturnValue({ fps: 6, side: 192 });
    filmstripController.signalsVideoStats.set(A, {
      fpsActual: 5.9, kbps: 180.4, jitterMs: 3, lossPercent: 0, transitMs: 100, bufferDepth: 1, avSkewMs: null,
    } as any);
    const { text } = renderInto(makeView()._renderConnectionPanel());
    filmstripController.signalsVideoStats.delete(A);
    expect(text).toContain('6 fps · 192 px · 212 kbps');
    expect(text).toContain('5.9 fps · 180 kbps');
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
    byLabel('Show stats on tiles').checked = true;
    byLabel('Show stats on tiles').dispatchEvent(new Event('change'));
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
    return { el, host, header: host.querySelector('.cp-header') as HTMLElement };
  }
  const pointer = (type: string, x: number, y: number) =>
    new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }) as unknown as PointerEvent;

  it('follows the pointer from its title bar, and stops on release', () => {
    const { el, header, host } = mountPanel();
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
    (host.querySelector('.cp-close') as HTMLButtonElement).click();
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
