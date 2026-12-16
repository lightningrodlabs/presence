import { describe, it, expect } from 'vitest';
import {
  describePeerTile,
  decideSilenceStamps,
  LINK_STUCK_ACT_MS,
  FILMSTRIP_HELD_NOTICE_MS,
} from '../peer-tile-policy';
import type { PeerTileInputs, PeerTileState } from '../peer-tile-policy';
import { INTENT_DIFF_GRACE_MS, VIDEO_PACED_COPY } from '../intent-diff-policy';

/**
 * The grid in docs/superpowers/specs/2026-09-30-peer-tile-state-design.md
 * is this table. Full-object toEqual per row, so an arm that changes an
 * undeclared field fails the row.
 */

const NOW = 1_000_000;

function base(p: Partial<PeerTileInputs>): PeerTileInputs {
  return {
    webrtcExpected: true,
    reconnectAvailable: false,
    audioLink: 'down',
    peerMicMuted: false,
    peerCameraOn: undefined,
    slot: undefined,
    filmstripShownAgeMs: null,
    audioSilentSince: undefined,
    videoSilentSince: undefined,
    qualityBucket: undefined,
    liveCarrier: false,
    liveVideoFlowing: false,
    now: NOW,
    ...p,
  };
}

const NO_AUDIO = 'no audio — reconnecting…';
const CANT_CONNECT = "can't connect — try Reconnect";
const CANT_CONNECT_BARE = "can't connect";
const CONNECTING_VIDEO = 'connecting video…';

type Row = [string, Partial<PeerTileInputs>, PeerTileState];

const ROWS: Row[] = [
  // ---- Group 1: WebRTC expected ----
  ['1a silence, no stamp yet', { audioLink: 'negotiating' },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'silent-under-grace', videoHeld: false }],
  ['1a silence < grace', { audioLink: 'negotiating', audioSilentSince: NOW - INTENT_DIFF_GRACE_MS + 1 },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'silent-under-grace', videoHeld: false }],
  ['1b silence >= grace, WebRTC still signaling', { audioLink: 'negotiating', audioSilentSince: NOW - INTENT_DIFF_GRACE_MS, slot: { connected: false, video: false } },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: NO_AUDIO, attention: 'wait', reason: 'silent-wait', videoHeld: false }],
  ['1c silence >= act threshold', { audioLink: 'down', reconnectAvailable: true, slot: { connected: false, video: false }, audioSilentSince: NOW - LINK_STUCK_ACT_MS },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: CANT_CONNECT, attention: 'act', reason: 'silent-act', videoHeld: false }],
  ['1c-no-slot silence >= act, no Reconnect control to name', { audioLink: 'down', webrtcExpected: true, slot: undefined, audioSilentSince: NOW - LINK_STUCK_ACT_MS },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: CANT_CONNECT_BARE, attention: 'act', reason: 'silent-act-no-control', videoHeld: false }],
  ['1d audio via signals while WebRTC establishes (the Uruguay log)', { audioLink: 'signals', slot: { connected: false, video: true }, audioSilentSince: NOW - 60_000 },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['1f WebRTC up, audio live, camera off', { audioLink: 'webrtc', peerCameraOn: false, slot: { connected: true, video: true }, qualityBucket: 'webrtc:ok:clean:smooth' },
    { background: 'avatar', audio: 'live', quality: 'ok', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['1e filmstrip active over signals', { audioLink: 'signals', filmstripShownAgeMs: 500, qualityBucket: 'signals:poor:clean:smooth' },
    { background: 'filmstrip', audio: 'live', quality: 'poor', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['1g WebRTC up, video track arrived muted', { audioLink: 'webrtc', peerCameraOn: true, slot: { connected: true, video: true, videoMuted: true } },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: CONNECTING_VIDEO, attention: 'wait', reason: 'video-track-muted', videoHeld: false }],
  ['1h WebRTC up, audio + video live', { audioLink: 'webrtc', peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false }, qualityBucket: 'webrtc:bad:lossy:rough' },
    { background: 'video', audio: 'live', quality: 'bad', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['1i WebRTC up, camera on, no track >= grace', { audioLink: 'webrtc', peerCameraOn: true, slot: { connected: true, video: false }, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: CONNECTING_VIDEO, attention: 'wait', reason: 'video-waiting-webrtc', videoHeld: false }],
  ['1i-under-grace WebRTC up, camera on, no track < grace', { audioLink: 'webrtc', peerCameraOn: true, slot: { connected: true, video: false }, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS + 1 },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['1j muted, WebRTC up, video live', { audioLink: 'muted', peerMicMuted: true, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'video', audio: 'muted', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'muted', videoHeld: false }],
  ['1j-muted-with-video-line muted keeps the video line', { audioLink: 'muted', peerMicMuted: true, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: true } },
    { background: 'avatar', audio: 'muted', quality: 'unknown', statusLine: CONNECTING_VIDEO, attention: 'wait', reason: 'video-track-muted', videoHeld: false }],
  // The slot still holds a (frozen) video track through ICE recovery, so
  // the background stays 'video' (the last frame, spec row 1k) —
  // under the "no audio" line.
  ['1k ICE-disconnected: slot connected, audio down >= grace', { audioLink: 'down', slot: { connected: true, video: true }, audioSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'video', audio: 'silent', quality: 'unknown', statusLine: NO_AUDIO, attention: 'wait', reason: 'silent-wait', videoHeld: false }],
  ['1l pongs gone but media flowing: absent never shows while flowing', { audioLink: 'signals', filmstripShownAgeMs: 500 },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['absent (carrier hold) shows nothing', { audioLink: 'absent', audioSilentSince: NOW - 60_000 },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'absent', videoHeld: false }],
  ['blocked shows nothing', { audioLink: 'blocked', audioSilentSince: NOW - 60_000 },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'blocked', videoHeld: false }],
  ['legacy-sender-camera-off: cameraOn unknown, video-off cleared conn.video', { audioLink: 'webrtc', peerCameraOn: undefined, slot: { connected: true, video: false } },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['legacy-sender-camera-on: cameraOn unknown, track live', { audioLink: 'webrtc', peerCameraOn: undefined, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'video', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['video before connected never renders as video', { audioLink: 'signals', peerCameraOn: true, slot: { connected: false, video: true, videoMuted: false } },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  // ---- Group 2: signals only ----
  ['2a signals-only silence < grace', { webrtcExpected: false, audioLink: 'down', audioSilentSince: NOW - 1 },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'silent-under-grace', videoHeld: false }],
  ['2b signals-only silence >= grace', { webrtcExpected: false, audioLink: 'down', audioSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: NO_AUDIO, attention: 'wait', reason: 'silent-wait', videoHeld: false }],
  ['2c signals-only silence >= act', { webrtcExpected: false, audioLink: 'down', audioSilentSince: NOW - LINK_STUCK_ACT_MS - 1 },
    { background: 'avatar', audio: 'silent', quality: 'unknown', statusLine: CANT_CONNECT_BARE, attention: 'act', reason: 'silent-act-no-control', videoHeld: false }],
  ['2d voice flowing, camera off', { webrtcExpected: false, audioLink: 'signals', peerCameraOn: false },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['caps-unknown: voice flowing, cameraOn unknown', { webrtcExpected: false, audioLink: 'signals', peerCameraOn: undefined, videoSilentSince: NOW - 60_000 },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['2e voice + filmstrip', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: 500, peerCameraOn: true },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  // The 2026-11-19 field report: the peer turned the camera off, the strip
  // went black at once (the stop clears it), and the avatar came back only
  // when the last clip aged past MEDIA_LIVE_WINDOW_MS. The declaration wins.
  ['2e-off camera turned off, last clip still inside the media window', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: 500, peerCameraOn: false },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['2f voice flowing, camera on, no filmstrip >= grace', { webrtcExpected: false, audioLink: 'signals', peerCameraOn: true, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: VIDEO_PACED_COPY, attention: 'none', reason: 'video-paced', videoHeld: false }],
  ['1d+camera: WebRTC expected but not connected, camera on, no filmstrip >= grace → paced', { webrtcExpected: true, audioLink: 'signals', peerCameraOn: true, slot: { connected: false, video: false }, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: VIDEO_PACED_COPY, attention: 'none', reason: 'video-paced', videoHeld: false }],
  ['2g signals-only muted', { webrtcExpected: false, audioLink: 'muted', peerMicMuted: true },
    { background: 'avatar', audio: 'muted', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'muted', videoHeld: false }],
  // ---- Group 3: the held filmstrip frame (rate-ceiling spec D7) ----
  ['3a a held frame keeps the filmstrip background with no line', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: 4000, peerCameraOn: true },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['3a just under the notice time', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: FILMSTRIP_HELD_NOTICE_MS - 1, peerCameraOn: true },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['3b after 10 s the held frame dims and says video paused', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: FILMSTRIP_HELD_NOTICE_MS, peerCameraOn: true },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: VIDEO_PACED_COPY, attention: 'none', reason: 'video-held', videoHeld: true }],
  ['3c a held frame with a muted peer still gets the notice', { webrtcExpected: false, audioLink: 'muted', peerMicMuted: true, filmstripShownAgeMs: 12_000, peerCameraOn: true },
    { background: 'filmstrip', audio: 'muted', quality: 'unknown', statusLine: VIDEO_PACED_COPY, attention: 'none', reason: 'video-held', videoHeld: true }],
  ['3d audio silence over a held frame keeps the no-audio line', { webrtcExpected: false, audioLink: 'down', filmstripShownAgeMs: 12_000, peerCameraOn: true, audioSilentSince: NOW - 3000 },
    { background: 'filmstrip', audio: 'silent', quality: 'unknown', statusLine: NO_AUDIO, attention: 'wait', reason: 'silent-wait', videoHeld: false }],
  ['3e cameraOn false beats a held frame', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: 12_000, peerCameraOn: false },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['3f live WebRTC video beats a held frame', { audioLink: 'webrtc', filmstripShownAgeMs: 12_000, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'video', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['3g a tile that never had a frame keeps the avatar rule', { webrtcExpected: false, audioLink: 'signals', filmstripShownAgeMs: null, peerCameraOn: true, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: VIDEO_PACED_COPY, attention: 'none', reason: 'video-paced', videoHeld: false }],
  // ---- Group 4: the iroh-live carrier ----
  ['4a live video flowing, camera on → live background', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: true, peerCameraOn: true },
    { background: 'live', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['4a camera unknown counts as may-be-on', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: true, peerCameraOn: undefined },
    { background: 'live', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['4b cameraOn false beats a live frame', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: true, peerCameraOn: false },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['4c live frames flowing but live is not the carrier', { audioLink: 'signals', liveCarrier: false, liveVideoFlowing: true, peerCameraOn: true },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['4d live carrier, no frames, filmstrip frame held → filmstrip arm', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: false, filmstripShownAgeMs: 500, peerCameraOn: true },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['4e live audio with the peer muted: meter shows muted, picture stays', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: true, peerMicMuted: true, peerCameraOn: true },
    { background: 'live', audio: 'muted', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'muted', videoHeld: false }],
  ['4f live audio, muted peer, camera off → avatar', { audioLink: 'live', liveCarrier: true, peerMicMuted: true, peerCameraOn: false },
    { background: 'avatar', audio: 'muted', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'muted', videoHeld: false }],
  ['4g camera on, live carrier, no frames >= grace → connecting video', { audioLink: 'live', liveCarrier: true, peerCameraOn: true, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: CONNECTING_VIDEO, attention: 'wait', reason: 'video-waiting-live', videoHeld: false }],
  ['4g under the grace → no line', { audioLink: 'live', liveCarrier: true, peerCameraOn: true, videoSilentSince: NOW - INTENT_DIFF_GRACE_MS + 1 },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['4h live carrier beats the webrtc-waiting and paced copy', { audioLink: 'live', liveCarrier: true, webrtcExpected: true, slot: { connected: true, video: false }, peerCameraOn: true, videoSilentSince: NOW - 60_000 },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: CONNECTING_VIDEO, attention: 'wait', reason: 'video-waiting-live', videoHeld: false }],
  // ---- Group 5: the carrier decision beats a WebRTC picture ----
  ['5a WebRTC video present and connected, live carrier, live frames flowing → live', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: true, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'live', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['5b WebRTC video present, live carrier, no live frames → avatar, not video', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: false, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'avatar', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['5c WebRTC video present, live carrier, a filmstrip frame held → filmstrip, not video', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: false, filmstripShownAgeMs: 500, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'filmstrip', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['5d a muted WebRTC track under a live carrier raises no WebRTC line', { audioLink: 'live', liveCarrier: true, liveVideoFlowing: true, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: true } },
    { background: 'live', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
  ['5e negative control: the same WebRTC video without the live carrier is video', { audioLink: 'webrtc', liveCarrier: false, liveVideoFlowing: true, peerCameraOn: true, slot: { connected: true, video: true, videoMuted: false } },
    { background: 'video', audio: 'live', quality: 'unknown', statusLine: undefined, attention: 'none', reason: 'audio-flowing', videoHeld: false }],
];

describe('describePeerTile — the grid', () => {
  it.each(ROWS)('%s', (_name, partial, expected) => {
    expect(describePeerTile(base(partial))).toEqual(expected);
  });

  it('no status line names a carrier (spec decision 2)', () => {
    const banned = /webrtc|signals|carrier|\bICE\b|\bSDP\b/i;
    for (const [name, partial] of ROWS) {
      const line = describePeerTile(base(partial)).statusLine;
      if (line !== undefined) {
        expect(line, `${name}: "${line}"`).not.toMatch(banned);
      }
    }
    // The pin is on what the user sees (statusLine). The source itself must name carriers — it compares AudioLinkState values and carries machine-readable reason tags — so no source-literal scan.
  });

  it('quality reads the bucket\'s second segment and nothing else', () => {
    expect(describePeerTile(base({ audioLink: 'webrtc', qualityBucket: 'webrtc:ok:clean:smooth' })).quality).toBe('ok');
    expect(describePeerTile(base({ audioLink: 'webrtc', qualityBucket: 'signals:poor:unknown:unknown' })).quality).toBe('poor');
    expect(describePeerTile(base({ audioLink: 'webrtc', qualityBucket: 'webrtc:bad:lossy:rough' })).quality).toBe('bad');
    expect(describePeerTile(base({ audioLink: 'webrtc', qualityBucket: 'garbage' })).quality).toBe('unknown');
  });
});

describe('decideSilenceStamps — the per-tick pacing stamps', () => {
  const none = { audioSilentSince: undefined, videoSilentSince: undefined };

  it('stamps audio silence once and keeps the first stamp', () => {
    const first = decideSilenceStamps({ audioLink: 'negotiating', peerCameraOn: undefined, videoFlowing: false, prev: none, now: NOW });
    expect(first).toEqual({ audioSilentSince: NOW, videoSilentSince: undefined });
    const second = decideSilenceStamps({ audioLink: 'down', peerCameraOn: undefined, videoFlowing: false, prev: first, now: NOW + 5_000 });
    expect(second.audioSilentSince).toBe(NOW);
  });

  it('clears audio silence on flow, on mute, on absent/blocked/unknown (Review Focus 3)', () => {
    const stamped = { audioSilentSince: NOW - 10_000, videoSilentSince: undefined };
    for (const link of ['webrtc', 'signals', 'muted', 'absent', 'blocked', 'unknown'] as const) {
      const out = decideSilenceStamps({ audioLink: link, peerCameraOn: undefined, videoFlowing: false, prev: stamped, now: NOW });
      expect(out.audioSilentSince, link).toBeUndefined();
    }
  });

  it('stamps video silence only while the peer says the camera is on (Review Focus 4)', () => {
    const off = decideSilenceStamps({ audioLink: 'webrtc', peerCameraOn: false, videoFlowing: false, prev: none, now: NOW });
    expect(off.videoSilentSince).toBeUndefined();
    const unknown = decideSilenceStamps({ audioLink: 'webrtc', peerCameraOn: undefined, videoFlowing: false, prev: none, now: NOW });
    expect(unknown.videoSilentSince).toBeUndefined();
    const on = decideSilenceStamps({ audioLink: 'webrtc', peerCameraOn: true, videoFlowing: false, prev: none, now: NOW });
    expect(on.videoSilentSince).toBe(NOW);
    const held = decideSilenceStamps({ audioLink: 'webrtc', peerCameraOn: true, videoFlowing: false, prev: on, now: NOW + 100 });
    expect(held.videoSilentSince).toBe(NOW);
    const flowing = decideSilenceStamps({ audioLink: 'webrtc', peerCameraOn: true, videoFlowing: true, prev: on, now: NOW + 200 });
    expect(flowing.videoSilentSince).toBeUndefined();
  });

  it('does not mutate prev', () => {
    const prev = { audioSilentSince: undefined, videoSilentSince: undefined };
    decideSilenceStamps({ audioLink: 'down', peerCameraOn: true, videoFlowing: false, prev, now: NOW });
    expect(prev).toEqual({ audioSilentSince: undefined, videoSilentSince: undefined });
  });
});
