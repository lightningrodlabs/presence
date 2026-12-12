// @vitest-environment jsdom
/**
 * `saveJsonFile` (utils.ts): the stand-alone app saves through its host,
 * because Tauri refuses the `data:` navigation a browser download uses
 * (field report 2026-12-09). Moss keeps the browser download.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveJsonFile } from '../utils';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('saveJsonFile', () => {
  it('saves through the host when it has a save, and makes no data: link', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const saveTextFile = vi.fn(async () => '/home/u/Downloads/a.json');
    await saveJsonFile({ saveTextFile }, 'a.json', '{}');
    expect(saveTextFile).toHaveBeenCalledWith('a.json', '{}');
    expect(click).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith('Saved /home/u/Downloads/a.json');
  });

  it('rejects when the host cannot save, so the caller keeps its data', async () => {
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    const saveTextFile = vi.fn(async () => {
      throw new Error('disk full');
    });
    await expect(saveJsonFile({ saveTextFile }, 'a.json', '{}')).rejects.toThrow('disk full');
  });

  it('downloads through the page on a host without a save (Moss)', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await saveJsonFile({}, 'a.json', '{"x":1}');
    expect(click).toHaveBeenCalledTimes(1);
    const a = click.mock.instances[0] as unknown as HTMLAnchorElement;
    expect(a.getAttribute('download')).toBe('a.json');
    expect(a.getAttribute('href')).toMatch(/^data:text\/json/);
  });
});
