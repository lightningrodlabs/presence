// @vitest-environment jsdom
/**
 * On Android the mic menu's input list is the one audio choice ("Audio
 * via"), because the WebView lists call routes (speakerphone, earpiece) as
 * inputs and a route moves the sound out too; the output section is not
 * shown. Elsewhere the menu keeps "Audio Input Source" and the output rows.
 */
import { describe, it, expect, vi } from 'vitest';

import { render } from 'lit';
import '../room/room-view';
import { decideAudioMenuLayout } from '../room/audio-menu-policy';

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36';
const LINUX_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

describe('decideAudioMenuLayout', () => {
  it.each([
    [ANDROID_UA, 'unified'],
    [LINUX_UA, 'split'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15', 'split'],
    ['', 'split'],
  ])('%s → %s', (ua, kind) => {
    expect(decideAudioMenuLayout(ua).kind).toBe(kind);
  });
});

function menuText(userAgent: string) {
  const el = document.createElement('room-view') as any;
  el.streamsStore = { canCaptureAudioSources: false, changeAudioInput: vi.fn() };
  el._audioMenuLayout = decideAudioMenuLayout(userAgent);
  // Read once from the engine at construction; jsdom has no setSinkId.
  el._audioSinkSupported = true;
  el._audioInputDevices = {
    value: [
      { kind: 'audioinput', deviceId: 'default', label: '' },
      { kind: 'audioinput', deviceId: 'spk', label: 'Speakerphone' },
    ],
  };
  el._audioInputId = { value: undefined };
  el._audioOutputDevices = {
    value: [{ kind: 'audiooutput', deviceId: 'default', label: '' }],
  };
  el._audioOutputId = { value: undefined };
  const host = document.createElement('div');
  render(el._renderAudioSourcesMenu(), host);
  return host.textContent!.replace(/\s+/g, ' ');
}

describe('the mic menu by layout', () => {
  it('Android: "Audio via", a "Default" row, no output section', () => {
    const text = menuText(ANDROID_UA);
    expect(text).toContain('Audio via');
    expect(text).not.toContain('Audio Input Source');
    expect(text).not.toContain('Audio Output');
    expect(text).toContain('✓ Default');
    expect(text).not.toContain('Default microphone');
    expect(text).toContain('Speakerphone');
  });

  it('elsewhere: "Audio Input Source" and the output section', () => {
    const text = menuText(LINUX_UA);
    expect(text).toContain('Audio Input Source');
    expect(text).toContain('Audio Output');
    expect(text).toContain('Default microphone');
    expect(text).not.toContain('Audio via');
  });
});
