/**
 * `CameraSource` asks for the chosen camera by exact device id.
 * `getUserMedia` is a fake that, like Chromium in Moss on 2026-12-24,
 * treats a bare `deviceId` as a preference and returns the default camera
 * (with a C920 and two v4l2loopback cameras, every bare request returned
 * the C920). That is the negative control: with a bare id these tests fail.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { CameraSource } from '../camera-source';

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  onended: (() => void) | null = null;
  kind = 'video';
  constructor(public deviceId: string) {}
  getSettings() {
    return { deviceId: this.deviceId };
  }
  stop() {
    this.readyState = 'ended';
  }
}

const DEVICES = ['default-cam', 'second-cam'];

let calls: MediaTrackConstraints[];

const getUserMedia = async ({ video }: { video: MediaTrackConstraints }) => {
  calls.push(video);
  const asked = video.deviceId as { exact?: string } | string | undefined;
  const exact = typeof asked === 'object' ? asked?.exact : undefined;
  if (exact !== undefined && !DEVICES.includes(exact)) throw new Error('OverconstrainedError');
  const track = new FakeTrack(exact ?? DEVICES[0]);
  return { getVideoTracks: () => [track], getTracks: () => [track] };
};

let deviceId: string | undefined;

function makeSource() {
  return new CameraSource({
    getDeviceId: () => deviceId,
    setDeviceId: id => { deviceId = id; },
    onTrackChange: () => {},
    onLifecycleChange: () => {},
    now: () => 0,
  });
}

beforeEach(() => {
  deviceId = undefined;
  calls = [];
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CameraSource device request', () => {
  it('changeDevice switches an open camera to the chosen device', async () => {
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    expect(cam.track?.getSettings().deviceId).toBe('default-cam');

    await cam.changeDevice('second-cam');
    expect(cam.track?.getSettings().deviceId).toBe('second-cam');
  });

  it('a camera chosen while off opens as the chosen device', async () => {
    const cam = makeSource();
    await cam.changeDevice('second-cam');
    await cam.acquire({ id: 'webrtc' });
    expect(cam.track?.getSettings().deviceId).toBe('second-cam');
  });

  it('with no chosen device the request names none', async () => {
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    expect(cam.track?.getSettings().deviceId).toBe('default-cam');
    expect('deviceId' in calls[0]).toBe(false);
  });
});

// With an exact id, a chosen camera that is gone (unplugged) rejects the
// open, where a bare id let the engine open another camera.
describe('CameraSource: the chosen camera is gone', () => {
  it('a first open falls back to the default camera, which becomes the selection', async () => {
    const cam = makeSource();
    await cam.changeDevice('unplugged-cam');
    const h = await cam.acquire({ id: 'webrtc' });
    expect(h).not.toBeNull();
    expect(cam.track?.getSettings().deviceId).toBe('default-cam');
    expect(deviceId).toBe('default-cam');
    expect(cam.lifecycle.state).toBe('live');
  });

  it('a reopen falls back to the default camera, which becomes the selection', async () => {
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    await cam.changeDevice('second-cam');
    deviceId = 'unplugged-cam'; // the chosen camera went away
    expect(await cam.reopen()).toBe(true);
    expect(cam.track?.getSettings().deviceId).toBe('default-cam');
    expect(deviceId).toBe('default-cam');
  });

  it('a menu switch that fails keeps the open camera and the previous selection', async () => {
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    await cam.changeDevice('second-cam');
    const before = cam.track;
    await cam.changeDevice('unplugged-cam');
    expect(cam.track).toBe(before);
    expect(deviceId).toBe('second-cam');
    expect(cam.lifecycle.state).toBe('live');
  });
});
