// The Resonance frame shown while a space switch is in flight: the spaces
// sidebar (target highlighted) beside an empty pane, and the quiet overlay
// ("Opening <name>…") that sits over either this frame or the view that is
// still on screen. Display only; no liveness decision lives here.

import { LitElement, css, html } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { SpaceSummary } from '../host/host';
import './rz-space-list';
import { resonanceTokens } from './tokens';
import { decideTheme, readAppearance } from './skin';
import { RzLayoutController } from './rz-layout';

function applyTheme(el: HTMLElement) {
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true;
  el.setAttribute('data-theme', decideTheme(readAppearance(window.localStorage), prefersDark));
}

@customElement('rz-switch-frame')
export class RzSwitchFrame extends LitElement {
  @property({ attribute: false }) spaces: SpaceSummary[] = [];
  /** The app id of the space being opened ('' for home). */
  @property() current = '';
  @property() myName: string | undefined;
  /** The sidebar takes clicks (set once the opening overlay is gone and the
   *  view is stuck: a click starts a switch to that space). */
  @property({ type: Boolean, reflect: true }) interactive = false;

  readonly layoutController = new RzLayoutController(this, { reflect: true });

  connectedCallback(): void {
    super.connectedCallback();
    applyTheme(this);
  }

  render() {
    return html`
      <rz-space-list .spaces=${this.spaces} .current=${this.current} .myName=${this.myName}></rz-space-list>
      <main ?hidden=${this.layoutController.phone}></main>
    `;
  }

  static styles = [
    resonanceTokens,
    css`
      :host {
        /* The same box as <rz-shell>, so the switch does not jump. In flow,
           <presence-app>'s centered column shrank the frame to the sidebar
           and centered it in the window. */
        position: fixed;
        inset: 0;
        /* viewport-fit=cover: a fixed box ignores <presence-root>'s
           safe-area padding, so it pads the insets itself. The bottom
           inset is left to the content that reaches it. */
        box-sizing: border-box;
        padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) 0
          env(safe-area-inset-left, 0px);
        display: flex;
        background: var(--bg);
        color: var(--ink);
        font-family: var(--font);
      }
      rz-space-list {
        pointer-events: none;
      }
      :host([interactive]) rz-space-list {
        pointer-events: auto;
      }
      main[hidden] {
        display: none;
      }
      main {
        flex: 1;
        background: var(--bg);
      }
    `,
  ];
}

@customElement('rz-opening-overlay')
export class RzOpeningOverlay extends LitElement {
  @property() label = '';

  readonly layoutController = new RzLayoutController(this, { reflect: true });
  /** Width of the sidebar the overlay leaves uncovered. */
  static readonly SIDEBAR_WIDTH_PX = 340;

  connectedCallback(): void {
    super.connectedCallback();
    applyTheme(this);
    this.setAttribute('aria-busy', 'true');
  }

  render() {
    return html`<div class="shield"></div><div class="spinner" aria-hidden="true"></div><div class="label">${this.label}</div>`;
  }

  static styles = [
    resonanceTokens,
    css`
      :host {
        position: fixed;
        top: 0;
        right: 0;
        bottom: 0;
        left: 340px;
        z-index: 1000;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 14px;
        background: var(--scrim);
        color: var(--ink);
        font: 600 15px/1.3 var(--font);
      }
      :host([layout='phone']) {
        left: 0;
      }
      /* The sidebar the overlay leaves uncovered stays visible but takes no
         clicks while the switch runs (a second click was dropped). */
      .shield {
        position: fixed;
        top: 0;
        bottom: 0;
        left: 0;
        width: 340px;
        pointer-events: auto;
        cursor: progress;
      }
      :host([layout='phone']) .shield {
        display: none;
      }
      .spinner {
        width: 28px;
        height: 28px;
        border-radius: 50%;
        border: 3px solid var(--line-strong);
        border-top-color: var(--accent);
        animation: spin 0.9s linear infinite;
      }
      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .spinner {
          animation: none;
          border-top-color: var(--accent);
          border-right-color: var(--accent);
        }
      }
    `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    'rz-switch-frame': RzSwitchFrame;
    'rz-opening-overlay': RzOpeningOverlay;
  }
}
