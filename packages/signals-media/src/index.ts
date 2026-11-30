/**
 * Public barrel for @lightningrodlabs/signals-media.
 *
 * The host seam, the pure decision helpers copied out of Presence, and the
 * voice and filmstrip carriers.
 *
 * The WASM Opus backend is deliberately NOT exported here — it lives behind
 * the `./opus-wasm` subpath so hosts that never target pre-Safari-26 WebKit
 * never pull `libopus-wasm` (design spec decision 5b).
 */

export type {
  PeerId,
  MediaClock,
  TrackHandle,
  MediaKind,
  MediaHost,
  VoiceHost,
  FilmstripHost,
  VoiceRxStats,
  OpusPacket,
  OpusEncoder,
  OpusDecoder,
  OpusCodec,
} from './types.js';

export { decidePlayout, decidePlayoutLegacy } from './voice-playout.js';
export type { PlayoutDecision, PlayoutReason } from './voice-playout.js';

export {
  decideVoiceAdmission,
  nextVoiceEpoch,
  VOICE_SESSION_ADOPT_GAP_MS,
} from './voice-admission.js';
export type { VoiceAdmission, VoiceAdmissionSnapshot } from './voice-admission.js';

export { estimatePlayoutSenderTimeMs, framePaceMs } from './av-sync.js';
export type { PlayoutAnchor } from './av-sync.js';

export {
  decideSignalsMediaCadence,
  SIGNALS_RTT_DEGRADED_MS,
  SIGNALS_RTT_COLLAPSED_MS,
} from './signals-cadence-policy.js';
export type { SignalsMediaCadence } from './signals-cadence-policy.js';

export {
  VOICE_REORDER_HOLD_MS,
  holdFrames,
  drainReorder,
} from './voice-reorder.js';
export type {
  OfferedFrame,
  HeldFrame,
  PlayedFrame,
  ReorderDrain,
} from './voice-reorder.js';

export {
  VOICE_ACK_INTERVAL_MS,
  VOICE_STALE_PLAY_MS,
  VOICE_QUEUE_BUDGET_MS,
  VOICE_PROBE_INTERVAL_MS,
  VOICE_SILENCE_MS,
  VOICE_SILENT_GRACE_MS,
  VOICE_ACK_HEARTBEAT_INTERVAL_MS,
  VOICE_ACK_HEARTBEAT_FOR_MS,
  VOICE_PATH_SHIFT_AFTER_MS,
  VOICE_PATH_SHIFT_STEADY_MS,
  VOICE_PATH_SHIFT_MAX_MS,
  VOICE_LATE_REPORTS_TO_HOLD,
  VOICE_FLOOR_RISE_MS_PER_S,
  VOICE_ACK_GRACE_MS,
  VOICE_BASE_RTT_SAMPLES,
  initialVoiceSendLedger,
  recordVoiceSent,
  recordVoiceAck,
  voiceBaseRttMs,
  decideVoiceSend,
  VOICE_TRANSIT_SAMPLES,
  VOICE_TRANSIT_SAMPLE_MIN_MS,
  initialVoiceTransits,
  recordVoiceTransit,
  voiceFrameLateMs,
  foldVoiceFloor,
  voiceLateVsFloor,
} from './voice-send-window.js';
export type {
  VoiceSendLedger,
  VoiceSendReason,
  VoiceSendDecision,
  VoiceRxReport,
  VoiceTransits,
  VoiceFloor,
} from './voice-send-window.js';

export {
  VOICE_GAP_MIN_MS,
  VOICE_GAP_WINDOW_MS,
  isAudibleGap,
  recordGap,
  countGaps,
  VOICE_FRAME_MS,
  initialVoiceRxCounters,
  silenceInsertedMs,
  latenessPercentiles,
} from './voice-quality.js';
export type {
  PlayoutEvent,
  VoiceRxCounters,
} from './voice-quality.js';

export { SIGNALS_SILENCE_VIDEO_MS } from './signals-cadence-policy.js';

export { bytesToBase64, base64ToBytes } from './base64.js';

export {
  VoiceCarrier,
  VOICE_BATCH_FRAMES,
  packVoiceFrames,
  unpackVoicePayload,
} from './voice-carrier.js';
export type { VoiceFrame, VoiceFramePayload } from './voice-carrier.js';

export {
  VoiceCapture,
  VOICE_SAMPLE_RATE,
  VOICE_FRAME_SAMPLES,
} from './voice-capture.js';

export { webCodecsOpus } from './opus-webcodecs.js';

export {
  FilmstripCarrier,
  FILMSTRIP_FPS_OPTIONS,
  FILMSTRIP_CAPTURE_SIZES,
  FILMSTRIP_RX_LOG_INTERVAL_MS,
  MAX_CLIP_FRAMES,
} from './filmstrip-carrier.js';
export type {
  FilmstripFps,
  FilmstripCaptureSize,
  FilmstripFrame,
  VideoSignalsStats,
} from './filmstrip-carrier.js';

export { FilmstripSampler } from './filmstrip-sampler.js';

export {
  FilmstripPlayback,
  BUFFER_CLIPS,
  MAX_BUFFER_CLIPS,
} from './filmstrip-playback.js';
export type { QueuedFrame, FilmstripPlaybackSinks } from './filmstrip-playback.js';

export {
  createInlineFilmstripWorker,
  voiceWorkletModuleUrl,
} from './inline-sources.js';
