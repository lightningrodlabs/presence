// @vitest-environment jsdom
/**
 * The share code dialog (`lobby/share-code-dialog.ts`): the code it shows
 * decodes to the provisioned cell and the host's answers; a host with no
 * bootstrap URL shows the refusal and no code; the copy button goes through
 * the `writeText` seam.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CellType, encodeHashToBase64 } from '@holochain/client';
import '../lobby/share-code-dialog';
import type { ShareCodeDialog } from '../lobby/share-code-dialog';
import { decodeShareCode } from '../share-code';

const dna = new Uint8Array(39).fill(3);
const agent = new Uint8Array(39).fill(4);
const appInfo: any = {
  cell_info: {
    presence: [
      { type: CellType.Provisioned, value: { cell_id: [dna, agent], dna_modifiers: { network_seed: 'seed-1' } } },
    ],
  },
};

type FakeHost = {
  spaceName: () => Promise<string | undefined>;
  bootstrapUrl: () => Promise<string | undefined>;
  relayUrl?: () => Promise<string | undefined>;
};

const settle = async (el: ShareCodeDialog) => {
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 0));
    await el.updateComplete;
  }
};

async function mount(
  host: FakeHost,
  writeText?: (t: string) => Promise<void>,
  info: any = appInfo,
): Promise<ShareCodeDialog> {
  const el = document.createElement('share-code-dialog') as ShareCodeDialog;
  el.host = host;
  el.appInfo = info;
  if (writeText) el.writeText = writeText;
  document.body.appendChild(el);
  await settle(el);
  return el;
}

const q = (el: ShareCodeDialog, sel: string) => el.shadowRoot!.querySelector(sel);
const codeText = (el: ShareCodeDialog) => q(el, '.code-text')?.textContent?.trim() ?? '';

afterEach(() => {
  document.body.innerHTML = '';
});

const goodHost: FakeHost = {
  spaceName: async () => 'Team',
  bootstrapUrl: async () => 'https://boot',
};

describe('share-code-dialog', () => {
  it('shows a code that decodes to the cell, the name and the bootstrap url', async () => {
    const el = await mount(goodHost);
    const r = decodeShareCode(codeText(el));
    expect(r).toEqual({
      ok: true,
      code: { v: 1, seed: 'seed-1', dnaHash: encodeHashToBase64(dna), name: 'Team', bootstrapUrl: 'https://boot' },
    });
    expect(q(el, '.qr svg')).not.toBeNull();
    expect(el.shadowRoot!.textContent).toContain('Anyone with this code can join this space.');
  });

  it('puts the relay url in the code when the host has one', async () => {
    const el = await mount({ ...goodHost, relayUrl: async () => 'https://relay' });
    const r = decodeShareCode(codeText(el));
    expect(r.ok && r.code.relayUrl).toBe('https://relay');
  });

  it('a host with no bootstrap url shows the refusal and no code', async () => {
    const el = await mount({ ...goodHost, bootstrapUrl: async () => undefined });
    expect(el.shadowRoot!.textContent).toContain('This host does not report its network address');
    expect(q(el, '.code-text')).toBeNull();
    expect(q(el, '.qr')).toBeNull();
    expect(q(el, '.copy-btn')).toBeNull();
  });

  it('copy writes the code text to the seam and shows Copied', async () => {
    const writeText = vi.fn(async (_t: string) => {});
    const el = await mount(goodHost, writeText);
    (q(el, '.copy-btn') as HTMLElement).click();
    await settle(el);
    expect(writeText).toHaveBeenCalledWith(codeText(el));
    expect(q(el, '.copy-btn')!.textContent).toContain('Copied');
  });

  it('a refused clipboard shows "Could not copy" and does not throw', async () => {
    const el = await mount(goodHost, async () => {
      throw new Error('denied');
    });
    (q(el, '.copy-btn') as HTMLElement).click();
    await settle(el);
    expect(q(el, '.copy-btn')!.textContent).toContain('Could not copy');
  });

  it('a code too long for a QR shows the text and the copy button without one', async () => {
    const el = await mount({ ...goodHost, spaceName: async () => 'x'.repeat(80), bootstrapUrl: async () => 'https://' + 'a'.repeat(3500) });
    expect(codeText(el).startsWith('presence:')).toBe(true);
    expect(q(el, '.qr svg')).toBeNull();
    expect(q(el, '.copy-btn')).not.toBeNull();
  });

  it('an app with no provisioned cell shows the refusal copy', async () => {
    const el = await mount(goodHost, undefined, { cell_info: { presence: [] } });
    expect(q(el, '.code-text')).toBeNull();
    expect(el.shadowRoot!.textContent).toContain('no space to share');
  });

  it('a load that settles after disconnect writes nothing', async () => {
    let release!: (v: string) => void;
    const el = document.createElement('share-code-dialog') as ShareCodeDialog;
    el.host = { ...goodHost, bootstrapUrl: () => new Promise<string>(r => (release = r)) };
    el.appInfo = appInfo;
    document.body.appendChild(el);
    el.remove();
    release('https://boot');
    await settle(el);
    expect((el as any)._state.kind).toBe('loading');
  });
});

describe('the lobby entry', () => {
  it('presence-app labels the header entry and hands the dialog the app info', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(`${process.cwd()}/src/presence-app.ts`, 'utf8');
    expect(src).toContain("msg('Invite to the stand-alone app')");
    expect(src).toContain('<share-code-dialog');
    expect(src).toContain('.appInfo=${this._shareInfo.appInfo}');
  });

  it('the dialog is titled with the same label', async () => {
    const el = await mount(goodHost);
    expect(q(el, 'sl-dialog')!.getAttribute('label')).toBe('Invite to the stand-alone app');
  });
});
