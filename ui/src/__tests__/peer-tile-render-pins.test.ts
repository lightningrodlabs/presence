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
 *       video's condition (`_renderPeerVideo`; the status line then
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

  it('(2) the status line renders after the peer video, outside its condition, and before the details overlay', () => {
    const video = body.indexOf("${this._renderPeerVideo(pubkeyB64, tile.background === 'video')}");
    const call = body.indexOf('${this._renderTileStatusLine(tile)}');
    const overlay = body.indexOf('<!-- Connection detail statuses');
    expect(video).toBeGreaterThan(-1);
    expect(overlay).toBeGreaterThan(-1);
    // Nothing between the two calls, so no condition around the line.
    expect(body).toMatch(
      /\$\{this\._renderPeerVideo\([^\n]*\)\}\n\s*\$\{this\._renderTileStatusLine\(tile\)\}\n/,
    );
    expect(call).toBeLessThan(overlay);
    // The video's condition lives in its own method and holds no line.
    const peerVideo = methodBody('_renderPeerVideo');
    expect(peerVideo).toContain('if (!this._openConnections.value[pubkeyB64]) return html``;');
    expect(peerVideo).not.toContain('_renderTileStatusLine');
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
});
