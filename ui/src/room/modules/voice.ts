import { mdiBroadcast } from '@mdi/js';
import { get } from '@holochain-open-dev/stores';
import { decidePlayout } from './voice-playout';
import { decideVoiceAdmission, nextVoiceEpoch } from './voice-admission';
import { drainReorder, holdFrames, type HeldFrame, type OfferedFrame } from './voice-reorder';
import { estimatePlayoutSenderTimeMs, type PlayoutAnchor } from './av-sync';
import { registerModule } from './registry';
import type { ModuleDefinition } from './types';
import type { StreamsStore } from '../../streams-store';
import type { MicAcquireResult } from '../../mic-source';
import { Clock, systemClock } from '../../clock';
import { signalsSendTimings } from './send-timing';
import {
  countGaps,
  initialVoiceRxCounters,
  isAudibleGap,
  latenessPercentiles,
  recordGap,
  silenceInsertedMs,
  VOICE_FRAME_MS,
  type VoiceRxCounters,
} from './voice-quality';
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
} from './voice-send-window';

/** Receivers acknowledge played voice on this module id (2026-11-20).
 *  Older builds register no such module and ignore it. */
export const VOICE_ACK_MODULE_ID = 'voice-rx';

/**
 * How long a playout anchor stays projectable after it was set. NOT a
 * liveness window — it serves A/V-sync projection validity, not any of the
 * four liveness predicates (a stale anchor would drift open-loop; the
 * jitter buffer + drift cap horizon is ~0.5s, so 3s is comfortably past
 * any legitimate scheduling gap). Coincidentally equal to
 * MEDIA_LIVE_WINDOW_MS; the values are unrelated and may diverge. Both
 * sides of the comparison (`setAtMs`, the read in
 * `getPlayoutSenderTimeMs`) are local wall-clock stamps, per this file's
 * clock rule: presence-relevant stamps ride the store clock, local
 * scheduling arithmetic stays on wall clock.
 */
const PLAYOUT_ANCHOR_MAX_AGE_MS = 3000;

/**
 * Voice module — sends audio to all peers in the room over Holochain remote
 * signals (the same channel `screen-share` uses for SDP). No WebRTC. No new
 * zome calls. The signal envelope reuses `ModuleData` so the existing
 * sendModuleData / handleModuleData / onData wiring carries everything.
 *
 * Capture: MicSource (shared mic track) → MediaStreamTrackProcessor → AudioEncoder (Opus)
 * Wire   : { seq, ts, wts, type, data(base64) } in JSON, sent via sendModuleData
 * Play   : AudioDecoder → AudioBufferSourceNode scheduled into a small jitter buffer
 *
 * Phase 4 moved the mic acquisition out of this module: voice now acquires
 * a handle from `streamsStore.micSource` instead of calling `getUserMedia`
 * itself. Consequences:
 *
 *   - WebRTC and voice share a single device. Toggling the mic button mutes
 *     both (via `track.enabled = false`), no separate voice mute path.
 *   - Device changes from the audio chevron replace the shared track; voice
 *     rebuilds its MediaStreamTrackProcessor on the `onTrackChanged`
 *     consumer callback.
 *   - Voice no longer owns an `AudioContext`; it borrows the single shared
 *     one that MicSource owns. The squelch synth and future playback
 *     consumers all schedule into that one context.
 *
 * NOTE: still intentionally minimal v1 on the wire protocol. No AEC beyond
 * what getUserMedia provides, no PLC, no FEC, no per-peer subscription —
 * every peer in `_knownAgents` receives every frame. See research notes
 * for the path to datagram transport / native AEC.
 */

// WebCodecs types are not in lib.dom for older TS targets, so use locals.
type AnyEncodedAudioChunk = any;
type AnyAudioData = any;

export interface VoiceFrame {
  seq: number;
  ts: number; // microseconds (matches WebCodecs timestamp)
  type: 'key' | 'delta';
  data: string; // base64-encoded chunk bytes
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

/**
 * The ack a receiver sends on `VOICE_ACK_MODULE_ID` (`_sendAck`): the
 * playhead (`ep`, `seq`) and the receiver's report on the sender's audio
 * (`late`, `idle`, ms). Declared as an interface so the wire-drift alarm
 * (`scripts/check-signals-media-drift.mjs`) can hold it against the
 * signals-media fixture.
 */
export interface VoiceAckPayload {
  v: 1;
  ep: number;
  seq: number;
  late: number;
  idle: number;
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
  decoder: any; // AudioDecoder
  /** audioContext.currentTime at which the next decoded chunk should start */
  nextPlaybackTime: number;
  /** highest seq seen from this peer WITHIN the adopted session (for
   *  drop-old-packets; reset to 0 on session adoption) */
  lastSeq: number;
  /** Adopted capture-session epoch (frame `ep`); null before any
   *  epoch-bearing frame from this peer. */
  epoch: number | null;
  /** Store-clock ms of the last ACCEPTED frame — the quiet-window input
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
   * WebCodecs timestamp (µs) → sender wall-clock ms (`wts`), bridging
   * the encoded frame (which carries wts) to the decoded AudioData
   * (which only carries the µs timestamp) across the async decoder.
   * Entries are deleted at playout; pruned by size as a leak guard for
   * frames the decoder swallows.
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
  /** Audible gaps (`voice-quality.ts`), store-clock times, last minute. */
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
  /** Store-clock time of the last sample put into `transits`. */
  lastTransitSampleMs: number;
  /** Lateness of each packet since `takeReceivePeaks` (log only). */
  lateWindow: number[];
}

/** Packets whose lateness one log window keeps (a memory bound for a
 *  window nobody reads; a full minute at the per-frame rate). Log only. */
const LATE_WINDOW_MAX_SAMPLES = 3000;
/** The same bound for the sender's gap and await windows. Log only. */
const SEND_SPREAD_MAX_SAMPLES = 3000;

const JITTER_BUFFER_MS = 80;
const PLAYBACK_RESET_DRIFT_MS = 400;

/**
 * Frames per batched voice signal when every current signals target
 * advertises `voice-batch-v1` (`CAP_VOICE_BATCH`, wire-contract.ts).
 * Batching adds ≤ `VOICE_BATCH_FRAMES` × 20 ms = 60 ms send latency —
 * inside the existing 80 ms jitter buffer (`JITTER_BUFFER_MS`) — and cuts
 * the zome-call rate from 50/s to ~17/s, which is what stops the voice
 * sender from collapsing the Holochain signal relay under load. NOT a
 * liveness threshold: it serves send cadence only.
 */
export const VOICE_BATCH_FRAMES = 3;

/** Wire encoding of a voice batch: `{ v: 2, frames }`. Receivers accept
 *  this AND the legacy single-object payload regardless of capability —
 *  the cap gates what we *send*, never what we can parse. */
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

class VoiceController {
  private store: StreamsStore | null = null;

  /** Store clock while bound (see bind()); systemClock otherwise. */
  private _clock: Clock = systemClock;

  // Send-side state (capture pipeline)
  private micHandle: MicAcquireResult | null = null;
  private encoder: any = null; // AudioEncoder
  private encoderReader: ReadableStreamDefaultReader<any> | null = null;

  /**
   * The track the reader above is actually pulling from. NOT
   * `micHandle.track`, which is frozen at acquire time: MicSource swaps
   * the output (a device change, or a system-audio share being built or
   * torn) and tells us through `onTrackChanged`, but the handle keeps its
   * original value. The mute gate below reads this one, or muting during
   * a share would silence the share for every signals peer — the shared
   * output track stays enabled by design and only the microphone's own
   * track is disabled (`MicSource._applyMute`).
   */
  private encodingTrack: MediaStreamTrack | null = null;
  /**
   * Monotonic generation counter for the capture pipeline. Incremented on
   * every (re)build — startCapture, stopCapture, device change. The pump
   * loop captures its generation on entry and exits when the counter moves
   * out from under it. Prevents racing pump loops from two overlapping
   * MediaStreamTrackProcessors after a device change.
   */
  private pipelineGeneration = 0;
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
   * `handleEncodedChunk`). Non-empty only while `store.voiceBatchEligible()`
   * (every current signals target advertised `CAP_VOICE_BATCH` as of the
   * last presence tick). Dropped — never sent — on
   * `stopCapture()`: by then the buffered audio is stale, and a trailing
   * send would race the reconciler teardown that stopped the capture.
   */
  private batchBuffer: VoiceFramePayload[] = [];

  /** Send window per target (`voice-send-window.ts`); reset per capture
   *  session, because seqs restart. */
  private _sendLedgers = new Map<string, VoiceSendLedger>();
  /** Targets currently held back, with when the hold began and how many
   *  packets it dropped; logged on entry and exit. */
  private _holding = new Map<string, { sinceMs: number; dropped: number }>();
  /** Per target: when packets were withheld (store clock), last minute,
   *  for the SND row on that person's tile. */
  private _heldTimes = new Map<string, number[]>();
  /** Per target, this capture session: frames sent, frames withheld,
   *  and the worst queue since the stats log last took it. */
  /** Log-only windows behind `takeSendSpread`. */
  private _sendGaps: number[] = [];
  private _sendAwaits: number[] = [];
  private _sendsThisLogWindow = 0;
  private _lastSendAtMs: number | null = null;
  private _sendCounters = new Map<string, { framesSent: number; framesHeld: number; peakQueueMs: number }>();
  /** Frames the cadence pause discarded this capture session. */
  private _framesPaused = 0;
  /** One-second send stats behind `getSendStats`. */
  private _voiceTx = { windowStartMs: 0, sends: 0, bytes: 0, dropped: 0, probes: 0, maxAwaitMs: 0 };
  /** The last full window of `_voiceTx`, for display. */
  private _lastVoiceTx = { kbps: 0, dropped: 0, holding: 0 };
  /** Receive side: the ack owed to each sender. */
  private _acksOut = new Map<string, { lastAtMs: number | null; timer: number | undefined; heartbeat: number | undefined; ep: number; seq: number }>();

  // Receive-side state
  private audioContext: AudioContext | null = null;
  private peers = new Map<string, PeerVoiceState>();

  /**
   * Per-peer peak audio level from the most recent decoded frame.
   * Range 0.0–1.0. Written in playAudioData, read by the UI on its
   * existing render cycle (no reactive store — plain Map to avoid
   * triggering re-renders at 50 fps). Entries are removed when a peer's
   * decoder is closed.
   */
  peerAudioLevels = new Map<string, number>();

  /**
   * Wall-clock ms of the last voice frame we sent TO this peer. Updated in
   * handleEncodedChunk per target. Consumers (stats panel) compare against
   * Date.now() to decide if audio is actively flowing in each direction.
   */
  peerLastSentMs = new Map<string, number>();

  /**
   * Wall-clock ms of the last voice frame we received FROM this peer.
   * Updated in receiveFrame.
   */
  peerLastRecvMs = new Map<string, number>();

  /** Diagnostic (investigate/signals-double-audio): cumulative playout-head
   *  resets per peer, split by branch. `overcap-drop` is the burst-overlap
   *  avoidance; a non-trivial count there confirms the double-audio mechanism. */
  private _playoutResetCounts = new Map<string, { behind: number; overcapDrop: number }>();
  /** Throttle for VoicePlayoutReset logging (one line per peer per ~2s). */
  private _lastPlayoutLogMs = new Map<string, number>();

  bind(store: StreamsStore) {
    this.store = store;
    // Presence-relevant stamps (peerLastRecvMs) share the store's clock so
    // the freshness comparisons in streams-store read the same timebase.
    // Wire-timestamp arithmetic (jitter/transit vs the sender's payload.ts)
    // deliberately stays on wall-clock Date.now().
    this._clock = store.clock;
  }

  unbind() {
    this.stopCapture().catch(() => {});
    for (const [_, p] of this.peers) {
      try { p.decoder.close(); } catch {}
      this._clock.clearTimeout(p.holdTimer);
    }
    this.peers.clear();
    this.peerAudioLevels.clear();
    this.peerLastSentMs.clear();
    this.peerLastRecvMs.clear();
    this._playoutResetCounts.clear();
    this._lastPlayoutLogMs.clear();
    for (const a of this._acksOut.values()) {
      this._clock.clearTimeout(a.timer);
      this._clock.clearTimeout(a.heartbeat);
    }
    this._acksOut.clear();
    this._resetSendWindow();
    // AudioContext is owned by MicSource now — don't close it here. It
    // stays alive across voice deactivate/reactivate and is disposed by
    // StreamsStore.disconnect → MicSource.dispose.
    this.audioContext = null;
    this.store = null;
    this._clock = systemClock;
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
    if (!this.store) return false;
    if (this.micHandle) return true;

    const g: any = globalThis as any;
    if (!g.AudioEncoder || !g.MediaStreamTrackProcessor) {
      console.error('voice: WebCodecs / MediaStreamTrackProcessor not available');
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

    // Take whatever MicSource's output currently carries: the microphone,
    // an included system-audio share, or the two mixed. Every consumer
    // shares that one track. This deliberately does NOT ask for the device
    // (`needsDevice`) — the capture reconciler owns the microphone, on the
    // user's intent, and encoding a mic-less share must not open one. With
    // no output yet this returns null and the per-tick reconcile retries.
    const handle = await this.store.micSource.acquire({
      id: 'voice',
      outputOnly: true,
      onTrackChanged: (newTrack: MediaStreamTrack) => {
        this.onMicTrackChanged(newTrack).catch(e =>
          console.error('voice: onMicTrackChanged failed', e)
        );
      },
    });
    if (!handle) {
      console.error('voice: micSource.acquire failed');
      return false;
    }
    this.micHandle = handle;

    try {
      this.encoder = new g.AudioEncoder({
        output: (chunk: AnyEncodedAudioChunk) => this.handleEncodedChunk(chunk),
        error: (e: any) => console.error('voice: encoder error', e),
      });
      this.encoder.configure({
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: 1,
        bitrate: 24000,
      });
    } catch (e) {
      console.error('voice: encoder configure failed', e);
      this.stopCapture().catch(() => {});
      return false;
    }

    // Build the track processor + reader pair bound to the current track.
    const ok = this.buildTrackReader(handle.track);
    if (!ok) {
      this.stopCapture().catch(() => {});
      return false;
    }

    this.pipelineGeneration += 1;
    const gen = this.pipelineGeneration;
    this.pumpEncoder(gen).catch(e => console.error('voice: pump error', e));
    return true;
  }

  /**
   * Called by MicSource when the shared track is replaced (device change).
   * We must rebuild the MediaStreamTrackProcessor because it's bound to
   * the specific track instance. The encoder stays — it's track-agnostic
   * — so seq numbers and timestamps continue uninterrupted and peers'
   * decoders don't see a discontinuity.
   */
  private async onMicTrackChanged(newTrack: MediaStreamTrack): Promise<void> {
    if (!this.micHandle) return;

    // Cancel the existing reader to wake up the pump loop; bump the
    // generation so the old pump exits cleanly when its read() returns.
    if (this.encoderReader) {
      try { await this.encoderReader.cancel(); } catch {}
      this.encoderReader = null;
    }

    const ok = this.buildTrackReader(newTrack);
    if (!ok) {
      console.error('voice: failed to rebuild track reader after device change');
      return;
    }

    this.pipelineGeneration += 1;
    const gen = this.pipelineGeneration;
    this.pumpEncoder(gen).catch(e =>
      console.error('voice: pump error after device change', e)
    );
  }

  private buildTrackReader(track: MediaStreamTrack): boolean {
    const g: any = globalThis as any;
    try {
      const processor = new g.MediaStreamTrackProcessor({ track });
      this.encoderReader = processor.readable.getReader();
      this.encodingTrack = track;
      return true;
    } catch (e) {
      console.error('voice: failed to create MediaStreamTrackProcessor', e);
      return false;
    }
  }

  private async pumpEncoder(gen: number) {
    if (!this.encoderReader || !this.encoder) return;
    while (
      this.encoderReader &&
      this.encoder &&
      gen === this.pipelineGeneration
    ) {
      let read: ReadableStreamReadResult<any>;
      try {
        read = await this.encoderReader.read();
      } catch (e) {
        break;
      }
      if (read.done) break;
      // Another pump loop may have taken over while we were awaiting
      // read() — drop the value and exit.
      if (gen !== this.pipelineGeneration) {
        try { read.value?.close?.(); } catch {}
        break;
      }
      const audioData = read.value as AnyAudioData;
      if (!audioData) continue;
      try {
        // Read mute state directly from the shared track's enabled flag.
        // MicSource.setMuted(true) flips this across every consumer at
        // once, so muting via the mic button automatically silences voice
        // without voice having to subscribe to any separate mute event.
        const track = this.encodingTrack;
        if (track && track.enabled === false) {
          // Same rationale as the paused-cadence clear in
          // handleEncodedChunk (review I1, final-review wave F4): frames
          // buffered before a mute are stale by the whole mute duration —
          // left in place they would lead the first post-unmute flush,
          // resetting playout and poisoning av-sync on the receiver.
          this._discardBatch();
          continue;
        }
        if (this.encoder && this.encoder.state === 'configured') {
          this.encoder.encode(audioData);
        }
      } catch (e) {
        console.error('voice: encode failed', e);
      } finally {
        try { audioData.close(); } catch {}
      }
    }
  }

  private handleEncodedChunk(chunk: AnyEncodedAudioChunk) {
    if (!this.store) return;
    // Read the precomputed signals targets set. This is a cached derived
    // store value — no per-chunk recomputation, just a property read.
    const targets = get(this.store._signalsTargets);
    if (targets.size === 0) return;
    // Cadence gate (`decideSignalsMediaCadence` via the store's per-tick
    // evaluation): `paused` gates the SEND only — capture teardown remains
    // owned by the reconcilers/`_signalsTargets`, so recovery is just this
    // check reading a different mode. Voice keeps sending in 'voice-only';
    // frames encoded while paused are dropped, not buffered (stale audio).
    if (this.store.signalsCadence().mode === 'paused') {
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
    const buf = new Uint8Array(chunk.byteLength);
    chunk.copyTo(buf);
    const frame: VoiceFrame = {
      // Pre-increment: session seqs start at 1, keeping seq 0 free as the
      // receiver's "nothing accepted yet" sentinel (which session adoption
      // resets lastSeq to).
      seq: ++this.seq,
      ts: chunk.timestamp,
      type: chunk.type,
      data: bytesToBase64(buf),
      wts: Date.now(),
      ep: this.epoch,
    };

    // Batching applies only when EVERY current signals target advertises
    // `voice-batch-v1`: the payload is one broadcast (`sendModuleData`),
    // so a single legacy peer forces per-frame for everyone (mixed room ⇒
    // legacy). Batching adds ≤ VOICE_BATCH_FRAMES × 20 ms = 60 ms send
    // latency — inside the 80 ms jitter buffer. Receivers parse both
    // formats regardless of capability (`unpackVoicePayload`).
    if (this.store.voiceBatchEligible()) {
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
    // A cap flip mid-batch (a legacy peer just became a signals target)
    // flushes the buffered frames per-frame first, so they are neither
    // stranded nor reordered behind newer frames.
    if (this.batchBuffer.length > 0) {
      const buffered = this.batchBuffer;
      this.batchBuffer = [];
      for (const p of buffered) {
        this._sendVoice(JSON.stringify(p), p.seq, 1, targets);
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

  /**
   * Sends one voice payload to the targets whose send window admits it
   * (`decideVoiceSend`): a target whose oldest unacknowledged packet has
   * waited past its limit gets nothing, because the audio would arrive
   * old. Times the await for the filmstrip rate policy, which steps video
   * down when voice sends slow (spec 2026-11-19, voice first).
   */
  private _sendVoice(body: string, highestSeq: number, frames: number, targets: Set<string>): void {
    if (!this.store) return;
    const now = this._clock.now();
    this._maybeLogVoiceTx(now);
    const admitted = new Set<string>();
    for (const peer of targets) {
      const ledger = this._sendLedgers.get(peer) ?? initialVoiceSendLedger();
      const decision = decideVoiceSend(ledger, now, this.store.heardFromAgoMs?.(peer) ?? null);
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
    const send = this.store.sendModuleData('voice', body, admitted);
    void signalsSendTimings.timeSend('voice', body.length, () => this._clock.now(), send);
    if (this._lastSendAtMs !== null && this._sendGaps.length < SEND_SPREAD_MAX_SAMPLES) {
      this._sendGaps.push(now - this._lastSendAtMs);
    }
    this._lastSendAtMs = now;
    this._sendsThisLogWindow += 1;
    const settle = () => {
      const awaitMs = this._clock.now() - now;
      this._voiceTx.maxAwaitMs = Math.max(this._voiceTx.maxAwaitMs, awaitMs);
      if (this._sendAwaits.length < SEND_SPREAD_MAX_SAMPLES) this._sendAwaits.push(awaitMs);
    };
    send.then(settle, settle);
  }

  /** Logs a target's hold starting and ending (PresenceLogger, so the
   *  export shows when voice was dropped and for how long). A probe does
   *  not end a hold. */
  private _noteHold(peer: string, decision: VoiceSendDecision, now: number): void {
    const hold = this._holding.get(peer);
    if (!decision.send) {
      if (hold) {
        hold.dropped += 1;
        return;
      }
      this._holding.set(peer, { sinceMs: now, dropped: 1 });
      this.store?.logger.logCustomMessage(
        `VoiceSendWindow [${peer.slice(0, 8)}] holding oldestMs=${decision.oldestAgeMs} limitMs=${decision.limitMs}`,
      );
      return;
    }
    if (hold && decision.reason !== 'probe') {
      this._holding.delete(peer);
      this.store?.logger.logCustomMessage(
        `VoiceSendWindow [${peer.slice(0, 8)}] resumed afterMs=${now - hold.sinceMs} dropped=${hold.dropped} reason=${decision.reason}`,
      );
    }
  }

  /** Closes the one-second send window behind `getSendStats`. The
   *  per-second console line that printed it is gone (2026-11-23): the
   *  stats log carries the send counters in the export
   *  (`getSendCounters`, `takeSendPeakQueueMs`). */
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
  getReceiveQuality(agentPubKeyB64: string): { lateMs: number; bufMs: number; gaps: number } | null {
    const st = this.peers.get(agentPubKeyB64);
    if (!st) return null;
    return {
      lateMs: Math.round(st.lastLateMs),
      bufMs: st.lastBufMs,
      gaps: countGaps(st.gapTimes, this._clock.now()),
    };
  }

  /** For the stats log: what arrived from `peer` in its current capture
   *  session (`ep`), cumulative; null with no voice from them. */
  getReceiveCounters(agentPubKeyB64: string): (VoiceRxCounters & { ep: number | null }) | null {
    const st = this.peers.get(agentPubKeyB64);
    if (!st) return null;
    return { ep: st.epoch, ...st.counters };
  }

  /** For the stats log, its one reader: the worst lateness and buffer
   *  depth since the last call. */
  takeReceivePeaks(agentPubKeyB64: string): {
    lateMaxMs: number;
    bufMaxMs: number;
    holdMaxMs: number;
    late: { p50: number; p90: number; p99: number } | null;
  } | null {
    const st = this.peers.get(agentPubKeyB64);
    if (!st) return null;
    const peaks = {
      lateMaxMs: Math.round(st.peakLateMs),
      bufMaxMs: st.peakBufMs,
      holdMaxMs: st.peakHoldMs,
      late: latenessPercentiles(st.lateWindow),
    };
    st.lateWindow = [];
    st.peakLateMs = 0;
    st.peakBufMs = 0;
    st.peakHoldMs = 0;
    return peaks;
  }

  /** For the stats log: frames we sent `peer` and frames the send window
   *  withheld from them, in this capture session (`ep`); null if we sent
   *  them nothing. A receiver's `framesPrimary` against `framesSent` is
   *  what was lost in transit. */
  getSendCounters(agentPubKeyB64: string): { ep: number; framesSent: number; framesHeld: number } | null {
    const c = this._sendCounters.get(agentPubKeyB64);
    return c ? { ep: this.epoch, framesSent: c.framesSent, framesHeld: c.framesHeld } : null;
  }

  /** For the stats log, its one reader: the worst queue to `peer` since
   *  the last call (as `getSendQuality().queueMs`). */
  takeSendPeakQueueMs(agentPubKeyB64: string): number | null {
    const c = this._sendCounters.get(agentPubKeyB64);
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
   * For display, our voice to one person (the SND row on their tile):
   * `queueMs`, how long our oldest unacknowledged packet to them has
   * waited past the base round trip (0 with nothing outstanding, null
   * before their first ack); `held`, packets withheld from them in the
   * last minute. Null if we have not sent them voice this session.
   */
  getSendQuality(agentPubKeyB64: string): { queueMs: number | null; held: number } | null {
    const ledger = this._sendLedgers.get(agentPubKeyB64);
    if (!ledger) return null;
    const now = this._clock.now();
    const base = voiceBaseRttMs(ledger);
    const queueMs =
      base === null ? null : ledger.sent.length === 0 ? 0 : Math.max(0, now - ledger.sent[0].atMs - base);
    return { queueMs, held: countGaps(this._heldTimes.get(agentPubKeyB64) ?? [], now) };
  }

  /** For display: the last full one-second send window. */
  getSendStats(): { kbps: number; dropped: number; holding: number } {
    return this._lastVoiceTx;
  }

  /**
   * For the stats log, its one reader (2026-11-24): the spread of the
   * gaps between our voice sends (nominal: one batch period) and of how
   * long the local conductor took to accept each, since the last call.
   * Sends that leave in clumps, or a conductor slow to accept them, are
   * lateness the receiver sees and cannot attribute. Null when nothing
   * was sent.
   */
  takeSendSpread(): {
    gap: { p50: number; p90: number; p99: number } | null;
    await: { p50: number; p90: number; p99: number } | null;
  } | null {
    if (this._sendsThisLogWindow === 0) return null;
    const spread = { gap: latenessPercentiles(this._sendGaps), await: latenessPercentiles(this._sendAwaits) };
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

  /** A receiver's ack: the highest seq it played in our capture session
   *  `ep`. An ack for another session is stale and ignored. */
  receiveAck(agentPubKeyB64: string, chunk: string): void {
    let msg: { v?: unknown; ep?: unknown; seq?: unknown; late?: unknown; idle?: unknown };
    try {
      msg = JSON.parse(chunk);
    } catch {
      return;
    }
    if (msg?.v !== 1 || typeof msg.ep !== 'number' || typeof msg.seq !== 'number') return;
    if (!Number.isFinite(msg.seq) || msg.ep !== this.epoch) return;
    const ledger = this._sendLedgers.get(agentPubKeyB64);
    if (!ledger) return;
    // The listener's report on our audio; absent from an older build.
    const ms = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    const lateMs = ms(msg.late);
    const idleMs = ms(msg.idle);
    const report = lateMs !== undefined && idleMs !== undefined ? { lateMs, idleMs } : undefined;
    this._sendLedgers.set(agentPubKeyB64, recordVoiceAck(ledger, msg.seq, this._clock.now(), report));
  }

  /** Owe `peer` an ack for `seq`; sent at once if none went out within
   *  `VOICE_ACK_INTERVAL_MS`, otherwise when that interval ends. */
  private _scheduleAck(peer: string, ep: number, seq: number): void {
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
  private _sendAck(peer: string): void {
    const owed = this._acksOut.get(peer);
    if (!owed || !this.store) return;
    const now = this._clock.now();
    owed.lastAtMs = now;
    const st = this.peers.get(peer);
    const idleMs = st && st.lastAcceptedMs > 0 ? now - st.lastAcceptedMs : 0;
    const late = Math.round(st?.reportLateMs ?? 0);
    const ackPayload: VoiceAckPayload = {
      v: 1,
      ep: owed.ep,
      seq: owed.seq,
      late,
      idle: Math.round(idleMs),
    };
    this.store
      .sendModuleData(VOICE_ACK_MODULE_ID, JSON.stringify(ackPayload), [peer])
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
   *  wall-clock). The stats panel compares this against peerLastRecvMs,
   *  so both must share the store's timebase (PR #4 F2). Stamped at
   *  actual send time — batching defers it by ≤ 60 ms, well inside every
   *  consumer's window. */
  private stampSent(targets: ReadonlySet<string>): void {
    const now = this._clock.now();
    for (const peer of targets) {
      this.peerLastSentMs.set(peer, now);
    }
  }

  async stopCapture(): Promise<void> {
    // Invalidate any in-flight pump loop.
    this.pipelineGeneration += 1;
    this.encodingTrack = null;
    if (this.encoderReader) {
      try { await this.encoderReader.cancel(); } catch {}
      this.encoderReader = null;
    }
    if (this.encoder) {
      try { this.encoder.close(); } catch {}
      this.encoder = null;
    }
    if (this.micHandle) {
      try { this.micHandle.release(); } catch {}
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
   * voice idle/muted, or the anchor is stale). The filmstrip display uses
   * this to measure audio/video skew on the shared sender timebase.
   */
  getPlayoutSenderTimeMs(agentPubKeyB64: string): number | null {
    const state = this.peers.get(agentPubKeyB64);
    const anchor = state?.playoutAnchor;
    if (!state || !anchor) return null;
    if (Date.now() - anchor.setAtMs > PLAYOUT_ANCHOR_MAX_AGE_MS) return null;
    const ctx = this.audioContext;
    if (!ctx) return null;
    return estimatePlayoutSenderTimeMs(anchor, ctx.currentTime);
  }

  receiveFrame(agentPubKeyB64: string, chunk: string) {
    // Both wire formats, regardless of what capability we advertise: a v2
    // batch yields its member payloads, a legacy sender yields one.
    let payloads: VoiceFramePayload[];
    try {
      payloads = unpackVoicePayload(chunk);
    } catch {
      return;
    }
    let state = this.peers.get(agentPubKeyB64);
    if (!state) {
      const created = this.openPeer(agentPubKeyB64);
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
        msSinceAccepted:
          st.lastAcceptedMs === 0 ? null : nowClockMs - st.lastAcceptedMs,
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
          this.store?.logger.logCustomMessage(
            `VoiceSessionAdopt [${agentPubKeyB64.slice(0, 8)}] ` +
            `epoch=${p.ep} prev=${prev ?? 'none'} seq=${p.seq} reason=${admission.reason}`,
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
    this.peerLastRecvMs.set(agentPubKeyB64, nowClockMs);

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
    this._drainHeld(agentPubKeyB64, state);

    // Publish stats on a ~1s cadence (when the window closes). Computing
    // per-frame would write 50 times/sec for no visual benefit.
    if (now - state.windowStartMs >= 1000) {
      const total = state.receivedCount + state.lostCount;
      const loss = total > 0 ? (state.lostCount / total) * 100 : 0;
      if (this.store) {
        const existing = this.store.signalsStats.get(agentPubKeyB64) ?? {
          rttMs: null, jitterMs: null, lossPercent: null,
        };
        existing.jitterMs = Math.round(state.jitterEwma * 10) / 10;
        existing.lossPercent = Math.round(loss * 10) / 10;
        this.store.signalsStats.set(agentPubKeyB64, existing);
        if (state.staleSkipped > 0) {
          this.store.logger.logCustomMessage(
            `VoiceStaleSkipped [${agentPubKeyB64.slice(0, 8)}] frames=${state.staleSkipped} ` +
            `overMs=${VOICE_STALE_PLAY_MS}`,
          );
        }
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
  private _drainHeld(agentPubKeyB64: string, state: PeerVoiceState): void {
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
            if (this.peers.get(agentPubKeyB64) === state) this._drainHeld(agentPubKeyB64, state);
          }, Math.max(0, r.deadlineMs - nowMs));
    // Acknowledge what we played (voice send window). A sender with no
    // epoch is a build that reads no acks.
    if (state.epoch !== null && r.play.length > 0) {
      this._scheduleAck(agentPubKeyB64, state.epoch, state.lastSeq);
    }
  }

  /** Construct an EncodedAudioChunk for one frame and feed the peer decoder. */
  private decodeVoiceFrame(state: PeerVoiceState, frame: VoiceFrame) {
    // Remember the sender wall-clock stamp so playAudioData (which only
    // sees the decoded AudioData's µs timestamp) can anchor sender time
    // to the audio clock. Prune oldest entries if the decoder swallows
    // frames without emitting output (insertion order = oldest first).
    if (typeof frame.wts === 'number') {
      state.wtsByTs.set(frame.ts, frame.wts);
      if (state.wtsByTs.size > 64) {
        const oldest = state.wtsByTs.keys().next().value;
        if (oldest !== undefined) state.wtsByTs.delete(oldest);
      }
    }
    const data = base64ToBytes(frame.data);
    const g: any = globalThis as any;
    let encChunk: AnyEncodedAudioChunk;
    try {
      encChunk = new g.EncodedAudioChunk({
        type: frame.type,
        timestamp: frame.ts,
        data,
      });
    } catch (e) {
      console.error('voice: failed to construct EncodedAudioChunk', e);
      return;
    }
    try {
      if (state.decoder.state === 'configured') {
        state.decoder.decode(encChunk);
      }
    } catch (e) {
      console.error('voice: decode failed', e);
    }
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.audioContext) return this.audioContext;
    // Borrow the shared context from MicSource. When unbind runs, we drop
    // our reference but don't close it — MicSource.dispose does that.
    if (!this.store) return null;
    const ac = this.store.micSource.ensureAudioContext();
    this.audioContext = ac;
    return ac;
  }

  private openPeer(agentPubKeyB64: string): PeerVoiceState | null {
    const g: any = globalThis as any;
    if (!g.AudioDecoder || !g.EncodedAudioChunk) {
      console.error('voice: WebCodecs decoder not available');
      return null;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx) return null;

    const state: PeerVoiceState = {
      decoder: null,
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
    };
    try {
      state.decoder = new g.AudioDecoder({
        output: (data: AnyAudioData) => this.playAudioData(state, agentPubKeyB64, data),
        error: (e: any) =>
          console.error(`voice: decoder error ${agentPubKeyB64.slice(0, 8)}`, e),
      });
      state.decoder.configure({
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: 1,
      });
    } catch (e) {
      console.error('voice: decoder configure failed', e);
      return null;
    }
    this.peers.set(agentPubKeyB64, state);
    return state;
  }

  private playAudioData(state: PeerVoiceState, agentPubKeyB64: string, data: AnyAudioData) {
    const ctx = this.audioContext;
    if (!ctx) {
      try { data.close(); } catch {}
      return;
    }
    try {
      const sampleRate: number = data.sampleRate;
      const numberOfFrames: number = data.numberOfFrames;
      const numberOfChannels: number = data.numberOfChannels;
      const buffer = ctx.createBuffer(numberOfChannels, numberOfFrames, sampleRate);
      for (let ch = 0; ch < numberOfChannels; ch++) {
        const channel = new Float32Array(numberOfFrames);
        try {
          data.copyTo(channel, { planeIndex: ch, format: 'f32-planar' });
        } catch {
          // some implementations only expose 'f32' (interleaved); for mono this
          // gives the same result. fall back without specifying format.
          data.copyTo(channel, { planeIndex: ch });
        }
        buffer.copyToChannel(channel, ch);

        // Peak detection for the volume indicator. Sample every 10th
        // value — 96 iterations for a typical 960-sample Opus frame.
        // ~1 microsecond per peer, zero allocations.
        if (ch === 0) {
          let peak = 0;
          for (let i = 0; i < channel.length; i += 10) {
            const v = channel[i] < 0 ? -channel[i] : channel[i];
            if (v > peak) peak = v;
          }
          this.peerAudioLevels.set(agentPubKeyB64, peak);
        }
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      const jitterSec = JITTER_BUFFER_MS / 1000;
      const driftSec = PLAYBACK_RESET_DRIFT_MS / 1000;
      const frameDurationSec = numberOfFrames / sampleRate;
      // Pure scheduling decision (see voice-playout.ts). The key property: for a
      // buffer that has drifted too deep (a relay-delivered backlog decoded
      // faster than real time) it DROPS the frame rather than re-anchoring the
      // head backward — re-anchoring would overlap audio already committed
      // ahead, the hypothesized "voice on top of itself" bug. See
      // docs/SIGNALS_DOUBLE_AUDIO_INVESTIGATION.md.
      const prevHead = state.nextPlaybackTime;
      const decision = decidePlayout(
        prevHead, now, frameDurationSec, jitterSec, driftSec,
      );
      state.nextPlaybackTime = decision.nextPlaybackTime;
      // Resolve the sender wall-clock stamp for this frame (set in
      // decodeVoiceFrame keyed by the µs timestamp, which the decoder
      // preserves onto the AudioData). Consumed whether we play or drop.
      const wts = state.wtsByTs.get(data.timestamp);
      if (wts !== undefined) state.wtsByTs.delete(data.timestamp);
      if (decision.reason === 'behind') {
        this._logPlayoutReset(agentPubKeyB64, 'behind', now - prevHead);
        state.counters.silenceMs += silenceInsertedMs({
          prevHeadSec: prevHead,
          atSec: decision.at,
          prevWtsMs: state.lastPlayedWtsMs,
          wtsMs: wts,
          frameMs: frameDurationSec * 1000,
        });
      } else if (decision.reason === 'overcap-drop') {
        this._logPlayoutReset(agentPubKeyB64, 'overcap-drop', prevHead - now);
        state.counters.lostBurstMs += Math.round(frameDurationSec * 1000);
      }
      if (decision.action === 'drop') return; // `data` is closed in the finally block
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
    } finally {
      try { data.close(); } catch {}
    }
  }

  /**
   * Diagnostic for the hypothesized burst-overlap ("voice on top of itself")
   * bug. Counts playout-head re-anchors per peer and logs a throttled summary.
   * The `overcap-drop` branch is the one that previously snapped the head
   * backward and overlapped already-scheduled audio; sustained counts there
   * (correlate the timestamps against signal-relay flaps to find the cadence
   * driver) are what would confirm the burst-delivery mechanism. See
   * docs/SIGNALS_DOUBLE_AUDIO_INVESTIGATION.md.
   */
  private _logPlayoutReset(
    agentPubKeyB64: string,
    branch: 'behind' | 'overcap-drop',
    aheadOrBehindSec: number,
  ) {
    const c = this._playoutResetCounts.get(agentPubKeyB64) ?? { behind: 0, overcapDrop: 0 };
    if (branch === 'behind') c.behind += 1;
    else c.overcapDrop += 1;
    this._playoutResetCounts.set(agentPubKeyB64, c);
    const peer = this.peers.get(agentPubKeyB64);
    if (peer && isAudibleGap({ kind: branch, ms: aheadOrBehindSec * 1000 })) {
      peer.gapTimes = recordGap(peer.gapTimes, this._clock.now());
    }

    const now = Date.now();
    const last = this._lastPlayoutLogMs.get(agentPubKeyB64) ?? 0;
    if (now - last < 2000) return; // throttle
    this._lastPlayoutLogMs.set(agentPubKeyB64, now);

    this.store?.logger.logCustomMessage(
      `VoicePlayoutReset [${agentPubKeyB64.slice(0, 8)}] branch=${branch} ` +
      `${branch === 'overcap-drop' ? 'ahead' : 'behind'}=${Math.round(aheadOrBehindSec * 1000)}ms ` +
      `totals: behind=${c.behind} overcap-drop=${c.overcapDrop}`,
    );
  }
}

const controller = new VoiceController();

/** Exported for streams-store to drive the encoder lifecycle. */
export { controller as voiceController };

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  // chunk to avoid stack overflow on large inputs (Opus frames are ~200B so
  // unnecessary, but keeps this safe).
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + CHUNK))
    );
  }
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Voice module — receive-only registration. The voice encoder is now
 * driven by streams-store's `_reconcileSignalsAudio` (automatic carrier
 * routing), not by a user toolbar button. This module definition exists
 * solely to provide the `onData` hook so incoming voice frames get
 * routed to the VoiceController's decoder.
 *
 * No toolbar button, no user-facing activation, no state icons.
 */
const voiceModule: ModuleDefinition = {
  id: 'voice',
  type: 'agent',
  label: 'Voice',
  icon: mdiBroadcast,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    controller.receiveFrame(agentPubKeyB64, chunk);
  },
};

registerModule(voiceModule);

/** Voice acknowledgements (voice send window): no UI, data only. */
const voiceAckModule: ModuleDefinition = {
  id: VOICE_ACK_MODULE_ID,
  type: 'agent',
  label: 'Voice acknowledgements',
  icon: mdiBroadcast,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk) {
    controller.receiveAck(agentPubKeyB64, chunk);
  },
};

registerModule(voiceAckModule);
