import { describe, expect, it } from 'vitest';
import { currentDevice } from '../call-phone-policy';

const a = { deviceId: 'default', label: 'Default' };
const b = { deviceId: 'b', label: 'AirPods Pro' };
const c = { deviceId: 'c', label: 'Front camera' };

describe('currentDevice', () => {
  it.each([
    ['the chosen id wins', [a, b], 'b', 'audio', b],
    ['no choice: the system default for audio', [b, a], undefined, 'audio', a],
    ['no choice, no default: the first', [b], undefined, 'audio', b],
    ['video with no choice: the first, even one named default', [a, c], undefined, 'video', a],
    ['a chosen id that is gone: the first', [b, c], 'zzz', 'video', b],
    ['no devices', [], undefined, 'audio', undefined],
  ] as const)('%s', (_n, devices, id, kind, expected) => {
    expect(currentDevice(devices, id, kind)).toBe(expected);
  });
});
