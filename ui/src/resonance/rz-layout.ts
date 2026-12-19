// The Resonance skin's one width rule. Desktop needs the 340 px spaces
// list, the 340 px space panel and a chat pane of at least about 320 px;
// narrower than that the skin shows one pane at a time (the phone layout).
// The call keeps room-view's own phone decision (`PHONE_QUERY`, a coarse
// pointer and at most 600 px wide); on a real phone both say phone.

import type { ReactiveController, ReactiveControllerHost } from 'lit';

/** Widest window that gets the phone layout. A layout bound, NOT liveness. */
export const RZ_PHONE_MAX_WIDTH_PX = 900;

export type RzLayout = 'phone' | 'desktop';

/** The ONE width decision of the Resonance skin outside the call. */
export function decideRzLayout(widthPx: number): RzLayout {
  return widthPx < RZ_PHONE_MAX_WIDTH_PX ? 'phone' : 'desktop';
}

/** Holds the layout of the window's width and asks its host to render when it changes. */
export class RzLayoutController implements ReactiveController {
  layout: RzLayout;
  private readonly _host: ReactiveControllerHost & HTMLElement;
  private readonly _reflect: boolean;

  /** `reflect` mirrors the layout onto the host as a `layout` attribute, for CSS. */
  constructor(host: ReactiveControllerHost & HTMLElement, options: { reflect?: boolean } = {}) {
    this._host = host;
    this._reflect = options.reflect ?? false;
    this.layout = decideRzLayout(window.innerWidth);
    host.addController(this);
  }

  get phone(): boolean {
    return this.layout === 'phone';
  }

  hostConnected(): void {
    this._read();
    window.addEventListener('resize', this._read);
  }

  hostDisconnected(): void {
    window.removeEventListener('resize', this._read);
  }

  private _read = () => {
    const next = decideRzLayout(window.innerWidth);
    if (this._reflect) this._host.setAttribute('layout', next);
    if (next === this.layout) return;
    this.layout = next;
    this._host.requestUpdate();
  };
}
