// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from 'lit';
import { rzIcon } from '../icon';

describe('rzIcon', () => {
  it('renders one svg with the design stroke and drawn children', () => {
    const el = document.createElement('div');
    render(rzIcon('hash', 20), el);
    const svgs = el.querySelectorAll('svg');
    expect(svgs.length).toBe(1);
    const s = svgs[0];
    expect(s.getAttribute('width')).toBe('20');
    expect(s.getAttribute('stroke-width')).toBe('1.8');
    expect(s.getAttribute('stroke')).toBe('currentColor');
    expect(s.getAttribute('aria-hidden')).toBe('true');
    // hash is drawn with <line>, others with <path>: any drawn child counts
    expect(s.querySelectorAll('path, line').length).toBeGreaterThan(0);
    const p = document.createElement('div');
    render(rzIcon('phone', 16), p);
    expect(p.querySelectorAll('svg path').length).toBeGreaterThan(0);
  });
});
