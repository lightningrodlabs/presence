// Copied from presence ui/src/transport/__tests__/signals-cadence-policy.test.ts at dfb7458 (signals-media port). Presence deleted its copy in the adoption round (2026-12-02).
import { describe, expect, it } from 'vitest';
import { decideSignalsMediaCadence, SIGNALS_RTT_DEGRADED_MS, SIGNALS_RTT_COLLAPSED_MS, SIGNALS_SILENCE_VIDEO_MS } from '../signals-cadence-policy.js';

describe('decideSignalsMediaCadence', () => {
  const cases: Array<[string, Parameters<typeof decideSignalsMediaCadence>[0], ReturnType<typeof decideSignalsMediaCadence>]> = [
    ['healthy',            { carrierDown: false, bestRttEwmaMs: 300,   prevMode: 'full' },      { mode: 'full', reason: 'healthy' }],
    ['no sample yet',      { carrierDown: false, bestRttEwmaMs: undefined, prevMode: 'full' },  { mode: 'full', reason: 'no-sample' }],
    ['degraded sheds filmstrip', { carrierDown: false, bestRttEwmaMs: 2500, prevMode: 'full' }, { mode: 'voice-only', reason: 'rtt-degraded' }],
    ['collapsed pauses',   { carrierDown: false, bestRttEwmaMs: 6000, prevMode: 'voice-only' }, { mode: 'paused', reason: 'rtt-collapsed' }],
    ['carrier down pauses regardless of rtt', { carrierDown: true, bestRttEwmaMs: 100, prevMode: 'full' }, { mode: 'paused', reason: 'carrier-down' }],
    // hysteresis: recovery requires dropping below half the threshold
    ['no flap at threshold edge', { carrierDown: false, bestRttEwmaMs: 1900, prevMode: 'voice-only' }, { mode: 'voice-only', reason: 'rtt-degraded' }],
    ['recovers below half threshold', { carrierDown: false, bestRttEwmaMs: 900, prevMode: 'voice-only' }, { mode: 'full', reason: 'healthy' }],
    ['paused recovers one level',     { carrierDown: false, bestRttEwmaMs: 2200, prevMode: 'paused' },   { mode: 'voice-only', reason: 'rtt-degraded' }],
    // no-sample bypasses hysteresis outright, from any prevMode
    ['no sample bypasses hysteresis from voice-only', { carrierDown: false, bestRttEwmaMs: undefined, prevMode: 'voice-only' }, { mode: 'full', reason: 'no-sample' }],
    ['no sample bypasses hysteresis from paused', { carrierDown: false, bestRttEwmaMs: undefined, prevMode: 'paused' }, { mode: 'full', reason: 'no-sample' }],
    // exact-half boundaries: recovery needs STRICTLY below half, not at it
    ['exactly half the degraded threshold does not recover', { carrierDown: false, bestRttEwmaMs: 1000, prevMode: 'voice-only' }, { mode: 'voice-only', reason: 'rtt-degraded' }],
    ['exactly half the collapsed threshold does not recover', { carrierDown: false, bestRttEwmaMs: 2500, prevMode: 'paused' }, { mode: 'paused', reason: 'rtt-collapsed' }],
    ['carrier down from paused stays paused, reason switches to carrier-down', { carrierDown: true, bestRttEwmaMs: 100, prevMode: 'paused' }, { mode: 'paused', reason: 'carrier-down' }],
  ];
  it.each(cases)('%s', (_n, input, expected) => {
    expect(decideSignalsMediaCadence(input)).toEqual(expected);
  });

  it('exports the named thresholds the table above assumes', () => {
    expect(SIGNALS_RTT_DEGRADED_MS).toBe(2_000);
    expect(SIGNALS_RTT_COLLAPSED_MS).toBe(5_000);
  });

  /**
   * Review wave 2026-11-26: the RTT average moves only when a pong
   * arrives, so in a stall it freezes and the cadence stayed `full`
   * (field log 2026-11-24, a 5 s stall). Silence from every signals
   * target is the signal that does move: video stops, voice goes on (the
   * voice send window scales voice back per listener after its grace).
   */
  describe('silence from every signals target sheds video', () => {
    const base = { carrierDown: false, bestRttEwmaMs: 300 as number | undefined, prevMode: 'full' as const };
    it('below the threshold nothing changes', () => {
      expect(decideSignalsMediaCadence({ ...base, quietestMs: SIGNALS_SILENCE_VIDEO_MS - 1 }))
        .toEqual({ mode: 'full', reason: 'healthy' });
    });
    it('at the threshold: voice only, whatever the frozen RTT average says', () => {
      expect(decideSignalsMediaCadence({ ...base, quietestMs: SIGNALS_SILENCE_VIDEO_MS }))
        .toEqual({ mode: 'voice-only', reason: 'peers-silent' });
    });
    it('with no RTT sample at all, too', () => {
      expect(decideSignalsMediaCadence({ ...base, bestRttEwmaMs: undefined, quietestMs: 60_000 }))
        .toEqual({ mode: 'voice-only', reason: 'peers-silent' });
    });
    it('silence never lifts a pause, and never pauses voice by itself', () => {
      expect(decideSignalsMediaCadence({ ...base, bestRttEwmaMs: 6000, prevMode: 'voice-only', quietestMs: 60_000 }))
        .toEqual({ mode: 'paused', reason: 'rtt-collapsed' });
      expect(decideSignalsMediaCadence({ ...base, prevMode: 'voice-only', quietestMs: 600_000 }).mode).toBe('voice-only');
    });
    it('heard again: back through the ordinary RTT recovery', () => {
      expect(decideSignalsMediaCadence({ ...base, prevMode: 'voice-only', quietestMs: 100 }))
        .toEqual({ mode: 'full', reason: 'healthy' });
    });
    it('heard again on a link whose RTT never crossed the degraded threshold: video returns (second review)', () => {
      // Silence is not a degraded link. Recovery from it must not have to
      // pass the RTT hysteresis (under half the threshold), or one blip
      // sheds video for good on a link that carried it before.
      for (const rtt of [1500, 1200, 999]) {
        expect(decideSignalsMediaCadence({
          carrierDown: false, bestRttEwmaMs: rtt, prevMode: 'voice-only', prevReason: 'peers-silent', quietestMs: 100,
        })).toEqual({ mode: 'full', reason: 'healthy' });
      }
    });
    it('negative control: the same RTT after a real degradation stays voice-only', () => {
      expect(decideSignalsMediaCadence({
        carrierDown: false, bestRttEwmaMs: 1500, prevMode: 'voice-only', prevReason: 'rtt-degraded', quietestMs: 100,
      })).toEqual({ mode: 'voice-only', reason: 'rtt-degraded' });
    });
    it('heard again but the RTT is now over the threshold: voice-only for that reason', () => {
      expect(decideSignalsMediaCadence({
        carrierDown: false, bestRttEwmaMs: 2500, prevMode: 'voice-only', prevReason: 'peers-silent', quietestMs: 100,
      })).toEqual({ mode: 'voice-only', reason: 'rtt-degraded' });
    });
    it('no signals target (undefined) is not silence', () => {
      expect(decideSignalsMediaCadence({ ...base, quietestMs: undefined }).mode).toBe('full');
    });
    it('the threshold is above one ping interval, so a quiet healthy peer never trips it', () => {
      expect(SIGNALS_SILENCE_VIDEO_MS).toBeGreaterThan(2000);
    });
  });
});
