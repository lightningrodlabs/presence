/**
 * LivePlayout: plays the audio blocks the live carrier receives.
 *
 * Each block is 960 samples of 48 kHz mono, valid only during the host's
 * callback, so `play` copies it into an `AudioBuffer` at once. Where the
 * source starts is `decidePlayout` (signals-media), the same decision the
 * signals voice carrier uses, on the audio clock (`ctx.currentTime`). That
 * clock is the playout timebase, not a liveness clock, so this file reads
 * no wall clock (`__tests__/no-ambient-clock.test.ts` pins it).
 *
 * The sender pushes one silent block a second when its peer has no
 * microphone, so blocks can be a second apart. The schedule head then
 * falls behind `currentTime` and `decidePlayout` re-anchors to
 * `now + jitter`. Nothing is scheduled in between, so there is no backlog
 * (`__tests__/live-playout.test.ts`).
 *
 * A muted peer's sources are scheduled and connected to nothing, as
 * `VoiceCarrier.setPeerMuted` does. The muted set lives here, so a peer
 * muted before its first block is silent from that block.
 */
import { decidePlayout } from '@lightningrodlabs/signals-media';

/** Playout smoothing on top of the native player's hold. Not liveness. */
export const LIVE_PLAYOUT_JITTER_S = 0.04;
/** How far the schedule can run ahead before a block is dropped. Not liveness. */
export const LIVE_PLAYOUT_DRIFT_S = 0.12;

const SAMPLE_RATE = 48000;

export type LiveAudioOut = {
  play(peer: string, samples: Float32Array): void;
  setMuted(peer: string, muted: boolean): void;
  /** Peak of the last block, 0..1. Undefined before any block. */
  level(peer: string): number | undefined;
  drop(peer: string): void;
};

/** For a store with no playout (tests and hosts without audio). */
export const noLiveAudioOut: LiveAudioOut = {
  play: () => {},
  setMuted: () => {},
  level: () => undefined,
  drop: () => {},
};

export class LivePlayout implements LiveAudioOut {
  private readonly heads = new Map<string, number>();
  private readonly levels = new Map<string, number>();
  private readonly muted = new Set<string>();

  constructor(private readonly audioContext: () => AudioContext | null) {}

  play(peer: string, samples: Float32Array): void {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = Math.abs(samples[i]);
      if (v > peak) peak = v;
    }
    this.levels.set(peer, Math.min(1, peak));

    const ctx = this.audioContext();
    if (!ctx) return;
    const decision = decidePlayout(
      this.heads.get(peer) ?? 0,
      ctx.currentTime,
      samples.length / SAMPLE_RATE,
      LIVE_PLAYOUT_JITTER_S,
      LIVE_PLAYOUT_DRIFT_S,
    );
    this.heads.set(peer, decision.nextPlaybackTime);
    if (decision.action === 'drop') return;
    const buffer = ctx.createBuffer(1, samples.length, SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    if (!this.muted.has(peer)) source.connect(ctx.destination);
    source.start(decision.at);
  }

  setMuted(peer: string, muted: boolean): void {
    if (muted) this.muted.add(peer);
    else this.muted.delete(peer);
  }

  level(peer: string): number | undefined {
    return this.levels.get(peer);
  }

  /** Forgets the schedule and the level. The muted choice stays: it is the
   *  user's, and outlives a link. */
  drop(peer: string): void {
    this.heads.delete(peer);
    this.levels.delete(peer);
  }
}
