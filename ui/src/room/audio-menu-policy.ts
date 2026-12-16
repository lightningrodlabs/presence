/**
 * How the mic menu presents audio devices on this platform.
 *
 * Android's WebView (Chromium) lists the phone's call routes (speakerphone,
 * earpiece, wired or Bluetooth headset) as `audioinput` devices, and opening
 * one switches the call route, so it moves the sound out as well as in. It
 * enumerates no `audiooutput` devices and has no working `setSinkId`. So on
 * Android the input list is the one audio choice: it is titled "Audio via"
 * and the output section is not shown.
 *
 * Every other platform keeps a separate input list and, where the browser
 * enumerates outputs, an output section (`RoomView._renderAudioOutputRows`).
 */
export type AudioMenuLayout =
  | { kind: 'unified'; reason: 'android-call-routes' }
  | { kind: 'split'; reason: 'separate-input-and-output' };

export function decideAudioMenuLayout(userAgent: string): AudioMenuLayout {
  return /\bAndroid\b/.test(userAgent)
    ? { kind: 'unified', reason: 'android-call-routes' }
    : { kind: 'split', reason: 'separate-input-and-output' };
}
