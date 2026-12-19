// @vitest-environment jsdom
/**
 * The opening overlay holds the sidebar too (it is busy, not clickable); the
 * frame's sidebar is click-through only until `interactive` is set.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '../rz-switch-frame';

const src = readFileSync(resolve(__dirname, '..', 'rz-switch-frame.ts'), 'utf8');

describe('rz-opening-overlay', () => {
  it('is aria-busy and shields the sidebar the overlay leaves uncovered', async () => {
    const el = document.createElement('rz-opening-overlay') as any;
    document.body.appendChild(el);
    await el.updateComplete;
    expect(el.getAttribute('aria-busy')).toBe('true');
    expect(el.shadowRoot.querySelector('.shield')).not.toBeNull();
    expect(src).toMatch(/\.shield\s*\{[^}]*left:\s*0;[^}]*width:\s*340px;[^}]*pointer-events:\s*auto/s);
    el.remove();
  });
});

describe('rz-switch-frame interactive', () => {
  it('the sidebar is click-through by default and clickable when interactive (control)', async () => {
    const el = document.createElement('rz-switch-frame') as any;
    document.body.appendChild(el);
    await el.updateComplete;
    expect(el.interactive).toBe(false);
    expect(el.hasAttribute('interactive')).toBe(false);
    el.interactive = true;
    await el.updateComplete;
    expect(el.hasAttribute('interactive')).toBe(true);
    expect(src).toMatch(/rz-space-list\s*\{\s*pointer-events:\s*none;\s*\}/);
    expect(src).toMatch(/:host\(\[interactive\]\) rz-space-list\s*\{\s*pointer-events:\s*auto/);
    el.remove();
  });
});
