// What the Resonance phone sheet states about the call's devices.

export interface DeviceLike {
  deviceId: string;
  label: string;
}

/**
 * The device the call uses, as the menus mark it: the chosen id; else the
 * system default (audio only); else the first listed. `undefined` when
 * there is no device at all. The ONE read behind the sheet's Devices rows.
 */
export function currentDevice<T extends DeviceLike>(
  devices: readonly T[],
  chosenId: string | undefined,
  kind: 'audio' | 'video'
): T | undefined {
  if (chosenId) {
    const chosen = devices.find(d => d.deviceId === chosenId);
    if (chosen) return chosen;
  } else if (kind === 'audio') {
    const system = devices.find(d => d.deviceId === 'default');
    if (system) return system;
  }
  return devices[0];
}
