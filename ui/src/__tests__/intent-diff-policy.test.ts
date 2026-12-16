import { describe, it, expect } from 'vitest';
import {
  describeIntentDiffs,
  INTENT_DIFF_GRACE_MS,
  VIDEO_PACED_COPY,
} from '../intent-diff-policy';
import type { IntentDiffInput } from '../intent-diff-policy';
import { CAPTURE_REOPEN_MAX_ATTEMPTS } from '../capture-reconcile-policy';
import { PRESENCE_CARRIER_HOLD_MAX_MS } from '../presence-policy';
import type { CaptureLifecycle } from '../mic-source';
import type { LocalIntent } from '../intent';

/**
 * Task 5: the intent-diff policy turns (durable intent x observed reality)
 * into the list of user-facing "unfulfilled intent" diffs. Pure: snapshot
 * in, tagged-union-list out, table-driven, no mocks (CLAUDE.md, the unit of
 * change). Copy is exact and lives only here — Task 6 renders it verbatim
 * and pins that this file is the only source (grep-pin).
 */

const NOW = 1_000_000;

const idle: CaptureLifecycle = { state: 'idle' };
const acquiringFresh: CaptureLifecycle = { state: 'acquiring', since: NOW };
const ACQUIRING_PAST_GRACE_SINCE = NOW - INTENT_DIFF_GRACE_MS;
const acquiringPastGrace: CaptureLifecycle = {
  state: 'acquiring',
  since: ACQUIRING_PAST_GRACE_SINCE,
};
const acquiringJustUnderGrace: CaptureLifecycle = {
  state: 'acquiring',
  since: NOW - INTENT_DIFF_GRACE_MS + 1,
};
const live: CaptureLifecycle = { state: 'live', track: {} as MediaStreamTrack };
const ENDED_AT = NOW - 500;
const ended: CaptureLifecycle = { state: 'ended', endedAt: ENDED_AT };
const FAILED_AT = NOW - 500;
const failed: CaptureLifecycle = {
  state: 'failed',
  error: 'NotFoundError',
  failedAt: FAILED_AT,
};

function baseIntent(): LocalIntent {
  return {
    mic: { wanted: false, muted: true, includeSystemAudio: false },
    camera: { wanted: false },
    screenShare: { wanted: false },
    webrtc: { enabled: true, disabledWith: new Set() },
    media: { preference: 'webrtc-first' },
  };
}

function input(partial: Partial<IntentDiffInput>): IntentDiffInput {
  return {
    intent: baseIntent(),
    micLifecycle: idle,
    micAttempts: 0,
    cameraLifecycle: idle,
    cameraAttempts: 0,
    carrierDownSince: undefined,
    signalsCadenceMode: 'full',
    signalsTargetCount: 0,
    mediaConnectedCount: 0,
    now: NOW,
    ...partial,
  };
}

describe('describeIntentDiffs — satisfied intent', () => {
  it('unwanted mic/camera, no carrier outage → []', () => {
    expect(describeIntentDiffs(input({}))).toEqual([]);
  });

  it('wanted mic + camera both live → []', () => {
    const intent = {
      ...baseIntent(),
      mic: { wanted: true, muted: false, includeSystemAudio: false },
      camera: { wanted: true },
    };
    expect(
      describeIntentDiffs(
        input({ intent, micLifecycle: live, cameraLifecycle: live })
      )
    ).toEqual([]);
  });

  it('wanted mic idle (not yet started) → [] (no timestamp to report yet)', () => {
    const intent = {
      ...baseIntent(),
      mic: { wanted: true, muted: false, includeSystemAudio: false },
    };
    expect(describeIntentDiffs(input({ intent, micLifecycle: idle }))).toEqual([]);
  });

  it('wanted mic acquiring, under grace → []', () => {
    const intent = {
      ...baseIntent(),
      mic: { wanted: true, muted: false, includeSystemAudio: false },
    };
    expect(
      describeIntentDiffs(input({ intent, micLifecycle: acquiringJustUnderGrace }))
    ).toEqual([]);
  });
});

describe('describeIntentDiffs — mic arms', () => {
  const wantMic: LocalIntent = {
    ...baseIntent(),
    mic: { wanted: true, muted: false, includeSystemAudio: false },
  };

  it('ended, attempts < max → mic/pending/"Microphone unavailable — retrying…"', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantMic, micLifecycle: ended, micAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS - 1 })
    );
    expect(diffs).toEqual([
      {
        scope: 'mic',
        severity: 'pending',
        since: ENDED_AT,
        reason: 'mic-ended',
        copy: 'Microphone unavailable — retrying…',
      },
    ]);
  });

  it('ended, attempts >= max → mic/failed/"Microphone unavailable"', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantMic, micLifecycle: ended, micAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS })
    );
    expect(diffs).toEqual([
      {
        scope: 'mic',
        severity: 'failed',
        since: ENDED_AT,
        reason: 'mic-attempts-exhausted',
        copy: 'Microphone unavailable',
      },
    ]);
  });

  it('failed lifecycle, attempts < max → mic/pending/retrying copy, since = failedAt', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantMic, micLifecycle: failed, micAttempts: 0 })
    );
    expect(diffs).toEqual([
      {
        scope: 'mic',
        severity: 'pending',
        since: FAILED_AT,
        reason: 'mic-failed',
        copy: 'Microphone unavailable — retrying…',
      },
    ]);
  });

  it('failed lifecycle, attempts >= max → mic/failed/plain copy', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantMic, micLifecycle: failed, micAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS + 3 })
    );
    expect(diffs).toEqual([
      {
        scope: 'mic',
        severity: 'failed',
        since: FAILED_AT,
        reason: 'mic-attempts-exhausted',
        copy: 'Microphone unavailable',
      },
    ]);
  });

  it('acquiring, exactly at grace boundary → diff appears (>= grace)', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantMic, micLifecycle: acquiringPastGrace, micAttempts: 0 })
    );
    expect(diffs).toEqual([
      {
        scope: 'mic',
        severity: 'pending',
        since: ACQUIRING_PAST_GRACE_SINCE,
        reason: 'mic-acquiring-slow',
        copy: 'Microphone unavailable — retrying…',
      },
    ]);
  });

  it('acquiring one ms under grace boundary → []', () => {
    expect(
      describeIntentDiffs(input({ intent: wantMic, micLifecycle: acquiringJustUnderGrace }))
    ).toEqual([]);
  });

  it('acquiring past grace, attempts >= max → mic/failed (attempts still gate severity)', () => {
    const diffs = describeIntentDiffs(
      input({
        intent: wantMic,
        micLifecycle: acquiringPastGrace,
        micAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS,
      })
    );
    expect(diffs).toEqual([
      {
        scope: 'mic',
        severity: 'failed',
        since: ACQUIRING_PAST_GRACE_SINCE,
        reason: 'mic-attempts-exhausted',
        copy: 'Microphone unavailable',
      },
    ]);
  });

  it('not wanted, even if ended/failed → [] (only wanted devices produce diffs)', () => {
    expect(describeIntentDiffs(input({ micLifecycle: ended, micAttempts: 99 }))).toEqual([]);
    expect(describeIntentDiffs(input({ micLifecycle: failed, micAttempts: 99 }))).toEqual([]);
  });

  it('acquiring fresh (since = now), even if wanted → [] (no grace elapsed)', () => {
    expect(
      describeIntentDiffs(input({ intent: wantMic, micLifecycle: acquiringFresh }))
    ).toEqual([]);
  });
});

describe('describeIntentDiffs — camera arms (symmetric with mic)', () => {
  const wantCamera: LocalIntent = { ...baseIntent(), camera: { wanted: true } };

  it('ended, attempts < max → camera/pending/"Camera unavailable — retrying…"', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantCamera, cameraLifecycle: ended, cameraAttempts: 0 })
    );
    expect(diffs).toEqual([
      {
        scope: 'camera',
        severity: 'pending',
        since: ENDED_AT,
        reason: 'camera-ended',
        copy: 'Camera unavailable — retrying…',
      },
    ]);
  });

  it('failed, attempts >= max → camera/failed/"Camera unavailable"', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantCamera, cameraLifecycle: failed, cameraAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS })
    );
    expect(diffs).toEqual([
      {
        scope: 'camera',
        severity: 'failed',
        since: FAILED_AT,
        reason: 'camera-attempts-exhausted',
        copy: 'Camera unavailable',
      },
    ]);
  });

  it('camera satisfied (live) → []', () => {
    expect(
      describeIntentDiffs(input({ intent: wantCamera, cameraLifecycle: live }))
    ).toEqual([]);
  });

  // The following rows mirror the mic block's acquiring/boundary/suppression
  // rows above, proving `describeCaptureDiff` behaves symmetrically for
  // camera rather than relying on shared implementation to imply it
  // (review finding, Task 5 fix round).

  it('acquiring, exactly at grace boundary → camera/pending (mirrors mic\'s "acquiring, exactly at grace boundary" row)', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wantCamera, cameraLifecycle: acquiringPastGrace, cameraAttempts: 0 })
    );
    expect(diffs).toEqual([
      {
        scope: 'camera',
        severity: 'pending',
        since: ACQUIRING_PAST_GRACE_SINCE,
        reason: 'camera-acquiring-slow',
        copy: 'Camera unavailable — retrying…',
      },
    ]);
  });

  it('acquiring one ms under grace boundary → [] (mirrors mic\'s "acquiring one ms under grace boundary" row)', () => {
    expect(
      describeIntentDiffs(input({ intent: wantCamera, cameraLifecycle: acquiringJustUnderGrace }))
    ).toEqual([]);
  });

  it('acquiring past grace, attempts >= max → camera/failed (mirrors mic\'s "acquiring past grace, attempts >= max" row)', () => {
    const diffs = describeIntentDiffs(
      input({
        intent: wantCamera,
        cameraLifecycle: acquiringPastGrace,
        cameraAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS,
      })
    );
    expect(diffs).toEqual([
      {
        scope: 'camera',
        severity: 'failed',
        since: ACQUIRING_PAST_GRACE_SINCE,
        reason: 'camera-attempts-exhausted',
        copy: 'Camera unavailable',
      },
    ]);
  });

  it('acquiring fresh (since = now), even if wanted → [] (mirrors mic\'s "acquiring fresh" suppression row)', () => {
    expect(
      describeIntentDiffs(input({ intent: wantCamera, cameraLifecycle: acquiringFresh }))
    ).toEqual([]);
  });

  it('not wanted, even if ended/failed → [] (mirrors mic\'s "not wanted" suppression row)', () => {
    expect(describeIntentDiffs(input({ cameraLifecycle: ended, cameraAttempts: 99 }))).toEqual([]);
    expect(describeIntentDiffs(input({ cameraLifecycle: failed, cameraAttempts: 99 }))).toEqual([]);
  });
});

describe('describeIntentDiffs — carrier arm', () => {
  it('carrierDownSince undefined → []', () => {
    expect(describeIntentDiffs(input({ carrierDownSince: undefined }))).toEqual([]);
  });

  it('carrierDownSince set but under grace → []', () => {
    expect(
      describeIntentDiffs(input({ carrierDownSince: NOW - (INTENT_DIFF_GRACE_MS - 1) }))
    ).toEqual([]);
  });

  it('carrierDownSince set, exactly at grace boundary → carrier/pending diff', () => {
    const diffs = describeIntentDiffs(input({ carrierDownSince: NOW - INTENT_DIFF_GRACE_MS }));
    expect(diffs).toEqual([
      {
        scope: 'carrier',
        severity: 'pending',
        since: NOW - INTENT_DIFF_GRACE_MS,
        reason: 'carrier-down',
        copy: 'Your connection dropped — reconnecting…',
      },
    ]);
  });

  it('carrierDownSince set, still inside the presence hold → "Your connection dropped"', () => {
    const since = NOW - (PRESENCE_CARRIER_HOLD_MAX_MS - 1);
    expect(describeIntentDiffs(input({ carrierDownSince: since }))[0].copy).toBe(
      'Your connection dropped — reconnecting…'
    );
  });

  // 2026-11-20 field report: when the only other participant left
  // without its LeaveUi arriving, the carrier read as down forever, and
  // the banner kept claiming our connection had dropped after their tile
  // was gone. "No pong from anyone" cannot tell the two apart, so past
  // the presence hold (when tiles drop) the copy claims only what is known.
  it('carrierDownSince past the presence hold → "Can\'t reach anyone"', () => {
    const diffs = describeIntentDiffs(input({ carrierDownSince: NOW - PRESENCE_CARRIER_HOLD_MAX_MS }));
    expect(diffs).toEqual([
      {
        scope: 'carrier',
        severity: 'pending',
        since: NOW - PRESENCE_CARRIER_HOLD_MAX_MS,
        reason: 'carrier-down',
        copy: "Can't reach anyone — still trying…",
      },
    ]);
  });
});

// 2026-12-02 field report: on a WebRTC call the banner said "Your
// connection dropped" each time the signals transport stalled, while audio
// and video played on. The signals carrier being down is true; what it
// costs depends on whether anyone's media rides it.
describe('describeIntentDiffs — carrier down while media is on WebRTC', () => {
  const down = NOW - INTENT_DIFF_GRACE_MS;

  it('every present peer on WebRTC → the calm copy, with its own reason', () => {
    expect(
      describeIntentDiffs(input({ carrierDownSince: down, signalsTargetCount: 0, mediaConnectedCount: 2 }))
    ).toEqual([
      {
        scope: 'carrier',
        severity: 'pending',
        since: down,
        reason: 'carrier-down-media-on-webrtc',
        copy: 'Room updates delayed — audio and video not affected',
      },
    ]);
  });

  it('one connected live link and no WebRTC link → the calm copy too', () => {
    const diffs = describeIntentDiffs(
      input({ carrierDownSince: down, signalsTargetCount: 0, mediaConnectedCount: 1 })
    );
    expect(diffs[0].reason).toBe('carrier-down-media-on-webrtc');
    expect(diffs[0].copy).toBe('Room updates delayed — audio and video not affected');
  });

  it('the calm copy holds past the presence hold too: nobody became unreachable', () => {
    const diffs = describeIntentDiffs(
      input({ carrierDownSince: NOW - PRESENCE_CARRIER_HOLD_MAX_MS, signalsTargetCount: 0, mediaConnectedCount: 1 })
    );
    expect(diffs[0].copy).toBe('Room updates delayed — audio and video not affected');
  });

  it('one peer still on signals → the connection copy: that peer hears nothing', () => {
    const diffs = describeIntentDiffs(
      input({ carrierDownSince: down, signalsTargetCount: 1, mediaConnectedCount: 2 })
    );
    expect(diffs[0].reason).toBe('carrier-down');
    expect(diffs[0].copy).toBe('Your connection dropped — reconnecting…');
  });

  it('no WebRTC link at all → the connection copy (negative control)', () => {
    const diffs = describeIntentDiffs(
      input({ carrierDownSince: down, signalsTargetCount: 0, mediaConnectedCount: 0 })
    );
    expect(diffs[0].reason).toBe('carrier-down');
  });

  it('still inside the grace → nothing, as for any carrier outage', () => {
    expect(
      describeIntentDiffs(input({ carrierDownSince: down + 1, signalsTargetCount: 0, mediaConnectedCount: 2 }))
    ).toEqual([]);
  });
});

describe('describeIntentDiffs — coexisting diffs (Incident B vs C confusability)', () => {
  it('mic AND carrier diffs both appear when both hold', () => {
    const intent: LocalIntent = {
      ...baseIntent(),
      mic: { wanted: true, muted: false, includeSystemAudio: false },
    };
    const diffs = describeIntentDiffs(
      input({
        intent,
        micLifecycle: ended,
        micAttempts: 0,
        carrierDownSince: NOW - 20_000,
      })
    );
    expect(diffs).toHaveLength(2);
    expect(diffs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: 'mic', copy: 'Microphone unavailable — retrying…' }),
        expect.objectContaining({ scope: 'carrier', copy: 'Your connection dropped — reconnecting…' }),
      ])
    );
  });

  it('mic AND camera AND carrier all coexist', () => {
    const intent: LocalIntent = {
      ...baseIntent(),
      mic: { wanted: true, muted: false, includeSystemAudio: false },
      camera: { wanted: true },
    };
    const diffs = describeIntentDiffs(
      input({
        intent,
        micLifecycle: failed,
        micAttempts: CAPTURE_REOPEN_MAX_ATTEMPTS,
        cameraLifecycle: ended,
        cameraAttempts: 0,
        carrierDownSince: NOW - 5_000,
      })
    );
    expect(diffs.map(d => d.scope).sort()).toEqual(['camera', 'carrier', 'mic']);
  });
});

describe('camera paced by the signals cadence (peer-tile spec decision 9)', () => {
  const wanted = { ...baseIntent(), camera: { wanted: true } };

  it('camera wanted + cadence voice-only + a signals target → camera/pending/"video paused — slow connection"', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wanted, cameraLifecycle: live, signalsCadenceMode: 'voice-only', signalsTargetCount: 1 })
    );
    expect(diffs).toEqual([
      { scope: 'camera', severity: 'pending', since: NOW, reason: 'camera-paced', copy: VIDEO_PACED_COPY },
    ]);
  });

  it('paused cadence reports the same diff', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wanted, cameraLifecycle: live, signalsCadenceMode: 'paused', signalsTargetCount: 2 })
    );
    expect(diffs.map(d => d.reason)).toEqual(['camera-paced']);
  });

  it('no signals target → [] (nobody is receiving over signals)', () => {
    expect(
      describeIntentDiffs(input({ intent: wanted, cameraLifecycle: live, signalsCadenceMode: 'paused', signalsTargetCount: 0 }))
    ).toEqual([]);
  });

  it('full cadence → []', () => {
    expect(
      describeIntentDiffs(input({ intent: wanted, cameraLifecycle: live, signalsCadenceMode: 'full', signalsTargetCount: 3 }))
    ).toEqual([]);
  });

  it('camera not wanted → [] even when paced', () => {
    expect(
      describeIntentDiffs(input({ signalsCadenceMode: 'paused', signalsTargetCount: 3 }))
    ).toEqual([]);
  });

  it('a capture diff for the camera wins over the paced diff (one camera diff at a time)', () => {
    const diffs = describeIntentDiffs(
      input({ intent: wanted, cameraLifecycle: failed, cameraAttempts: 0, signalsCadenceMode: 'paused', signalsTargetCount: 1 })
    );
    expect(diffs.filter(d => d.scope === 'camera').map(d => d.reason)).toEqual(['camera-failed']);
  });
});

describe('INTENT_DIFF_GRACE_MS', () => {
  it('is the declared 2000ms UI-feedback pacing value', () => {
    expect(INTENT_DIFF_GRACE_MS).toBe(2000);
  });
});
