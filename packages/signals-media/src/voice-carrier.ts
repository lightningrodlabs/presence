// Copied from presence ui/src/room/modules/voice.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02) and runs this file.
import { decidePlayout } from './voice-playout.js';
import { decideVoiceAdmission, nextVoiceEpoch } from './voice-admission.js';
import { drainReorder, holdFrames, type HeldFrame, type OfferedFrame } from './voice-reorder.js';
import { estimatePlayoutSenderTimeMs, type PlayoutAnchor } from './av-sync.js';
import { VoiceCapture, VOICE_SAMPLE_RATE, voiceCaptureWorkletUrl } from './voice-capture.js';
import { webCodecsOpus } from './opus-webcodecs.js';
import { DistinctValues, opusPacketDurationMs } from './opus-toc.js';
import { bytesToBase64, base64ToBytes } from './base64.js';
import { timersOf } from './timers.js';
import { SendTimings } from './send-timing.js';
import {
  countGaps,
  initialVoiceRxCounters,
  isAudibleGap,
  latenessPercentiles,
  recordGap,
  silenceInsertedMs,
  VOICE_FRAME_MS,
  type VoiceRxCounters,
} from './voice-quality.js';
import {
  decideVoiceSend,
  initialVoiceSendLedger,
  recordVoiceAck,
  recordVoiceSent,
  voiceBaseRttMs,
  initialVoiceTransits,
  recordVoiceTransit,
  voiceFrameLateMs,
  VOICE_STALE_PLAY_MS,
  type VoiceTransits,
  VOICE_ACK_INTERVAL_MS,
  VOICE_ACK_HEARTBEAT_FOR_MS,
  VOICE_ACK_HEARTBEAT_INTERVAL_MS,
  VOICE_TRANSIT_SAMPLE_MIN_MS,
  foldVoiceFloor,
  voiceLateVsFloor,
  type VoiceFloor,
  type VoiceSendDecision,
  type VoiceSendLedger,
} from './voice-send-window.js';
import type {
  DecodedShape,
  MediaClock,
  OpusCodec,
  OpusDecoder,
  OpusEncoder,
  OpusPacket,
  PeerId,
  TrackHandle,
  VoiceHost,
  VoiceRxStats,
} from './types.js';

/**
 * How long a playout anchor stays projectable after it was set. NOT a
 * liveness window — it serves A/V-sync projection validity, not any
 * liveness predicate (a stale anchor would drift open-loop; the jitter
 * buffer + drift cap horizon is ~0.5s, so 3s is comfortably past any
 * legitimate scheduling gap). Both sides of the comparison (`setAtMs`, the
 * read in `getPlayoutSenderTimeMs`) are local wall-clock stamps, per this
 * file's clock rule: presence-relevant stamps ride the host clock, local
 * scheduling arithmetic stays on wall clock.
 */
const PLAYOUT_ANCHOR_MAX_AGE_MS = 3000;

/**
 * Voice carrier — sends audio to a host-supplied set of peers over whatever
 * message channel the host owns (Holochain remote signals, a WebSocket, …).
 * No WebRTC.
 *
 * Capture: `host.acquireMic()` track → AudioWorklet (`voice-capture.ts`) →
 *          Opus encoder (`OpusCodec`, WebCodecs by default)
 * Wire   : { seq, ts, wts, ep, type, data(base64) } in JSON, sent via
 *          `host.send('voice', …)`; batches are `{ v: 2, frames }`.
 *          Receivers acknowledge what they played on `host.send('voice-ack',
 *          …)` (`{ v: 1, ep, seq, late, idle }`); the host routes an
 *          incoming ack to `receiveAck`.
 * Play   : Opus decoder → AudioBufferSourceNode scheduled into a small
 *          jitter buffer
 *
 * The mic device is the host's: `acquireMic` yields a `TrackHandle` that
 * may be shared with other consumers (Presence shares it with WebRTC), so
 * muting is observed through `track.enabled` rather than owned here, and
 * the shared `AudioContext` comes from `host.audioContext()`.
 *
 * NOTE: intentionally minimal on the wire — no AEC beyond what
 * `getUserMedia` provides, no PLC, no FEC (the receiver's reorder window,
 * `voice-reorder.ts`, repairs the reordering that looked like loss), no
 * per-peer subscription: every peer in `host.targets()` that the send
 * window admits (`voice-send-window.ts`) receives every frame.
 */

/** Default clock when unbound; `bind()` adopts the host's. Its timers are
 *  the platform's (`timersOf`). */
const systemClock: Required<MediaClock> = timersOf({ now: () => Date.now() });

export interface VoiceFrame {
  seq: number;
  ts: number; // microseconds (matches WebCodecs timestamp)
  type: 'key' | 'delta';
  data: string; // base64-encoded packet bytes
  /**
   * Sender wall-clock ms (`Date.now()`) at encoder output — the shared
   * cross-carrier timebase. Filmstrip clips stamp the same sender clock
   * (`t0`), so a receiver can measure audio/video skew by comparing the
   * two without any clock sync between machines. Carries a small
   * constant bias (frame duration + encode time, ~25ms) which cancels
   * out of skew deltas. Absent on legacy senders.
   */
  wts?: number;
  /**
   * Capture-session epoch: `nextVoiceEpoch` per `startCapture`
   * (voice-admission.ts). `seq` restarts at 1 for every capture session
   * (stopCapture resets it), so the receiver needs the session identity
   * to admit a restarted sender instead of dropping it against the old
   * high-water — the 2026-08-26 deafness. Absent on legacy senders,
   * which keep the pre-epoch dedupe (declared limitation).
   */
  ep?: number;
}

export interface VoiceFramePayload extends VoiceFrame {
  /**
   * Redundant copies of earlier frames. READ ONLY since 2026-11-24: this
   * build sends none. A sender up to 0.17.1 attached the two frames
   * before the packet, to cover the 10-50% loss of the old remote-signal
   * relay. Direct signals lose nothing in transit; what looked like loss
   * was reordering, which the receiver's reorder window
   * (`voice-reorder.ts`) repairs, and with it the copies recovered
   * nothing in the 2026-11-24 field runs (wifi and mobile) at 40% of the
   * voice bytes. The receive arm stays for older senders.
   */
  red?: VoiceFrame[];
}

interface PeerVoiceState {
  decoder: OpusDecoder;
  /** audioContext.currentTime at which the next decoded frame should start */
  nextPlaybackTime: number;
  /** highest seq seen from this peer WITHIN the adopted session (for
   *  drop-old-packets; reset to 0 on session adoption) */
  lastSeq: number;
  /** Adopted capture-session epoch (frame `ep`); null before any
   *  epoch-bearing frame from this peer. */
  epoch: number | null;
  /** Host-clock ms of the last ACCEPTED frame — the quiet-window input
   *  to `decideVoiceAdmission`'s stale-epoch fallback arm. 0 = none. */
  lastAcceptedMs: number;
  /** wall-clock ms at which we received the previous frame (for jitter calc) */
  lastArrivalMs: number;
  /** EWMA of inter-arrival deviation from the 20ms Opus nominal period */
  jitterEwma: number;
  /** Count of lost packets inferred from seq gaps (rolling window) */
  lostCount: number;
  /** Count of packets received in the rolling window */
  receivedCount: number;
  /** Wall-clock ms of the window start */
  windowStartMs: number;
  /**
   * Encoder timestamp (µs) → sender wall-clock ms (`wts`), bridging
   * the encoded frame (which carries wts) to the decoded PCM (which only
   * carries the µs timestamp) across the async decoder. Entries are
   * deleted at playout; pruned by size as a leak guard for frames the
   * decoder swallows.
   */
  wtsByTs: Map<number, number>;
  /**
   * Sender-time ↔ audio-clock mapping of the most recently scheduled
   * frame. Null until a frame carrying `wts` has been scheduled.
   */
  playoutAnchor: PlayoutAnchor | null;
  /** Recent transits, to recognise frames that waited in a queue. */
  transits: VoiceTransits;
  /** Frames acknowledged but not played because they arrived late. */
  staleSkipped: number;
  /** How much slower than the fastest recent arrival the newest packet came. */
  lastLateMs: number;
  /** True while consecutive packets are skipped as late (one gap). */
  inLateRun: boolean;
  /** Audible gaps (`voice-quality.ts`), host-clock times, last minute. */
  gapTimes: number[];
  /** Cumulative for the adopted capture session (`voice-quality.ts`). */
  counters: VoiceRxCounters;
  /** Sender stamp of the last frame scheduled, for `silenceInsertedMs`. */
  lastPlayedWtsMs: number | null;
  /** How far ahead of the audio clock the last frame was scheduled. */
  lastBufMs: number;
  /** Worst lateness and buffer depth since `takeReceivePeaks`. */
  peakLateMs: number;
  peakBufMs: number;
  /** Frames that arrived ahead of a gap, waiting for it to fill
   *  (`voice-reorder.ts`), sorted by seq. */
  held: HeldFrame[];
  /** Fires when the wait ends with the gap unfilled. */
  holdTimer: number | undefined;
  /** Longest a played frame waited, since `takeReceivePeaks`. */
  peakHoldMs: number;
  /** The lateness floor of this capture session, and the newest packet's
   *  lateness against it: what the ack reports. */
  floor: VoiceFloor | null;
  reportLateMs: number;
  /** Host-clock time of the last sample put into `transits`. */
  lastTransitSampleMs: number;
  /** Lateness of each packet since `takeReceivePeaks` (log only). */
  lateWindow: number[];
  /** Since `takeReceivePeaks`, log only: the audio lengths the arriving
   *  packets declare (their TOC byte), and the decoded blocks as
   *  `frames@rate x channels`. */
  pktWindow: DistinctValues;
  decWindow: DistinctValues;
}

/** Packets whose lateness one log window keeps (a memory bound for a
 *  window nobody reads; a full minute at the per-frame rate). Log only. */
const LATE_WINDOW_MAX_SAMPLES = 3000;
/** The same bound for the sender's gap and await windows. Log only. */
const SEND_SPREAD_MAX_SAMPLES = 3000;

const JITTER_BUFFER_MS = 80;
const PLAYBACK_RESET_DRIFT_MS = 400;

/**
 * Frames per batched voice signal when the host reports every current
 * target as batch-capable (`VoiceHost.batchEligible()`; Presence gates that
 * on the `voice-batch-v1` capability). Batching adds ≤ `VOICE_BATCH_FRAMES`
 * × 20 ms = 60 ms send latency — inside the existing 80 ms jitter buffer
 * (`JITTER_BUFFER_MS`) — and cuts the send rate from 50/s to ~17/s, which
 * is what stops the voice sender from collapsing a signal relay under load.
 * NOT a liveness threshold: it serves send cadence only.
 */
export const VOICE_BATCH_FRAMES = 3;

/** Wire encoding of a voice batch: `{ v: 2, frames }`. Receivers accept
 *  this AND the legacy single-object payload regardless of capability —
 *  the host's eligibility verdict gates what we *send*, never what we can
 *  parse. */
export function packVoiceFrames(frames: VoiceFramePayload[]): string {
  return JSON.stringify({ v: 2, frames });
}

/** Inverse of `packVoiceFrames`, tolerant of legacy senders: a v2 batch
 *  yields its frames, any other JSON value is treated as one legacy
 *  single-frame payload (`[obj]`). Throws only on non-JSON — callers keep
 *  the drop-one-signal try/catch. */
export function unpackVoicePayload(json: string): VoiceFramePayload[] {
  const parsed = JSON.parse(json);
  if (parsed && parsed.v === 2 && Array.isArray(parsed.frames)) return parsed.frames;
  return [parsed];
}

export class VoiceCarrier {
  private host: VoiceHost | null = null;

  /** Host clock while bound (see bind()), with its timers or the
   *  platform's (`timersOf`); wall clock and platform timers otherwise. */
  private _clock: Required<MediaClock> = systemClock;

  /** Send timings when the host shares none (`MediaHost.sendTimings`). */
  private _ownTimings = new SendTimings();

  // Send-side state (capture pipeline)
  private micHandle: TrackHandle | null = null;

  /**
   * The track the capture graph is pulling from. NOT `micHandle.track`,
   * which is frozen at acquire time: a host swaps its output (a device
   * change, or a mix being built or torn) and says so through
   * `onTrackChanged`, but the handle keeps its original value. The mute
   * gate in `encodePcm` reads this one (Presence `c80e76c`).
   */
  private encodingTrack: MediaStreamTrack | null = null;

  /** The resolved Opus backend — `host.codec?.()`, else WebCodecs. */
  private codec: OpusCodec | null = null;

  private encoder: OpusEncoder | null = null;

  /** The portable capture pump (AudioWorklet); see voice-capture.ts. */
  private capture = new VoiceCapture();

  private seq = 0;

  /**
   * Capture-session epoch stamped on every outgoing frame (`ep`).
   * Assigned per startCapture via `nextVoiceEpoch` — wall clock forced
   * strictly past the previous value, so it is unique across app
   * restarts and ordered within one. Deliberately NOT reset in
   * stopCapture (monotonicity is the property; `seq` is what resets).
   */
  private epoch = 0;

  /**
   * Frames accumulated toward the next batched send (see
   * `handleEncodedPacket`). Non-empty only while `host.batchEligible()`.
   * Dropped — never sent — on `stopCapture()`: by then the buffered audio
   * is stale, and a trailing send would race the teardown that stopped the
   * capture.
   */
  private batchBuffer: VoiceFramePayload[] = [];

  /** Send window per target (`voice-send-window.ts`); reset per capture
   *  session, because seqs restart. */
  private _sendLedgers = new Map<PeerId, VoiceSendLedger>();
  /** Targets currently held back, with when the hold began and how many
   *  packets it dropped; logged on entry and exit. */
  private _holding = new Map<PeerId, { sinceMs: number; dropped: number }>();
  /** Per target: when packets were withheld (host clock), last minute,
   *  for a per-person display. */
  private _heldTimes = new Map<PeerId, number[]>();
  /** Log-only windows behind `takeSendSpread`. */
  private _sendGaps: number[] = [];
  private _sendAwaits: number[] = [];
  private _sendsThisLogWindow = 0;
  private _lastSendAtMs: number | null = null;
  /** Distinct lengths (ms, from the TOC byte) of the packets our encoder
   *  made, since `takeSendSpread`. Log only. */
  private _encodedPktMs = new DistinctValues();
  /** Per target, this capture session: frames sent, frames withheld,
   *  and the worst queue since the stats log last took it. */
  private _sendCounters = new Map<PeerId, { framesSent: number; framesHeld: number; peakQueueMs: number }>();
  /** Frames the cadence pause discarded this capture session. */
  private _framesPaused = 0;
  /** One-second send stats behind `getSendStats`. */
  private _voiceTx = { windowStartMs: 0, sends: 0, bytes: 0, dropped: 0, probes: 0, maxAwaitMs: 0 };
  /** The last full window of `_voiceTx`, for display. */
  private _lastVoiceTx = { kbps: 0, dropped: 0, holding: 0 };
  /** Receive side: the ack owed to each sender. */
  private _acksOut = new Map<PeerId, { lastAtMs: number | null; timer: number | undefined; heartbeat: number | undefined; ep: number; seq: number }>();

  // Receive-side state
  private audioContext: AudioContext | null = null;

  private peers = new Map<PeerId, PeerVoiceState>();

  /** Peers already told (once) that no Opus backend is available. */
  private _noCodecLogged = new Set<PeerId>();

  /**
   * Per-peer peak audio level from the most recent decoded frame.
   * Range 0.0–1.0. Written in playPcm, read by the host on its own render
   * cycle (a plain Map, not a reactive store, to avoid triggering
   * re-renders at 50 fps). Entries are removed when a peer's decoder is
   * closed.
   */
  peerAudioLevels = new Map<PeerId, number>();

  /** Peers whose voice this listener chose not to hear (setPeerMuted). */
  private _mutedPeers = new Set<PeerId>();

  /**
   * Stop or resume PLAYING a peer's voice on this device. Nothing is sent
   * and nothing else changes: frames from a muted peer are still
   * received, ordered, counted, acknowledged and metered
   * (peerAudioLevels), so the sender's pacing and this side's statistics
   * do not see the mute. Cleared by unbind().
   */
  setPeerMuted(peer: PeerId, muted: boolean): void {
    if (muted) this._mutedPeers.add(peer);
    else this._mutedPeers.delete(peer);
  }

  isPeerMuted(peer: PeerId): boolean {
    return this._mutedPeers.has(peer);
  }

  /**
   * Host-clock ms of the last voice frame we sent TO this peer. Updated in
   * handleEncodedPacket per target. Consumers compare against
   * `host.clock.now()` to decide if audio is actively flowing in each
   * direction.
   */
  peerLastSentMs = new Map<PeerId, number>();

  /**
   * Host-clock ms of the last voice frame we received FROM this peer.
   * Updated in receiveFrame.
   */
  peerLastRecvMs = new Map<PeerId, number>();

  /**
   * Per-peer receive quality over the last ~1s window. This replaces
   * Presence's `store.signalsStats` write: the carrier owns the voice half
   * (jitter, loss) and a host merges it into whatever wider stats record it
   * keeps.
   */
  voiceRxStats = new Map<PeerId, VoiceRxStats>();

  /** Diagnostic (investigate/signals-double-audio): cumulative playout-head
   *  resets per peer, split by branch. `overcap-drop` is the burst-overlap
   *  avoidance; a non-trivial count there confirms the double-audio mechanism. */
  private _playoutResetCounts = new Map<PeerId, { behind: number; overcapDrop: number }>();

  /** Throttle for VoicePlayoutReset logging (one line per peer per ~2s). */
  private _lastPlayoutLogMs = new Map<PeerId, number>();

  bind(host: VoiceHost) {
    // A rebind without `unbind` would leave the old clock's timers armed.
    if (this.host) this.unbind();
    this.host = host;
    // Presence-relevant stamps (peerLastRecvMs) share the host's clock so
    // the host's freshness comparisons read the same timebase.
    // Wire-timestamp arithmetic (jitter/transit vs the sender's payload.ts)
    // deliberately stays on wall-clock Date.now(). Every carrier timer
    // (reorder wait, ack, heartbeat) runs on this clock's timers, or the
    // platform's when the host clock has none.
    this._clock = timersOf(host.clock);
  }

  unbind() {
    this.stopCapture().catch(() => {});
    for (const [, p] of this.peers) {
      try {
        p.decoder.close();
      } catch {
        // decoder already closed
      }
      this._clock.clearTimeout(p.holdTimer);
    }
    this.peers.clear();
    this._mutedPeers.clear();
    this.peerAudioLevels.clear();
    this.peerLastSentMs.clear();
    this.peerLastRecvMs.clear();
    this.voiceRxStats.clear();
    this._playoutResetCounts.clear();
    this._lastPlayoutLogMs.clear();
    this._noCodecLogged.clear();
    for (const a of this._acksOut.values()) {
      this._clock.clearTimeout(a.timer);
      this._clock.clearTimeout(a.heartbeat);
    }
    this._acksOut.clear();
    this._resetSendWindow();
    // The AudioContext is the host's — drop the reference, don't close it.
    // It stays alive across deactivate/reactivate and is disposed by the
    // host.
    this.audioContext = null;
    this.codec = null;
    this.host = null;
    this._clock = systemClock;
  }

  get isBound(): boolean {
    return this.host !== null;
  }

  // ----- arrival/leave squelch (synth, no assets) ------------------------
  //
  // Cheap walkie-talkie idiom: a short burst of band-limited noise with a
  // sharp attack and a quick decay. Two slightly different tunings for
  // arrive vs leave so the ear can tell them apart even at low volume.

  playSquelch(direction: 'up' | 'down') {
    const ctx = this.ensureAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const dur = 0.09; // 90 ms

    // Short white-noise buffer.
    const sampleCount = Math.floor(ctx.sampleRate * dur);
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;

    // Bandpass filter — different center for up vs down.
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = direction === 'up' ? 1800 : 1100;
    filter.Q.value = 4;

    // Gain envelope: fast attack, exponential decay.
    const gain = ctx.createGain();
    const peak = 0.18;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    source.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    source.start(now);
    source.stop(now + dur + 0.02);
  }

  // ----- send side --------------------------------------------------------

  async startCapture(): Promise<boolean> {
    if (!this.host) return false;
    if (this.micHandle) return true;

    // AudioWorklet is the capture path (design spec decision 5); the ENCODER
    // requirement is the codec seam's business, not a global probe — a host
    // on an engine without WebCodecs audio passes `wasmOpus()` instead.
    const g: any = globalThis as any;
    if (!g.AudioWorkletNode) {
      console.error('voice: AudioWorklet not available');
      return false;
    }

    const codec = this.resolveCodec();
    if (!codec) {
      console.error(
        'voice: no Opus codec available (pass VoiceHost.codec, e.g. wasmOpus())'
      );
      return false;
    }

    // New capture session, new epoch — assigned before acquisition so a
    // failed attempt burns an epoch harmlessly (the receiver never saw
    // it) rather than ever reusing one. Device-change rebuilds
    // (onMicTrackChanged) deliberately do NOT come through here: the
    // encoder and seq continue uninterrupted, so the session identity
    // must too.
    this.epoch = nextVoiceEpoch(Date.now(), this.epoch);
    this._resetSendWindow();

    // Acquire the mic from the host. The device may already be open for
    // another consumer (Presence shares it with WebRTC), in which case both
    // consumers get the same track.
    let handle: TrackHandle | null;
    try {
      handle = await this.host.acquireMic((newTrack: MediaStreamTrack) => {
        this.onMicTrackChanged(newTrack).catch(e =>
          console.error('voice: onMicTrackChanged failed', e)
        );
      });
    } catch (e) {
      // A host that REJECTS (a denied permission prompt, a host that
      // throws rather than resolving null) must not take `startCapture`
      // with it: the caller's contract is a boolean, and an escaping
      // rejection would skip every caller's own unwind. Nothing is held
      // at this point — the epoch bump above is deliberately disposable —
      // so the null arm's bare `return false` is the whole unwind.
      console.error('voice: acquireMic failed', e);
      return false;
    }
    if (!handle) {
      console.error('voice: acquireMic failed');
      return false;
    }
    this.micHandle = handle;
    this.encodingTrack = handle.track;

    try {
      this.encoder = codec.createEncoder(
        (p: OpusPacket) => this.handleEncodedPacket(p),
        (e: unknown) => console.error('voice: encoder error', e)
      );
    } catch (e) {
      console.error('voice: encoder configure failed', e);
      this.stopCapture().catch(() => {});
      return false;
    }

    const ctx = this.host.audioContext();
    if (!ctx) {
      console.error('voice: no AudioContext for capture');
      this.stopCapture().catch(() => {});
      return false;
    }
    const ok = await this.capture.start(
      ctx,
      handle.track,
      (pcm, ts) => this.encodePcm(pcm, ts),
      this.host.workletModuleUrl?.() ?? voiceCaptureWorkletUrl()
    );
    if (!ok) {
      this.stopCapture().catch(() => {});
      return false;
    }
    // A swap that arrived while the graph was being built found no node to
    // rebind (`VoiceCapture.replaceTrack` is a no-op until then): the graph
    // was built on the acquire-time track, so rebind it now.
    if (this.encodingTrack && this.encodingTrack !== handle.track) {
      try {
        this.capture.replaceTrack(ctx, this.encodingTrack);
      } catch (e) {
        // The same unwind as a graph that failed to build: an escaping
        // throw would leave the handle held over a graph on the old track.
        console.error('voice: failed to rebind the capture graph', e);
        this.stopCapture().catch(() => {});
        return false;
      }
    }
    let trackRate: number | undefined;
    try {
      trackRate = handle.track.getSettings?.().sampleRate;
    } catch {
      trackRate = undefined;
    }
    this.host?.log(
      `VoiceCaptureStart codec=${codec.name} ctxRate=${ctx.sampleRate} trackRate=${trackRate ?? '-'}`
    );
    return true;
  }

  /**
   * Called by the host when the shared track is replaced (device change).
   * Only the capture graph's source node is rebound — the encoder stays
   * (it is track-agnostic) so seq numbers and timestamps continue
   * uninterrupted and peers' decoders don't see a discontinuity.
   */
  private async onMicTrackChanged(newTrack: MediaStreamTrack): Promise<void> {
    if (!this.micHandle) return;
    const ctx = this.host?.audioContext() ?? null;
    if (!ctx) {
      console.error('voice: no AudioContext to rebind capture after device change');
      return;
    }
    // Recorded first: if the rebind throws, the gate must still follow the
    // host's current track, not the one it replaced.
    this.encodingTrack = newTrack;
    this.capture.replaceTrack(ctx, newTrack);
  }

  /**
   * One 20 ms block out of the capture worklet. The mute gate is the
   * `enabled` flag of the track the graph pulls from (`encodingTrack`): a
   * host muting that track flips it across every consumer at once, so muting
   * silences voice without voice subscribing to any separate mute event.
   */
  private encodePcm(pcm: Float32Array, timestampUs: number): void {
    const track = this.encodingTrack;
    // An ended track is treated as a muted one. The graph keeps delivering
    // blocks of silence after its track ends, and encoding them would send
    // silent voice from a dead device for as long as capture stays up.
    if (track && (track.enabled === false || track.readyState === 'ended')) {
      // Same rationale as the paused-cadence clear in
      // handleEncodedPacket (review I1, final-review wave F4): frames
      // buffered before a mute are stale by the whole mute duration —
      // left in place they would lead the first post-unmute flush,
      // resetting playout and poisoning av-sync on the receiver.
      // Their sequence numbers are given back (`_discardBatch`).
      this._discardBatch();
      return;
    }
    try {
      this.encoder?.encode(pcm, timestampUs);
    } catch (e) {
      console.error('voice: encode failed', e);
    }
  }

  /** The host's backend if it supplies one, else WebCodecs (null on an
   *  engine with neither). Cached for the life of the bind (cleared in
   *  `unbind`), so a host is asked once per bind rather than once per
   *  peer. */
  private resolveCodec(): OpusCodec | null {
    if (this.codec) return this.codec;
    try {
      this.codec = this.host?.codec?.() ?? webCodecsOpus();
    } catch (e) {
      // A third-party backend that throws on probe is a "no codec"
      // answer, not a failure of the caller: `openPeer` takes its
      // existing null arm (this frame dropped, one log per peer) and
      // `startCapture` takes its existing "no codec" false arm. An
      // escaping throw would instead reject `startCapture` and take down
      // `receiveFrame`'s caller.
      console.error('voice: host.codec() threw', e);
      this.codec = null;
      return null;
    }
    return this.codec;
  }

  private handleEncodedPacket(p: OpusPacket) {
    if (!this.host) return;
    this._encodedPktMs.add(String(opusPacketDurationMs(p.data) ?? '-'));
    // Read the host's current target set. Empty = nobody to send to.
    const targets = this.host.targets();
    if (targets.size === 0) return;
    // Cadence gate (the host's `decideSignalsMediaCadence` verdict):
    // `paused` gates the SEND only — capture teardown remains the host's,
    // so recovery is just this check reading a different mode. Voice keeps
    // sending in 'voice-only'; frames encoded while paused are dropped, not
    // buffered (stale audio).
    if (this.host.cadence() === 'paused') {
      // A pause also discards any partially-accumulated batch (review
      // I1): a pause lasts seconds-to-minutes, so frames buffered before
      // it are stale audio by resume time — left in place they led the
      // first post-resume batch (a playout reset, and their old `wts`
      // briefly poisoning av-sync). Their sequence numbers are given
      // back (`_discardBatch`), so the receiver sees no gap.
      this._framesPaused += 1 + this.batchBuffer.length;
      this._discardBatch();
      return;
    }
    const frame: VoiceFrame = {
      // Pre-increment: session seqs start at 1, keeping seq 0 free as the
      // receiver's "nothing accepted yet" sentinel (which session adoption
      // resets lastSeq to).
      seq: ++this.seq,
      ts: p.timestampUs,
      type: p.type,
      data: bytesToBase64(p.data),
      wts: Date.now(),
      ep: this.epoch,
    };

    // Batching applies only when EVERY current target is batch-capable: the
    // payload is one broadcast, so a single legacy peer forces per-frame for
    // everyone (mixed room ⇒ legacy). Batching adds ≤ VOICE_BATCH_FRAMES ×
    // 20 ms = 60 ms send latency — inside the 80 ms jitter buffer.
    // Receivers parse both formats regardless of capability
    // (`unpackVoicePayload`).
    if (this.host.batchEligible()) {
      this.batchBuffer.push(frame);
      if (this.batchBuffer.length < VOICE_BATCH_FRAMES) return;
      const packed = packVoiceFrames(this.batchBuffer);
      const highestSeq = this.batchBuffer[this.batchBuffer.length - 1].seq;
      const frames = this.batchBuffer.length;
      this.batchBuffer = [];
      this._sendVoice(packed, highestSeq, frames, targets);
      return;
    }

    // Legacy per-frame path — the wire shape every released build parses.
    // A capability flip mid-batch (a legacy peer just became a target)
    // flushes the buffered frames per-frame first, so they are neither
    // stranded nor reordered behind newer frames.
    if (this.batchBuffer.length > 0) {
      const buffered = this.batchBuffer;
      this.batchBuffer = [];
      for (const b of buffered) {
        this._sendVoice(JSON.stringify(b), b.seq, 1, targets);
      }
    }
    this._sendVoice(JSON.stringify(frame), frame.seq, 1, targets);
  }

  /**
   * Drops the frames buffered for the next batch and gives their
   * sequence numbers back. They were never sent to anyone, and a number
   * left unused is a gap the receiver's reorder window waits
   * `VOICE_REORDER_HOLD_MS` for before it plays what follows (review
   * wave 2026-11-26).
   */
  private _discardBatch(): void {
    this.seq -= this.batchBuffer.length;
    this.batchBuffer = [];
  }

  /** The host's shared send timings, else this carrier's own. */
  private _timings(): SendTimings {
    return this.host?.sendTimings?.() ?? this._ownTimings;
  }

  /**
   * Sends one voice payload to the targets whose send window admits it
   * (`decideVoiceSend`): a target whose oldest unacknowledged packet has
   * waited past its limit gets nothing, because the audio would arrive
   * old. Times the await for the filmstrip rate policy, which steps video
   * down when voice sends slow (spec 2026-11-19, voice first).
   */
  private _sendVoice(
    body: string,
    highestSeq: number,
    frames: number,
    targets: ReadonlySet<PeerId>
  ): void {
    const host = this.host;
    if (!host) return;
    // Held for the settle callbacks below: a send that settles after
    // `unbind` is measured on the clock it was sent on.
    const clock = this._clock;
    const now = clock.now();
    this._maybeLogVoiceTx(now);
    const admitted = new Set<PeerId>();
    for (const peer of targets) {
      const ledger = this._sendLedgers.get(peer) ?? initialVoiceSendLedger();
      const decision = decideVoiceSend(ledger, now, host.heardFromAgoMs?.(peer) ?? null);
      this._noteHold(peer, decision, now);
      let counters = this._sendCounters.get(peer);
      if (!counters) {
        counters = { framesSent: 0, framesHeld: 0, peakQueueMs: 0 };
        this._sendCounters.set(peer, counters);
      }
      const base = voiceBaseRttMs(ledger);
      if (base !== null && ledger.sent.length > 0) {
        counters.peakQueueMs = Math.max(counters.peakQueueMs, now - ledger.sent[0].atMs - base);
      }
      if (!decision.send) {
        counters.framesHeld += frames;
        this._voiceTx.dropped += 1;
        this._heldTimes.set(peer, recordGap(this._heldTimes.get(peer) ?? [], now));
        continue;
      }
      if (decision.reason === 'probe') this._voiceTx.probes += 1;
      admitted.add(peer);
      counters.framesSent += frames;
      this._sendLedgers.set(peer, recordVoiceSent(ledger, highestSeq, now));
    }
    if (admitted.size === 0) return;
    this.stampSent(admitted);
    this._voiceTx.sends += 1;
    this._voiceTx.bytes += body.length;
    const send = host.send('voice', body, admitted);
    void this._timings().timeSend('voice', body.length, () => clock.now(), send);
    if (this._lastSendAtMs !== null && this._sendGaps.length < SEND_SPREAD_MAX_SAMPLES) {
      this._sendGaps.push(now - this._lastSendAtMs);
    }
    this._lastSendAtMs = now;
    this._sendsThisLogWindow += 1;
    const settle = () => {
      const awaitMs = clock.now() - now;
      this._voiceTx.maxAwaitMs = Math.max(this._voiceTx.maxAwaitMs, awaitMs);
      if (this._sendAwaits.length < SEND_SPREAD_MAX_SAMPLES) this._sendAwaits.push(awaitMs);
    };
    send.then(settle, settle);
  }

  /** Logs a target's hold starting and ending (`host.log`, so the
   *  export shows when voice was dropped and for how long). A probe does
   *  not end a hold. */
  private _noteHold(peer: PeerId, decision: VoiceSendDecision, now: number): void {
    const hold = this._holding.get(peer);
    if (!decision.send) {
      if (hold) {
        hold.dropped += 1;
        return;
      }
      this._holding.set(peer, { sinceMs: now, dropped: 1 });
      this.host?.log(
        `VoiceSendWindow [${peer.slice(0, 8)}] holding oldestMs=${decision.oldestAgeMs} limitMs=${decision.limitMs}`
      );
      return;
    }
    if (hold && decision.reason !== 'probe') {
      this._holding.delete(peer);
      this.host?.log(
        `VoiceSendWindow [${peer.slice(0, 8)}] resumed afterMs=${now - hold.sinceMs} dropped=${hold.dropped} reason=${decision.reason}`
      );
    }
  }

  /** Closes the one-second send window behind `getSendStats`. */
  private _maybeLogVoiceTx(now: number): void {
    const tx = this._voiceTx;
    if (tx.windowStartMs === 0) {
      tx.windowStartMs = now;
      return;
    }
    const elapsed = now - tx.windowStartMs;
    if (elapsed < 1000) return;
    this._lastVoiceTx = {
      kbps: Math.round((tx.bytes * 8) / elapsed),
      dropped: tx.dropped,
      holding: this._holding.size,
    };
    this._voiceTx = { windowStartMs: now, sends: 0, bytes: 0, dropped: 0, probes: 0, maxAwaitMs: 0 };
  }

  /** For display: how late `peer`'s newest audio came and how many
   *  audible gaps their voice had in the last minute; null with no voice
   *  from them. */
  getReceiveQuality(peer: PeerId): { lateMs: number; bufMs: number; gaps: number } | null {
    const st = this.peers.get(peer);
    if (!st) return null;
    return {
      lateMs: Math.round(st.lastLateMs),
      bufMs: st.lastBufMs,
      gaps: countGaps(st.gapTimes, this._clock.now()),
    };
  }

  /** For a stats log: what arrived from `peer` in its current capture
   *  session (`ep`), cumulative; null with no voice from them. */
  getReceiveCounters(peer: PeerId): (VoiceRxCounters & { ep: number | null }) | null {
    const st = this.peers.get(peer);
    if (!st) return null;
    return { ep: st.epoch, ...st.counters };
  }

  /** For a stats log, its one reader: the worst lateness and buffer
   *  depth since the last call. */
  takeReceivePeaks(peer: PeerId): {
    lateMaxMs: number;
    bufMaxMs: number;
    holdMaxMs: number;
    late: { p50: number; p90: number; p99: number } | null;
    /** Distinct packet lengths (ms, from the TOC byte) that arrived. */
    pktMs: string | null;
    /** Distinct decoded blocks, `frames@rate x channels`. */
    decoded: string | null;
  } | null {
    const st = this.peers.get(peer);
    if (!st) return null;
    const peaks = {
      lateMaxMs: Math.round(st.peakLateMs),
      bufMaxMs: st.peakBufMs,
      holdMaxMs: st.peakHoldMs,
      late: latenessPercentiles(st.lateWindow),
      pktMs: st.pktWindow.take(),
      decoded: st.decWindow.take(),
    };
    st.lateWindow = [];
    st.peakLateMs = 0;
    st.peakBufMs = 0;
    st.peakHoldMs = 0;
    return peaks;
  }

  /** For a stats log: frames we sent `peer` and frames the send window
   *  withheld from them, in this capture session (`ep`); null if we sent
   *  them nothing. A receiver's `framesPrimary` against `framesSent` is
   *  what was lost in transit. */
  getSendCounters(peer: PeerId): { ep: number; framesSent: number; framesHeld: number } | null {
    const c = this._sendCounters.get(peer);
    return c ? { ep: this.epoch, framesSent: c.framesSent, framesHeld: c.framesHeld } : null;
  }

  /** For a stats log, its one reader: the worst queue to `peer` since
   *  the last call (as `getSendQuality().queueMs`). */
  takeSendPeakQueueMs(peer: PeerId): number | null {
    const c = this._sendCounters.get(peer);
    if (!c) return null;
    const peak = c.peakQueueMs;
    c.peakQueueMs = 0;
    return peak;
  }

  /** Frames the cadence pause discarded this capture session, for every
   *  target at once. */
  getFramesPaused(): number {
    return this._framesPaused;
  }

  /**
   * For display, our voice to one person: `queueMs`, how long our oldest
   * unacknowledged packet to them has waited past the base round trip (0
   * with nothing outstanding, null before their first ack); `held`,
   * packets withheld from them in the last minute. Null if we have not
   * sent them voice this session.
   */
  getSendQuality(peer: PeerId): { queueMs: number | null; held: number } | null {
    const ledger = this._sendLedgers.get(peer);
    if (!ledger) return null;
    const now = this._clock.now();
    const base = voiceBaseRttMs(ledger);
    const queueMs =
      base === null ? null : ledger.sent.length === 0 ? 0 : Math.max(0, now - ledger.sent[0].atMs - base);
    return { queueMs, held: countGaps(this._heldTimes.get(peer) ?? [], now) };
  }

  /** For display: the last full one-second send window. */
  getSendStats(): { kbps: number; dropped: number; holding: number } {
    return this._lastVoiceTx;
  }

  /**
   * For a stats log, its one reader (2026-11-24): the spread of the gaps
   * between our voice sends (nominal: one batch period) and of how long
   * the host's `send` took to resolve each, since the last call. Sends
   * that leave in clumps, or a channel slow to accept them, are lateness
   * the receiver sees and cannot attribute. Null when nothing was sent.
   */
  takeSendSpread(): {
    gap: { p50: number; p90: number; p99: number } | null;
    await: { p50: number; p90: number; p99: number } | null;
    /** Distinct lengths (ms) of the packets our encoder made. */
    pktMs: string | null;
  } | null {
    if (this._sendsThisLogWindow === 0) return null;
    const spread = {
      gap: latenessPercentiles(this._sendGaps),
      await: latenessPercentiles(this._sendAwaits),
      pktMs: this._encodedPktMs.take(),
    };
    this._sendGaps = [];
    this._sendAwaits = [];
    this._sendsThisLogWindow = 0;
    return spread;
  }

  private _resetSendWindow(): void {
    this._sendGaps = [];
    this._sendAwaits = [];
    this._sendsThisLogWindow = 0;
    this._lastSendAtMs = null;
    this._sendLedgers.clear();
    this._holding.clear();
    this._heldTimes.clear();
    this._sendCounters.clear();
    this._framesPaused = 0;
    this._lastVoiceTx = { kbps: 0, dropped: 0, holding: 0 };
    this._voiceTx = { windowStartMs: 0, sends: 0, bytes: 0, dropped: 0, probes: 0, maxAwaitMs: 0 };
  }

  /**
   * A receiver's ack (the host routes kind `'voice-ack'` here): the
   * highest seq it played in our capture session `ep`. An ack for another
   * session is stale and ignored; an ack for a seq at or below one already
   * acknowledged lowers nothing (`recordVoiceAck`).
   */
  receiveAck(peer: PeerId, payload: string): void {
    let msg: { v?: unknown; ep?: unknown; seq?: unknown; late?: unknown; idle?: unknown };
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (msg?.v !== 1 || typeof msg.ep !== 'number' || typeof msg.seq !== 'number') return;
    if (!Number.isFinite(msg.seq) || msg.ep !== this.epoch) return;
    const ledger = this._sendLedgers.get(peer);
    if (!ledger) return;
    // The listener's report on our audio; absent from an older build.
    const ms = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    const lateMs = ms(msg.late);
    const idleMs = ms(msg.idle);
    const report = lateMs !== undefined && idleMs !== undefined ? { lateMs, idleMs } : undefined;
    this._sendLedgers.set(peer, recordVoiceAck(ledger, msg.seq, this._clock.now(), report));
  }

  /** Owe `peer` an ack for `seq`; sent at once if none went out within
   *  `VOICE_ACK_INTERVAL_MS`, otherwise when that interval ends. */
  private _scheduleAck(peer: PeerId, ep: number, seq: number): void {
    const now = this._clock.now();
    let owed = this._acksOut.get(peer);
    if (!owed) {
      owed = { lastAtMs: null, timer: undefined, heartbeat: undefined, ep, seq };
      this._acksOut.set(peer, owed);
    }
    owed.ep = ep;
    owed.seq = seq;
    if (owed.timer !== undefined) return;
    const wait = owed.lastAtMs === null ? 0 : owed.lastAtMs + VOICE_ACK_INTERVAL_MS - now;
    if (wait <= 0) {
      this._sendAck(peer);
      return;
    }
    const entry = owed;
    entry.timer = this._clock.setTimeout(() => {
      entry.timer = undefined;
      this._sendAck(peer);
    }, wait);
  }

  /**
   * Sends the ack: the playhead, and our report on the sender's audio:
   * `late`, how late its newest packet arrived against the session
   * floor, and `idle`, how long since any arrived. The sender's hold
   * decision reads the report (`decideVoiceSend`), because the ack's own
   * timing cannot say which direction is slow. After packets stop, the
   * report repeats every `VOICE_ACK_HEARTBEAT_INTERVAL_MS` for
   * `VOICE_ACK_HEARTBEAT_FOR_MS`: a sender whose path is blocked is told
   * so while our path to it still works.
   */
  private _sendAck(peer: PeerId): void {
    const owed = this._acksOut.get(peer);
    if (!owed || !this.host) return;
    const now = this._clock.now();
    owed.lastAtMs = now;
    const st = this.peers.get(peer);
    const idleMs = st && st.lastAcceptedMs > 0 ? now - st.lastAcceptedMs : 0;
    const late = Math.round(st?.reportLateMs ?? 0);
    this.host
      .send(
        'voice-ack',
        JSON.stringify({ v: 1, ep: owed.ep, seq: owed.seq, late, idle: Math.round(idleMs) }),
        new Set([peer])
      )
      .catch(() => {});
    this._clock.clearTimeout(owed.heartbeat);
    owed.heartbeat = undefined;
    if (idleMs + VOICE_ACK_HEARTBEAT_INTERVAL_MS > VOICE_ACK_HEARTBEAT_FOR_MS) return;
    const entry = owed;
    entry.heartbeat = this._clock.setTimeout(() => {
      entry.heartbeat = undefined;
      // A due or pending ack reports instead.
      if (entry.timer === undefined && this._acksOut.get(peer) === entry) this._sendAck(peer);
    }, VOICE_ACK_HEARTBEAT_INTERVAL_MS);
  }

  /** Local send stamp (not a wire timestamp — `wts` is that, and stays
   *  wall-clock). Consumers compare this against peerLastRecvMs, so both
   *  must share the host's timebase. Stamped at actual send time —
   *  batching defers it by ≤ 60 ms, well inside every consumer's window. */
  private stampSent(targets: ReadonlySet<PeerId>): void {
    const now = this._clock.now();
    for (const peer of targets) {
      this.peerLastSentMs.set(peer, now);
    }
  }

  async stopCapture(): Promise<void> {
    this.capture.stop();
    this.encodingTrack = null;
    if (this.encoder) {
      try {
        this.encoder.close();
      } catch {
        // encoder already closed
      }
      this.encoder = null;
    }
    if (this.micHandle) {
      try {
        this.micHandle.release();
      } catch {
        // handle already released
      }
      this.micHandle = null;
    }
    this.seq = 0;
    this._resetSendWindow();
    // Drop, don't send: buffered batch frames are stale audio by the time
    // capture stops, and a trailing send would race the teardown that
    // stopped us (see `batchBuffer`).
    this.batchBuffer = [];
  }

  // ----- receive side -----------------------------------------------------

  /**
   * Sender wall-clock time (ms) of the audio currently audible from this
   * peer, projected from the most recent playout anchor along the audio
   * clock. Null when no anchored audio is flowing (peer never sent `wts`,
   * voice idle/muted, or the anchor is stale). A filmstrip display uses
   * this to measure audio/video skew on the shared sender timebase.
   */
  getPlayoutSenderTimeMs(peer: PeerId): number | null {
    const state = this.peers.get(peer);
    const anchor = state?.playoutAnchor;
    if (!state || !anchor) return null;
    if (Date.now() - anchor.setAtMs > PLAYOUT_ANCHOR_MAX_AGE_MS) return null;
    const ctx = this.audioContext;
    if (!ctx) return null;
    return estimatePlayoutSenderTimeMs(anchor, ctx.currentTime);
  }

  receiveFrame(peer: PeerId, chunk: string) {
    // Both wire formats, regardless of what the host advertises: a v2
    // batch yields its member payloads, a legacy sender yields one.
    let payloads: VoiceFramePayload[];
    try {
      payloads = unpackVoicePayload(chunk);
    } catch {
      return;
    }
    let state = this.peers.get(peer);
    if (!state) {
      const created = this.openPeer(peer);
      if (!created) return;
      state = created;
    }
    const st = state;
    // Per-payload admission (`decideVoiceAdmission`) — session-epoch
    // routing wrapped around the old playhead dedupe: a primary already
    // played means every redundant copy it carries is older still; a
    // batch member is judged on its own seq, exactly as its legacy
    // single-frame equivalent was. Also drops non-frame JSON a legacy
    // parse accepted. Adoption mutates the session state in payload
    // order, so later members of the adopting packet admit as
    // in-session.
    const nowClockMs = this._clock.now();
    const fresh: VoiceFramePayload[] = [];
    for (const p of payloads) {
      if (p == null || typeof p.seq !== 'number') continue;
      const admission = decideVoiceAdmission({
        epoch: typeof p.ep === 'number' ? p.ep : null,
        seq: p.seq,
        lastEpoch: st.epoch,
        lastSeq: st.lastSeq,
        msSinceAccepted: st.lastAcceptedMs === 0 ? null : nowClockMs - st.lastAcceptedMs,
      });
      switch (admission.action) {
        case 'adopt-session': {
          const prev = st.epoch;
          st.epoch = p.ep as number;
          st.lastSeq = 0;
          // Per-session playout mappings: the new encoder session restarts
          // its µs timestamps, so projecting through the old anchor/wts
          // entries would mis-anchor A/V sync until they aged out.
          st.playoutAnchor = null;
          st.wtsByTs.clear();
          // Counters are per capture session, like the sender's.
          st.counters = initialVoiceRxCounters();
          st.lastPlayedWtsMs = null;
          // Frames still waiting belong to the old session.
          st.held = [];
          // The new session has its own clock stamps and its own floor.
          st.floor = null;
          st.reportLateMs = 0;
          this._clock.clearTimeout(st.holdTimer);
          st.holdTimer = undefined;
          this.host?.log(
            `VoiceSessionAdopt [${peer.slice(0, 8)}] ` +
              `epoch=${p.ep} prev=${prev ?? 'none'} seq=${p.seq} reason=${admission.reason}`
          );
          fresh.push(p);
          break;
        }
        case 'accept':
          fresh.push(p);
          break;
        case 'drop':
          // A primary the playhead already passed: it arrived after its
          // gap was declared, or after a redundant copy played.
          if (admission.reason === 'stale-seq') st.counters.framesStale += 1;
          break;
        default: {
          const exhaustive: never = admission;
          void exhaustive;
        }
      }
    }
    if (fresh.length === 0) return;

    st.lastAcceptedMs = nowClockMs;
    this.peerLastRecvMs.set(peer, nowClockMs);

    // --- jitter: EWMA of absolute deviation of packet inter-arrival from
    // the nominal period. Measured per PACKET (one signal arrival), not per
    // carried frame: a v2 batch of N frames nominally arrives N×20ms after
    // its predecessor, so the nominal period scales with the frame count
    // (legacy payloads keep the old 20ms). alpha = 0.1 for slow smoothing. ---
    const now = Date.now();
    if (state.lastArrivalMs > 0) {
      const delta = now - state.lastArrivalMs;
      // Cap the per-sample deviation. A frame arriving after a long
      // silence/stall produces a huge inter-arrival delta that is not
      // jitter — feeding it raw spiked the EWMA to nonsense values
      // (e.g. jit=148966ms in merged logs). 200ms is well past any real
      // jitter for 20ms Opus frames.
      const nominalMs = 20 * payloads.length;
      const deviation = Math.min(Math.abs(delta - nominalMs), 200);
      state.jitterEwma = 0.1 * deviation + 0.9 * state.jitterEwma;
    }
    state.lastArrivalMs = now;

    // Each payload offers its redundant (older) frames and its primary to
    // the reorder window (`voice-reorder.ts`), which plays them in seq
    // order: a frame ahead of a gap waits for the gap to fill, because
    // the conductor does not keep the order of direct signals. A frame
    // dropped in its own packet is recovered from the copy on a later
    // one. Loss is counted per FRAME, when the wait ends: only seqs no
    // packet brought in time count as missing.
    const offered: OfferedFrame[] = [];
    // A packet that waited in a queue (voice send window): acknowledged
    // through lastSeq, never played, because it is old audio. Judged
    // once per PACKET, by its newest frame, and recorded as ONE sample:
    // `VOICE_TRANSIT_SAMPLES` is a count of packets. One sample per
    // frame made that memory 5 s where the sender's rule and the link
    // simulation assume 15 s, so a slowly growing queue never read as
    // late and 5 s of grace audio filled it (second review 2026-11-26).
    let stale = false;
    const newest = fresh[fresh.length - 1];
    if (typeof newest.wts === 'number') {
      const transitMs = now - newest.wts;
      const lateMs = voiceFrameLateMs(state.transits, transitMs);
      stale = lateMs > VOICE_STALE_PLAY_MS;
      state.lastLateMs = lateMs;
      if (lateMs > state.peakLateMs) state.peakLateMs = lateMs;
      if (state.lateWindow.length < LATE_WINDOW_MAX_SAMPLES) state.lateWindow.push(lateMs);
      if (stale && !state.inLateRun) state.gapTimes = recordGap(state.gapTimes, nowClockMs);
      state.inLateRun = stale;
      // At most one sample per `VOICE_TRANSIT_SAMPLE_MIN_MS`, so the
      // memory spans at least 15 s with or without batching.
      if (nowClockMs - state.lastTransitSampleMs >= VOICE_TRANSIT_SAMPLE_MIN_MS) {
        state.transits = recordVoiceTransit(state.transits, transitMs);
        state.lastTransitSampleMs = nowClockMs;
      }
      // What we report to the sender is measured against the session
      // floor, which a queue cannot drag along (`foldVoiceFloor`).
      state.floor = foldVoiceFloor(state.floor, transitMs, nowClockMs);
      state.reportLateMs = voiceLateVsFloor(state.floor, transitMs, nowClockMs);
    }
    for (const payload of fresh) {
      if (Array.isArray(payload.red)) {
        for (const f of payload.red) offered.push({ frame: f, primary: false, stale });
      }
      // Arrived behind a frame that is already waiting: out of order.
      if (state.held.some(h => h.frame.seq > payload.seq)) state.counters.framesReordered += 1;
      offered.push({
        frame: { seq: payload.seq, ts: payload.ts, type: payload.type, data: payload.data, wts: payload.wts },
        primary: true,
        stale,
      });
    }
    state.held = holdFrames(state.held, offered, nowClockMs);
    this._drainHeld(peer, state);

    // Publish stats on a ~1s cadence (when the window closes). Computing
    // per-frame would write 50 times/sec for no visual benefit.
    if (now - state.windowStartMs >= 1000) {
      const total = state.receivedCount + state.lostCount;
      const loss = total > 0 ? (state.lostCount / total) * 100 : 0;
      const existing = this.voiceRxStats.get(peer) ?? {
        jitterMs: null,
        lossPercent: null,
      };
      existing.jitterMs = Math.round(state.jitterEwma * 10) / 10;
      existing.lossPercent = Math.round(loss * 10) / 10;
      this.voiceRxStats.set(peer, existing);
      if (state.staleSkipped > 0) {
        this.host?.log(
          `VoiceStaleSkipped [${peer.slice(0, 8)}] frames=${state.staleSkipped} ` +
            `overMs=${VOICE_STALE_PLAY_MS}`
        );
      }
      state.staleSkipped = 0;
      state.lostCount = 0;
      state.receivedCount = 0;
      state.windowStartMs = now;
    }
  }

  /**
   * Plays every held frame that is next in order (`drainReorder`), counts
   * what it plays and the gaps it declares, acknowledges the new
   * playhead, and arms the timer for a wait still open.
   */
  private _drainHeld(peer: PeerId, state: PeerVoiceState): void {
    const nowMs = this._clock.now();
    const r = drainReorder({ lastSeq: state.lastSeq, held: state.held, nowMs });
    for (const p of r.play) {
      if (p.gapBefore > 0) {
        state.lostCount += p.gapBefore;
        state.counters.framesMissing += p.gapBefore;
        state.counters.lostMissingMs += p.gapBefore * VOICE_FRAME_MS;
      }
      state.receivedCount += 1;
      if (p.primary) state.counters.framesPrimary += 1;
      else state.counters.framesRecovered += 1;
      if (p.waitedMs > state.peakHoldMs) state.peakHoldMs = p.waitedMs;
      if (p.stale) {
        state.staleSkipped += 1;
        state.counters.lostLateMs += VOICE_FRAME_MS;
      } else this.decodeVoiceFrame(state, p.frame);
    }
    state.lastSeq = r.lastSeq;
    state.held = r.held;
    this._clock.clearTimeout(state.holdTimer);
    state.holdTimer =
      r.deadlineMs === null
        ? undefined
        : this._clock.setTimeout(() => {
            state.holdTimer = undefined;
            if (this.peers.get(peer) === state) this._drainHeld(peer, state);
          }, Math.max(0, r.deadlineMs - nowMs));
    // Acknowledge what we played (voice send window). A sender with no
    // epoch is a build that reads no acks.
    if (state.epoch !== null && r.play.length > 0) {
      this._scheduleAck(peer, state.epoch, state.lastSeq);
    }
  }

  /** Hand one frame's packet to the peer decoder. */
  private decodeVoiceFrame(state: PeerVoiceState, frame: VoiceFrame) {
    // Remember the sender wall-clock stamp so playPcm (which only sees the
    // decoded µs timestamp) can anchor sender time to the audio clock.
    // Prune oldest entries if the decoder swallows frames without emitting
    // output (insertion order = oldest first).
    if (typeof frame.wts === 'number') {
      state.wtsByTs.set(frame.ts, frame.wts);
      if (state.wtsByTs.size > 64) {
        const oldest = state.wtsByTs.keys().next().value;
        if (oldest !== undefined) state.wtsByTs.delete(oldest);
      }
    }
    // The backend contains its own failures (the WebCodecs one logs and
    // returns); this catch keeps a throwing third-party codec from taking
    // the whole receive loop down with one bad frame, as Presence's
    // per-frame try/catch did.
    try {
      const data = base64ToBytes(frame.data);
      state.pktWindow.add(String(opusPacketDurationMs(data) ?? '-'));
      state.decoder.decode({
        type: frame.type,
        timestampUs: frame.ts,
        data,
      });
    } catch (e) {
      console.error('voice: decode failed', e);
    }
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.audioContext) return this.audioContext;
    // Borrow the host's shared context. On unbind we drop the reference but
    // don't close it — disposal is the host's.
    if (!this.host) return null;
    const ac = this.host.audioContext();
    this.audioContext = ac;
    return ac;
  }

  private openPeer(peer: PeerId): PeerVoiceState | null {
    const codec = this.resolveCodec();
    if (!codec) {
      if (!this._noCodecLogged.has(peer)) {
        this._noCodecLogged.add(peer);
        console.error(
          'voice: no Opus codec available (pass VoiceHost.codec, e.g. wasmOpus())'
        );
      }
      return null;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx) return null;

    const state: PeerVoiceState = {
      // Assigned immediately below — the decoder's output callback closes
      // over `state`, so the record has to exist first.
      decoder: null as unknown as OpusDecoder,
      nextPlaybackTime: 0,
      lastSeq: 0,
      epoch: null,
      lastAcceptedMs: 0,
      lastArrivalMs: 0,
      jitterEwma: 0,
      lostCount: 0,
      receivedCount: 0,
      windowStartMs: Date.now(),
      wtsByTs: new Map(),
      playoutAnchor: null,
      transits: initialVoiceTransits(),
      staleSkipped: 0,
      lastLateMs: 0,
      inLateRun: false,
      gapTimes: [],
      counters: initialVoiceRxCounters(),
      lastPlayedWtsMs: null,
      lastBufMs: 0,
      peakLateMs: 0,
      peakBufMs: 0,
      held: [],
      holdTimer: undefined,
      peakHoldMs: 0,
      floor: null,
      reportLateMs: 0,
      lastTransitSampleMs: -Infinity,
      lateWindow: [],
      pktWindow: new DistinctValues(),
      decWindow: new DistinctValues(),
    };
    try {
      state.decoder = codec.createDecoder(
        (pcm, ts, decoded) => this.playPcm(state, peer, pcm, ts, decoded),
        (e: unknown) => console.error(`voice: decoder error ${peer.slice(0, 8)}`, e)
      );
    } catch (e) {
      console.error('voice: decoder configure failed', e);
      return null;
    }
    this.peers.set(peer, state);
    this.host?.log(
      `VoicePlayoutOpen [${peer.slice(0, 8)}] codec=${codec.name} ctxRate=${ctx.sampleRate}`
    );
    return state;
  }

  /**
   * One decoded 20 ms block. Below the codec seam this is Presence's
   * `playAudioData` minus the AudioData→Float32 copy (the backend does it):
   * mono, `VOICE_SAMPLE_RATE`, `pcm.length` frames.
   */
  private playPcm(
    state: PeerVoiceState,
    peer: PeerId,
    pcm: Float32Array,
    timestampUs: number,
    decoded?: DecodedShape
  ) {
    state.decWindow.add(
      `${pcm.length}@${decoded?.sampleRate ?? '-'}x${decoded?.numberOfChannels ?? '-'}`
    );
    const ctx = this.audioContext;
    if (!ctx) return;
    try {
      const sampleRate = VOICE_SAMPLE_RATE;
      const numberOfFrames = pcm.length;
      const buffer = ctx.createBuffer(1, numberOfFrames, sampleRate);
      // `getChannelData(0).set` rather than `copyToChannel`: identical for a
      // freshly created buffer, and it accepts the decoder's Float32Array
      // whatever backing buffer it carries.
      buffer.getChannelData(0).set(pcm);

      // Peak detection for the volume indicator. Sample every 10th
      // value — 96 iterations for a typical 960-sample Opus frame.
      // ~1 microsecond per peer, zero allocations.
      let peak = 0;
      for (let i = 0; i < pcm.length; i += 10) {
        const v = pcm[i] < 0 ? -pcm[i] : pcm[i];
        if (v > peak) peak = v;
      }
      this.peerAudioLevels.set(peer, peak);

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      // A peer this listener muted is scheduled as usual and connected to
      // nothing, so the playout state stays what it would be unmuted.
      if (!this._mutedPeers.has(peer)) source.connect(ctx.destination);

      const now = ctx.currentTime;
      const jitterSec = JITTER_BUFFER_MS / 1000;
      const driftSec = PLAYBACK_RESET_DRIFT_MS / 1000;
      const frameDurationSec = numberOfFrames / sampleRate;
      // Pure scheduling decision (see voice-playout.ts). The key property: for a
      // buffer that has drifted too deep (a relay-delivered backlog decoded
      // faster than real time) it DROPS the frame rather than re-anchoring the
      // head backward — re-anchoring would overlap audio already committed
      // ahead, the "voice on top of itself" bug.
      const prevHead = state.nextPlaybackTime;
      const decision = decidePlayout(prevHead, now, frameDurationSec, jitterSec, driftSec);
      state.nextPlaybackTime = decision.nextPlaybackTime;
      // Resolve the sender wall-clock stamp for this frame (set in
      // decodeVoiceFrame keyed by the µs timestamp, which the decoder
      // preserves onto its output). Consumed whether we play or drop.
      const wts = state.wtsByTs.get(timestampUs);
      if (wts !== undefined) state.wtsByTs.delete(timestampUs);
      if (decision.reason === 'behind') {
        this._logPlayoutReset(peer, 'behind', now - prevHead);
        state.counters.silenceMs += silenceInsertedMs({
          prevHeadSec: prevHead,
          atSec: decision.at,
          prevWtsMs: state.lastPlayedWtsMs,
          wtsMs: wts,
          frameMs: frameDurationSec * 1000,
        });
      } else if (decision.reason === 'overcap-drop') {
        this._logPlayoutReset(peer, 'overcap-drop', prevHead - now);
        state.counters.lostBurstMs += Math.round(frameDurationSec * 1000);
      }
      if (decision.action === 'drop') return;
      // Buffer depth: how far ahead of the audio clock this frame plays.
      state.lastBufMs = Math.round((decision.at - now) * 1000);
      if (state.lastBufMs > state.peakBufMs) state.peakBufMs = state.lastBufMs;
      if (wts !== undefined) state.lastPlayedWtsMs = wts;
      if (wts !== undefined) {
        state.playoutAnchor = {
          senderWtsMs: wts,
          atCtxSec: decision.at,
          setAtMs: Date.now(),
        };
      }
      source.start(decision.at);
    } catch (e) {
      console.error('voice: playback error', e);
    }
  }

  /**
   * Diagnostic for the hypothesized burst-overlap ("voice on top of itself")
   * bug. Counts playout-head re-anchors per peer and logs a throttled summary.
   * The `overcap-drop` branch is the one that previously snapped the head
   * backward and overlapped already-scheduled audio; sustained counts there
   * (correlate the timestamps against relay flaps to find the cadence driver)
   * are what would confirm the burst-delivery mechanism.
   */
  private _logPlayoutReset(
    peer: PeerId,
    branch: 'behind' | 'overcap-drop',
    aheadOrBehindSec: number
  ) {
    const c = this._playoutResetCounts.get(peer) ?? { behind: 0, overcapDrop: 0 };
    if (branch === 'behind') c.behind += 1;
    else c.overcapDrop += 1;
    this._playoutResetCounts.set(peer, c);
    const st = this.peers.get(peer);
    if (st && isAudibleGap({ kind: branch, ms: aheadOrBehindSec * 1000 })) {
      st.gapTimes = recordGap(st.gapTimes, this._clock.now());
    }

    const now = Date.now();
    const last = this._lastPlayoutLogMs.get(peer) ?? 0;
    if (now - last < 2000) return; // throttle
    this._lastPlayoutLogMs.set(peer, now);

    this.host?.log(
      `VoicePlayoutReset [${peer.slice(0, 8)}] branch=${branch} ` +
        `${branch === 'overcap-drop' ? 'ahead' : 'behind'}=${Math.round(aheadOrBehindSec * 1000)}ms ` +
        `totals: behind=${c.behind} overcap-drop=${c.overcapDrop}`
    );
  }
}
