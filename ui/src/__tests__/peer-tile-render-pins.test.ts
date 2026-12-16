import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * Source pins over room-view's `_renderPeerTile` template mapping
 * (peer-tile spec 2026-09-30, final-review finding I4). The view tests in
 * intent-diff-surfaces.test.ts render the helper methods in isolation and
 * cannot see where `_renderPeerTile` places them; these pins can. Same
 * source-pin shape as video-el-paint-order.test.ts.
 *
 * Negative controls — the mutation each pin catches:
 *   (1) replace `peerTileFor(` with an inline re-derivation in the view.
 *   (2) move `this._renderTileStatusLine(tile)` back inside the
 *       `${conn ? … : html``}` video conditional (the status line then
 *       vanishes whenever there is no media slot — exactly the signals-
 *       only peer the line exists for), or below the details overlay.
 *   (3) read `conn.video` / `conn?.video` in the tile (a second, raw
 *       video-state read that bypasses `tile.background`).
 *   (4) drive `.hideAvatar=` from anything but `tile.background`.
 *   (6) drop `.held=${tile.videoHeld}` from `<peer-filmstrip>`, or the
 *       element's `held` class or its dim rule (the held frame then
 *       looks live; rate-ceiling spec D7).
 *   (5) drop the details-overlay signals-stale marker
 *       (`!this._activeAgents.value[pubkeyB64]` inside the
 *       `_showConnectionDetails` block), the carrier fact CLAUDE.md
 *       records as now rendering there.
 */

const src = readFileSync(join(__dirname, '..', 'room', 'room-view.ts'), 'utf8');

function methodBody(name: string): string {
  const start = src.indexOf(`private ${name}(`);
  expect(start, `${name} not found`).toBeGreaterThan(-1);
  const end = src.indexOf('\n  /**\n', start);
  expect(end, `end of ${name} not found`).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('_renderPeerTile template mapping', () => {
  const body = methodBody('_renderPeerTile');

  it('(1) gathers the tile through the store authority', () => {
    expect(body).toContain('this.streamsStore.peerTileFor(');
  });

  it('(2) the status line renders after the video conditional closes and before the details overlay', () => {
    const closeConditional = body.indexOf(': html``}');
    const call = body.indexOf('this._renderTileStatusLine(tile)');
    const overlay = body.indexOf('<!-- Connection detail statuses');
    expect(closeConditional).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(-1);
    expect(overlay).toBeGreaterThan(-1);
    // The video conditional is the one that opens with `${conn`.
    expect(body.indexOf('${conn\n')).toBeGreaterThan(-1);
    const videoCondClose = body.indexOf(': html``}', body.indexOf('${conn\n'));
    expect(call).toBeGreaterThan(videoCondClose);
    expect(call).toBeLessThan(overlay);
  });

  it('(3) reads no raw video state off the slot', () => {
    expect(body).not.toMatch(/conn\??\.video/);
  });

  it('(4) every .hideAvatar= binding reads tile.background', () => {
    const bindings = body.match(/\.hideAvatar=\$\{[^}]*\}/g) ?? [];
    expect(bindings.length).toBeGreaterThan(0);
    for (const b of bindings) expect(b).toContain('tile.background');
  });

  it('(5) the details overlay carries the signals-stale marker', () => {
    const overlay = body.indexOf('${this._showConnectionDetails');
    const marker = body.indexOf('!this._activeAgents.value[pubkeyB64]');
    expect(overlay).toBeGreaterThan(-1);
    expect(marker).toBeGreaterThan(overlay);
  });

  it('(6) the held-frame flag reaches <peer-filmstrip> and dims its canvas', () => {
    const tag = body.slice(body.indexOf('<peer-filmstrip'), body.indexOf('</peer-filmstrip>'));
    expect(tag).toContain('.held=${tile.videoHeld}');
    const el = readFileSync(join(__dirname, '..', 'room', 'elements', 'peer-filmstrip.ts'), 'utf8');
    expect(el).toMatch(/@property\(\{ type: Boolean \}\)\s+held = false;/);
    expect(el).toContain("classMap({ strip: true, held: this.held })");
    expect(el).toMatch(/\.strip\.held \{\s*filter: brightness\(0\.45\);/);
  });

  it('(7) the live background renders <peer-live-video> in the slot of <peer-filmstrip> and hides the avatar', () => {
    const tag = body.slice(body.indexOf('<peer-live-video'), body.indexOf('</peer-live-video>'));
    expect(tag.length).toBeGreaterThan(0);
    expect(tag).toContain('.agentPubKeyB64=${pubkeyB64}');
    expect(tag).toContain('.streamsStore=${this.streamsStore}');
    // Rendered only for the policy's 'live' background, so no stale picture stays.
    const before = body.slice(0, body.indexOf('<peer-live-video'));
    expect(before.slice(before.lastIndexOf('${')).includes("tile.background === 'live'")).toBe(true);
    // It sits beside the filmstrip element, before the video conditional.
    expect(body.indexOf('<peer-live-video')).toBeGreaterThan(body.indexOf('<peer-filmstrip'));
    expect(body.indexOf('<peer-live-video')).toBeLessThan(body.indexOf('${conn\n'));
    // The avatar hides for it: avatarHidden reads tile.background !== 'avatar'.
    expect(body).toContain("tile.background !== 'avatar'");
    expect(src).toContain("import './elements/peer-live-video'");
  });

  it('(7) negative control: the pin fails on a template that never mentions the live background', () => {
    const mutated = body.replace("tile.background === 'live'", "tile.background === 'x'");
    const before = mutated.slice(0, mutated.indexOf('<peer-live-video'));
    expect(before.slice(before.lastIndexOf('${')).includes("tile.background === 'live'")).toBe(false);
  });
});
