/**
 * The stand-alone app's home screen, shown while the window is bound to no
 * space: the user's name, the installed spaces, joining by share code and
 * creating a space. App calls go through the bridge (`spacesApi`,
 * `ui/src/host/standalone-host.ts`), except opening a space, which goes
 * through `switchSpace` (`PresenceRoot.switchSpace`, the page's one path to
 * `open_space`). Opening binds the window, after which `<presence-root>`
 * replaces this element.
 *
 * Joining is, in this order: `decodeShareCode` (a refusal calls nothing),
 * `spaceAppId(seed)`, `decideJoin` against this app's network and its
 * installed spaces (a refusal calls nothing), then `open_space`, or
 * `join_space` followed by `open_space`. The copy for a refusal is
 * `describeJoinRefusal`, for a failed join `describeJoinFailure`
 * (`ui/src/share-code.ts`).
 *
 * Where the scanner plugin answers (the mobile builds; `codeScanner`), a
 * "Scan code" button reads a QR code with the camera and hands its text to
 * the same join path as a pasted code. During a scan the camera view is
 * behind the webview, so this element and every element around it turn
 * see-through, and it shows only a hint and Cancel.
 *
 * The logo and title open the About dialog (`standalone-about.ts`), which
 * names the version and build and links to the issue tracker.
 *
 * Laid out as one column with no fixed widths, so it works on a 360 px
 * phone screen.
 */
import { LitElement, css, html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { sharedStyles } from '../sharedStyles';
import {
  decideJoin,
  decodeShareCode,
  describeJoinFailure,
  describeJoinRefusal,
  spaceAppId,
  SHARE_CODE_NAME_MAX_CHARS,
} from '../share-code';
import { PROFILE_NICKNAME_MAX_CHARS, type PeerProfileV1 } from '../peer-profile-policy';
import './standalone-about';
import { backgroundTestResumes } from './background-audio-test';
import '../resonance/rz-space-list';
import { setCachedSpaces } from '../resonance/spaces-cache';
import { rzIcon } from '../resonance/icon';
import { RzLayoutController } from '../resonance/rz-layout';
import { resonanceScopedTokens } from '../resonance/tokens';
import { decideTheme, readAppearance } from '../resonance/skin';
import {
  codeScanner,
  ISSUES_URL,
  backgroundThrottlingControl,
  openUrl,
  spacesApi,
  standaloneOwnProfile,
  type Space,
  type StandaloneBridge,
} from '../host/standalone-host';

/** Shown when the user did not allow the camera for a scan. */
export const SCAN_CAMERA_REFUSED_COPY = 'Presence needs the camera to scan a code. Allow it, or paste the code.';

/** The name a new space gets unless the user types another. */
export const DEFAULT_SPACE_NAME = 'My space';
/** Bytes of a new space's network seed, written as hex. */
const NEW_SPACE_SEED_BYTES = 32;

function newSpaceSeed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(NEW_SPACE_SEED_BYTES));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

declare const __APP_VERSION__: string;
declare const __APP_BUILD__: string;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

@customElement('standalone-home')
export class StandaloneHome extends LitElement {
  @property({ attribute: false }) bridge!: StandaloneBridge;
  @property({ attribute: false }) storage!: Storage;
  /** The page's one path to `open_space` (`PresenceRoot.switchSpace`). */
  @property({ attribute: false }) switchSpace!: (appId: string | null) => Promise<void>;

  /** `'resonance'` renders the Resonance home over the same state and
   *  methods (`_renderResonance`); anything else the classic screen. */
  @property({ reflect: true }) skin: 'classic' | 'resonance' = 'classic';

  /** Only read by the Resonance home; nothing renders from it with the skin off. */
  private readonly _rzLayout = new RzLayoutController(this);

  @state() _loaded = false;
  /** The Resonance home's + dialog (new space, join by code). */
  @state() _addOpen = false;
  @state() _spaces: Space[] = [];
  @state() _network: { bootstrapUrl: string; relayUrl: string } | undefined;
  @state() _profile: PeerProfileV1 | undefined;
  @state() _editingName = false;
  @state() _nameDraft = '';
  @state() _code = '';
  /** Empty until typed: DEFAULT_SPACE_NAME is the field's hint and the
   *  name an empty field creates (`_create`). */
  @state() _newName = '';
  @state() _message: string | undefined;
  @state() _busy = false;
  @state() _confirmRemove: string | undefined;
  /** Whether the scanner plugin answered; undefined until it was asked. */
  @state() _canScan: boolean | undefined;
  @state() _aboutOpen = false;
  @state() _scanning = false;

  private _unsubProfile: (() => void) | undefined;

  private get _api() {
    return spacesApi(this.bridge);
  }

  connectedCallback(): void {
    super.connectedCallback();
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true;
    this.setAttribute('data-theme', decideTheme(readAppearance(this.storage), prefersDark));
    const own = standaloneOwnProfile(this.storage);
    this._profile = own.get();
    this._nameDraft = this._profile?.nickname ?? '';
    this._unsubProfile = own.subscribe(() => {
      this._profile = own.get();
    });
    window.addEventListener('keydown', this._onModalKey);
    // The app was restarted for part 2 of the background audio test.
    if (backgroundTestResumes(this.storage)) this._aboutOpen = true;
    void this._load();
  }

  /** Escape closes the add-space modal (the About box has its own handler;
   *  the name form is required and has none). */
  private _onModalKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this._addOpen && !this._aboutOpen) this._addOpen = false;
  };

  disconnectedCallback(): void {
    window.removeEventListener('keydown', this._onModalKey);
    if (this._scanning) {
      this._setSeeThrough(false);
      void codeScanner(this.bridge).cancel().catch(() => {});
    }
    this._unsubProfile?.();
    this._unsubProfile = undefined;
    super.disconnectedCallback();
  }

  private async _load(): Promise<void> {
    void codeScanner(this.bridge)
      .available()
      .then(can => {
        this._canScan = can;
      });
    try {
      const [spaces, network] = await Promise.all([this._api.listSpaces(), this._api.networkUrls()]);
      this._spaces = spaces;
      setCachedSpaces(this.storage, spaces.map(x => ({ appId: x.app_id, name: x.name })));
      this._network = network;
    } catch (e) {
      this._message = `Could not read this app's spaces: ${errorText(e)}`;
    }
    this._loaded = true;
    this.dispatchEvent(new CustomEvent('presence-ready', { bubbles: true, composed: true }));
  }

  /** Runs one user action; a second one waits until it is done. */
  private async _run(action: () => Promise<void>): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    this._message = undefined;
    try {
      await action();
    } catch (e) {
      this._message = errorText(e);
    } finally {
      this._busy = false;
    }
  }

  private _saveName(): void {
    const saved = standaloneOwnProfile(this.storage).setNickname(this._nameDraft);
    if (!saved) {
      this._message = 'Type a name first.';
      return;
    }
    this._message = undefined;
    this._nameDraft = saved.nickname;
    this._editingName = false;
  }

  private _open(appId: string): Promise<void> {
    return this._run(() => this.switchSpace(appId));
  }

  /** Open a space this screen just installed. If the open fails, the list
   *  is read again, so the new space shows, and the failure is shown. */
  private async _openJoined(appId: string): Promise<void> {
    try {
      await this.switchSpace(appId);
    } catch (e) {
      try {
        this._spaces = await this._api.listSpaces();
      } catch {
        // The open's failure is the one to show.
      }
      throw e;
    }
  }

  /** The elements a scan made see-through, so the end of the scan restores
   *  exactly those, also after this element left the page (when its
   *  ancestors can no longer be walked from it). */
  private _seeThrough: HTMLElement[] = [];

  /**
   * Make this element and everything around it (each shadow host up to the
   * document, then body and html) see-through, or restore what the last
   * call made see-through. The scanner's camera view is behind the webview.
   */
  private _setSeeThrough(on: boolean): void {
    for (const el of this._seeThrough) el.style.background = '';
    this._seeThrough = [];
    if (!on) return;
    let node: Node | null = this;
    while (node) {
      if (node instanceof HTMLElement) this._seeThrough.push(node);
      const root = node.getRootNode();
      node = node.parentNode ?? (root instanceof ShadowRoot ? root.host : null);
    }
    this._seeThrough.push(document.documentElement);
    for (const el of this._seeThrough) el.style.background = 'transparent';
  }

  private _scan(): Promise<void> {
    return this._run(async () => {
      this._scanning = true;
      this._setSeeThrough(true);
      let result;
      try {
        result = await codeScanner(this.bridge).scan();
      } finally {
        this._scanning = false;
        this._setSeeThrough(false);
      }
      switch (result.outcome) {
        case 'scanned':
          this._code = result.content;
          await this._joinCode(result.content);
          return;
        case 'camera-refused':
          this._message = SCAN_CAMERA_REFUSED_COPY;
          return;
        case 'cancelled':
          return;
        case 'failed':
          this._message = `Could not scan: ${result.detail}`;
          return;
        default: {
          const unreachable: never = result;
          return unreachable;
        }
      }
    });
  }

  private _cancelScan(): void {
    void codeScanner(this.bridge)
      .cancel()
      .catch(() => {});
  }

  private _join(): Promise<void> {
    return this._run(() => this._joinCode(this._code));
  }

  /** The one join path, for a pasted code and a scanned one. */
  private async _joinCode(code: string): Promise<void> {
    const decoded = decodeShareCode(code);
    if (!decoded.ok) {
      this._message = describeJoinRefusal(decoded.reason);
      return;
    }
    const network = this._network;
    if (!network) {
      this._message = "Could not read this app's network settings.";
      return;
    }
    const appId = await spaceAppId(decoded.code.seed);
    const decision = decideJoin(
      decoded.code,
      { ...network, spaces: this._spaces.map(s => s.app_id) },
      appId
    );
    switch (decision.action) {
      case 'refuse':
        this._message = describeJoinRefusal(decision.reason);
        return;
      case 'open':
        await this.switchSpace(decision.appId);
        return;
      case 'install': {
        const joined = await this._api.joinSpace(
          decision.appId,
          decoded.code.seed,
          decoded.code.dnaHash,
          decoded.code.name
        );
        if (!joined.ok) {
          this._message = describeJoinFailure(joined.error);
          return;
        }
        await this._openJoined(decision.appId);
        return;
      }
      default: {
        const unreachable: never = decision;
        return unreachable;
      }
    }
  }

  private _create(): Promise<void> {
    return this._run(async () => {
      const name =
        Array.from(this._newName.trim()).slice(0, SHARE_CODE_NAME_MAX_CHARS).join('') ||
        DEFAULT_SPACE_NAME;
      const seed = newSpaceSeed();
      const appId = await spaceAppId(seed);
      const joined = await this._api.joinSpace(appId, seed, null, name);
      if (!joined.ok) {
        this._message = describeJoinFailure(joined.error);
        return;
      }
      await this._openJoined(appId);
    });
  }

  private _remove(appId: string): Promise<void> {
    return this._run(async () => {
      this._confirmRemove = undefined;
      await this._api.removeSpace(appId);
      this._spaces = await this._api.listSpaces();
    });
  }

  private _renderNameForm() {
    return html`
      <section class="card">
        <label class="label" for="name-input">Your name</label>
        <input
          id="name-input"
          type="text"
          maxlength=${PROFILE_NICKNAME_MAX_CHARS}
          .value=${this._nameDraft}
          @input=${(e: InputEvent) => {
            this._nameDraft = (e.target as HTMLInputElement).value;
          }}
          @keydown=${(e: KeyboardEvent) => {
            if (e.key === 'Enter') this._saveName();
          }}
        />
        <div class="hint name-limit">
          Others in your spaces see this name. Up to ${PROFILE_NICKNAME_MAX_CHARS} characters.
        </div>
        <div class="actions">
          <button id="save-name" @click=${() => this._saveName()}>Save</button>
          ${this._profile
            ? html`<button
                class="secondary"
                @click=${() => {
                  this._editingName = false;
                  this._nameDraft = this._profile?.nickname ?? '';
                }}
              >
                Cancel
              </button>`
            : ''}
        </div>
      </section>
    `;
  }

  private _renderSpaceRow(space: Space) {
    const confirming = this._confirmRemove === space.app_id;
    return html`
      <li class="space-row">
        <span class="space-name">${space.name}</span>
        <div class="actions">
          <button class="open-btn" ?disabled=${this._busy} @click=${() => this._open(space.app_id)}>
            Open
          </button>
          <button
            class="remove-btn secondary"
            ?disabled=${this._busy}
            @click=${() => {
              this._confirmRemove = space.app_id;
            }}
          >
            Remove
          </button>
        </div>
        ${confirming
          ? html`<div class="confirm-remove">
              <div>
                Remove “${space.name}” from this device? Its rooms and history here are
                deleted. You can join again with a share code.
              </div>
              <div class="actions">
                <button class="confirm-remove-btn danger" @click=${() => this._remove(space.app_id)}>
                  Remove
                </button>
                <button
                  class="cancel-remove-btn secondary"
                  @click=${() => {
                    this._confirmRemove = undefined;
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>`
          : ''}
      </li>
    `;
  }

  private _renderJoinSection() {
    return html`
      <section class="card">
        <label class="label" for="code-input">Join a space</label>
        <textarea
          id="code-input"
          rows="3"
          placeholder="Paste a share code (presence:…)"
          .value=${this._code}
          @input=${(e: InputEvent) => {
            this._code = (e.target as HTMLTextAreaElement).value;
          }}
        ></textarea>
        <div class="actions">
          <button id="join-btn" ?disabled=${this._busy} @click=${() => this._join()}>Join</button>
          ${this._canScan
            ? html`<button id="scan-btn" ?disabled=${this._busy} @click=${() => this._scan()}>
                Scan code
              </button>`
            : ''}
        </div>
      </section>
    `;
  }

  private _renderNewSection() {
    return html`
      <section class="card">
        <label class="label" for="new-name-input">New space</label>
        <input
          id="new-name-input"
          type="text"
          maxlength=${SHARE_CODE_NAME_MAX_CHARS}
          placeholder=${DEFAULT_SPACE_NAME}
          .value=${this._newName}
          @input=${(e: InputEvent) => {
            this._newName = (e.target as HTMLInputElement).value;
          }}
        />
        <div class="actions">
          <button id="create-btn" ?disabled=${this._busy} @click=${() => this._create()}>
            Create
          </button>
        </div>
      </section>
    `;
  }

  private _renderSpaces() {
    return html`
      <section class="card">
        <div class="row name-row">
          <span>You are <b class="own-name">${this._profile!.nickname}</b></span>
          <button
            class="secondary"
            @click=${() => {
              this._editingName = true;
            }}
          >
            Change
          </button>
        </div>
      </section>
      <section class="card">
        <div class="label">Your spaces</div>
        ${this._spaces.length === 0
          ? html`<div class="hint">No spaces yet. Join one with a share code, or create one.</div>`
          : html`<ul class="spaces">${this._spaces.map(s => this._renderSpaceRow(s))}</ul>`}
      </section>
      ${this._renderJoinSection()}
      ${this._renderNewSection()}
    `;
  }

  /** The Resonance home (Home-desktop): the shared sidebar list, the
   *  placeholder pane, and a dialog for the same new / join / scan forms
   *  the classic screen has. The actions are the classic ones. */
  private _renderResonance() {
    const needsName = !this._profile || this._editingName;
    const list = this._spaces.map(s => ({ appId: s.app_id, name: s.name }));
    return html`
      <div class="rz-home" ?inert=${this._aboutOpen || this._addOpen || needsName}>
        <rz-space-list
          .spaces=${list}
          .current=${''}
          .myName=${this._profile?.nickname}
          nameEditable
          @rz-open-space=${(e: CustomEvent<{ appId: string | null }>) => {
            e.stopPropagation();
            if (e.detail.appId === null) this._addOpen = true;
            else void this._open(e.detail.appId);
          }}
          @rz-edit-name=${(e: Event) => {
            e.stopPropagation();
            this._editingName = true;
          }}
          @rz-open-about=${(e: Event) => {
            e.stopPropagation();
            this._aboutOpen = true;
          }}
        ></rz-space-list>
        ${this._message && this._rzLayout.phone
          ? html`<div class="message rz-phone-message" role="alert">${this._message}</div>`
          : ''}
        <main class="rz-main" ?hidden=${this._rzLayout.phone}>
          ${this._message && !this._rzLayout.phone ? html`<div class="message" role="alert">${this._message}</div>` : ''}
          <div class="rz-placeholder">
            ${rzIcon('chat', 40)}<span>Pick a space, or start one with the + button.</span>
          </div>
        </main>
      </div>
      ${needsName && this._loaded
        ? html`<div class="rz-modal">${this._renderNameForm()}</div>`
        : this._addOpen
          ? html`<div class="rz-modal" @click=${(e: Event) => e.target === e.currentTarget && (this._addOpen = false)}>
              ${this._renderAddForms()}
            </div>`
          : ''}
      ${this._renderAbout()}
    `;
  }

  /** The + dialog: the classic screen's new-space and join sections. */
  private _renderAddForms() {
    return html`
      <div class="rz-add">
        ${this._renderJoinSection()} ${this._renderNewSection()}
        <div class="actions">
          <button id="add-close" class="secondary" @click=${() => (this._addOpen = false)}>Close</button>
        </div>
      </div>
    `;
  }

  private _renderAbout() {
    return this._aboutOpen
      ? html`<standalone-about
          .skin=${this.skin}
          .version=${__APP_VERSION__}
          .build=${__APP_BUILD__}
          .issuesUrl=${ISSUES_URL}
          .openIssues=${() => openUrl(this.bridge, ISSUES_URL)}
          .throttling=${backgroundThrottlingControl(this.bridge)}
          @close=${() => this._closeAbout()}
        ></standalone-about>`
      : '';
  }

  render() {
    if (this._scanning) {
      return html`
        <div class="scan secondary-font">
          <div class="scan-hint">Point the camera at the code</div>
          <button id="scan-cancel" @click=${() => this._cancelScan()}>Cancel</button>
        </div>
      `;
    }
    if (this.skin === 'resonance') return this._renderResonance();
    const needsName = !this._profile || this._editingName;
    return html`
      <div class="home secondary-font" ?inert=${this._aboutOpen}>
        <header class="row">
          <button
            id="about-btn"
            class="about-btn"
            aria-label="About Presence"
            title="About Presence"
            @click=${() => (this._aboutOpen = true)}
          >
            <img src="icon.png" alt="" class="logo" />
            <span class="title primary-font">presence</span>
          </button>
        </header>
        ${this._message ? html`<div class="message" role="alert">${this._message}</div>` : ''}
        ${!this._loaded
          ? html`<div class="hint">loading…</div>`
          : needsName
            ? this._renderNameForm()
            : this._renderSpaces()}
      </div>
      ${this._renderAbout()}
    `;
  }

  /** The home content is inert while the dialog is open (so Tab stays in
   *  the dialog); on close, focus goes back to the button that opened it. */
  private async _closeAbout() {
    this._aboutOpen = false;
    await this.updateComplete;
    this.shadowRoot?.querySelector<HTMLButtonElement>('#about-btn')?.focus();
  }

  static styles = [
    sharedStyles,
    resonanceScopedTokens,
    css`
      :host {
        display: flex;
        flex: 1;
        min-height: 100vh;
        width: 100%;
        justify-content: center;
        background: #2b304a;
        color: #c8ddf9;
        box-sizing: border-box;
      }
      .home {
        display: flex;
        flex-direction: column;
        gap: 14px;
        width: 100%;
        max-width: 560px;
        padding: 16px;
        box-sizing: border-box;
        font-size: 16px;
      }
      header {
        align-items: center;
        gap: 10px;
      }
      .scan {
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        align-items: center;
        width: 100%;
        padding: 24px 16px;
        box-sizing: border-box;
        font-size: 16px;
      }
      .scan-hint {
        background: rgba(43, 48, 74, 0.8);
        border-radius: 12px;
        padding: 8px 12px;
      }
      button.about-btn {
        display: flex;
        align-items: center;
        gap: 10px;
        background: none;
        padding: 0;
        border-radius: 8px;
        color: inherit;
      }
      .logo {
        width: 40px;
        height: 40px;
        border-radius: 50%;
      }
      .title {
        font-family: 'Pacifico', sans-serif;
        font-size: 30px;
      }
      .card {
        display: flex;
        flex-direction: column;
        gap: 8px;
        background: #383d5c;
        border-radius: 12px;
        padding: 12px;
      }
      .label {
        font-weight: bold;
      }
      .hint {
        font-size: 14px;
        color: #a7b0d6;
      }
      .message {
        background: #5a2a3a;
        color: #f8c7c7;
        border-radius: 8px;
        padding: 8px 12px;
      }
      input,
      textarea {
        width: 100%;
        box-sizing: border-box;
        padding: 8px 10px;
        background: #2a2f4e;
        color: #c8ddf9;
        border: 1px solid #444a6e;
        border-radius: 6px;
        font-size: 16px;
        font-family: inherit;
      }
      textarea {
        resize: vertical;
        word-break: break-all;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      .name-row {
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      button {
        background: linear-gradient(#2a4a8f, #1a3060);
        color: #ffffff;
        border: none;
        border-radius: 20px;
        padding: 8px 16px;
        font-size: 16px;
        font-family: inherit;
        cursor: pointer;
      }
      button:disabled {
        opacity: 0.5;
        cursor: default;
      }
      button.secondary {
        background: #4a5078;
      }
      button.danger {
        background: #8f2a3a;
      }
      .spaces {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .space-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px;
        border-radius: 8px;
        background: #2f3452;
      }
      .space-name {
        overflow-wrap: anywhere;
        min-width: 0;
      }
      .confirm-remove {
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: 100%;
        font-size: 14px;
      }
      /* The Resonance home (Home-desktop). Tokens come from resonanceScopedTokens. */
      :host([skin='resonance']) {
        display: block;
        background: var(--bg);
        color: var(--ink);
        font: 400 14px/1.2 var(--font);
      }
      .rz-home {
        position: fixed;
        inset: 0;
        /* viewport-fit=cover: a fixed box ignores <presence-root>'s
           safe-area padding, so it pads the insets itself. The bottom
           inset is left to the content that reaches it. */
        box-sizing: border-box;
        padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) 0
          env(safe-area-inset-left, 0px);
        display: flex;
      }
      .rz-phone-message {
        position: fixed;
        top: calc(8px + env(safe-area-inset-top, 0px));
        left: 8px;
        right: 8px;
        z-index: 4;
      }
      .rz-main[hidden] {
        display: none;
      }
      .rz-main {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
      }
      .rz-placeholder {
        margin: auto;
        max-width: 280px;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        text-align: center;
        color: var(--mute);
        font: 400 14px/1.45 var(--font);
      }
      .rz-modal {
        position: fixed;
        inset: 0;
        z-index: 5;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: var(--scrim);
      }
      .rz-modal .card,
      .rz-add {
        width: 100%;
        max-width: 420px;
        box-sizing: border-box;
        background: var(--surface);
        color: var(--ink);
        border-radius: var(--r-modal);
        box-shadow: var(--shadow-modal);
      }
      .rz-modal .card {
        padding: 16px;
      }
      .rz-add {
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 16px;
      }
      .rz-add .card {
        background: var(--raised);
      }
      :host([skin='resonance']) input,
      :host([skin='resonance']) textarea {
        background: var(--bg);
        color: var(--ink);
        border-color: var(--line-strong);
        font-family: var(--font);
        font-size: 14px;
      }
      :host([skin='resonance']) button {
        background: var(--accent);
        color: var(--on-accent);
        font-family: var(--font);
        font-size: 14px;
        font-weight: 700;
      }
      :host([skin='resonance']) button.secondary {
        background: var(--raised);
        color: var(--ink);
      }
      :host([skin='resonance']) .message {
        margin: 12px;
        background: var(--danger-bg);
        color: var(--danger-bg-ink);
      }
    `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    'standalone-home': StandaloneHome;
  }
}
