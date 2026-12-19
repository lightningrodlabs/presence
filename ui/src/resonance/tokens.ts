import { css, unsafeCSS } from 'lit';

/**
 * The design's token appendix (Style-sheet-2, "Appendix: tokens as CSS"),
 * values verbatim. Dark is the default; the light block overrides colours
 * only. A host element sets `data-theme='light'` for light mode. Call
 * screens keep the dark values by not carrying the attribute.
 */
export const resonanceTokens = css`
  :host {
    --bg: #11141f;  --bg-chrome: #0e111b;  --surface: #191d2c;  --raised: #20253a;
    --line: #21263a;  --line-strong: #2b3149;  --muted-control: #4a5272;  --scrim: #00000099;
    --ink: #eceef5;  --ink-body: #dfe3ee;  --ink-2: #c0c6d8;  --ink-3: #a9b0c6;  --mute: #858ca6;
    --accent: #a8c69a;  --accent-hover: #c6dcbb;  --on-accent: #0d1019;
    --live: #3dd68c;  --live-bg: #123524;  --live-ink: #d8f5e5;
    --danger: #c8423a;  --danger-ink: #ff9a9e;  --danger-bg: #43202a;  --danger-bg-ink: #ffb3b7;
    --warn-ink: #e7b47b;  --warn-bg: #30261a;
    --av-sage: #4e6b3a;  --av-blue: #2f6aa3;  --av-amber: #94621a;  --av-plum: #7a4fa3;
    --av-rust: #a4461f;  --av-teal: #22796f;  --av-slate: #4a5272;
    --tile-gradient: linear-gradient(160deg, #2a3150, #161a2a);
    --font: 'Plus Jakarta Sans', system-ui, sans-serif;
    --r-pill: 999px;  --r-sheet: 22px;  --r-modal: 20px;  --r-xl: 16px;  --r-lg: 14px;
    --r-md: 12px;  --r-sm: 10px;  --r-xs: 8px;  --r-check: 6px;
    --shadow-sheet: 0 -20px 60px #000000aa;  --shadow-modal: 0 24px 64px #000000aa;
  }
  :host([data-theme='light']) {
    --bg: #f7f5f3;  --bg-chrome: #eaf0e1;  --surface: #ffffff;  --raised: #f0ede8;
    --line: #e7e3dc;  --line-strong: #ddd8cf;  --muted-control: #807c74;  --scrim: #1d211b66;
    --ink: #1d211b;  --ink-body: #2a2f27;  --ink-2: #3f453b;  --ink-3: #565b51;  --mute: #6b6b63;
    --accent: #4e6b3a;  --accent-hover: #3d5a2c;  --on-accent: #ffffff;
    --live: #1c6e3e;  --live-bg: #dcf1e3;  --live-ink: #14532d;
    --danger: #b3341a;  --danger-ink: #a8301a;  --danger-bg: #fbe3dd;  --danger-bg-ink: #8f2a14;
    --warn-ink: #7f4e16;  --warn-bg: #f8ead6;
    --shadow-sheet: 0 -20px 60px #1d211b2e;  --shadow-modal: 0 24px 64px #1d211b2e;
  }
`;

/**
 * The dark tokens only, set under `:host([skin='resonance'])`. For a host
 * that renders both skins (`<room-view>`): custom properties inherit through
 * shadow roots, so unscoped tokens would recolour the room Hearth elements
 * (which read `var(--token, old colour)`) in Moss and the classic app. The
 * call stays dark in both appearances, so there is no light block.
 */
export const resonanceSkinTokens = css`
  :host([skin='resonance']) {
    --bg: #11141f;  --bg-chrome: #0e111b;  --surface: #191d2c;  --raised: #20253a;
    --line: #21263a;  --line-strong: #2b3149;  --muted-control: #4a5272;  --scrim: #00000099;
    --ink: #eceef5;  --ink-body: #dfe3ee;  --ink-2: #c0c6d8;  --ink-3: #a9b0c6;  --mute: #858ca6;
    --accent: #a8c69a;  --accent-hover: #c6dcbb;  --on-accent: #0d1019;
    --live: #3dd68c;  --live-bg: #123524;  --live-ink: #d8f5e5;
    --danger: #c8423a;  --danger-ink: #ff9a9e;  --danger-bg: #43202a;  --danger-bg-ink: #ffb3b7;
    --warn-ink: #e7b47b;  --warn-bg: #30261a;
    --av-sage: #4e6b3a;  --av-blue: #2f6aa3;  --av-amber: #94621a;  --av-plum: #7a4fa3;
    --av-rust: #a4461f;  --av-teal: #22796f;  --av-slate: #4a5272;
    --tile-gradient: linear-gradient(160deg, #2a3150, #161a2a);
    --font: 'Plus Jakarta Sans', system-ui, sans-serif;
    --r-pill: 999px;  --r-sheet: 22px;  --r-modal: 20px;  --r-xl: 16px;  --r-lg: 14px;
    --r-md: 12px;  --r-sm: 10px;  --r-xs: 8px;  --r-check: 6px;
    --shadow-sheet: 0 -20px 60px #000000aa;  --shadow-modal: 0 24px 64px #000000aa;
  }
`;

/**
 * Both token blocks of `resonanceTokens`, scoped to `:host([skin='resonance'])`,
 * for a host that renders both skins and follows the appearance
 * (`<standalone-home>`): unscoped, the tokens would also reach the classic
 * screen's children. Derived from `resonanceTokens`, so there is one copy.
 */
export const resonanceScopedTokens = unsafeCSS(
  resonanceTokens.cssText
    .replace(':host {', ":host([skin='resonance']) {")
    .replace(":host([data-theme='light'])", ":host([skin='resonance'][data-theme='light'])")
);
