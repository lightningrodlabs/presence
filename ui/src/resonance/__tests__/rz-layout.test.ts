// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { LitElement } from 'lit';
import { RZ_PHONE_MAX_WIDTH_PX, RzLayoutController, decideRzLayout } from '../rz-layout';

class Probe extends LitElement {
  rz = new RzLayoutController(this, { reflect: true });
}
customElements.define('rz-layout-probe', Probe);

const setWidth = (w: number) => {
  (window as any).innerWidth = w;
  window.dispatchEvent(new Event('resize'));
};

afterEach(() => setWidth(1024));

describe('decideRzLayout', () => {
  it.each([
    [899, 'phone'],
    [RZ_PHONE_MAX_WIDTH_PX, 'desktop'],
    [901, 'desktop'],
    [390, 'phone'],
  ])('%i px is %s', (w, expected) => {
    expect(decideRzLayout(w)).toBe(expected);
  });
});

describe('RzLayoutController', () => {
  it('follows the window width and reflects it', async () => {
    const el = new Probe();
    document.body.appendChild(el);
    expect(el.rz.layout).toBe('desktop');
    expect(el.getAttribute('layout')).toBe('desktop');
    setWidth(400);
    expect(el.rz.layout).toBe('phone');
    expect(el.getAttribute('layout')).toBe('phone');
    el.remove();
  });

  it('stops listening once disconnected (control)', () => {
    const el = new Probe();
    document.body.appendChild(el);
    el.remove();
    setWidth(400);
    expect(el.rz.layout).toBe('desktop');
  });
});
