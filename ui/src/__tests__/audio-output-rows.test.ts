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

  // WebKitGTK has no setSinkId. Where such an engine still lists outputs,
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

// WKWebView accepts `setSinkId` only inside a user gesture (probed
// 2026-12-26). A tile that mounts after the choice is refused on the render
// that mounts it, so the view applies the output again on the next gesture.
describe('an element that appears after the choice takes its sink at the next gesture', () => {
  /** An element as WebKit has it: the sink is taken only while `inGesture`. */
  function gestureGatedElement(state: { inGesture: boolean }) {
    const t = {
      sinkId: '',
      refused: 0,
      setSinkId: async (id: string) => {
        if (!state.inGesture) {
          t.refused += 1;
          throw new Error('NotAllowedError: A user gesture is required');
        }
        t.sinkId = id;
      },
    };
    return t;
  }

  function mounted() {
    const el = makeRoomView({ outputId: 'spk-2' });
    el.streamsStore.disconnect = vi.fn();
    el.streamsStore.setSpeakerTracking = vi.fn();
    el.streamsStore.setPlaybackProbe = vi.fn();
    const state = { inGesture: false };
    const late = gestureGatedElement(state);
    el._joinAudio = late;
    el._leaveAudio = undefined;
    // The real connectedCallback arms the listeners. It also enables
    // updating, which would render against this fake store, so the render
    // is stubbed on this instance (as in room-view-quit.test.ts).
    el.scheduleUpdate = async () => {};
    el._syncHearthUnread = () => {};
    el.connectedCallback();
    const gesture = (type: string) => {
      state.inGesture = true;
      document.dispatchEvent(new Event(type));
      state.inGesture = false;
    };
    return { el, late, gesture };
  }

  it('refused on the render with no gesture (the control), applied on the next pointerdown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { el, late, gesture } = mounted();
    el._applyAudioOutput(); // what `updated()` runs after the tile mounts
    await Promise.resolve();
    await Promise.resolve();
    expect(late.refused).toBe(1);
    expect(late.sinkId).toBe('');

    gesture('pointerdown');
    await Promise.resolve();
    expect(late.sinkId).toBe('spk-2');
    el.disconnectedCallback();
    warn.mockRestore();
  });

  it.each(['keydown', 'touchend'])('a %s does the same, and disconnect removes the listeners', async type => {
    const { el, late, gesture } = mounted();
    gesture(type);
    await Promise.resolve();
    expect(late.sinkId).toBe('spk-2');

    el.disconnectedCallback();
    el._audioOutputId = { value: 'spk-3' };
    gesture('pointerdown');
    gesture('keydown');
    gesture('touchend');
    await Promise.resolve();
    expect(late.sinkId).toBe('spk-2'); // unchanged: removed
  });

  it('a reconnected element listens again (Lit DOM reuse), with one listener per event', async () => {
    const { el, late, gesture } = mounted();
    el.disconnectedCallback();
    el.connectedCallback();
    el.connectedCallback(); // a second arm adds nothing
    const spy = vi.spyOn(el, '_applyAudioOutput');
    gesture('pointerdown');
    await Promise.resolve();
    expect(late.sinkId).toBe('spk-2');
    expect(spy).toHaveBeenCalledTimes(1);
    el.disconnectedCallback();
  });
});
