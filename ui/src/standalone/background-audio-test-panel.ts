/**
 * The About dialog's rows for the background audio probe
 * (`background-audio-test.ts`). One button at a time:
 *
 *   part 1 (normal window)  ->  "Restart for part 2"  ->  part 2 (background
 *   throttling off, one launch only)  ->  both reports, one Copy button.
 *
 * Where the platform has no throttling policy the run has one part. The
 * step is `decideBackgroundTestStep`. Part 1's report waits in
 * `localStorage` across the restart.
 */
import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { BackgroundThrottlingControl } from '../host/standalone-host';
import {
  decideBackgroundTestStep,
  describeBackgroundTest,
  readBackgroundTestStored,
  startBackgroundAudioTest,
  writeBackgroundTestStored,
  AUDIO_SESSION_CHOICES,
  AUDIO_SESSION_KEY,
  audioSessionSupported,
  readAudioSessionChoice,
  type AudioSessionChoice,
  type BackgroundTestMode,
  type BackgroundTestOptions,
  type BackgroundTestRun,
  type BackgroundTestStep,
} from './background-audio-test';

export const BACKGROUND_TEST_INSTRUCTION =
  'Make some sound. Now switch to another app or window for about 10 seconds, then come back.';
export const BACKGROUND_TEST_REOPEN_COPY =
  'Now close the app completely and open it again. This test opens by itself for part 2.';
export const BACKGROUND_TEST_DONE_COPY = 'Both parts are done. Copy the report and send it. The app is back to normal the next time it starts.';

const STEP_TITLE: Record<BackgroundTestStep, string> = {
  single: 'Background audio test',
  part1: 'Background audio test, part 1 of 2',
  restart: 'Background audio test, part 1 of 2 is done',
  part2: 'Background audio test, part 2 of 2',
};

@customElement('background-audio-test')
export class BackgroundAudioTestPanel extends LitElement {
  @property() version = '';
  @property() build = '';
  /** Absent outside the stand-alone app: the run then has one part. */
  @property({ attribute: false }) throttling: BackgroundThrottlingControl | undefined;
  @property({ attribute: false }) storage: Storage = window.localStorage;
  /** A seam for tests. */
  @property({ attribute: false }) start: (opts: BackgroundTestOptions) => Promise<BackgroundTestRun> =
    startBackgroundAudioTest;
  @property({ attribute: false }) copy: (text: string) => Promise<void> = text =>
    navigator.clipboard.writeText(text);

  /** True where the webview has `navigator.audioSession` (WebKit). A property, so a test can set it. */
  @property({ attribute: false }) audioSessionSupported = audioSessionSupported();

  @state() private _session: AudioSessionChoice = 'auto';
  @state() private _mode: BackgroundTestMode = 'normal';
  @state() private _supported = false;
  @state() private _ready = false;
  @state() private _running = false;
  @state() private _remainingS = 0;
  /** Part 1's report (stored), and the report of the run just made. */
  @state() private _part1 = '';
  @state() private _latest = '';
  @state() private _error = '';
  @state() private _reopen = false;
  @state() private _copied = false;
  private _run: BackgroundTestRun | undefined;

  connectedCallback() {
    super.connectedCallback();
    const stored = readBackgroundTestStored(this.storage);
    this._part1 = stored?.part1 ?? '';
    this._session = readAudioSessionChoice(this.storage);
    // The restart happened (or was given up): the dialog is open, so the
    // opener need not open it again.
    if (stored?.armed) writeBackgroundTestStored(this.storage, { part1: stored.part1, armed: false });
    void this._readMode();
  }

  disconnectedCallback() {
    this._run?.stop();
    this._run = undefined;
    super.disconnectedCallback();
  }

  private async _readMode() {
    try {
      const mode = await this.throttling?.mode();
      this._mode = mode?.disabled ? 'throttling-off' : 'normal';
      this._supported = mode?.supported === true;
    } catch (e) {
      console.warn('Could not read the background throttling mode', e);
    }
    this._ready = true;
  }

  private get _step(): BackgroundTestStep {
    return decideBackgroundTestStep({ supported: this._supported, mode: this._mode, hasPart1: this._part1 !== '' });
  }

  private get _report(): string {
    if (this._mode === 'throttling-off') {
      return [this._part1 && `=== PART 1 ===\n${this._part1}`, this._latest && `=== PART 2 ===\n${this._latest}`]
        .filter(Boolean)
        .join('\n\n');
    }
    return this._latest || this._part1;
  }

  private async _start() {
    const step = this._step;
    this._running = true;
    this._copied = false;
    this._error = '';
    this._latest = '';
    try {
      const run = await this.start({
        version: this.version,
        build: this.build,
        mode: this._mode,
        audioSession: this.audioSessionSupported ? this._session : 'auto',
        onProgress: remainingMs => (this._remainingS = Math.ceil(remainingMs / 1000)),
      });
      if (!this.isConnected) {
        run.stop();
        return;
      }
      this._run = run;
      const report = describeBackgroundTest(await run.done);
      this._run = undefined;
      this._latest = report;
      if (step === 'part1') {
        this._part1 = report;
        writeBackgroundTestStored(this.storage, { part1: report, armed: false });
      } else if (step === 'part2') {
        // Part 1 stays in memory for the combined report. A later launch is
        // normal again and starts from part 1.
        writeBackgroundTestStored(this.storage, null);
      }
    } catch (e) {
      this._error = `The test could not start: ${e instanceof Error ? e.message : String(e)}`;
    }
    this._running = false;
  }

  private async _restart() {
    if (!this.throttling) return;
    this._error = '';
    try {
      await this.throttling.armNextLaunch();
      writeBackgroundTestStored(this.storage, { part1: this._part1, armed: true });
      if (!(await this.throttling.restart())) this._reopen = true;
    } catch (e) {
      this._error = `Could not set up part 2: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private _again() {
    writeBackgroundTestStored(this.storage, null);
    this._part1 = '';
    this._latest = '';
  }

  private async _copy() {
    try {
      await this.copy(this._report);
      this._copied = true;
    } catch (e) {
      console.warn('Could not copy the report', e);
    }
  }

  private _renderAction(step: BackgroundTestStep) {
    if (this._running) return html`<button id="bg-stop" @click=${() => this._run?.stop()}>Stop (${this._remainingS}s)</button>`;
    if (step === 'restart') {
      return this._reopen ? '' : html`<button id="bg-restart" @click=${() => this._restart()}>Restart for part 2</button>`;
    }
    if (step === 'part2' && this._latest) return '';
    return html`<button id="bg-start" @click=${() => this._start()}>${this._latest ? 'Run again' : 'Run'}</button>`;
  }

  private _onSession(e: Event) {
    this._session = (e.target as HTMLSelectElement).value as AudioSessionChoice;
    this.storage.setItem(AUDIO_SESSION_KEY, this._session);
  }

  private _renderSession() {
    if (!this.audioSessionSupported) return '';
    return html`<label class="row note"
      >Audio session
      <select id="bg-session" .value=${this._session} ?disabled=${this._running} @change=${(e: Event) => this._onSession(e)}>
        ${AUDIO_SESSION_CHOICES.map(c => html`<option value=${c} ?selected=${c === this._session}>${c}</option>`)}
      </select></label
    >`;
  }

  private _renderNote(step: BackgroundTestStep) {
    if (this._running) return BACKGROUND_TEST_INSTRUCTION;
    if (this._reopen) return BACKGROUND_TEST_REOPEN_COPY;
    if (step === 'restart') return 'Part 2 repeats the test with background throttling off. The app restarts for it.';
    if (step === 'part2') return this._latest ? BACKGROUND_TEST_DONE_COPY : 'Background throttling is off for this launch. Press Run and do the same as in part 1.';
    return '';
  }

  render() {
    if (!this._ready) return html``;
    const step = this._step;
    const note = this._renderNote(step);
    const report = this._report;
    return html`
      <div class="row">
        <span id="bg-title">${STEP_TITLE[step]}</span>
        ${this._renderAction(step)}
      </div>
      ${this._renderSession()}
      ${note ? html`<div id="bg-note" class="note">${note}</div>` : ''}
      ${this._error ? html`<div id="bg-error" class="note">${this._error}</div>` : ''}
      ${report && !this._running
        ? html`<pre id="bg-report">${report}</pre>
            <div class="row">
              ${step === 'restart' && !this._reopen
                ? html`<button id="bg-again" @click=${() => this._again()}>Redo part 1</button>`
                : html`<span class="note">${this._copied ? 'Copied.' : ''}</span>`}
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
    select {
      /* WebKitGTK draws a native select with the light GTK theme unless
         appearance is none (native-select-appearance.test.ts). */
      -webkit-appearance: none;
      appearance: none;
      color-scheme: dark;
      font: inherit;
      padding: 4px 12px;
      border-radius: 8px;
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
    }
    button {
      font: inherit;
      padding: 4px 12px;
      border-radius: 8px;
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      cursor: pointer;
      white-space: nowrap;
    }
  `;
}
