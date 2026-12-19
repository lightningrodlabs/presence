// @vitest-environment jsdom
/**
 * A `<presence-app>` whose load throws (under the skin) reports ready, so
 * the root's opening overlay ends, and its frame's sidebar takes clicks.
 * Control: a classic app, and a load that succeeds, do neither.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../room/logs-graph', () => ({}));

import '../../presence-app';
import '../rz-switch-frame';
import { SKIN_KEY } from '../skin';

const mounted: HTMLElement[] = [];
afterEach(() => {
  for (const el of mounted.splice(0)) el.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

async function mountApp(skin: boolean, failing: boolean) {
  if (skin) window.localStorage.setItem(SKIN_KEY, 'resonance');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const el = document.createElement('presence-app') as any;
  el.host = {
    kind: 'standalone',
    view: { type: 'main' },
    appClient: {},
    profiles: {},
    spaces: { list: async () => [], current: 'presence-a', open: async () => {} },
  };
  el._ensureCloudflareTurn = () => {};
  el.updateRoomLists = failing ? async () => { throw new Error('boom'); } : () => new Promise(() => {});
  const ready = vi.fn();
  el.addEventListener('presence-ready', ready);
  document.body.appendChild(el);
  mounted.push(el);
  await el.updateComplete;
  await new Promise(r => setTimeout(r, 0));
  await el.updateComplete;
  return { el, ready };
}

describe('presence-app load failure', () => {
  it('skin on: a failed load reports ready and its frame is clickable', async () => {
    const { el, ready } = await mountApp(true, true);
    expect(el._loadFailed).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(el.shadowRoot.querySelector('rz-switch-frame').interactive).toBe(true);
  });
  it('control: a load still running reports nothing and its frame is click-through', async () => {
    const { el, ready } = await mountApp(true, false);
    expect(ready).not.toHaveBeenCalled();
    expect(el.shadowRoot.querySelector('rz-switch-frame').interactive).toBe(false);
  });
  it('control: classic reports nothing on failure', async () => {
    const { ready } = await mountApp(false, true);
    expect(ready).not.toHaveBeenCalled();
  });
});
