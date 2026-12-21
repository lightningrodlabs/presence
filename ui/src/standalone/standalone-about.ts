/**
 * The stand-alone app's About dialog, opened from the logo and title of the
 * home screen (`ui/src/standalone/standalone-home.ts`). It names the version
 * and the build, so a tester can say which build they run, and links to the
 * issue tracker. The build number is the release workflow's (the Play
 * versionCode and the TestFlight build, `__APP_BUILD__` in
 * `ui/vite.config.ts`); a local build has none.
 */
import { LitElement, css, html } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { sharedStyles } from '../sharedStyles';
import { APP_NAME, decideTheme, readAppearance, SKIN_KEY, type Skin } from '../resonance/skin';
import { resonanceScopedTokens } from '../resonance/tokens';
import { rzLogo } from '../resonance/icon';
import './background-audio-test-panel';
import type { BackgroundThrottlingControl } from '../host/standalone-host';

export const COPYRIGHT_COPY = '© 2023–2026 Lightningrod Labs';
export const LICENSE_COPY = 'Licensed under the Cryptographic Autonomy License version 1.0 (CAL-1.0).';

/** "Version 0.17.6 (build 110)", or "(local build)" with no build number. */
export function describeBuild(version: string, build: string): string {
  return `Version ${version} (${build ? `build ${build}` : 'local build'})`;
}

@customElement('standalone-about')
export class StandaloneAbout extends LitElement {
  /** The look the opener renders under: the page's look, read once at page
   *  load by `<presence-root>` and passed down (this element never re-reads
   *  the store). `'resonance'` skins the dialog (reflected, so the scoped
   *  tokens apply); anything else is classic. */
  @property({ reflect: true }) skin: Skin = 'classic';
  @property() version = '';
  @property() build = '';
  @property() issuesUrl = '';
  /** Opens the issue tracker in the system browser. */
  @property({ attribute: false }) openIssues!: () => Promise<void>;

  /** The background audio test's switch. Absent in tests. */
  @property({ attribute: false }) throttling: BackgroundThrottlingControl | undefined;

  /** Where the look is stored (`presence:skin`). */
  @property({ attribute: false }) storage: Storage = window.localStorage;
  /** Reloads the page after a look change: the skin is read once per
   *  page load. A seam so tests do not reload jsdom. */
  @property({ attribute: false }) reload: () => void = () => window.location.reload();

  private _setLook(e: Event) {
    const next = (e.target as HTMLSelectElement).value as Skin;
    if (next === this.skin) return;
    this.storage.setItem(SKIN_KEY, next);
    this.reload();
  }

  private _close() {
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  private _onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') this._close();
  };

  connectedCallback() {
    super.connectedCallback();
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true;
    this.setAttribute('data-theme', decideTheme(readAppearance(this.storage), prefersDark));
    window.addEventListener('keydown', this._onKey);
  }

  disconnectedCallback() {
    window.removeEventListener('keydown', this._onKey);
    super.disconnectedCallback();
  }

  firstUpdated() {
    this.shadowRoot?.querySelector<HTMLButtonElement>('#about-close')?.focus();
  }

  render() {
    return html`
      <div class="backdrop" @click=${(e: Event) => e.target === e.currentTarget && this._close()}>
        <div class="dialog secondary-font" role="dialog" aria-modal="true" aria-label="About Presence">
          ${this.skin === 'resonance'
            ? html`<div class="head rz-head">
                ${rzLogo(32)}
                <div>
                  <div id="about-title" class="rz-title">${APP_NAME}</div>
                  <div id="about-built-on" class="rz-built-on">Built on Presence</div>
                </div>
              </div>`
            : html`<div class="head">
                <img src="icon.png" alt="" class="logo" />
                <span id="about-title" class="title primary-font">presence</span>
              </div>`}
          <div id="about-version">${describeBuild(this.version, this.build)}</div>
          <div class="small">${COPYRIGHT_COPY}</div>
          <div class="small">${LICENSE_COPY}</div>
          <div class="small">
            Report a problem or an idea:
            <a
              id="about-issues"
              href=${this.issuesUrl}
              @click=${(e: Event) => {
                e.preventDefault();
                this.openIssues().catch(err => console.warn('Could not open the issue tracker', err));
              }}
              >${this.issuesUrl}</a
            >
          </div>
          <div class="small">Include the version and build above in a report.</div>
          <label class="look">
            Look
            <select id="about-look" .value=${this.skin} @change=${(e: Event) => this._setLook(e)}>
              <option value="classic" ?selected=${this.skin === 'classic'}>Classic</option>
              <option value="resonance" ?selected=${this.skin === 'resonance'}>Resonance</option>
            </select>
          </label>
          <background-audio-test
            .version=${this.version}
            .build=${this.build}
            .throttling=${this.throttling}
            .storage=${this.storage}
          ></background-audio-test>
          <button id="about-close" @click=${() => this._close()}>Close</button>
        </div>
      </div>
    `;
  }

  static styles = [
    sharedStyles,
    resonanceScopedTokens,
    css`
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.5);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        box-sizing: border-box;
        z-index: 10;
      }
      .dialog {
        display: flex;
        flex-direction: column;
        gap: 10px;
        max-width: 420px;
        width: 100%;
        max-height: 100%;
        overflow-y: auto;
        background: var(--surface, #383d5c);
        color: var(--ink, #c8ddf9);
        border-radius: 12px;
        padding: 16px;
        box-sizing: border-box;
        font-size: 16px;
      }
      .head {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .logo {
        width: 40px;
        height: 40px;
        border-radius: 50%;
      }
      .title {
        font-family: 'Pacifico', sans-serif;
        font-size: 26px;
      }
      .small {
        font-size: 14px;
        color: #a7b0d6;
        overflow-wrap: anywhere;
      }
      a {
        color: #c8ddf9;
      }
      .look {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: 14px;
      }
      select {
        /* WebKitGTK draws a native select with the GTK theme (light) and
           ignores the background unless appearance is none. */
        -webkit-appearance: none;
        appearance: none;
        color-scheme: dark;
        font: inherit;
        padding: 4px 28px 4px 8px;
        border-radius: 6px;
        background: #2a2f4e
          url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23c8ddf9' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")
          no-repeat right 8px center;
        color: inherit;
        border: 1px solid #444a6e;
      }
      option {
        background: #2a2f4e;
        color: #c8ddf9;
      }
      button {
        align-self: flex-end;
        background: linear-gradient(#2a4a8f, #1a3060);
        color: #ffffff;
        border: none;
        border-radius: 20px;
        padding: 8px 16px;
        font-size: 16px;
        font-family: inherit;
        cursor: pointer;
      }
    `,
    css`
      :host([skin='resonance']) .backdrop {
        background: var(--scrim);
        font-family: var(--font);
      }
      :host([skin='resonance']) .dialog {
        max-width: 440px;
        background: var(--surface);
        color: var(--ink-body);
        border: 1px solid var(--line);
        border-radius: 16px;
        padding: 24px;
        font: 400 14px/1.5 var(--font);
      }
      :host([skin='resonance']) .rz-head {
        gap: 12px;
      }
      :host([skin='resonance']) .rz-title {
        font: 800 20px/1.2 var(--font);
        color: var(--ink);
      }
      :host([skin='resonance']) .rz-built-on {
        font: 400 12px/1.4 var(--font);
        color: var(--mute);
      }
      :host([skin='resonance']) .small {
        font-size: 13px;
        color: var(--ink-2);
      }
      :host([skin='resonance']) a {
        color: var(--accent);
      }
      :host([skin='resonance']) .look {
        font-size: 14px;
        color: var(--ink-body);
      }
      :host([skin='resonance']) select {
        -webkit-appearance: none;
        appearance: none;
        color-scheme: dark;
        font: 400 14px var(--font);
        padding: 8px 32px 8px 12px;
        border-radius: 10px;
        background-color: var(--raised);
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23858ca6' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
        background-repeat: no-repeat;
        background-position: right 10px center;
        color: var(--ink);
        border: 1px solid var(--line-strong);
      }
      :host([skin='resonance'][data-theme='light']) select {
        color-scheme: light;
      }
      :host([skin='resonance']) option {
        background: var(--raised);
        color: var(--ink);
      }
      :host([skin='resonance']) button {
        background: var(--raised);
        color: var(--ink);
        border: 1px solid var(--line-strong);
        border-radius: 10px;
        padding: 8px 16px;
        font: 600 14px var(--font);
      }
    `,
  ];
}
