// @vitest-environment jsdom
/**
 * The transcription button's chevron menu (2026-11-21): "Show live
 * transcript" moved there from the connection panel. The button renders on
 * every host, so a host without local models can still show the
 * transcript peers send. The transcript pane stays a draggable floating
 * pane: it is content read during the call, not settings.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../room/logs-graph', () => ({}));

import { render } from 'lit';
import '../room/room-view';

function makeView(localModels: unknown, asrAvailable: boolean | undefined) {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el.streamsStore = { localModels, disconnect: vi.fn() };
  el._asrAvailable = asrAvailable;
  el._myModuleStates = { value: {} };
  el._peerModuleStates = { value: {} };
  el._transcriptionCapturing = { value: false };
  el._transcriptionStarting = { value: false };
  el._liveVisit = { value: null };
  el.roomStore = { client: { client: { myPubKey: new Uint8Array(39) } } };
  el.notifyError = vi.fn();
  return el;
}

const asrHost = { capabilities: async () => ({ asr: { available: true } }), asr: {} };

function renderInto(t: unknown) {
  const host = document.createElement('div');
  render(t, host);
  return { host, text: host.textContent!.replace(/\s+/g, ' ') };
}

const renderButton = (el: any) => renderInto(el._renderTranscriptionToolbarButton());

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the transcription button menu', () => {
  it('the chevron opens a menu with "Show live transcript"', () => {
    const el = makeView(asrHost, true);
    (renderButton(el).host.querySelector('.toggle-sub-btn') as HTMLElement).click();
    expect(el._showTranscriptionMenu).toBe(true);
    expect(renderButton(el).text).toContain('Show live transcript');
  });

  it('the menu toggles the transcript pane and stays open; its clicks do not reach the room', () => {
    const el = makeView(asrHost, true);
    el._showTranscriptionMenu = true;
    const { host } = renderButton(el);
    const outside = vi.fn();
    host.addEventListener('click', outside);
    (host.querySelector('.transcription-menu .audio-source') as HTMLElement).click();
    expect(el._showTranscriptPane).toBe(true);
    expect(el._showTranscriptionMenu).toBe(true);
    expect(outside).not.toHaveBeenCalled();
    (renderButton(el).host.querySelector('.transcription-menu .audio-source') as HTMLElement).click();
    expect(el._showTranscriptPane).toBe(false);
  });

  it('closeClosables (outside click, Escape) closes the menu but not the pane', () => {
    const el = makeView(asrHost, true);
    el._showTranscriptionMenu = true;
    el._showTranscriptPane = true;
    el.closeClosables();
    expect(el._showTranscriptionMenu).toBe(false);
    expect(el._showTranscriptPane).toBe(true);
  });

  it('with local models, a click on the button still toggles our transcription request', () => {
    const el = makeView(asrHost, true);
    el._toggleTranscriptionRequest = vi.fn();
    (renderButton(el).host.querySelector('.toggle-btn') as HTMLElement).click();
    expect(el._toggleTranscriptionRequest).toHaveBeenCalled();
    expect(el._showTranscriptionMenu).toBe(false);
  });
});

describe('a host without local models', () => {
  it('renders the button with its chevron', () => {
    const { host } = renderButton(makeView(undefined, false));
    expect(host.querySelector('.toggle-btn')).not.toBeNull();
    expect(host.querySelector('.toggle-btn .toggle-sub-btn')).not.toBeNull();
  });

  it('a click on the button opens the menu: it cannot transcribe, and points at no settings page', () => {
    const el = makeView(undefined, false);
    el._toggleTranscriptionRequest = vi.fn();
    (renderButton(el).host.querySelector('.toggle-btn') as HTMLElement).click();
    expect(el._showTranscriptionMenu).toBe(true);
    expect(el._toggleTranscriptionRequest).not.toHaveBeenCalled();
    expect(el.notifyError).not.toHaveBeenCalled();
  });

  it('its tooltip says it can show the transcript but not transcribe', () => {
    const tip = renderButton(makeView(undefined, false)).host.querySelector('sl-tooltip')!.getAttribute('content')!;
    expect(tip).toMatch(/cannot transcribe/i);
    expect(tip).not.toMatch(/Moss settings|Services/);
  });
});

describe('the transcript pane', () => {
  it('renders nothing while it is not chosen, even with tile stats on', () => {
    const el = makeView(asrHost, true);
    el._showConnectionDetails = true;
    expect(renderInto(el._renderTranscriptionPane()).host.querySelector('.transcription-pane')).toBeNull();
  });

  it('is a floating pane with a title icon and the close button at the right edge', async () => {
    const el = makeView(asrHost, true);
    el._showTranscriptPane = true;
    const pane = renderInto(el._renderTranscriptionPane()).host.querySelector('.transcription-pane')!;
    expect(pane.classList.contains('floating-pane')).toBe(true);
    const title = pane.querySelector('.floating-pane-title')!;
    expect(title.firstElementChild!.tagName).toBe('SL-ICON');
    expect(title.lastElementChild!.classList.contains('floating-pane-close')).toBe(true);
    const s = (await import('node:fs')).readFileSync('src/room/room-view.ts', 'utf8');
    const rule = s.slice(s.indexOf('.floating-pane-close {'));
    expect(rule.slice(0, rule.indexOf('}'))).toContain('margin-left: auto');
  });

  describe('dragging', () => {
    function mountPane() {
      const el = makeView(asrHost, true);
      el._showTranscriptPane = true;
      const { host } = renderInto(el._renderTranscriptionPane());
      document.body.appendChild(host);
      return { el, host, header: host.querySelector('.floating-pane-title') as HTMLElement };
    }
    const pointer = (type: string, x: number, y: number) =>
      new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }) as unknown as PointerEvent;

    it('follows the pointer from its title bar, and stops on release', () => {
      const { el, header, host } = mountPane();
      el._transcriptPanePos = { x: 10, y: 54 };
      header.dispatchEvent(pointer('pointerdown', 100, 100));
      document.dispatchEvent(pointer('pointermove', 130, 80));
      expect(el._transcriptPanePos).toEqual({ x: 40, y: 34 });
      document.dispatchEvent(pointer('pointerup', 130, 80));
      document.dispatchEvent(pointer('pointermove', 300, 300));
      expect(el._transcriptPanePos).toEqual({ x: 40, y: 34 });
      host.remove();
    });

    it('teardown mid-drag releases the document listeners', () => {
      const { el, header, host } = mountPane();
      header.dispatchEvent(pointer('pointerdown', 100, 100));
      el._releasePanelDrag();
      document.dispatchEvent(pointer('pointermove', 130, 80));
      expect(el._transcriptPanePos).toBeNull();
      host.remove();
    });

    it('the close button closes the pane', () => {
      const { el, host } = mountPane();
      (host.querySelector('.floating-pane-close') as HTMLButtonElement).click();
      expect(el._showTranscriptPane).toBe(false);
      host.remove();
    });
  });
});
