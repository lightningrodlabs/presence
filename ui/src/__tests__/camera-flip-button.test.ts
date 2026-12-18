// @vitest-environment jsdom
/**
 * The front/back camera button on the self-view thumbnail
 * (`RoomView._renderCameraFlipButton`, `showCameraFlip`).
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from 'lit';
import { readFileSync } from 'fs';
import { join } from 'path';

vi.mock('../room/logs-graph', () => ({}));

import '../room/room-view';

function makeView(opts: { phone?: boolean; cameras?: number; cameraOn?: boolean } = {}) {
  const el = document.createElement('room-view') as any;
  el.requestUpdate = vi.fn();
  el._phone = opts.phone ?? true;
  el.streamsStore = { flipCamera: vi.fn(async () => true) };
  Object.defineProperty(el, '_cameraOn', { get: () => opts.cameraOn ?? true });
  el._videoInputDevices = { value: Array.from({ length: opts.cameras ?? 2 }, () => ({})) };
  return el;
}

function button(el: any): HTMLButtonElement | null {
  const host = document.createElement('div');
  render(el._renderCameraFlipButton(), host);
  return host.querySelector('button.camera-flip');
}

describe('the camera flip button', () => {
  it('renders on a phone with the camera on and two cameras', () => {
    expect(button(makeView())).not.toBeNull();
  });

  it.each([
    ['not a phone', { phone: false }],
    ['one camera', { cameras: 1 }],
    ['camera off', { cameraOn: false }],
  ])('does not render: %s', (_n, opts) => {
    expect(button(makeView(opts))).toBeNull();
  });

  it('flips the camera on click, and a press on it does not reach the thumbnail drag', async () => {
    const el = makeView();
    const b = button(el)!;
    const parentDown = vi.fn();
    const parent = document.createElement('div');
    parent.addEventListener('pointerdown', parentDown);
    parent.appendChild(b);
    b.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(parentDown).not.toHaveBeenCalled();
    b.click();
    await Promise.resolve();
    expect(el.streamsStore.flipCamera).toHaveBeenCalledTimes(1);
  });

  it('is rendered in the thumbnail only (source pin)', () => {
    const src = readFileSync(join(__dirname, '../room/room-view.ts'), 'utf8');
    expect(src).toContain(
      "${selfPlacement === 'thumbnail' ? this._renderCameraFlipButton() : html``}",
    );
  });
});
