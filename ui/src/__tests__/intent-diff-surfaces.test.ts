// @vitest-environment jsdom
/**
 * Task 6 — the intent-diff UX surfaces (buttons, tile copy, carrier
 * banner). room-view has no full jsdom mount harness (see
 * view-teardown-symmetry.test.ts's standing rationale), so these pins
 * drive the render-authority methods the template consumes directly on a
 * constructed element with a fake store — the same style as the
 * screen-share-maximize-key and idToLayout pins.
 *
 * The pure decisions (`describeIntentDiffs`, `describePeerTile`)
 * are table-tested in intent-diff-policy.test.ts; here we pin that
 * room-view derives the button on/off from `localIntent`, badges from the
 * store's `intentDiffs`, the tile copy from the policy authority, and the
 * banner from the carrier diff — and that the copy strings live in exactly
 * one source file.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// logs-graph pulls plotly.js, which does not survive jsdom import; see
// view-teardown-symmetry.test.ts for the standing rationale.
vi.mock('../room/logs-graph', () => ({}));

import { render } from 'lit';
import '../room/room-view';
import type { IntentDiff } from '../intent-diff-policy';
import type { SystemAudioRequestDecision } from '../mic-output-policy';
import type { PeerTileState } from '../peer-tile-policy';

type FakeStore = {
  clock: { now: () => number };
  peerTileFor: (p: string) => PeerTileState;
  disconnect: ReturnType<typeof vi.fn>;
  systemAudioRequest: SystemAudioRequestDecision;
  canShareScreen?: boolean;
  systemAudioOn: () => Promise<void>;
  systemAudioOff: () => void;
  micSource: { lifecycle: { state: string } };
};

const TILE_QUIET: PeerTileState = {
  background: 'avatar', audio: 'live', quality: 'unknown',
  statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false,
};

function makeRoomView(overrides?: {
  intent?: unknown;
  diffs?: IntentDiff[];
  now?: number;
  tile?: PeerTileState;
  systemAudioRequest?: SystemAudioRequestDecision;
  systemAudio?: { label: string; canExcludeSelf: boolean } | null;
  micLifecycle?: string;
}): any {
  const el = document.createElement('room-view') as any;
  const store: FakeStore = {
    clock: { now: () => overrides?.now ?? 0 },
    peerTileFor: () => overrides?.tile ?? TILE_QUIET,
    disconnect: vi.fn(),
    systemAudioRequest: overrides?.systemAudioRequest ?? { ok: true },
    systemAudioOn: vi.fn(async () => {}),
    systemAudioOff: vi.fn(),
    micSource: { lifecycle: { state: overrides?.micLifecycle ?? 'live' } },
  };
  el.streamsStore = store;
  // The StoreSubscriber fields read only `.value`; overwrite them with
  // plain value holders (never mounted, so they never subscribed).
  el._localIntent = { value: overrides?.intent };
  el._intentDiffs = { value: overrides?.diffs ?? [] };
  el._systemAudio = { value: overrides?.systemAudio ?? null };
  return el;
}

const INTENT = (
  mic: { wanted: boolean; muted: boolean; includeSystemAudio: boolean },
  cameraWanted: boolean
) => ({
  mic,
  camera: { wanted: cameraWanted },
  screenShare: { wanted: false },
  webrtc: { enabled: true, disabledWith: new Set() },
});

describe('toggle buttons render intent (surface 1)', () => {
  it('mic on = wanted && !muted; camera on = wanted', () => {
    const on = makeRoomView({
      intent: INTENT({ wanted: true, muted: false, includeSystemAudio: false }, true),
    });
    expect(on._micOn).toBe(true);
    expect(on._cameraOn).toBe(true);

    const muted = makeRoomView({
      intent: INTENT({ wanted: true, muted: true, includeSystemAudio: false }, false),
    });
    expect(muted._micOn).toBe(false);
    expect(muted._cameraOn).toBe(false);
  });

  it('an undefined intent (pre-subscription) reads as off, never throws', () => {
    const el = makeRoomView({ intent: undefined });
    expect(el._micOn).toBe(false);
    expect(el._cameraOn).toBe(false);
  });
});

describe('toggle-button badge tracks the matching diff (surface 1)', () => {
  const micPending: IntentDiff = {
    scope: 'mic',
    severity: 'pending',
    since: 0,
    reason: 'mic-failed',
    copy: 'Microphone unavailable — retrying…',
  };
  const micFailed: IntentDiff = {
    scope: 'mic',
    severity: 'failed',
    since: 0,
    reason: 'mic-attempts-exhausted',
    copy: 'Microphone unavailable',
  };

  it('a pending mic diff → pulsing badge class and title = the diff copy', () => {
    const el = makeRoomView({ diffs: [micPending] });
    expect(el._badgeClassFor('mic')).toBe('intent-badge intent-badge-pending');
    expect(el._intentDiff('mic')?.copy).toBe('Microphone unavailable — retrying…');
  });

  it('a failed mic diff → static red badge class', () => {
    const el = makeRoomView({ diffs: [micFailed] });
    expect(el._badgeClassFor('mic')).toBe('intent-badge intent-badge-failed');
  });

  it('no diff → no badge class and an empty title', () => {
    const el = makeRoomView({ diffs: [] });
    expect(el._badgeClassFor('mic')).toBe('');
    expect(el._badgeClassFor('camera')).toBe('');
    expect(el._intentDiff('mic')).toBeUndefined();
  });

  it('a mic diff does not badge the camera button', () => {
    const el = makeRoomView({ diffs: [micPending] });
    expect(el._badgeClassFor('camera')).toBe('');
  });
});

describe('the "Include audio from…" row renders the store\'s one request gate', () => {
  // Rendered into a detached container: the row is a template method, and
  // its disabled/title states come from `streamsStore.systemAudioRequest`
  // (`decideSystemAudioRequest`), the same decision `systemAudioOn` refuses
  // on — so this is what fails if the row stops reading it.
  function renderRow(overrides: Parameters<typeof makeRoomView>[0]) {
    const el = makeRoomView(overrides);
    const host = document.createElement('div');
    render(el._renderSystemAudioRow(), host);
    const row = host.querySelector('.audio-source') as HTMLElement;
    return { el, row };
  }

  it('the picker is up → disabled, and the row says so in its own text', () => {
    const { row } = renderRow({ systemAudioRequest: { ok: false, reason: 'request-pending' } });
    expect(row.classList.contains('disabled')).toBe(true);
    expect(row.textContent).toContain('Choosing sources…');
  });

  it('no host seam → disabled (the row is not rendered at all in that case, but the gate agrees)', () => {
    const { row } = renderRow({ systemAudioRequest: { ok: false, reason: 'no-seam' } });
    expect(row.classList.contains('disabled')).toBe(true);
  });

  it('request ok → enabled, offering the picker; a click is the on gesture', async () => {
    const { el, row } = renderRow({ systemAudioRequest: { ok: true } });
    expect(row.classList.contains('disabled')).toBe(false);
    expect(row.textContent).toContain('Include audio from…');
    row.click();
    await Promise.resolve();
    expect(el.streamsStore.systemAudioOn).toHaveBeenCalledTimes(1);
    expect(el.streamsStore.systemAudioOff).not.toHaveBeenCalled();
  });

  it('a disabled row swallows the click', async () => {
    const { el, row } = renderRow({ systemAudioRequest: { ok: false, reason: 'request-pending' } });
    row.click();
    await Promise.resolve();
    expect(el.streamsStore.systemAudioOn).not.toHaveBeenCalled();
  });

  it('the host cannot capture on this machine → disabled, the row says why in its own text, and a click is swallowed', async () => {
    const { el, row } = renderRow({
      systemAudioRequest: { ok: false, reason: 'host-refused', hostRefused: 'unsupported' },
    });
    expect(row.classList.contains('disabled')).toBe(true);
    expect(row.textContent).toContain('This computer cannot capture audio from other apps');
    expect(row.textContent).not.toContain('Include audio from…');
    row.click();
    await Promise.resolve();
    expect(el.streamsStore.systemAudioOn).not.toHaveBeenCalled();
  });

  it('a click the host refuses reopens the mic menu, so the refusal is in view without a second look', async () => {
    for (const refused of [
      { ok: false, reason: 'host-refused', hostRefused: 'unsupported' },
      { ok: true, hostRefused: 'disabled' },
    ] as SystemAudioRequestDecision[]) {
      const { el, row } = renderRow({ systemAudioRequest: { ok: true } });
      el._showAudioSources = true;
      el.streamsStore.systemAudioOn = vi.fn(async () => { el.streamsStore.systemAudioRequest = refused; });
      row.click();
      await vi.waitFor(() => expect(el.streamsStore.systemAudioOn).toHaveBeenCalledTimes(1));
      await new Promise(r => setTimeout(r, 0));
      expect(el._showAudioSources).toBe(true);
    }
  });

  it('negative control: a click that ends in a cancel or a grant leaves the menu closed', async () => {
    const { el, row } = renderRow({ systemAudioRequest: { ok: true } });
    el._showAudioSources = true;
    row.click();
    await vi.waitFor(() => expect(el.streamsStore.systemAudioOn).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 0));
    expect(el._showAudioSources).toBe(false);
  });

  it('Audio Sources is off in Moss → enabled, the row says so, and a click retries', async () => {
    const { el, row } = renderRow({ systemAudioRequest: { ok: true, hostRefused: 'disabled' } });
    expect(row.classList.contains('disabled')).toBe(false);
    expect(row.textContent).toContain('Audio Sources is off in Moss');
    row.click();
    await Promise.resolve();
    expect(el.streamsStore.systemAudioOn).toHaveBeenCalledTimes(1);
  });

  it('active → enabled whatever the gate says (the store reports already-active), label carries the source and the echo note; a click is the off gesture', async () => {
    const { el, row } = renderRow({
      systemAudioRequest: { ok: false, reason: 'already-active' },
      systemAudio: { label: 'Firefox', canExcludeSelf: false },
    });
    expect(row.classList.contains('disabled')).toBe(false);
    expect(row.textContent).toContain('Including: Firefox');
    expect(row.textContent).toContain('(may echo)');
    row.click();
    await Promise.resolve();
    expect(el.streamsStore.systemAudioOff).toHaveBeenCalledTimes(1);
  });
});

describe('the screen-share toolbar button renders only on a host that can acquire a screen', () => {
  function renderButton(canShareScreen: boolean): HTMLElement {
    const el = makeRoomView();
    el.streamsStore.canShareScreen = canShareScreen;
    el._myModuleStates = { value: {} };
    const host = document.createElement('div');
    render(el._renderScreenShareToolbarButton(), host);
    return host;
  }

  it('no host seam (canShareScreen false) → no button', () => {
    expect(renderButton(false).querySelector('.toggle-btn')).toBeNull();
  });

  it('negative control: canShareScreen true → the Share Screen button renders', () => {
    const host = renderButton(true);
    expect(host.querySelector('.toggle-btn')).not.toBeNull();
    expect(host.querySelector('sl-tooltip')?.getAttribute('content')).toBe('Share Screen');
  });
});

describe('the room-level notice that audio is still going out with the mic off', () => {
  const MIC = (wanted: boolean, muted: boolean) => ({ wanted, muted, includeSystemAudio: true });

  it('muted while including → the notice names the source', () => {
    const el = makeRoomView({
      intent: INTENT(MIC(true, true), false),
      systemAudio: { label: 'Spotify', canExcludeSelf: true },
    });
    expect(el._systemAudioNoticeText()).toBe('Microphone off — still sending audio from Spotify');
  });

  it('never turned the mic on while including → the same notice', () => {
    const el = makeRoomView({
      intent: INTENT(MIC(false, true), false),
      systemAudio: { label: 'Spotify', canExcludeSelf: true },
    });
    expect(el._systemAudioNoticeText()).toBe('Microphone off — still sending audio from Spotify');
  });

  it('wanted and unmuted but no live device → the notice still shows: the share is the only audio going out', () => {
    const el = makeRoomView({
      intent: INTENT(MIC(true, false), false),
      systemAudio: { label: 'Spotify', canExcludeSelf: true },
      micLifecycle: 'failed',
    });
    expect(el._systemAudioNoticeText()).toBe('Microphone off — still sending audio from Spotify');
  });

  it('microphone sending → no notice, the button already says it', () => {
    const el = makeRoomView({
      intent: INTENT(MIC(true, false), false),
      systemAudio: { label: 'Spotify', canExcludeSelf: true },
    });
    expect(el._systemAudioNoticeText()).toBeNull();
  });

  it('not including → no notice, whatever the microphone is doing', () => {
    const el = makeRoomView({ intent: INTENT({ wanted: true, muted: true, includeSystemAudio: false }, false) });
    expect(el._systemAudioNoticeText()).toBeNull();
  });
});

describe('carrier banner (surface 3)', () => {
  const carrierDiff: IntentDiff = {
    scope: 'carrier',
    severity: 'pending',
    since: 1000,
    reason: 'carrier-down',
    copy: 'Your connection dropped — reconnecting…',
  };

  it('renders the copy plus whole elapsed seconds since the diff opened', () => {
    const el = makeRoomView({ diffs: [carrierDiff], now: 46_000 });
    expect(el._carrierBannerText()).toBe('Your connection dropped — reconnecting… 45s');
  });

  it('is absent when no carrier diff exists', () => {
    const el = makeRoomView({ diffs: [], now: 46_000 });
    expect(el._carrierBannerText()).toBeUndefined();
  });
});

describe('the peer tile renders the policy (surface 2)', () => {
  function renderToDiv(tpl: unknown): HTMLElement {
    const host = document.createElement('div');
    render(tpl as any, host);
    return host;
  }

  it('a quiet tile has no status line', () => {
    const el = makeRoomView();
    const host = renderToDiv(el._renderTileStatusLine(TILE_QUIET));
    expect(host.textContent!.trim()).toBe('');
  });

  it('a wait line renders amber; an act line renders red, each with the policy copy verbatim', () => {
    const el = makeRoomView();
    const wait = renderToDiv(el._renderTileStatusLine({ ...TILE_QUIET, statusLine: 'no audio — reconnecting…', attention: 'wait' }));
    expect(wait.textContent!.trim()).toBe('no audio — reconnecting…');
    expect(wait.querySelector('.tile-status-wait')).toBeTruthy();
    const act = renderToDiv(el._renderTileStatusLine({ ...TILE_QUIET, statusLine: "can't connect — try Reconnect", attention: 'act' }));
    expect(act.textContent!.trim()).toBe("can't connect — try Reconnect");
    expect(act.querySelector('.tile-status-act')).toBeTruthy();
  });

  it('the meter shows while audio is live or silent and is absent for a muted peer; no second glyph (the icon strip is the muted indicator)', () => {
    const el = makeRoomView();
    const live = renderToDiv(el._renderAudioLevelMeter('peerA', TILE_QUIET));
    expect(live.querySelector('audio-level-meter')).toBeTruthy();
    expect(live.querySelector('sl-icon')).toBeNull();
    const silent = renderToDiv(el._renderAudioLevelMeter('peerA', { ...TILE_QUIET, audio: 'silent' }));
    expect(silent.querySelector('audio-level-meter')).toBeTruthy();
    const muted = renderToDiv(el._renderAudioLevelMeter('peerA', { ...TILE_QUIET, audio: 'muted' }));
    expect(muted.querySelector('audio-level-meter')).toBeNull();
    expect(muted.querySelector('sl-icon')).toBeNull();
  });

  it('the meter carries the quality bucket', () => {
    const el = makeRoomView();
    const host = renderToDiv(el._renderAudioLevelMeter('peerA', { ...TILE_QUIET, quality: 'bad' }));
    const meter = host.querySelector('audio-level-meter') as any;
    expect(meter.quality).toBe('bad');
  });
});

describe('copy-singleton pin: policy strings live in exactly one source file', () => {
  // The whole point of routing through intent-diff-policy.ts is that the
  // render layer holds no copy of these strings. This walks ui/src and
  // asserts each render-copy literal appears in exactly one production
  // file (the policy), and that NONE of the policy copy is re-embedded in
  // room-view. The ellipsis is U+2026 and the em dash U+2014 — matched
  // byte-exact.
  // vitest runs with cwd = the ui workspace root.
  const srcRoot = join(process.cwd(), 'src');

  function productionFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === '__tests__' || entry === 'node_modules') continue;
        out.push(...productionFiles(full));
      } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
        out.push(full);
      }
    }
    return out;
  }

  const files = productionFiles(srcRoot);
  const contents = new Map(files.map(f => [f, readFileSync(f, 'utf8')]));
  const policyFiles = files.filter(
    f => f.endsWith('intent-diff-policy.ts') || f.endsWith('peer-tile-policy.ts')
  );
  const roomViewFile = files.find(f => f.endsWith('room/room-view.ts'))!;

  // Copy that is pure render text — must exist in exactly ONE of the two
  // policy files.
  const renderOnly = [
    'no audio — reconnecting…',
    "can't connect — try Reconnect",
    "can't connect",
    'connecting video…',
    'video paused — slow connection',
    'Your connection dropped — reconnecting…',
    "Can't reach anyone — still trying…",
    'Room updates delayed — audio and video not affected',
  ];

  // All policy copy — capture `.failed` variants ('Microphone unavailable',
  // 'Camera unavailable') are ALSO emitted by capture-reconciler.ts as
  // error strings, so those are pinned absent-from-room-view rather than
  // exactly-one-file; room-view must never carry any of it.
  const allCopy = [
    ...renderOnly,
    'Microphone unavailable — retrying…',
    'Microphone unavailable',
    'Camera unavailable — retrying…',
    'Camera unavailable',
  ];

  it('policy files exist and are discovered', () => {
    expect(policyFiles).toHaveLength(2);
    expect(roomViewFile).toBeTruthy();
  });

  it('each render-copy string appears in exactly one production file — a policy', () => {
    for (const str of renderOnly) {
      const holders = files.filter(f => contents.get(f)!.includes(str));
      expect(holders, `"${str}" should live in exactly one file`).toHaveLength(1);
      expect(policyFiles, `"${str}" holder must be a policy file`).toContain(holders[0]);
    }
  });

  it('the retired tile strings exist nowhere', () => {
    for (const str of ['connecting media...', 'establishing WebRTC carrier…', 'connection lost — reconnecting…', 'Signaling unstable']) {
      const holders = files.filter(f => contents.get(f)!.includes(str));
      expect(holders, `"${str}" is retired`).toEqual([]);
    }
  });

  it('room-view re-embeds none of the policy copy', () => {
    const room = contents.get(roomViewFile)!;
    for (const str of allCopy) {
      expect(room.includes(str), `room-view must not embed "${str}"`).toBe(false);
    }
  });
});
