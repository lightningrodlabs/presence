import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { localized, msg, str } from '@lit/localize';
import { mdiArrowLeft, mdiDeleteOutline, mdiDownloadOutline, mdiEyeOutline } from '@mdi/js';
import { wrapPathInSvg } from '@holochain-open-dev/elements';

import type { AgentPubKeyB64 } from '@holochain/client';

import type { StoredTranscript, TranscriptStore } from './store';
import type { TranscriptReveal } from './reveal';
import { searchTranscripts, type LineMatch } from './search';
import { describeDuration, selectTranscriptRows } from './dialog-policy';
import {
  formatOffset,
  renderTranscriptMarkdown,
  speakerCount,
  transcriptFileName,
  transcriptLines,
  wordCount,
  type LabelFor,
} from './export';
import './transcript-view';

/** Matches listed per transcript in the results; the rest are counted. */
const MATCHES_PER_TRANSCRIPT = 20;

function countSpeakers(n: number): string {
  return n === 1 ? msg('1 speaker') : msg(str`${n} speakers`);
}

function countMatches(n: number): string {
  return n === 1 ? msg('1 match') : msg(str`${n} matches`);
}

function countWords(n: number): string {
  return n === 1 ? msg('1 word') : msg(str`${n} words`);
}

/**
 * Modal listing this room's stored transcripts with view, download and
 * delete.
 *
 * A native `<dialog>` opened with `showModal()`, so it renders in the top
 * layer: its containing block is the viewport whatever the host's
 * ancestors are. A `position: fixed` overlay was laid out against the
 * home page's `.bottom-panel` instead (`container-type` makes an element
 * the containing block of its fixed descendants) and scrolled off screen
 * with it. Escape acts as the Back button while a transcript is open
 * (the dialog's `cancel` event, prevented) and closes the dialog from the
 * list (its `close` event).
 *
 * Events: `transcripts-close`.
 */
@localized()
@customElement('transcripts-dialog')
export class TranscriptsDialog extends LitElement {
  @property({ attribute: false }) store!: TranscriptStore;
  @property({ type: String }) roomKey = '';
  @property({ attribute: false }) labelFor: LabelFor = () => undefined;
  /** Looks up nicknames so that `labelFor` can answer for the given speakers. */
  @property({ attribute: false }) refreshLabels: ((pks: AgentPubKeyB64[]) => Promise<void>) | null = null;
  /** Open at this transcript once the list has loaded (a Moss search hit).
   *  A transcript that no longer exists shows the list. */
  @property({ attribute: false }) reveal: TranscriptReveal | null = null;

  @state() private _entries: StoredTranscript[] = [];
  @state() private _loading = true;
  @state() private _viewing: StoredTranscript | null = null;
  @state() private _confirmDelete: string | null = null;
  @state() private _query = '';
  /** The line the open transcript is scrolled to, from a search result. */
  @state() private _revealLine: number | undefined = undefined;

  @query('dialog') private _dialog!: HTMLDialogElement | null;

  connectedCallback() {
    super.connectedCallback();
    void this._reload();
  }

  firstUpdated() {
    const dialog = this._dialog;
    if (dialog && !dialog.open) dialog.showModal();
  }

  private async _reload() {
    this._loading = true;
    try {
      this._entries = await this.store.listForRoom(this.roomKey);
    } catch (e) {
      console.error('transcripts: list failed', e);
      this._entries = [];
    } finally {
      this._loading = false;
    }
    this._applyReveal();
    await this._refreshUnlabelledSpeakers(this._entries);
  }

  private _applyReveal() {
    const reveal = this.reveal;
    if (!reveal) return;
    this.reveal = null;
    if (reveal.query) this._query = reveal.query;
    const t = this._entries.find((e) => e.id === reveal.transcript);
    if (t) this._open(t, reveal.line);
  }

  private _open(t: StoredTranscript, line?: number) {
    this._viewing = t;
    this._revealLine = line;
  }

  private _back() {
    this._viewing = null;
    this._revealLine = undefined;
  }

  /**
   * A record stores labels only for the speakers its visit could name at
   * the end; look up the rest so the list and view show nicknames.
   */
  private async _refreshUnlabelledSpeakers(entries: StoredTranscript[]) {
    const pks = new Set<AgentPubKeyB64>();
    for (const t of entries) {
      for (const f of t.frames) if (!(f.speaker in t.labels)) pks.add(f.speaker);
    }
    if (pks.size === 0 || !this.refreshLabels) return;
    try {
      await this.refreshLabels(Array.from(pks));
      this.requestUpdate();
    } catch (e) {
      console.error('transcripts: label lookup failed', e);
    }
  }

  private _rows(): StoredTranscript[] {
    return selectTranscriptRows(this._entries);
  }

  private _close() {
    this.dispatchEvent(new CustomEvent('transcripts-close', { bubbles: true, composed: true }));
  }

  private _download(t: StoredTranscript) {
    const blob = new Blob([renderTranscriptMarkdown(t, this.labelFor)], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = transcriptFileName(t);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private async _delete(id: string) {
    this._confirmDelete = null;
    try {
      await this.store.delete(id);
    } catch (e) {
      console.error('transcripts: delete failed', e);
    }
    if (this._viewing?.id === id) this._back();
    await this._reload();
  }

  private _duration(t: StoredTranscript): string {
    const d = describeDuration(t);
    switch (d.kind) {
      case 'ended':
      case 'open':
        return formatOffset(d.ms);
      case 'empty':
        return '—';
    }
  }

  private _renderRow(t: StoredTranscript) {
    const confirming = this._confirmDelete === t.id;
    return html`
      <div class="row entry">
        <div class="column meta">
          <div class="when">${new Date(t.startedAt).toLocaleString()}</div>
          <div class="facts">
            ${this._duration(t)} · ${countSpeakers(speakerCount(t))} · ${countWords(wordCount(t))}
          </div>
        </div>
        <div class="row actions">
          ${confirming
            ? html`
                <span class="confirm">${msg('Delete this transcript?')}</span>
                <button class="danger" @click=${() => this._delete(t.id)}>${msg('Yes')}</button>
                <button class="secondary" @click=${() => (this._confirmDelete = null)}>${msg('No')}</button>
              `
            : html`
                <button class="icon" title=${msg('View')} @click=${() => this._open(t)}>
                  <sl-icon .src=${wrapPathInSvg(mdiEyeOutline)}></sl-icon>
                </button>
                <button class="icon" title=${msg('Download')} @click=${() => this._download(t)}>
                  <sl-icon .src=${wrapPathInSvg(mdiDownloadOutline)}></sl-icon>
                </button>
                <button class="icon" title=${msg('Delete')} @click=${() => (this._confirmDelete = t.id)}>
                  <sl-icon .src=${wrapPathInSvg(mdiDeleteOutline)}></sl-icon>
                </button>
              `}
        </div>
      </div>
    `;
  }

  private _renderSearch() {
    return html`
      <input
        class="search"
        type="search"
        placeholder=${msg('Search transcripts')}
        aria-label=${msg('Search transcripts')}
        .value=${this._query}
        @input=${(e: Event) => (this._query = (e.target as HTMLInputElement).value)}
        @keydown=${(e: KeyboardEvent) => {
          // Escape clears a query before it closes the dialog.
          if (e.key === 'Escape' && this._query) {
            e.preventDefault();
            this._query = '';
          }
        }}
      />
    `;
  }

  private _renderMatch(t: StoredTranscript, m: LineMatch, t0: number) {
    return html`
      <button class="hit" @click=${() => this._open(t, m.line)}>
        <span class="offset">[${formatOffset(m.ts - t0)}]</span>
        <b>${m.label}:</b> ${m.before}<mark>${m.match}</mark>${m.after}
      </button>
    `;
  }

  private _renderResults(rows: StoredTranscript[]) {
    const results = searchTranscripts(rows, this._query, {
      maxMatches: MATCHES_PER_TRANSCRIPT,
      live: this.labelFor,
    });
    if (results.length === 0) {
      return html`<div class="body no-matches">${msg('No transcript of this room contains that.')}</div>`;
    }
    return results.map((r) => {
      // The view's offsets count from the first line; so do these.
      const t0 = transcriptLines(r.transcript)[0]?.ts ?? r.transcript.startedAt;
      return html`
        <div class="column result">
          <div class="row result-head">
            <span class="when">${new Date(r.transcript.startedAt).toLocaleString()}</span>
            <span class="facts">${countMatches(r.total)}</span>
          </div>
          ${r.matches.map((m) => this._renderMatch(r.transcript, m, t0))}
          ${r.total > r.matches.length
            ? html`<button class="more" @click=${() => this._open(r.transcript)}>
                ${msg(str`${r.total - r.matches.length} more in this transcript`)}
              </button>`
            : nothing}
        </div>
      `;
    });
  }

  private _renderList() {
    const rows = this._rows();
    const searching = this._query.trim() !== '';
    return html`
      <div class="headline">${msg('Transcripts')}</div>
      ${rows.length > 0 ? this._renderSearch() : nothing}
      ${this.store.degraded
        ? html`<div class="warning">${msg('Transcripts cannot be stored in this browser; they are kept only until this page closes.')}</div>`
        : nothing}
      ${this._loading
        ? html`<div class="body">${msg('Loading…')}</div>`
        : rows.length === 0
          ? html`<div class="body">${msg('No transcripts yet. Start transcription during a call and it will appear here.')}</div>`
          : searching
            ? this._renderResults(rows)
            : rows.map((t) => this._renderRow(t))}
      <div class="row actions end">
        <button class="secondary" @click=${() => this._close()}>${msg('Close')}</button>
      </div>
    `;
  }

  private _renderView(t: StoredTranscript) {
    return html`
      <div class="row center-content" style="gap: 8px;">
        <button class="icon back" title=${msg('Back')} @click=${() => this._back()}>
          <sl-icon .src=${wrapPathInSvg(mdiArrowLeft)}></sl-icon>
        </button>
        <div class="headline">${new Date(t.startedAt).toLocaleString()} · ${this._duration(t)}</div>
        <span style="flex: 1;"></span>
        <button class="icon" title=${msg('Download')} @click=${() => this._download(t)}>
          <sl-icon .src=${wrapPathInSvg(mdiDownloadOutline)}></sl-icon>
        </button>
      </div>
      <!-- A fresh labelFor each render, so labels looked up after opening show. -->
      <transcript-view
        class="transcript"
        .transcript=${t}
        .labelFor=${(pk: AgentPubKeyB64) => this.labelFor(pk)}
        .highlight=${this._query.trim() || undefined}
        .revealLine=${this._revealLine}
      ></transcript-view>
    `;
  }

  render() {
    return html`
      <!-- The panel fills the dialog, so a click whose target is the dialog
           itself landed on the backdrop. -->
      <dialog
        @click=${(e: Event) => {
          if (e.target === e.currentTarget) this._close();
        }}
        @cancel=${(e: Event) => {
          if (!this._viewing) return;
          e.preventDefault();
          this._back();
        }}
        @close=${() => this._close()}
      >
        <div class="panel">
          <div class="column" style="gap: 12px;">
            ${this._viewing ? this._renderView(this._viewing) : this._renderList()}
          </div>
        </div>
      </dialog>
    `;
  }

  static styles = css`
    :host { display: contents; }
    dialog {
      border: none; padding: 0; background: transparent;
      max-width: none; max-height: none; overflow: visible;
    }
    dialog::backdrop { background: rgba(0, 0, 0, 0.35); }
    .panel {
      box-sizing: border-box;
      background: white; color: #222; border-radius: 12px;
      padding: 18px 20px; width: min(720px, 92vw); max-height: 85vh;
      overflow: auto; box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
      font-family: 'Ubuntu', sans-serif;
      /* The home page centers its text; a transcript reads left-aligned. */
      text-align: left;
    }
    .row { display: flex; flex-direction: row; align-items: center; }
    .column { display: flex; flex-direction: column; }
    .center-content { align-items: center; }
    .headline { font-size: 18px; font-weight: 600; }
    .body { font-size: 14px; color: #444; }
    .warning { font-size: 13px; color: #8a5a00; background: #fff4d6; padding: 6px 10px; border-radius: 6px; }
    .entry { justify-content: space-between; padding: 8px 4px; border-bottom: 1px solid #eee; gap: 12px; }
    .when { font-size: 14px; font-weight: 500; }
    .facts { font-size: 12px; color: #666; }
    .actions { gap: 6px; }
    .actions.end { justify-content: flex-end; margin-top: 6px; }
    .confirm { font-size: 13px; margin-right: 4px; }
    .transcript { max-height: 60vh; overflow: auto; font-size: 14px; }
    input.search {
      box-sizing: border-box; width: 100%; padding: 7px 10px;
      font-size: 14px; border: 1px solid #ccc; border-radius: 6px;
    }
    .result { padding: 6px 4px 10px; border-bottom: 1px solid #eee; gap: 2px; }
    .result-head { justify-content: space-between; gap: 12px; margin-bottom: 2px; }
    button.hit, button.more {
      background: transparent; text-align: left; padding: 4px 6px;
      font-size: 13px; color: #333; line-height: 1.4;
    }
    button.hit:hover, button.more:hover { background: #f2f2f2; }
    button.more { color: #666; font-style: italic; }
    .offset { color: #888; font-family: monospace; font-size: 0.85em; margin-right: 4px; }
    mark { background: #ffe08a; color: inherit; border-radius: 2px; }
    button { border: none; border-radius: 6px; padding: 6px 12px; font-size: 13px; cursor: pointer; }
    button.icon { background: transparent; padding: 4px; font-size: 18px; color: #333; }
    button.icon:hover { background: #eee; }
    button.secondary { background: #eee; }
    button.secondary:hover { background: #ddd; }
    button.danger { background: #d23030; color: white; }
    button.danger:hover { background: #b02020; }
  `;
}
