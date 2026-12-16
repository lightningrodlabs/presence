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
import { StreamsStore } from '../streams-store';
import { makeFakeDeps, FakeLiveMedia } from '../store-deps.testing';
import type { PresenceLogger } from '../logging';

function makeView(carrier: 'webrtc' | 'signals' = 'signals', live = false) {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el.streamsStore = {
    carrierMode: () => 'signals',
    setCarrierMode: vi.fn(async () => {}),
    statsFor: () => ({ carrier, rttMs: 194, jitterMs: 31, lossPercent: 0 }),
    signalsCadence: () => ({ mode: 'full' }),
    voiceEncoderRunning: true,
    canUseLiveMedia: live,
    canChooseMediaPreference: live,
    mediaPreference: 'webrtc-first',
    setMediaPreference: vi.fn(async () => {}),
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

describe('the carrier row on a host without WebRTC (final review I1)', () => {
  it('marks the user\'s switch from the real store, so Media connections is current and Signals can be chosen', async () => {
    const { deps } = makeFakeDeps({
      myPubKey: new Uint8Array(39).fill(1),
      hostWebrtc: false,
      liveMedia: new FakeLiveMedia('aa'.repeat(32)),
    });
    const store = new StreamsStore(deps, { logCustomMessage: () => {}, logAgentEvent: () => {} } as unknown as PresenceLogger);
    const el = makeView('signals', true);
    el.streamsStore.carrierMode = () => store.carrierMode();
    const setCarrierMode = vi.fn(async () => {});
    el.streamsStore.setCarrierMode = setCarrierMode;
    el._showConnectionMenu = true;
    const { host } = renderButton(el);
    const button = (label: string) =>
      Array.from(host.querySelectorAll('.connection-menu button')).find(
        b => b.textContent!.trim() === label,
      ) as HTMLButtonElement;
    expect(button('Media connections').style.fontWeight).toBe('600');
    expect(button('Signals').style.fontWeight).toBe('400');
    button('Signals').click();
    expect(setCarrierMode).toHaveBeenCalledWith('signals');
  });
});

describe('the media preference row in the connection menu', () => {
  function openWith(live: boolean, preference: 'webrtc-first' | 'live-first' = 'webrtc-first') {
    const el = makeView('signals', live);
    el.streamsStore.mediaPreference = preference;
    el._showConnectionMenu = true;
    const { host, text } = renderButton(el);
    const button = (label: string) =>
      Array.from(host.querySelectorAll('.connection-menu button')).find(
        b => b.textContent!.trim() === label,
      ) as HTMLButtonElement | undefined;
    return { el, host, text, button };
  }

  it('is absent without the seam, and the first row keeps its WebRTC label', () => {
    const { text, button } = openWith(false);
    expect(text).not.toContain('Media connections try');
    expect(button('WebRTC first')).toBeUndefined();
    expect(button('iroh-live first')).toBeUndefined();
    expect(button('WebRTC')).toBeDefined();
    expect(button('Media connections')).toBeUndefined();
  });

  it('is present with the seam, and the first row reads Media connections', () => {
    const { text, button } = openWith(true);
    expect(text).toContain('Media connections try');
    expect(button('WebRTC first')).toBeDefined();
    expect(button('iroh-live first')).toBeDefined();
    expect(button('Media connections')).toBeDefined();
    expect(button('WebRTC')).toBeUndefined();
    expect(button('Signals')).toBeDefined();
  });

  it('is absent with the seam on a host without WebRTC: there is nothing to choose', () => {
    const el = makeView('signals', true);
    el.streamsStore.canChooseMediaPreference = false;
    el._showConnectionMenu = true;
    const { host, text } = renderButton(el);
    expect(text).not.toContain('Media connections try');
    const labels = Array.from(host.querySelectorAll('.connection-menu button')).map(b => b.textContent!.trim());
    expect(labels).not.toContain('WebRTC first');
    expect(labels).not.toContain('iroh-live first');
  });

  it('a click on "iroh-live first" calls setMediaPreference(live-first)', () => {
    const { el, button } = openWith(true);
    button('iroh-live first')!.click();
    expect(el.streamsStore.setMediaPreference).toHaveBeenCalledWith('live-first');
  });

  it('a click on the current preference does nothing', () => {
    const { el, button } = openWith(true);
    button('WebRTC first')!.click();
    expect(el.streamsStore.setMediaPreference).not.toHaveBeenCalled();
  });

  it('the current preference is marked, as the first row marks the current carrier', () => {
    const a = openWith(true, 'webrtc-first');
    const b = openWith(true, 'live-first');
    const weight = (o: typeof a, label: string) => o.button(label)!.style.fontWeight;
    expect(weight(a, 'WebRTC first')).toBe('600');
    expect(weight(a, 'iroh-live first')).toBe('400');
    expect(weight(b, 'iroh-live first')).toBe('600');
    expect(weight(b, 'WebRTC first')).toBe('400');
  });

  it('its clicks do not reach the room (the menu stays open)', () => {
    const { host, el, button } = openWith(true);
    document.body.appendChild(host);
    const outside = vi.fn();
    host.addEventListener('click', outside);
    button('iroh-live first')!.click();
    expect(outside).not.toHaveBeenCalled();
    expect(el._showConnectionMenu).toBe(true);
    host.remove();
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

  it('once logs arrived, the button downloads them and resets', async () => {
    const { el, button } = logsView({ received: { p1: {} } });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    button('Download logs (1 peer + local)').click();
    expect(el.streamsStore.exportMergedLogsAll).toHaveBeenCalled();
    await vi.waitFor(() => expect(el.streamsStore.clearReceivedDiagnostics).toHaveBeenCalled());
    click.mockRestore();
  });

  it('a host save that fails keeps the received logs', async () => {
    const { el, button } = logsView({ received: { p1: {} } });
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const saveTextFile = vi.fn(async () => {
      throw new Error('disk full');
    });
    (el as any)._host = { saveTextFile };
    button('Download logs (1 peer + local)').click();
    await vi.waitFor(() => expect(alert).toHaveBeenCalled());
    await Promise.resolve();
    expect(saveTextFile).toHaveBeenCalledTimes(1);
    expect(el.streamsStore.clearReceivedDiagnostics).not.toHaveBeenCalled();
    alert.mockRestore();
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

/**
 * 2026-11-26: the request names a time span, not "the previous call".
 * What counts as a call depends on whose joins you count; a span of this
 * room's logs means the same thing on every seat.
 */
describe('log requests name a time span', () => {
  function view(diag: { pending?: object; received?: object } = {}) {
    const el = makeView();
    el.streamsStore.requestDiagnosticLogs = vi.fn(async () => {});
    el.streamsStore.requestRoomLogs = vi.fn(async () => {});
    el._pendingDiagnosticRequests = { value: diag.pending ?? {} };
    el._receivedDiagnosticLogs = { value: diag.received ?? {} };
    el._showConnectionMenu = true;
    const render = () => renderButton(el).host;
    return { el, render };
  }
  const requestButton = (host: Element) =>
    Array.from(host.querySelectorAll('button')).find(b => b.textContent!.includes('Request logs')) as HTMLButtonElement;
  const spanSelect = (host: Element) => host.querySelector('select.log-span') as HTMLSelectElement;

  it('offers the default window and three longer spans', () => {
    const { render } = view();
    const options = Array.from(spanSelect(render()).options).map(o => o.textContent!.trim());
    expect(options).toEqual(['last 15 minutes', 'last 30 minutes', 'last hour', 'last 3 hours']);
  });

  it('the default span sends the plain request every build understands', () => {
    const { el, render } = view();
    requestButton(render()).click();
    expect(el.streamsStore.requestDiagnosticLogs).toHaveBeenCalledWith();
    expect(el.streamsStore.requestRoomLogs).not.toHaveBeenCalled();
  });

  it('a longer span asks for this room\'s logs over that span', () => {
    const { el, render } = view();
    const select = spanSelect(render());
    select.value = String(3_600_000);
    select.dispatchEvent(new Event('change'));
    requestButton(render()).click();
    expect(el.streamsStore.requestRoomLogs).toHaveBeenCalledWith(3_600_000);
    expect(el.streamsStore.requestDiagnosticLogs).not.toHaveBeenCalled();
  });

  it('the span cannot be changed while a request is out or logs wait to be downloaded', () => {
    expect(spanSelect(view({ pending: { p1: 1 } }).render()).disabled).toBe(true);
    expect(spanSelect(view({ received: { p1: {} } }).render()).disabled).toBe(true);
    expect(spanSelect(view().render()).disabled).toBe(false);
  });
});
