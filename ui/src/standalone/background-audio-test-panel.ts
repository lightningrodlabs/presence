/**
 * The About dialog's row for the background audio probe
 * (`background-audio-test.ts`): a start button, the instruction and a
 * countdown while it runs, then the report with a copy button.
 */
import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import {
  describeBackgroundTest,
  startBackgroundAudioTest,
  type BackgroundTestOptions,
  type BackgroundTestRun,
} from './background-audio-test';

export const BACKGROUND_TEST_INSTRUCTION =
  'Speak or play some sound. Now switch to another app or window for about 10 seconds, then come back.';

@customElement('background-audio-test')
export class BackgroundAudioTestPanel extends LitElement {
  @property() version = '';
  @property() build = '';
  /** A seam for tests. */
  @property({ attribute: false }) start: (opts: BackgroundTestOptions) => Promise<BackgroundTestRun> =
    startBackgroundAudioTest;
  @property({ attribute: false }) copy: (text: string) => Promise<void> = text =>
    navigator.clipboard.writeText(text);

  @state() private _phase: 'idle' | 'running' | 'done' | 'failed' = 'idle';
  @state() private _remainingS = 0;
  @state() private _report = '';
  @state() private _copied = false;
  private _run: BackgroundTestRun | undefined;

  disconnectedCallback() {
    this._run?.stop();
    this._run = undefined;
    super.disconnectedCallback();
  }

  private async _start() {
    this._phase = 'running';
    this._copied = false;
    this._report = '';
    try {
      const run = await this.start({
        version: this.version,
        build: this.build,
        onProgress: remainingMs => (this._remainingS = Math.ceil(remainingMs / 1000)),
      });
      if (!this.isConnected) {
        run.stop();
        return;
      }
      this._run = run;
      const data = await run.done;
      this._run = undefined;
      this._report = describeBackgroundTest(data);
      this._phase = 'done';
    } catch (e) {
      this._report = `The test could not start: ${e instanceof Error ? e.message : String(e)}`;
      this._phase = 'failed';
    }
  }

  private async _copy() {
    try {
      await this.copy(this._report);
      this._copied = true;
    } catch (e) {
      console.warn('Could not copy the report', e);
    }
  }

  render() {
    return html`
      <div class="row">
        <span>Background audio test</span>
        ${this._phase === 'running'
          ? html`<button id="bg-stop" @click=${() => this._run?.stop()}>Stop (${this._remainingS}s)</button>`
          : html`<button id="bg-start" @click=${() => this._start()}>
              ${this._phase === 'idle' ? 'Run' : 'Run again'}
            </button>`}
      </div>
      ${this._phase === 'running' ? html`<div id="bg-instruction" class="note">${BACKGROUND_TEST_INSTRUCTION}</div>` : ''}
      ${this._report
        ? html`<pre id="bg-report">${this._report}</pre>
            <div class="row">
              <span class="note">${this._copied ? 'Copied.' : 'Send this report with the build number.'}</span>
              <button id="bg-copy" @click=${() => this._copy()}>Copy</button>
            </div>`
        : ''}
    `;
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 14px;
    }
    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .note {
      opacity: 0.8;
    }
    pre {
      margin: 0;
      max-height: 40vh;
      overflow: auto;
      font-size: 11px;
      line-height: 1.35;
      padding: 8px;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.3);
      user-select: text;
      -webkit-user-select: text;
    }
    button {
      font: inherit;
      padding: 4px 12px;
      border-radius: 8px;
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      cursor: pointer;
    }
  `;
}
