/**
 * Front and back camera on a phone: the decisions behind the flip button
 * on the self-view thumbnail (`RoomView._renderCameraFlipButton`), executed
 * by `CameraSource.flipFacing`.
 */

/** The two `facingMode` values a phone camera reports. */
export type CameraFacing = 'user' | 'environment';

/**
 * The camera to open next. `current` is the open track's
 * `getSettings().facingMode`, else the facing the last flip asked for.
 * Unknown counts as the front camera, which is what a call opens first.
 */
export function nextCameraFacing(current: string | undefined): CameraFacing {
  return current === 'user' || current === undefined ? 'environment' : 'user';
}

/** The own picture is mirrored, as a mirror is, except from the back
 *  camera, where a mirror image would show the world reversed. */
export function selfViewMirrored(facing: string | undefined): boolean {
  return facing !== 'environment';
}

/**
 * Does the thumbnail show the flip button? Only on a phone, with the
 * camera on, and with a second camera to flip to.
 */
export function showCameraFlip(input: {
  phone: boolean;
  cameraOn: boolean;
  videoInputCount: number;
}): boolean {
  return input.phone && input.cameraOn && input.videoInputCount >= 2;
}
