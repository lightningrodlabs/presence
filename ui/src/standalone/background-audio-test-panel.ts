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
 *
 * On iOS the flow is different, because the throttling policy changes
 * nothing there (builds 121 to 128) and the audio session does: two runs,
 * one per entry of `IOS_SESSION_STEPS`, then both reports under one Copy
 * button. No session choice, no restart.
 *
 * A run has no Stop button and no countdown. It ends by itself once the
 * tester was away long enough (`stepBackgroundRun`), and the panel says
 * what to do in each phase (`BACKGROUND_TEST_PHASE_COPY`).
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
  IOS_SESSION_STEPS,
  audioSessionSupported,
  isIosWebview,
  readAudioSessionChoice,
  type AudioSessionChoice,
  type BackgroundRunPhase,
  type BackgroundTestMode,
  type BackgroundTestOptions,
  type BackgroundTestRun,
  type BackgroundTestStep,
} from './background-audio-test';

/** What the tester reads while a run is open, by phase. */
export const BACKGROUND_TEST_PHASE_COPY: Record<BackgroundRunPhase, string> = {
  'switch-away':
    'The test is running. Leave the app now (home screen or another app), stay away for 15 seconds, then come back. Make some sound while you are away.',
  away: 'Stay away for 15 seconds, then come back.',
  'too-short': 'That was too short. Leave the app again and stay away for 15 seconds.',
  'wrap-up': 'Stay here. The test ends in a few seconds.',
  done: '',
  'gave-up': '',
};
export const BACKGROUND_TEST_NEVER_HIDDEN_COPY =
  'The app never went to the background, so there is no result. Press Run and leave the app when it says so.';
export const BACKGROUND_TEST_IOS_DONE_COPY = 'Both steps are done. Copy the report and send it.';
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

  /** True on iOS: the two-session flow. A property, so a test can set it. */
  @property({ attribute: false }) ios = isIosWebview();

  /** The iOS flow's finished reports, one per session step. Memory only. */
  @state() private _iosReports: string[] = [];
  @state() private _phase: BackgroundRunPhase = 'switch-away';
  @state() private _session: AudioSessionChoice = 'auto';
  @state() private _mode: BackgroundTestMode = 'normal';
  @state() private _supported = false;
  @state() private _ready = false;
  @state() private _running = false;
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

  /** The two-session flow needs the audio session API as well. */
  private get _iosFlow(): boolean {
    return this.ios && this.audioSessionSupported;
  }

  private get _report(): string {
    if (this._iosFlow) {
      if (this._iosReports.length < IOS_SESSION_STEPS.length) return '';
      return this._iosReports.map((r, i) => `=== ${IOS_SESSION_STEPS[i].toUpperCase()} ===\n${r}`).join('\n\n');
    }
    if (this._mode === 'throttling-off') {
      return [this._part1 && `=== PART 1 ===\n${this._part1}`, this._latest && `=== PART 2 ===\n${this._latest}`]
        .filter(Boolean)
        .join('\n\n');
    }
    return this._latest || this._part1;
  }

  private async _start() {
    const step = this._step;
    const iosStep = this._iosFlow ? IOS_SESSION_STEPS[this._iosReports.length] : undefined;
    this._phase = 'switch-away';
    this._running = true;
    this._copied = false;
    this._error = '';
    this._latest = '';
    try {
      const run = await this.start({
        version: this.version,
        build: this.build,
        mode: this._mode,
        audioSession: iosStep ?? (this.audioSessionSupported ? this._session : 'auto'),
        onProgress: phase => (this._phase = phase),
      });
      if (!this.isConnected) {
        run.stop();
        return;
      }
      this._run = run;
      const data = await run.done;
      this._run = undefined;
      if (data.complete === false) {
        // Nothing was measured. The step is not counted and not stored.
        if (this.isConnected) this._error = BACKGROUND_TEST_NEVER_HIDDEN_COPY;
        this._running = false;
        return;
      }
      const report = describeBackgroundTest(data);
      if (iosStep) {
        this._iosReports = [...this._iosReports, report];
        this._running = false;
        return;
      }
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
    this._iosReports = [];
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
    if (this._running) return '';
    if (this._iosFlow) {
      const n = this._iosReports.length;
      if (n >= IOS_SESSION_STEPS.length) return html`<button id="bg-again" @click=${() => this._again()}>Start over</button>`;
      return html`<button id="bg-start" @click=${() => this._start()}>${n === 0 ? 'Run' : `Run step ${n + 1}`}</button>`;
    }
    if (step === 'restart') {
      return this._reopen ? '' : html`<button id="bg-restart" @click=${() => this._restart()}>Restart for part 2</button>`;
    }
    if (step === 'part2' && this._latest) return '';
    return html`<button id="bg-start" @click=${() => this._start()}>${this._latest ? 'Run again' : 'Run'}</button>`;
  }

  private _title(step: BackgroundTestStep): string {
    if (!this._iosFlow) return STEP_TITLE[step];
    const n = Math.min(this._iosReports.length + 1, IOS_SESSION_STEPS.length);
    return `Background audio test, step ${n} of ${IOS_SESSION_STEPS.length}`;
  }

  private _onSession(e: Event) {
    this._session = (e.target as HTMLSelectElement).value as AudioSessionChoice;
    this.storage.setItem(AUDIO_SESSION_KEY, this._session);
  }

  private _renderSession() {
    if (!this.audioSessionSupported || this._iosFlow) return '';
    return html`<label class="row note"
      >Audio session
      <select id="bg-session" .value=${this._session} ?disabled=${this._running} @change=${(e: Event) => this._onSession(e)}>
        ${AUDIO_SESSION_CHOICES.map(c => html`<option value=${c} ?selected=${c === this._session}>${c}</option>`)}
      </select></label
    >`;
  }

  private _renderNote(step: BackgroundTestStep) {
    if (this._running) return '';
    if (this._iosFlow) {
      const n = this._iosReports.length;
      if (n >= IOS_SESSION_STEPS.length) return BACKGROUND_TEST_IOS_DONE_COPY;
      return n === 0 ? '' : `Step ${n} is done. Press Run step ${n + 1} and do the same once more.`;
    }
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
        <span id="bg-title">${this._title(step)}</span>
        ${this._renderAction(step)}
      </div>
      ${this._renderSession()}
      ${this._running ? html`<div id="bg-status" role="status">${BACKGROUND_TEST_PHASE_COPY[this._phase]}</div>` : ''}
      ${note ? html`<div id="bg-note" class="note">${note}</div>` : ''}
      ${this._error ? html`<div id="bg-error" class="note">${this._error}</div>` : ''}
      ${report && !this._running
        ? html`<pre id="bg-report">${report}</pre>
            <div class="row">
              ${!this._iosFlow && step === 'restart' && !this._reopen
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
    #bg-status {
      font-size: 17px;
      font-weight: 600;
      line-height: 1.35;
      padding: 10px;
      border-radius: 8px;
      border: 1px solid currentColor;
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
