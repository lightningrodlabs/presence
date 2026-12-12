import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';
import { localized, msg } from '@lit/localize';
import QRCode from 'qrcode';
import type { AppInfo } from '@holochain/client';
import '@shoelace-style/shoelace/dist/components/dialog/dialog.js';

import type { PresenceHost } from '../host/host';
import { buildShareCode } from '../build-share-code';

type LoadState =
  | { kind: 'loading' }
  | {
      kind: 'refused';
      reason:
        | 'no-bootstrap-url'
        | 'no-provisioned-cell'
        | 'code-too-long'
        | 'load-failed';
    }
  | { kind: 'ready'; text: string; qrSvg: string | null };

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * Shows the share code of the space this window is in: text, QR and a copy
 * button. The code is a capability to join the space's network.
 *
 * `presence-app.ts` is the one reader of `PresenceHost.appClient`, so it
 * passes `appInfo` in; this element asks the host only for the space name
 * and the network addresses. Events: `share-code-close`.
 */
@localized()
@customElement('share-code-dialog')
export class ShareCodeDialog extends LitElement {
  @property({ attribute: false })
  host!: Pick<PresenceHost, 'spaceName' | 'bootstrapUrl' | 'relayUrl'>;
  @property({ attribute: false }) appInfo: AppInfo | null = null;
  /** The clipboard seam. The Tauri webview may refuse access: a rejection
   *  is shown, never thrown. */
  @property({ attribute: false })
  writeText: (text: string) => Promise<void> = text =>
    navigator.clipboard.writeText(text);

  /** The QR seam. */
  @property({ attribute: false })
  makeQr: (text: string) => Promise<string> = text =>
    QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });

  @state() private _state: LoadState = { kind: 'loading' };
  @state() private _copy: CopyState = 'idle';

  private _connected = false;

  connectedCallback() {
    super.connectedCallback();
    this._connected = true;
    void this._load();
  }

  disconnectedCallback() {
    this._connected = false;
    super.disconnectedCallback();
  }

  private async _load() {
    let next: LoadState;
    try {
      const [spaceName, bootstrapUrl, relayUrl] = await Promise.all([
        this.host.spaceName(),
        this.host.bootstrapUrl(),
        this.host.relayUrl?.(),
      ]);
      const built = buildShareCode({
        appInfo: this.appInfo,
        spaceName,
        bootstrapUrl,
        relayUrl,
      });
      if (!built.ok) {
        next = { kind: 'refused', reason: built.reason };
      } else {
        let qrSvg: string | null = null;
        try {
          qrSvg = await this.makeQr(built.text);
        } catch {
          // The text and the copy button remain. Today unreachable for
          // length: the code is at most SHARE_CODE_MAX_CHARS (2048) bytes,
          // under QR version 40's level-M capacity (about 2331).
        }
        next = { kind: 'ready', text: built.text, qrSvg };
      }
    } catch (e) {
      console.error('share code: load failed', e);
      next = { kind: 'refused', reason: 'load-failed' };
    }
    if (!this._connected) return;
    this._state = next;
  }

  private async _copyCode(text: string) {
    try {
      await this.writeText(text);
      if (this._connected) this._copy = 'copied';
    } catch {
      if (this._connected) this._copy = 'failed';
    }
  }

  private _body() {
    const s = this._state;
    switch (s.kind) {
      case 'loading':
        return html`<p>${msg('Loading...')}</p>`;
      case 'refused':
        return html`<p class="refusal">
          ${s.reason === 'no-bootstrap-url'
            ? msg('This host does not report its network address')
            : s.reason === 'code-too-long'
              ? msg("This space's network address is too long for a share code")
              : s.reason === 'load-failed'
                ? msg('Could not load the share code')
                : msg('There is no space to share here')}
        </p>`;
      case 'ready':
        return html`
          <p>${msg('Anyone with this code can join this space.')}</p>
          ${s.qrSvg
            ? html`<div class="qr" aria-label=${msg('QR code')}>
                <!-- unsafeSVG is safe here: the SVG is produced by the qrcode
                     library from our own encoded text, never from input. -->
                ${unsafeSVG(s.qrSvg)}
              </div>`
            : nothing}
          <div class="code-text">${s.text}</div>
          <button class="copy-btn" @click=${() => this._copyCode(s.text)}>
            ${this._copy === 'copied'
              ? msg('Copied')
              : this._copy === 'failed'
                ? msg('Could not copy')
                : msg('Copy code')}
          </button>
        `;
    }
  }

  render() {
    return html`<sl-dialog
      open
      label=${msg('Invite to the stand-alone app')}
      @sl-after-hide=${(e: Event) => {
        if (e.target !== e.currentTarget) return;
        this.dispatchEvent(new CustomEvent('share-code-close'));
      }}
    >
      ${this._body()}
    </sl-dialog>`;
  }

  static styles = css`
    /* Presence loads no Shoelace theme (in Moss or stand-alone), so every
       theme variable sl-dialog reads is set here. Without them the panel and
       the overlay are transparent and the spacing is zero. */
    sl-dialog {
      --width: min(480px, calc(100vw - 24px));
      --sl-panel-background-color: #eef0fa;
      --sl-overlay-background-color: rgba(10, 14, 32, 0.6);
      --sl-color-neutral-0: #eef0fa;
      --sl-border-radius-medium: 12px;
      --sl-shadow-x-large: 0 8px 32px rgba(0, 0, 0, 0.45);
      --sl-font-size-large: 20px;
      --sl-font-size-medium: 16px;
      --sl-line-height-dense: 1.4;
      --sl-spacing-2x-small: 2px;
      --sl-spacing-x-small: 8px;
      --sl-spacing-large: 20px;
      --sl-spacing-2x-large: 48px;
      --sl-z-index-dialog: 800;
      color: #1b2240;
      font-family: system-ui, sans-serif;
    }
    sl-dialog::part(close-button__base) {
      color: #1b2240;
      font-size: 20px;
      padding: 6px;
    }
    .copy-btn {
      display: block;
      margin: 0 auto;
      padding: 8px 20px;
      border: none;
      border-radius: 8px;
      background: #3a4a8c;
      color: #ffffff;
      font: inherit;
      cursor: pointer;
    }
    .copy-btn:hover {
      background: #2a3570;
    }
    .qr {
      width: min(280px, 100%);
      margin: 0 auto 12px;
    }
    .qr svg {
      display: block;
      width: 100%;
      height: auto;
    }
    .code-text {
      font-family: monospace;
      font-size: 12px;
      overflow-wrap: anywhere;
      max-height: 8em;
      overflow-y: auto;
      padding: 8px;
      margin-bottom: 12px;
      border: 1px solid #8884;
      border-radius: 6px;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'share-code-dialog': ShareCodeDialog;
  }
}
