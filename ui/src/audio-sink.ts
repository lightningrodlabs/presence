/**
 * Audio output (sink) selection — the ONE place a chosen output device is
 * applied to a playback target.
 *
 * Two kinds of target play remote audio in Presence:
 *   - `HTMLMediaElement`: the peer-tile and screen-share `<video>` elements
 *     (WebRTC audio) and the join/leave chime `Audio` objects, all owned by
 *     `room-view.ts` (`_applyAudioOutput`, run after every render);
 *   - the shared `AudioContext` owned by `MicSource` (`ensureAudioContext`):
 *     signals voice playout connects to `MicSource.playoutDestination()`
 *     (`room/modules/voice.ts`). `MicSource.setOutputDevice` applies the
 *     selection there, and re-applies it when the context is created later.
 *     Where the context has no `setSinkId` and elements do (WKWebView), it
 *     plays through one bridge element (`decideContextSinkRoute`).
 *
 * Both expose the same `setSinkId`/`sinkId` contract (Audio Output Devices
 * API; Web Audio API 1.1 for `AudioContext`). TypeScript 4.9's lib.dom
 * declares neither, so `AudioSinkTarget` is the structural type both are
 * read through. `''` is the default output on both; a platform without the
 * API (WebKitGTK, Firefox) has no `setSinkId` and the call is a no-op.
 *
 * The selection itself has one home: `MediaSettings._audioOutputId`
 * (`ui/src/media-settings.ts`), written only by `changeAudioOutput`.
 * `undefined` there means "the default output" and maps to `''` here; any
 * other id (including Chromium's literal `'default'`) is passed through.
 */
export interface AudioSinkTarget {
  readonly sinkId?: unknown;
  setSinkId?: (sinkId: string) => Promise<void>;
}

export type AudioSinkOutcome = 'unsupported' | 'unchanged' | 'applied';

/** The sink id a stored output selection maps to. */
export function sinkIdFor(deviceId: string | undefined): string {
  return deviceId ?? '';
}

/**
 * Apply `deviceId` to `target`. Idempotent: a target already on that sink
 * is left alone, so this is safe to run after every render. A rejected
 * `setSinkId` (device unplugged, permission) is reported to `onError` and
 * otherwise swallowed — the target keeps playing on its previous sink.
 */
export function applyAudioSink(
  // `object`, not `AudioSinkTarget`: the interface is all-optional, so TS's
  // weak-type check would reject the real `AudioContext`/`HTMLMediaElement`
  // (whose lib.dom declarations lack both members). Read through the
  // structural type inside.
  target: object | null | undefined,
  deviceId: string | undefined,
  onError: (e: unknown) => void = () => {}
): AudioSinkOutcome {
  const t = target as AudioSinkTarget | null | undefined;
  if (!t || typeof t.setSinkId !== 'function') return 'unsupported';
  const wanted = sinkIdFor(deviceId);
  if (t.sinkId === wanted) return 'unchanged';
  try {
    t.setSinkId(wanted).catch(onError);
  } catch (e) {
    onError(e);
  }
  return 'applied';
}

/**
 * Whether this engine can move playback to a chosen output: its media
 * elements must have `setSinkId`. The shared AudioContext then follows
 * either by its own `setSinkId` or through the element bridge
 * (`decideContextSinkRoute`). WebKitGTK has neither; where it still lists
 * `audiooutput` devices, output rows would move the checkmark and nothing
 * else, so the mic menu shows the output section only when this is true
 * (`room-view.ts`, `_renderAudioOutputRows`). The prototypes are parameters
 * for the tests.
 */
export function audioSinkSupported(
  engine: { mediaElement: object | undefined; audioContext: object | undefined } = {
    mediaElement: typeof HTMLMediaElement === 'undefined' ? undefined : HTMLMediaElement.prototype,
    audioContext: typeof AudioContext === 'undefined' ? undefined : AudioContext.prototype,
  }
): boolean {
  const can = (proto: object | undefined) =>
    typeof (proto as AudioSinkTarget | undefined)?.setSinkId === 'function';
  return can(engine.mediaElement);
}

export type ContextSinkRoute =
  | { route: 'context'; reason: 'context-has-set-sink-id' }
  | { route: 'bridge'; reason: 'element-only-engine' }
  | { route: 'destination'; reason: 'no-output-chosen' | 'engine-cannot-set-a-sink' };

/**
 * How the shared AudioContext's sound reaches the chosen output: the ONE
 * decision, executed by `MicSource` (`_syncOutputRoute`).
 *   - `context`: the context has `setSinkId` (Chromium). Unchanged path.
 *   - `bridge`: only media elements have it (WKWebView, the stand-alone app
 *     on macOS). The context plays into a `MediaStreamAudioDestinationNode`
 *     whose stream an `<audio>` element with the sink plays. Measured
 *     2026-12-26 on macOS 26.6.2 (WebKit 21624.5.1.11.3): the sound played
 *     on the chosen device, about 46 ms later than through
 *     `ctx.destination`. That delay is why there is no bridge until an
 *     output is chosen.
 *   - `destination`: `ctx.destination`, the system default output.
 */
export function decideContextSinkRoute(input: {
  contextHasSetSinkId: boolean;
  elementHasSetSinkId: boolean;
  outputChosen: boolean;
}): ContextSinkRoute {
  if (input.contextHasSetSinkId) return { route: 'context', reason: 'context-has-set-sink-id' };
  if (!input.outputChosen) return { route: 'destination', reason: 'no-output-chosen' };
  if (input.elementHasSetSinkId) return { route: 'bridge', reason: 'element-only-engine' };
  return { route: 'destination', reason: 'engine-cannot-set-a-sink' };
}
