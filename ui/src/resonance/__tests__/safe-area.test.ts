/**
 * The Resonance skin on a phone with a status bar, a camera cut-out or a
 * home indicator (index.html sets viewport-fit=cover). `<presence-root>`
 * pads the safe area, but a `position: fixed` box, and an absolute one with
 * no positioned ancestor, is placed against the viewport and ignores that
 * padding: under the skin the shell, the switch frame, the Resonance home
 * and the call's room name sat under the iOS status bar (owner report
 * 2026-12-19). Source pins, because jsdom computes no layout.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) => readFileSync(resolve(process.cwd(), 'src', rel), 'utf8');

/** The body of the first CSS rule whose selector is exactly `selector`. */
function rule(src: string, selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = src.match(new RegExp(`(?:^|[\\s}/])${esc}\\s*\\{([^}]*)\\}`, 'm'));
  if (!m) throw new Error(`no rule ${selector}`);
  return m[1];
}

const TOP = /env\(safe-area-inset-top/;
const LEFT = /env\(safe-area-inset-left/;
const RIGHT = /env\(safe-area-inset-right/;
const BOTTOM = /env\(safe-area-inset-bottom/;

describe('the skin keeps its content inside the safe area', () => {
  it('the full-window boxes pad the top, left and right insets', () => {
    for (const [file, selector] of [
      ['resonance/rz-shell.ts', ':host'],
      ['resonance/rz-switch-frame.ts', ':host'],
      ['standalone/standalone-home.ts', '.rz-home'],
    ] as const) {
      const body = rule(read(file), selector);
      expect(body, `${file} ${selector} is a fixed full-window box`).toMatch(/position:\s*fixed/);
      expect(body, `${file} ${selector}`).toMatch(TOP);
      expect(body, `${file} ${selector}`).toMatch(LEFT);
      expect(body, `${file} ${selector}`).toMatch(RIGHT);
      expect(body, `${file} ${selector} pads, so the inset keeps its background`).toMatch(/box-sizing:\s*border-box/);
    }
  });

  it('the bottom of the spaces list and the space panel clears the home indicator', () => {
    expect(rule(read('resonance/rz-space-list.ts'), 'footer')).toMatch(BOTTOM);
    expect(rule(read('resonance/rz-space-panel.ts'), ':host')).toMatch(BOTTOM);
  });

  it('the phone message on the Resonance home sits below the status bar', () => {
    expect(rule(read('standalone/standalone-home.ts'), '.rz-phone-message')).toMatch(TOP);
  });

  it("the call's room name under the skin starts below the status bar and a landscape cut-out", () => {
    const body = rule(read('room/room-view.ts'), ":host([skin='resonance']) .room-name");
    expect(body).toMatch(TOP);
    expect(body).toMatch(LEFT);
  });

  it("the Hearth's large image view keeps its frame and close button inside the safe area", () => {
    const body = rule(read('room/room-view.ts'), '.hearth-image-view');
    expect(body).toMatch(TOP);
    expect(body).toMatch(BOTTOM);
  });

  it('control: the classic room name is bottom-anchored and needs no top inset', () => {
    const body = rule(read('room/room-view.ts'), '.room-name');
    expect(body).toMatch(/bottom:\s*5px/);
    expect(body).not.toMatch(/\btop:/);
  });
});
