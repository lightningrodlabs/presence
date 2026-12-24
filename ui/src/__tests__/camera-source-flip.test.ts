/**
 * `CameraSource.flipFacing`: the thumbnail's front/back camera button.
 * `getUserMedia` is a fake phone with a front and a back camera; like many
 * Android phones it refuses to open one camera while the other is open,
 * which is the negative control for the stop-before-open order.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { CameraSource } from '../camera-source';

type Facing = 'user' | 'environment';

const last = <T>(xs: T[]): T | undefined => xs[xs.length - 1];

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  onended: (() => void) | null = null;
  kind = 'video';
  constructor(public facing: Facing | undefined, public deviceId: string, private phone: FakePhone) {}
  getSettings() {
    return { deviceId: this.deviceId, ...(this.facing ? { facingMode: this.facing } : {}) };
  }
  stop() {
    this.readyState = 'ended';
    this.phone.open.delete(this);
  }
}

class FakePhone {
  open = new Set<FakeTrack>();
  calls: MediaTrackConstraints[] = [];
  /** A camera this phone cannot open. */
  broken = new Set<Facing>();
  /** Report no facingMode in track settings (some Android WebViews). */
  reportsFacing = true;
  /** Refuse a second open while a camera is open. */
  oneAtATime = true;

  getUserMedia = async ({ video }: { video: MediaTrackConstraints }) => {
    this.calls.push(video);
    if (this.oneAtATime && this.open.size > 0) throw new Error('NotReadableError');
    const fm = video.facingMode as { exact: Facing } | undefined;
    const facing: Facing = fm
      ? fm.exact
      : (video.deviceId as { exact?: string } | undefined)?.exact === 'back-id' ? 'environment' : 'user';
    if (this.broken.has(facing)) throw new Error('OverconstrainedError');
    const track = new FakeTrack(
      this.reportsFacing ? facing : undefined,
      facing === 'user' ? 'front-id' : 'back-id',
      this,
    );
    this.open.add(track);
    return { getVideoTracks: () => [track], getTracks: () => [track] };
  };
}

let phone: FakePhone;
let deviceId: string | undefined;
let swaps: Array<[unknown, unknown]>;
let lifecycles: string[];

function makeSource() {
  return new CameraSource({
    getDeviceId: () => deviceId,
    setDeviceId: id => { deviceId = id; },
    onTrackChange: (n, o) => { swaps.push([n, o]); },
    onLifecycleChange: l => { lifecycles.push(l.state); },
    now: () => 0,
  });
}

beforeEach(() => {
  phone = new FakePhone();
  deviceId = undefined;
  swaps = [];
  lifecycles = [];
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: phone.getUserMedia } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CameraSource.flipFacing', () => {
  it('opens the back camera, then the front again, one camera open at a time', async () => {
    const cam = makeSource();
    const h = await cam.acquire({ id: 'webrtc' });
    expect(cam.facing).toBe('user');

    expect(await cam.flipFacing()).toBe(true);
    expect(cam.facing).toBe('environment');
    expect(last(phone.calls)?.facingMode).toEqual({ exact: 'environment' });
    expect(deviceId).toBe('back-id');
    expect(phone.open.size).toBe(1);
    // The swap went through the device-change fanout (old track given).
    expect(last(swaps)?.[1]).toBe(h!.track);

    expect(await cam.flipFacing()).toBe(true);
    expect(cam.facing).toBe('user');
    expect(deviceId).toBe('front-id');
  });

  it('flips back and forth on a camera that reports no facingMode', async () => {
    phone.reportsFacing = false;
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    await cam.flipFacing();
    expect(last(phone.calls)?.facingMode).toEqual({ exact: 'environment' });
    await cam.flipFacing();
    expect(last(phone.calls)?.facingMode).toEqual({ exact: 'user' });
  });

  it('opens the previous camera again when the other one does not open', async () => {
    phone.broken.add('environment');
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });

    expect(await cam.flipFacing()).toBe(false);
    expect(cam.facing).toBe('user');
    expect(cam.track?.readyState).toBe('live');
    expect(last(phone.calls)?.deviceId).toEqual({ exact: 'front-id' });
    expect(lifecycles).not.toContain('failed');
  });

  it('records failed only when neither camera opens', async () => {
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    phone.broken.add('environment');
    phone.broken.add('user');
    expect(await cam.flipFacing()).toBe(false);
    expect(last(lifecycles)).toBe('failed');
  });

  it('does nothing while no camera is open', async () => {
    const cam = makeSource();
    expect(await cam.flipFacing()).toBe(false);
    expect(phone.calls).toHaveLength(0);
  });

  it('changeDevice forgets the flipped facing', async () => {
    phone.reportsFacing = false;
    const cam = makeSource();
    await cam.acquire({ id: 'webrtc' });
    await cam.flipFacing();
    expect(cam.facing).toBe('environment');
    // The device change opens while the old track is open, which this
    // phone refuses; allow it here, since only the facing is under test.
    phone.oneAtATime = false;
    await cam.changeDevice('front-id');
    expect(cam.facing).toBeUndefined();
  });
});
