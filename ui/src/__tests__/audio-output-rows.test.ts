// @vitest-environment jsdom
/**
 * The audio output rows of the mic menu and the sink application on the
 * view's media elements. room-view has no full jsdom mount harness (see
 * view-teardown-symmetry.test.ts's standing rationale), so these pins
 * drive the template method and the apply method directly on a constructed
 * element with a fake store — the intent-diff-surfaces style.
 */
import { describe, it, expect, vi } from 'vitest';

import { render } from 'lit';
import '../room/room-view';

const DEVICES = [
  { kind: 'audiooutput', deviceId: 'default', label: 'Default - Speakers' },
  { kind: 'audiooutput', deviceId: 'spk-2', label: 'Headset' },
];

function makeRoomView(overrides?: { devices?: unknown[]; outputId?: string; sinkSupported?: boolean; hostRoutes?: boolean }): any {
  const el = document.createElement('room-view') as any;
  el.streamsStore = { changeAudioOutput: vi.fn(), hostRoutesAudioOutput: overrides?.hostRoutes ?? false };
  // The StoreSubscriber fields read only `.value`; overwrite them with
  // plain value holders (never mounted, so they never subscribed).
  el._audioOutputDevices = { value: overrides?.devices ?? DEVICES };
  el._audioOutputId = { value: overrides?.outputId };
  // Read once from the engine at construction; jsdom has no setSinkId.
  el._audioSinkSupported = overrides?.sinkSupported ?? true;
  return el;
}

function renderRows(overrides?: Parameters<typeof makeRoomView>[0]) {
  const el = makeRoomView(overrides);
  const host = document.createElement('div');
  render(el._renderAudioOutputRows(), host);
  const rows = Array.from(host.querySelectorAll('.audio-output')) as HTMLElement[];
  const checked = rows.filter(
    r => !(r.querySelector('.row > div') as HTMLElement).style.color
  );
  return { el, host, rows, checked };
}

describe('the mic menu offers the audio output devices', () => {
  it('one row per audiooutput device under an "Audio Output" title', () => {
    const { host, rows } = renderRows();
    expect(host.textContent).toContain('Audio Output');
    expect(rows.map(r => r.textContent?.trim().replace(/\s+/g, ' '))).toEqual([
      '✓ Default - Speakers',
      '✓ Headset',
    ]);
  });

  it('no selection checks the "default" device; a selection checks that device', () => {
    expect(renderRows().checked.map(r => r.textContent?.includes('Default'))).toEqual([true]);
    const { checked } = renderRows({ outputId: 'spk-2' });
    expect(checked).toHaveLength(1);
    expect(checked[0].textContent).toContain('Headset');
  });

  it('a click is the one gesture onto StreamsStore.changeAudioOutput', () => {
    const { el, rows } = renderRows();
    rows[1].click();
    expect(el.streamsStore.changeAudioOutput).toHaveBeenCalledWith('spk-2');
  });

  // WebKit has no setSinkId. Where such an engine still lists outputs,
  // the rows would move the checkmark and nothing else.
  it('an engine that cannot set the sink → no section, even when outputs are listed', () => {
    const { host, rows } = renderRows({ sinkSupported: false });
    expect(rows).toHaveLength(0);
    expect(host.textContent?.trim()).toBe('');
  });

  it('the element reads the engine once: jsdom, which has no setSinkId, is unsupported', () => {
    expect((document.createElement('room-view') as any)._audioSinkSupported).toBe(false);
  });

  it('no enumerated outputs (WebKitGTK, Firefox) → no section at all', () => {
    const { host } = renderRows({ devices: [] });
    expect(host.textContent?.trim()).toBe('');
  });
});

describe('_applyAudioOutput routes the chimes through the chosen sink', () => {
  function sinkTarget() {
    const t = { sinkId: '', calls: [] as string[], setSinkId: async (id: string) => void t.calls.push(id) };
    return t;
  }

  it('both chime elements get the selected sink; unchanged ones are skipped on the next pass', () => {
    const el = makeRoomView({ outputId: 'spk-2' });
    el._joinAudio = sinkTarget();
    el._leaveAudio = sinkTarget();
    el._applyAudioOutput();
    expect(el._joinAudio.calls).toEqual(['spk-2']);
    expect(el._leaveAudio.calls).toEqual(['spk-2']);
    el._joinAudio.sinkId = 'spk-2';
    el._leaveAudio.sinkId = 'spk-2';
    el._applyAudioOutput();
    expect(el._joinAudio.calls).toEqual(['spk-2']);
  });

  it('with no selection the chimes stay on the default sink (negative control)', () => {
    const el = makeRoomView();
    el._joinAudio = sinkTarget();
    el._leaveAudio = sinkTarget();
    el._applyAudioOutput();
    expect(el._joinAudio.calls).toEqual([]);
  });
});

describe('a host that routes the sound (the stand-alone app on Linux)', () => {
  it('renders the rows on an engine with no setSinkId', () => {
    const { rows } = renderRows({ sinkSupported: false, hostRoutes: true });
    expect(rows.length).toBe(2);
  });

  it('negative control: no host routing and no setSinkId renders no rows', () => {
    const { rows } = renderRows({ sinkSupported: false, hostRoutes: false });
    expect(rows.length).toBe(0);
  });
});
