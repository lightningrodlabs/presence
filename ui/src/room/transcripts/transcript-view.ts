import { LitElement, css, html, type PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { localized, msg } from '@lit/localize';

import type { StoredTranscript } from './store';
import { formatOffset, transcriptLines, type LabelFor } from './export';
import { foldCase } from './search';

/** `text` with every case-insensitive occurrence of `query` in a `<mark>`. */
export function markedText(text: string, query: string | undefined) {
  const q = query ? foldCase(query.trim()) : '';
  if (!q) return text;
  const lower = foldCase(text);
  const parts: unknown[] = [];
  let from = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
    parts.push(text.slice(from, i), html`<mark>${text.slice(i, i + q.length)}</mark>`);
    from = i + q.length;
  }
  parts.push(text.slice(from));
  return parts;
}

/**
 * The body of one transcript: coalesced speaker lines with offsets from
 * the first line. The one rendering of a transcript, shared by the
 * transcripts dialog and the room's connection-details pane. Scrolling
 * belongs to the container: with `revealLine` set, that line is scrolled
 * into view and set apart. `highlight` marks every occurrence of a search
 * query (`search.ts` finds the same ones).
 *
 * Colors follow `--transcript-text-color` and `--transcript-muted-color`.
 */
@localized()
@customElement('transcript-view')
export class TranscriptView extends LitElement {
  @property({ attribute: false }) transcript: StoredTranscript | null = null;
  /** Pass a fresh function when labels change, so the view re-renders. */
  @property({ attribute: false }) labelFor: LabelFor = () => undefined;
  @property({ attribute: false }) highlight: string | undefined = undefined;
  /** Index into `transcriptLines` of the line to scroll to. */
  @property({ attribute: false }) revealLine: number | undefined = undefined;

  protected updated(changed: PropertyValues<this>) {
    if (this.revealLine === undefined) return;
    if (!changed.has('revealLine') && !changed.has('transcript')) return;
    const p = this.shadowRoot?.querySelector('p.revealed') as HTMLElement | null;
    p?.scrollIntoView?.({ block: 'center' });
  }

  render() {
    const lines = this.transcript ? transcriptLines(this.transcript, this.labelFor) : [];
    if (lines.length === 0) return html`<div class="empty">${msg('No utterances yet.')}</div>`;
    const t0 = lines[0].ts;
    return lines.map(
      (l, i) => html`
        <p class=${i === this.revealLine ? 'revealed' : ''}>
          <span class="offset">[${formatOffset(l.ts - t0)}]</span>
          <b>${l.label}:</b> ${markedText(l.text, this.highlight)}
        </p>
      `,
    );
  }

  static styles = css`
    :host {
      display: block;
      color: var(--transcript-text-color, #222);
      line-height: 1.45;
    }
    p { margin: 0 0 10px; }
    p.revealed {
      background: var(--transcript-reveal-color, #fff4d6);
      border-radius: 4px;
    }
    mark { background: #ffe08a; color: inherit; border-radius: 2px; }
    .offset {
      color: var(--transcript-muted-color, #888);
      font-family: monospace;
      font-size: 0.85em;
      margin-right: 6px;
    }
    .empty { color: var(--transcript-muted-color, #888); font-style: italic; }
  `;
}
