// @vitest-environment jsdom
/**
 * Dictation at the elements: the attach menu's row, and the input that
 * shows interim text apart from the message, inserts finals at the caret and
 * stops the session when it leaves the page. The session is a fake
 * `HearthDictation`; no real ASR runs here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../elements/hearth-input';
import type { HearthDictation } from '../hearth-dictation';
import { insertAtCaret } from '../hearth-dictation';

type Handlers = Parameters<HearthDictation['start']>[0];

function fakeDictation(
  opts: { blocked?: 'transcription-running'; startFails?: boolean; stopWedges?: boolean; neverStarts?: boolean } = {},
) {
  const calls = { start: 0, stop: 0, aborted: 0 };
  let handlers!: Handlers;
  let release!: () => void;
  let gate: Promise<void> | undefined;
  const dictation: HearthDictation = {
    blocked: () => opts.blocked,
    async start(on, o) {
      calls.start += 1;
      handlers = on;
      if (opts.neverStarts) {
        await new Promise<never>((_, reject) =>
          o?.signal?.addEventListener('abort', () => {
            calls.aborted += 1;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }),
        );
      }
      if (opts.startFails) throw new Error('No speech model is available');
      await gate;
      return {
        async stop() {
          calls.stop += 1;
          if (opts.stopWedges) await new Promise<never>(() => {});
        },
      };
    },
  };
  return {
    dictation,
    calls,
    on: () => handlers,
    holdStart() {
      gate = new Promise<void>(r => (release = r));
    },
    releaseStart: () => release(),
  };
}

const mounted: HTMLElement[] = [];
afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
});

async function settle(el: Element) {
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 0));
    const walk = async (n: Element) => {
      await (n as any).updateComplete;
      for (const c of Array.from(n.shadowRoot?.querySelectorAll('*') ?? [])) await walk(c);
    };
    await walk(el);
  }
}

async function mount(dictation?: HearthDictation, send?: (d: any) => Promise<undefined>) {
  const el = document.createElement('hearth-input') as any;
  el.dictation = dictation;
  el.send = send ?? (async () => undefined);
  document.body.appendChild(el);
  mounted.push(el);
  await settle(el);
  return el as HTMLElement & { dictation: HearthDictation | undefined };
}

const menuOf = (el: HTMLElement) => el.shadowRoot!.querySelector('hearth-attach-menu') as HTMLElement;
const rowOf = (el: HTMLElement) =>
  menuOf(el).shadowRoot!.querySelector('sl-menu-item[value="dictate"]') as HTMLElement | null;
const textareaOf = (el: HTMLElement) => el.shadowRoot!.querySelector('textarea') as HTMLTextAreaElement;
const interimOf = (el: HTMLElement) => el.shadowRoot!.querySelector('.interim') as HTMLElement | null;
const stopButton = (el: HTMLElement) =>
  menuOf(el).shadowRoot!.querySelector('button.stop-dictation') as HTMLButtonElement | null;

async function chooseDictate(el: HTMLElement) {
  const menu = menuOf(el).shadowRoot!.querySelector('sl-menu')!;
  menu.dispatchEvent(
    new CustomEvent('sl-select', { detail: { item: { value: 'dictate' } }, bubbles: true }),
  );
  await settle(el);
}

describe('insertAtCaret', () => {
  it('inserts at the caret, spaced from words on either side', () => {
    expect(insertAtCaret('hello world', 5, 5, 'big')).toEqual({ text: 'hello big world', caret: 9 });
    expect(insertAtCaret('', 0, 0, 'hi')).toEqual({ text: 'hi', caret: 2 });
    expect(insertAtCaret('hello', 5, 5, 'there')).toEqual({ text: 'hello there', caret: 11 });
    expect(insertAtCaret('a b c', 2, 3, 'X')).toEqual({ text: 'a X c', caret: 3 });
    expect(insertAtCaret('hello ', 6, 6, 'there')).toEqual({ text: 'hello there', caret: 11 });
  });
});

describe('the Dictate row', () => {
  it('is absent without dictation', async () => {
    const el = await mount(undefined);
    expect(rowOf(el)).toBeNull();
  });

  it('is present with dictation, and enabled when nothing blocks it', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    expect(rowOf(el)).not.toBeNull();
    expect(rowOf(el)!.hasAttribute('disabled')).toBe(false);
  });

  it('is disabled with the tooltip while the live transcript runs, and choosing it starts nothing', async () => {
    const f = fakeDictation({ blocked: 'transcription-running' });
    const el = await mount(f.dictation);
    expect(rowOf(el)!.hasAttribute('disabled')).toBe(true);
    const tip = menuOf(el).shadowRoot!.querySelector('sl-tooltip[content="Stop the live transcript to dictate"]');
    expect(tip).not.toBeNull();
    await chooseDictate(el);
    expect(f.calls.start).toBe(0);
  });
});

describe('dictating in the input', () => {
  it('shows interim text apart from the message, and keeps it out of what is sent', async () => {
    const f = fakeDictation();
    const sent: any[] = [];
    const el = await mount(f.dictation, async d => {
      sent.push(d);
      return undefined;
    });
    textareaOf(el).value = 'typed';
    textareaOf(el).dispatchEvent(new Event('input', { bubbles: true }));
    await chooseDictate(el);
    expect(f.calls.start).toBe(1);
    f.on().interim('still being sp');
    await settle(el);
    expect(interimOf(el)!.textContent).toContain('still being sp');
    expect(textareaOf(el).value).toBe('typed');
    // Send while dictating: only the typed text goes.
    (el.shadowRoot!.querySelector('button.send') as HTMLButtonElement).click();
    await settle(el);
    expect(sent).toEqual([{ text: 'typed' }]);
    expect(JSON.stringify(sent)).not.toContain('still being sp');
  });

  it('a final is inserted at the caret and the interim line clears', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    const ta = textareaOf(el);
    ta.value = 'hello world';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.setSelectionRange(5, 5);
    await chooseDictate(el);
    f.on().interim('big');
    f.on().final('big');
    await settle(el);
    expect(ta.value).toBe('hello big world');
    expect(ta.selectionStart).toBe(9);
    expect(interimOf(el)).toBeNull();
  });

  it('shows a stop button while it runs; pressing it stops the session', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    expect(stopButton(el)).not.toBeNull();
    stopButton(el)!.click();
    await settle(el);
    expect(f.calls.stop).toBe(1);
    expect(stopButton(el)).toBeNull();
  });

  it('a session error shows a line, returns to idle and does not leave the interim text', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    f.on().interim('half');
    f.on().error(new Error('model crashed'));
    await settle(el);
    expect(el.shadowRoot!.querySelector('.dictation-error')!.textContent).toContain('model crashed');
    expect(interimOf(el)).toBeNull();
    expect(stopButton(el)).toBeNull();
  });

  it('a start refused because the call is muted shows the reason at the input', async () => {
    const f = fakeDictation({ startFails: true });
    f.dictation.start = async () => {
      throw new Error('Unmute to dictate');
    };
    const el = await mount(f.dictation);
    await chooseDictate(el);
    expect(el.shadowRoot!.querySelector('.dictation-error')!.textContent).toContain('Unmute to dictate');
  });

  it('a stop that never finishes returns the input to idle at once: no stop button, the Dictate row is back', async () => {
    const f = fakeDictation({ stopWedges: true });
    const el = await mount(f.dictation);
    await chooseDictate(el);
    stopButton(el)!.click();
    await settle(el);
    expect(stopButton(el)).toBeNull();
    expect(rowOf(el)).not.toBeNull();
  });

  it('a click on the button while starting aborts the start and returns to idle with no error line', async () => {
    const f = fakeDictation({ neverStarts: true });
    const el = await mount(f.dictation);
    await chooseDictate(el);
    expect(stopButton(el)).not.toBeNull();
    stopButton(el)!.click();
    await settle(el);
    expect(f.calls.aborted).toBe(1);
    expect(stopButton(el)).toBeNull();
    expect(el.shadowRoot!.querySelector('.dictation-error')).toBeNull();
    expect(rowOf(el)).not.toBeNull();
  });

  it("while starting, the button reads Cancel; while listening, Stop dictation (final review C6)", async () => {
    const f = fakeDictation();
    f.holdStart();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    expect(stopButton(el)!.getAttribute('aria-label')).toBe('Cancel');
    f.releaseStart();
    await settle(el);
    expect(stopButton(el)!.getAttribute('aria-label')).toBe('Stop dictation');
  });

  it('the finals a stopped session delivers while it closes land, also after a quick restart is refused (final review C5)', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    const first = f.on();
    stopButton(el)!.click();
    await settle(el);
    f.dictation.start = async () => {
      throw new Error('Dictation is still stopping');
    };
    await chooseDictate(el);
    first.final('last words');
    await settle(el);
    expect(textareaOf(el).value).toBe('last words');
  });

  it('a running dictation stops even after the dictation property went away (final review C7)', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    el.dictation = undefined;
    await settle(el);
    stopButton(el)!.click();
    await settle(el);
    expect(f.calls.stop).toBe(1);
    expect(stopButton(el)).toBeNull();
  });

  it('removal while starting aborts the pending start', async () => {
    const f = fakeDictation({ neverStarts: true });
    const el = await mount(f.dictation);
    await chooseDictate(el);
    el.remove();
    await new Promise(r => setTimeout(r, 0));
    expect(f.calls.aborted).toBe(1);
  });

  it('a start that fails shows its reason and stays idle', async () => {
    const f = fakeDictation({ startFails: true });
    const el = await mount(f.dictation);
    await chooseDictate(el);
    expect(el.shadowRoot!.querySelector('.dictation-error')!.textContent).toContain('No speech model');
    expect(stopButton(el)).toBeNull();
  });

  it('removing the input during dictation stops the session once; later text goes nowhere', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    el.remove();
    await new Promise(r => setTimeout(r, 0));
    expect(f.calls.stop).toBe(1);
    f.on().final('late words');
    expect(textareaOf(el).value).toBe('');
  });

  it('removed while the start is still pending: the session that arrives is stopped', async () => {
    const f = fakeDictation();
    f.holdStart();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    el.remove();
    f.releaseStart();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    expect(f.calls.stop).toBe(1);
  });

  it('negative control: an input that stays on the page never stops the session by itself', async () => {
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    await settle(el);
    expect(f.calls.stop).toBe(0);
  });

  it('writes no dictated text to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map(m =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const f = fakeDictation();
    const el = await mount(f.dictation);
    await chooseDictate(el);
    f.on().interim('secret interim');
    f.on().final('secret final');
    await settle(el);
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret');
      spy.mockRestore();
    }
  });
});
