// @vitest-environment jsdom
/**
 * Search in the transcripts dialog: the field at the top of the list, the
 * results with each match marked, a result opening its transcript at the
 * line, and a reveal (a Moss search hit) opening the dialog there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { MemoryTranscriptStore, type StoredTranscript } from '../store';
import type { TranscriptsDialog } from '../transcripts-dialog';
import '../transcripts-dialog';
import type { TranscriptView } from '../transcript-view';
import type { TranscriptReveal } from '../reveal';

function frame(speaker: string, committedAtMs: number, text: string) {
  return { speaker, transcriber: speaker, seq: 0, tStart: 0, tEnd: 1, committedAtMs, text };
}

const t: StoredTranscript = {
  id: 'room:1000',
  roomKey: 'room',
  roomName: 'Room',
  startedAt: 1000,
  endedAt: 60_000,
  frames: [frame('alice', 2_000, 'hello there'), frame('bob', 10_000, 'the Budget and the budget')],
  labels: { alice: 'Alice', bob: 'Bob' },
};

const settle = () => new Promise((r) => setTimeout(r, 0));

async function mount(reveal: TranscriptReveal | null = null): Promise<TranscriptsDialog> {
  const store = new MemoryTranscriptStore();
  await store.put(t);
  await store.put({ ...t, id: 'room:5000', startedAt: 5000, frames: [frame('bob', 6_000, 'unrelated')] });
  const el = document.createElement('transcripts-dialog') as TranscriptsDialog;
  el.store = store;
  el.roomKey = 'room';
  el.reveal = reveal;
  document.body.appendChild(el);
  await settle();
  await el.updateComplete;
  return el;
}

const root = (el: TranscriptsDialog) => el.shadowRoot!;

async function type(el: TranscriptsDialog, text: string) {
  const input = root(el).querySelector('input.search') as HTMLInputElement;
  input.value = text;
  input.dispatchEvent(new Event('input'));
  await el.updateComplete;
}

describe('transcripts dialog search', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    document.body.innerHTML = '';
  });

  it('puts the search field at the top of the list', async () => {
    const el = await mount();
    const panel = root(el).querySelector('.panel')!;
    const input = panel.querySelector('input.search');
    expect(input).not.toBeNull();
    expect(panel.querySelector('.entry')!.compareDocumentPosition(input!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('lists the matching transcripts and lines, each match marked', async () => {
    const el = await mount();
    await type(el, 'budget');
    const hits = Array.from(root(el).querySelectorAll('.hit'));
    expect(hits).toHaveLength(2);
    expect(Array.from(hits[0].querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['Budget']);
    expect(hits[0].textContent).toContain('Bob');
    expect(root(el).querySelectorAll('.result')).toHaveLength(1);
    expect(root(el).querySelector('.entry')).toBeNull();
  });

  it('says so when nothing matches', async () => {
    const el = await mount();
    await type(el, 'zebra');
    expect(root(el).querySelector('.no-matches')).not.toBeNull();
  });

  it('opens a clicked match at its line, marks the query, and Back returns to the results', async () => {
    const el = await mount();
    await type(el, 'budget');
    (root(el).querySelectorAll('.hit')[1] as HTMLElement).click();
    await el.updateComplete;
    const view = root(el).querySelector('transcript-view') as TranscriptView;
    expect(view.transcript?.id).toBe(t.id);
    expect(view.revealLine).toBe(1);
    expect(view.highlight).toBe('budget');
    await view.updateComplete;
    expect(Array.from(view.shadowRoot!.querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['Budget', 'budget']);
    expect(view.shadowRoot!.querySelector('p.revealed')?.textContent).toContain('Bob');

    (root(el).querySelector('button.back') as HTMLElement).click();
    await el.updateComplete;
    expect(root(el).querySelectorAll('.hit')).toHaveLength(2);
  });

  it('opens at a reveal: the transcript, its line, and the query in the field', async () => {
    const el = await mount({ transcript: t.id, line: 1, query: 'budget' });
    const view = root(el).querySelector('transcript-view') as TranscriptView;
    expect(view?.transcript?.id).toBe(t.id);
    expect(view.revealLine).toBe(1);
    (root(el).querySelector('button.back') as HTMLElement).click();
    await el.updateComplete;
    expect((root(el).querySelector('input.search') as HTMLInputElement).value).toBe('budget');
  });

  it('shows the list for a reveal whose transcript was deleted', async () => {
    const el = await mount({ transcript: 'room:gone', line: 0 });
    expect(root(el).querySelector('transcript-view')).toBeNull();
    expect(root(el).querySelectorAll('.entry')).toHaveLength(2);
  });
});
