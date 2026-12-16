// @vitest-environment jsdom
/**
 * The stand-alone app's speech model list in the transcription menu
 * (`room/elements/speech-models-menu.ts`), and where room-view puts it.
 * Moss has no `speechModels` seam and shows none of it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../room/logs-graph', () => ({}));

import { render } from 'lit';
import '../room/room-view';
import {
  SPEECH_MODELS_POLL_MS,
  describeSpeechModel,
  type SpeechModelsMenu,
} from '../room/elements/speech-models-menu';
import type { SpeechModel, SpeechModelsApi } from '../host/host';

const model = (over: Partial<SpeechModel> & { id: string }): SpeechModel => ({
  sizeBytes: 59_721_011,
  latencyTier: 'ok',
  englishOnly: over.id.includes('.en'),
  installed: false,
  active: false,
  ...over,
});

function fakeModels(initial: SpeechModel[]) {
  let list = initial;
  const calls: string[] = [];
  let finishDownload: (() => void) | undefined;
  const api: SpeechModelsApi = {
    list: async () => list,
    download: id =>
      new Promise<void>(resolve => {
        calls.push(`download ${id}`);
        list = list.map(m => (m.id === id ? { ...m, downloading: 0 } : m));
        finishDownload = () => {
          list = list.map(m => (m.id === id ? { ...m, downloading: undefined, installed: true, active: true } : m));
          resolve();
        };
      }),
    remove: async id => {
      calls.push(`remove ${id}`);
      list = list.map(m => (m.id === id ? { ...m, installed: false, active: false } : m));
    },
    setActive: async id => {
      calls.push(`use ${id}`);
      list = list.map(m => ({ ...m, active: m.id === id }));
    },
  };
  return {
    api,
    calls,
    set: (next: SpeechModel[]) => (list = next),
    finishDownload: () => finishDownload!(),
  };
}

async function mount(api: SpeechModelsApi) {
  const el = document.createElement('speech-models-menu') as SpeechModelsMenu;
  el.models = api;
  const changed = vi.fn();
  el.addEventListener('speech-models-changed', changed);
  document.body.appendChild(el);
  await settle(el);
  return { el, changed };
}

async function settle(el: SpeechModelsMenu) {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    await el.updateComplete;
  }
}

const row = (el: SpeechModelsMenu, id: string) => el.shadowRoot!.querySelector(`[data-model="${id}"]`) as HTMLElement;
const click = (el: SpeechModelsMenu, id: string, label: string) =>
  (Array.from(row(el, id).querySelectorAll("button")).find(b => b.textContent!.trim() === label) as HTMLElement).click();
const text = (el: Element | ShadowRoot) => el.textContent!.replace(/\s+/g, ' ');

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('describeSpeechModel', () => {
  it('says the size, the languages and whether it is the compact file', () => {
    expect(describeSpeechModel({ id: 'base.en-q5_1', englishOnly: true })).toBe('base, English, compact');
    expect(describeSpeechModel({ id: 'small', englishOnly: false })).toBe('small, all languages');
  });
});

describe('<speech-models-menu>', () => {
  it('with nothing installed, says what to do and offers each model for download with its size', async () => {
    const { el } = await mount(fakeModels([model({ id: 'base.en-q5_1' }), model({ id: 'tiny-q5_1', sizeBytes: 32_152_673 })]).api);
    expect(text(el.shadowRoot!)).toContain('download a speech model');
    expect(text(row(el, 'base.en-q5_1'))).toContain('60 MB');
    expect(text(row(el, 'tiny-q5_1'))).toContain('32 MB');
    expect(row(el, 'base.en-q5_1').querySelector('button')!.textContent).toContain('Download');
  });

  it('a download shows its progress, polls while it runs, and announces the change when it is stored', async () => {
    vi.useFakeTimers();
    const m = fakeModels([model({ id: 'base.en-q5_1' })]);
    const { el, changed } = await mount(m.api);
    click(el, 'base.en-q5_1', 'Download');
    await settle(el);
    expect(m.calls).toEqual(['download base.en-q5_1']);
    expect(text(row(el, 'base.en-q5_1'))).toContain('0%');
    expect(row(el, 'base.en-q5_1').querySelector('button')).toBeNull();

    m.set([model({ id: 'base.en-q5_1', downloading: 29_900_000 })]);
    await vi.advanceTimersByTimeAsync(SPEECH_MODELS_POLL_MS);
    await settle(el);
    expect(text(row(el, 'base.en-q5_1'))).toContain('50%');
    expect(changed).not.toHaveBeenCalled();

    m.finishDownload();
    await settle(el);
    expect(text(row(el, 'base.en-q5_1'))).toContain('in use');
    expect(changed).toHaveBeenCalledTimes(1);
    // The poll stops with the download.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a download the first list does not show yet still shows progress and is polled until it settles', async () => {
    vi.useFakeTimers();
    const m = fakeModels([model({ id: 'base.en-q5_1' })]);
    // The Rust command marks the download running only after it starts:
    // the list the click asks for can come back without it.
    const download = m.api.download;
    m.api.download = id => {
      const done = download(id);
      m.set([model({ id: 'base.en-q5_1' })]);
      return done;
    };
    const { el } = await mount(m.api);
    click(el, 'base.en-q5_1', 'Download');
    await settle(el);
    expect(text(row(el, 'base.en-q5_1'))).toContain('0%');
    expect(row(el, 'base.en-q5_1').querySelector('button')).toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    m.set([model({ id: 'base.en-q5_1', downloading: 29_900_000 })]);
    await vi.advanceTimersByTimeAsync(SPEECH_MODELS_POLL_MS);
    await settle(el);
    expect(text(row(el, 'base.en-q5_1'))).toContain('50%');

    m.finishDownload();
    await settle(el);
    expect(text(row(el, 'base.en-q5_1'))).toContain('in use');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an installed model can be chosen or removed; the active one says so', async () => {
    const m = fakeModels([
      model({ id: 'base.en-q5_1', installed: true, active: true }),
      model({ id: 'tiny-q5_1', installed: true }),
    ]);
    const { el, changed } = await mount(m.api);
    expect(text(row(el, 'base.en-q5_1'))).toContain('in use');
    expect(text(el.shadowRoot!)).not.toContain('download a speech model');
    click(el, 'tiny-q5_1', 'Use');
    await settle(el);
    expect(text(row(el, 'tiny-q5_1'))).toContain('in use');
    click(el, 'tiny-q5_1', 'Remove');
    await settle(el);
    expect(m.calls).toEqual(['use tiny-q5_1', 'remove tiny-q5_1']);
    expect(row(el, 'tiny-q5_1').querySelector('button')!.textContent).toContain('Download');
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('shows why a download failed', async () => {
    const { el } = await mount(
      fakeModels([model({ id: 'base.en-q5_1', downloadError: 'download of base.en-q5_1 failed its hash check' })]).api
    );
    expect(text(el.shadowRoot!)).toContain('failed its hash check');
  });

  it('removed from the page while a download runs, it stops polling', async () => {
    vi.useFakeTimers();
    const { el } = await mount(fakeModels([model({ id: 'base.en-q5_1', downloading: 10 })]).api);
    expect(vi.getTimerCount()).toBe(1);
    el.remove();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('room-view puts the list in the transcription menu of a host that has the seam', () => {
  function makeView(host: unknown, asrAvailable: boolean) {
    const el = document.createElement('room-view') as any;
    el.requestUpdate = vi.fn();
    el.streamsStore = { localModels: { capabilities: async () => ({ asr: { available: asrAvailable } }), asr: {} }, disconnect: vi.fn() };
    el._host = host;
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
  const renderButton = (el: any) => {
    const host = document.createElement('div');
    render(el._renderTranscriptionToolbarButton(), host);
    return host;
  };
  const standalone = () => ({ speechModels: fakeModels([model({ id: 'base.en-q5_1' })]).api });

  it('the stand-alone host: the menu holds the list, and a change asks the host again whether it can transcribe', async () => {
    const el = makeView(standalone(), false);
    el._showTranscriptionMenu = true;
    const menu = renderButton(el).querySelector('.transcription-menu')!;
    expect(menu.classList.contains('with-models')).toBe(true);
    const list = menu.querySelector('speech-models-menu') as SpeechModelsMenu;
    expect(list.models).toBe(el._host.speechModels);

    el.streamsStore.localModels.capabilities = async () => ({ asr: { available: true } });
    list.dispatchEvent(new CustomEvent('speech-models-changed', { bubbles: true, composed: true }));
    await vi.waitFor(() => expect(el._asrAvailable).toBe(true));
  });

  it('with no model chosen, a click on the button opens the menu and names no Moss setting', async () => {
    const el = makeView(standalone(), false);
    el._toggleTranscriptionRequest = vi.fn();
    const host = renderButton(el);
    expect(host.querySelector('sl-tooltip')!.getAttribute('content')).toMatch(/choose a speech model/i);
    (host.querySelector('.toggle-btn') as HTMLElement).click();
    await vi.waitFor(() => expect(el._showTranscriptionMenu).toBe(true));
    expect(el.notifyError).not.toHaveBeenCalled();
    expect(el._toggleTranscriptionRequest).not.toHaveBeenCalled();
    // A second click does not close the menu the first one opened.
    (renderButton(el).querySelector('.toggle-btn') as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(el._showTranscriptionMenu).toBe(true);
  });

  it('a model stored while the menu was closed: the next click asks the host again and transcribes', async () => {
    // The menu's change event reaches nobody once the menu is closed, so
    // room-view still believes no model is chosen.
    const el = makeView(standalone(), false);
    el._toggleTranscriptionRequest = vi.fn();
    el.streamsStore.localModels.capabilities = async () => ({ asr: { available: true } });
    (renderButton(el).querySelector('.toggle-btn') as HTMLElement).click();
    await vi.waitFor(() => expect(el._toggleTranscriptionRequest).toHaveBeenCalled());
    expect(el._showTranscriptionMenu).toBeFalsy();
  });

  it('with a model chosen, a click toggles transcription as in Moss', () => {
    const el = makeView(standalone(), true);
    el._toggleTranscriptionRequest = vi.fn();
    (renderButton(el).querySelector('.toggle-btn') as HTMLElement).click();
    expect(el._toggleTranscriptionRequest).toHaveBeenCalled();
  });

  it('Moss (no speechModels seam): no list, and the unavailable click still points at Moss settings', () => {
    const el = makeView({}, false);
    el._showTranscriptionMenu = true;
    const host = renderButton(el);
    expect(host.querySelector('speech-models-menu')).toBeNull();
    expect(host.querySelector('.transcription-menu')!.classList.contains('with-models')).toBe(false);
    (host.querySelector('.toggle-btn') as HTMLElement).click();
    expect(el.notifyError).toHaveBeenCalledWith(expect.stringMatching(/Moss settings/));
  });
});
