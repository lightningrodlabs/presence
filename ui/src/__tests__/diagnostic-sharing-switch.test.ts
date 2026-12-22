// @vitest-environment jsdom
/**
 * The lobby settings row for diagnostic sharing (`presence-app.ts`,
 * `_renderDiagnosticSharingRow`): its state is the one read
 * (`readDiagnosticSharing`), with the host's default, and a toggle writes
 * the stored choice. The lobby's own load is stubbed out.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { PageView } from '../presence-app';
import { DIAGNOSTIC_SHARING_KEY } from '../diagnostic-sharing';

async function mountSettings(kind: 'moss' | 'standalone', extra: Record<string, unknown> = {}) {
  const el = document.createElement('presence-app') as any;
  el.host = { kind, view: { type: 'main' }, appClient: {}, profiles: {}, ...extra };
  el.firstUpdated = () => {};
  el._pageView = PageView.Home;
  el._showSettings = true;
  document.body.appendChild(el);
  await el.updateComplete;
  return el;
}

function row(el: any) {
  return el.shadowRoot.querySelector('.diagnostic-sharing-row toggle-switch') as any;
}

afterEach(() => {
  window.localStorage.removeItem(DIAGNOSTIC_SHARING_KEY);
  document.body.innerHTML = '';
});

describe('the diagnostic sharing switch', () => {
  it('is off by default in Moss', async () => {
    const el = await mountSettings('moss');
    expect(row(el)).not.toBeNull();
    expect(row(el).toggleState).toBe(false);
  });

  it('is on by default in the stand-alone app', async () => {
    const el = await mountSettings('standalone');
    expect(row(el).toggleState).toBe(true);
  });

  it('a toggle stores the choice, and the row shows it', async () => {
    const el = await mountSettings('moss');
    row(el).dispatchEvent(new CustomEvent('toggle-on'));
    await el.updateComplete;
    expect(window.localStorage.getItem(DIAGNOSTIC_SHARING_KEY)).toBe('on');
    expect(row(el).toggleState).toBe(true);
    row(el).dispatchEvent(new CustomEvent('toggle-off'));
    await el.updateComplete;
    expect(window.localStorage.getItem(DIAGNOSTIC_SHARING_KEY)).toBe('off');
    expect(row(el).toggleState).toBe(false);
  });

  it('the log folder button shows only on a host that can open it, and calls it', async () => {
    const opened: string[] = [];
    const el = await mountSettings('standalone', { openLogFolder: async () => void opened.push('x') });
    const button = el.shadowRoot.querySelector('.open-log-folder') as HTMLButtonElement;
    button.click();
    expect(opened).toEqual(['x']);
    el.remove();
    const plain = await mountSettings('standalone');
    expect(plain.shadowRoot.querySelector('.open-log-folder')).toBeNull();
  });
});
