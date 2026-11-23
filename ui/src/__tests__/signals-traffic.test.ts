import { describe, expect, it, vi } from 'vitest';
import { encodeHashToBase64, type AgentPubKey } from '@holochain/client';
import {
  classifySignal,
  formatTrafficTotals,
  meterBus,
  SignalsTraffic,
  TRAFFIC_KINDS,
} from '../signals-traffic';
import type { SignalBus } from '../store-deps';
import type { RoomSignal } from '../types';

const key = (n: number) => new Uint8Array(39).fill(n) as AgentPubKey;
const moduleData = (moduleId: string, chunk = 'x') => JSON.stringify({ moduleId, chunk });

describe('classifySignal', () => {
  it.each([
    ['PingUi', '', 'ping'],
    ['PongUi', '{}', 'pong'],
    ['ModuleState', '{}', 'module-state'],
    ['InitRequest', '', 'webrtc-signaling'],
    ['InitAccept', '', 'webrtc-signaling'],
    ['SdpFsm', '', 'webrtc-signaling'],
    ['SdpFsmScreen', '', 'webrtc-signaling'],
    ['DiagnosticRequest', '', 'diagnostics'],
    ['DiagnosticResponse', '{}', 'diagnostics'],
    ['LeaveUi', '', 'other'],
    ['SomethingNew', '', 'other'],
  ])('%s is %s', (msgType, payload, kind) => {
    expect(classifySignal(msgType, payload)).toBe(kind);
  });

  it.each([
    ['voice', 'voice'],
    ['voice-rx', 'voice-ack'],
    ['video-filmstrip', 'video'],
    ['video-filmstrip-rx', 'video-feedback'],
    ['transcription', 'module-data'],
  ])('ModuleData for module %s is %s', (moduleId, kind) => {
    expect(classifySignal('ModuleData', moduleData(moduleId))).toBe(kind);
  });

  it('ModuleData that does not start with a module id is module-data', () => {
    expect(classifySignal('ModuleData', 'not json')).toBe('module-data');
  });
});

describe('SignalsTraffic', () => {
  it('a send counts once per recipient: each gets its own copy on the wire', () => {
    const t = new SignalsTraffic();
    t.recordSent('voice', 1000, ['a', 'b', 'c']);
    expect(t.totals().tx.voice).toEqual({ msgs: 1, bytes: 3000 });
    expect(t.peerTotals('a')).toEqual({ txBytes: 1000, rxBytes: 0 });
    expect(t.peerTotals('c')).toEqual({ txBytes: 1000, rxBytes: 0 });
  });

  it('counters are cumulative and separate per kind and direction', () => {
    const t = new SignalsTraffic();
    t.recordSent('voice', 100, ['a']);
    t.recordSent('voice', 100, ['a']);
    t.recordSent('pong', 5000, ['a']);
    t.recordReceived('video', 70_000, 'a');
    expect(t.totals().tx.voice).toEqual({ msgs: 2, bytes: 200 });
    expect(t.totals().tx.pong).toEqual({ msgs: 1, bytes: 5000 });
    expect(t.totals().rx.video).toEqual({ msgs: 1, bytes: 70_000 });
    expect(t.peerTotals('a')).toEqual({ txBytes: 5200, rxBytes: 70_000 });
    expect(t.txBytesTotal()).toBe(5200);
  });

  it('a peer with no traffic reads zero, and every kind starts at zero', () => {
    const t = new SignalsTraffic();
    expect(t.peerTotals('nobody')).toEqual({ txBytes: 0, rxBytes: 0 });
    for (const k of TRAFFIC_KINDS) expect(t.totals().tx[k]).toEqual({ msgs: 0, bytes: 0 });
  });
});

describe('formatTrafficTotals', () => {
  it('lists only the kinds that carried something, as msgs/bytes', () => {
    const t = new SignalsTraffic();
    t.recordSent('voice', 100, ['a', 'b']);
    t.recordSent('ping', 20, ['a']);
    expect(formatTrafficTotals(t.totals().tx)).toBe('voice=1/200 ping=1/20');
    expect(formatTrafficTotals(t.totals().rx)).toBe('-');
  });
});

describe('meterBus', () => {
  function fakeBus() {
    const handlers: Array<(s: RoomSignal) => void | Promise<void>> = [];
    const bus: SignalBus = {
      myPubKey: key(1),
      onSignal: h => {
        handlers.push(h);
        return () => {};
      },
      sendMessage: vi.fn(async () => {}),
    };
    return { bus, deliver: (s: RoomSignal) => handlers.forEach(h => h(s)) };
  }

  it('counts what is sent, by kind, payload plus type characters, per recipient', async () => {
    const { bus } = fakeBus();
    const traffic = new SignalsTraffic();
    const metered = meterBus(bus, traffic);
    const payload = moduleData('voice', 'abcd');
    await metered.sendMessage([key(2), key(3)], 'ModuleData', payload);
    const each = payload.length + 'ModuleData'.length;
    expect(traffic.totals().tx.voice).toEqual({ msgs: 1, bytes: 2 * each });
    expect(traffic.peerTotals(encodeHashToBase64(key(2))).txBytes).toBe(each);
    expect(bus.sendMessage).toHaveBeenCalledWith([key(2), key(3)], 'ModuleData', payload);
  });

  it('a send to nobody counts nothing', async () => {
    const { bus } = fakeBus();
    const traffic = new SignalsTraffic();
    await meterBus(bus, traffic).sendMessage([], 'PingUi', '');
    expect(traffic.txBytesTotal()).toBe(0);
  });

  it('counts received Message signals by kind and sender, and still delivers them', () => {
    const { bus, deliver } = fakeBus();
    const traffic = new SignalsTraffic();
    const got: RoomSignal[] = [];
    meterBus(bus, traffic).onSignal(s => {
      got.push(s);
    });
    const signal: RoomSignal = { type: 'Message', from_agent: key(2), msg_type: 'PongUi', payload: '{"a":1}' };
    deliver(signal);
    expect(got).toEqual([signal]);
    expect(traffic.totals().rx.pong).toEqual({ msgs: 1, bytes: '{"a":1}'.length + 'PongUi'.length });
    expect(traffic.peerTotals(encodeHashToBase64(key(2))).rxBytes).toBe('{"a":1}'.length + 'PongUi'.length);
  });

  it('a signal that is not a Message is delivered and not counted', () => {
    const { bus, deliver } = fakeBus();
    const traffic = new SignalsTraffic();
    const got: RoomSignal[] = [];
    meterBus(bus, traffic).onSignal(s => {
      got.push(s);
    });
    deliver({ type: 'Pong', from_agent: key(2) } as RoomSignal);
    expect(got).toHaveLength(1);
    expect(formatTrafficTotals(traffic.totals().rx)).toBe('-');
  });

  it('keeps the identity of the bus it wraps', () => {
    const { bus } = fakeBus();
    expect(meterBus(bus, new SignalsTraffic()).myPubKey).toBe(bus.myPubKey);
  });
});
