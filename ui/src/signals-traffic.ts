/**
 * What this node puts on, and takes off, the signals carrier (2026-11-23):
 * messages and characters by kind, counted at the one wire seam
 * (`SignalBus`, `store-deps.ts`).
 *
 * Why: every signal to a peer rides one ordered stream (kitsune2), so
 * voice, video, pings, pongs, module state and acks all compete, and the
 * only upload figure was one copy of the video. The counters are
 * cumulative, so a missed or truncated log record loses nothing: a reader
 * subtracts two records.
 *
 * Declared measure: `payload.length + msgType.length` characters per
 * recipient. Payloads are JSON and base64, so characters are close to
 * bytes; the msgpack envelope and QUIC framing are not counted. One
 * `sendMessage` to N agents is N copies on the wire.
 *
 * No time in this file. Display and logging only: nothing here is a
 * liveness predicate or feeds a decision.
 */
import { encodeHashToBase64 } from '@holochain/client';
import type { SignalBus } from './store-deps';

export const TRAFFIC_KINDS = [
  'voice',
  'video',
  'voice-ack',
  'video-feedback',
  'ping',
  'pong',
  'module-state',
  'module-data',
  'webrtc-signaling',
  'diagnostics',
  'other',
] as const;

export type TrafficKind = (typeof TRAFFIC_KINDS)[number];

export type TrafficCount = { msgs: number; bytes: number };
export type TrafficTotals = Record<TrafficKind, TrafficCount>;

/** `sendModuleData` writes `{"moduleId":"<id>","chunk":…}`, so the module
 *  id is read from the head of the payload without parsing a clip. */
const MODULE_ID_HEAD = /^\{"moduleId":"([^"]+)"/;

const MODULE_KINDS: Record<string, TrafficKind> = {
  voice: 'voice',
  'voice-rx': 'voice-ack',
  'video-filmstrip': 'video',
  'video-filmstrip-rx': 'video-feedback',
};

export function classifySignal(msgType: string, payload: string): TrafficKind {
  switch (msgType) {
    case 'PingUi':
      return 'ping';
    case 'PongUi':
      return 'pong';
    case 'ModuleState':
      return 'module-state';
    case 'ModuleData': {
      const id = MODULE_ID_HEAD.exec(payload)?.[1];
      return (id !== undefined && MODULE_KINDS[id]) || 'module-data';
    }
    case 'InitRequest':
    case 'InitAccept':
    case 'SdpData':
    case 'SdpFsm':
    case 'SdpFsmScreen':
      return 'webrtc-signaling';
    case 'DiagnosticRequest':
    case 'DiagnosticResponse':
      return 'diagnostics';
    default:
      return 'other';
  }
}

function emptyTotals(): TrafficTotals {
  return Object.fromEntries(TRAFFIC_KINDS.map(k => [k, { msgs: 0, bytes: 0 }])) as TrafficTotals;
}

export class SignalsTraffic {
  private _tx = emptyTotals();
  private _rx = emptyTotals();
  private _peers = new Map<string, { txBytes: number; rxBytes: number }>();

  private _peer(peer: string) {
    let p = this._peers.get(peer);
    if (!p) {
      p = { txBytes: 0, rxBytes: 0 };
      this._peers.set(peer, p);
    }
    return p;
  }

  recordSent(kind: TrafficKind, chars: number, recipients: readonly string[]): void {
    if (recipients.length === 0) return;
    this._tx[kind].msgs += 1;
    this._tx[kind].bytes += chars * recipients.length;
    for (const r of recipients) this._peer(r).txBytes += chars;
  }

  recordReceived(kind: TrafficKind, chars: number, from: string): void {
    this._rx[kind].msgs += 1;
    this._rx[kind].bytes += chars;
    this._peer(from).rxBytes += chars;
  }

  /** Cumulative since this store was built. */
  totals(): { tx: TrafficTotals; rx: TrafficTotals } {
    return { tx: this._tx, rx: this._rx };
  }

  peerTotals(peer: string): { txBytes: number; rxBytes: number } {
    return { ...(this._peers.get(peer) ?? { txBytes: 0, rxBytes: 0 }) };
  }

  /** Everything sent, every kind, every copy. */
  txBytesTotal(): number {
    return TRAFFIC_KINDS.reduce((sum, k) => sum + this._tx[k].bytes, 0);
  }
}

/** `voice=120/45000 ping=5/2000`: msgs/bytes for each kind that carried
 *  something; `-` when none did. */
export function formatTrafficTotals(totals: TrafficTotals): string {
  const parts = TRAFFIC_KINDS.filter(k => totals[k].msgs > 0).map(
    k => `${k}=${totals[k].msgs}/${totals[k].bytes}`,
  );
  return parts.length > 0 ? parts.join(' ') : '-';
}

/** Wraps the bus so every send and every received Message is counted. */
export function meterBus(bus: SignalBus, traffic: SignalsTraffic): SignalBus {
  return {
    myPubKey: bus.myPubKey,
    onSignal: handler =>
      bus.onSignal(signal => {
        if (signal.type === 'Message') {
          traffic.recordReceived(
            classifySignal(signal.msg_type, signal.payload),
            signal.payload.length + signal.msg_type.length,
            encodeHashToBase64(signal.from_agent),
          );
        }
        return handler(signal);
      }),
    sendMessage: (toAgents, msgType, payload = '') => {
      traffic.recordSent(
        classifySignal(msgType, payload),
        payload.length + msgType.length,
        toAgents.map(a => encodeHashToBase64(a)),
      );
      return bus.sendMessage(toAgents, msgType, payload);
    },
  };
}
