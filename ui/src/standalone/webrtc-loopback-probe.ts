/**
 * The WebRTC half of the background audio test (`background-audio-test.ts`):
 * two RTCPeerConnections in this page, the microphone track sent from one to
 * the other, and their stats read while the app is visible and hidden. A
 * WebRTC call sends the track straight to the network and never goes through
 * an AudioContext, so this half can keep flowing where the capture half
 * (the signals voice path) stops. Build 121 on an iPhone showed the context
 * `interrupted` while hidden with the track not muted; this half answers
 * whether WebRTC audio still flowed.
 *
 * The answering peer never plays what it receives: the stats count it.
 */

/** Totals read from one pair of stats reports. Null where the engine does not report the field. */
export interface RtcAudioTotals {
  /** Audio RTP packets the receiving peer counted. */
  rxPackets: number | null;
  /** `totalAudioEnergy` of the received audio: zero while the sender sends silence. */
  rxEnergy: number | null;
  /** `totalAudioEnergy` of the microphone at the sending peer (`media-source`). */
  srcEnergy: number | null;
  /** Audio RTP packets the sending peer sent. */
  txPackets: number | null;
}

type StatsLike = Iterable<Record<string, unknown>>;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const add = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);

/** Sums the audio fields of the two peers' stats reports. Pure. */
export function foldRtcAudioStats(sender: StatsLike, receiver: StatsLike): RtcAudioTotals {
  const out: RtcAudioTotals = { rxPackets: null, rxEnergy: null, srcEnergy: null, txPackets: null };
  for (const s of sender) {
    if (s.kind !== 'audio') continue;
    if (s.type === 'outbound-rtp') out.txPackets = add(out.txPackets, num(s.packetsSent));
    if (s.type === 'media-source') out.srcEnergy = add(out.srcEnergy, num(s.totalAudioEnergy));
  }
  for (const s of receiver) {
    if (s.kind !== 'audio' || s.type !== 'inbound-rtp') continue;
    out.rxPackets = add(out.rxPackets, num(s.packetsReceived));
    out.rxEnergy = add(out.rxEnergy, num(s.totalAudioEnergy));
  }
  return out;
}

function listOf(report: RTCStatsReport): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  report.forEach(v => out.push(v as Record<string, unknown>));
  return out;
}

/** How long the loopback may take to connect before the test goes on without it. */
export const RTC_LOOPBACK_CONNECT_MS = 8000;

export interface RtcLoopback {
  /** Reads both peers' stats. Never rejects; a failed read is null. */
  read(): Promise<RtcAudioTotals | null>;
  close(): void;
}

/**
 * Connects the loopback and resolves once ICE connects. Resolves with the
 * reason as a string when WebRTC is missing or does not connect in time, so
 * the report can say why it has no WebRTC rows.
 */
export async function startRtcLoopback(track: MediaStreamTrack): Promise<RtcLoopback | string> {
  if (typeof RTCPeerConnection === 'undefined') return 'this webview has no WebRTC';
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  const close = () => {
    a.close();
    b.close();
  };
  a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate).catch(() => undefined);
  b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate).catch(() => undefined);
  try {
    a.addTrack(track, new MediaStream([track]));
    const connected = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), RTC_LOOPBACK_CONNECT_MS);
      const check = () => {
        if (b.iceConnectionState === 'connected' || b.iceConnectionState === 'completed') {
          clearTimeout(timer);
          resolve(true);
        } else if (b.iceConnectionState === 'failed') {
          clearTimeout(timer);
          resolve(false);
        }
      };
      b.addEventListener('iceconnectionstatechange', check);
    });
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription!);
    if (!(await connected)) {
      close();
      return `the WebRTC loopback did not connect (ice=${b.iceConnectionState})`;
    }
  } catch (e) {
    close();
    return `the WebRTC loopback failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  return {
    async read() {
      try {
        const [sa, sb] = await Promise.all([a.getStats(), b.getStats()]);
        return foldRtcAudioStats(listOf(sa), listOf(sb));
      } catch {
        return null;
      }
    },
    close,
  };
}
