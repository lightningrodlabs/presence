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
  DecodedShape,
  OpusEncoder,
  OpusDecoder,
  OpusCodec,
} from './types.js';

export { timersOf } from './timers.js';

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
  voiceCaptureWorkletUrl,
} from './voice-capture.js';

export { webCodecsOpus } from './opus-webcodecs.js';
export { opusPacketDurationMs } from './opus-toc.js';

export {
  FilmstripCarrier,
  FILMSTRIP_FPS_OPTIONS,
  FILMSTRIP_CAPTURE_SIZES,
  FILMSTRIP_MAX_SENDS_IN_FLIGHT,
  FILMSTRIP_SEND_STALL_MS,
  FILMSTRIP_STOP_REORDER_MS,
  MAX_CLIP_FRAMES,
} from './filmstrip-carrier.js';
export type {
  FilmstripFps,
  FilmstripCaptureSize,
  FilmstripRateMode,
  FilmstripFrame,
  VideoSignalsStats,
  FilmstripClipPayload,
  FilmstripStopPayload,
} from './filmstrip-carrier.js';

export {
  FILMSTRIP_MAX_PARTS,
  FILMSTRIP_MAX_EDGE,
  FILMSTRIP_ASSEMBLY_TTL_MS,
  FILMSTRIP_ASSEMBLY_MAX_CLIPS,
  chunkClip,
  assembleChunks,
  emptyAssembly,
  isChunkPayload,
  validChunkFields,
  validEdges,
} from './filmstrip-chunking.js';
export type {
  ChunkPayload,
  ClipHeader,
  AssemblyEntry,
  AssemblyState,
} from './filmstrip-chunking.js';

export { FilmstripSampler, FILMSTRIP_PLAY_TIMEOUT_MS } from './filmstrip-sampler.js';

export {
  FilmstripPlayback,
  BUFFER_CLIPS,
  MAX_BUFFER_CLIPS,
} from './filmstrip-playback.js';
export type { QueuedFrame, FilmstripPlaybackSinks, DecodedImage } from './filmstrip-playback.js';

export {
  createInlineFilmstripWorker,
  voiceWorkletModuleUrl,
} from './inline-sources.js';

export {
  CAMERA_FILMSTRIP_PROFILE,
  SCREEN_CHUNK_BYTES,
  SCREEN_FILMSTRIP_PROFILE,
  budgetUnitBytes,
} from './filmstrip-profile.js';
export type {
  FilmstripGeometry,
  FilmstripLevel,
  FilmstripBytesModel,
  FilmstripProfile,
} from './filmstrip-profile.js';

export {
  FILMSTRIP_FPS_STEPS,
  FILMSTRIP_AUTO_SIDES,
  FILMSTRIP_START,
  FILMSTRIP_AWAIT_HISTORY,
  FILMSTRIP_CAPACITY_SAMPLE_MIN_MS,
  FILMSTRIP_CLIP_DELAY_BUDGET_MS,
  FILMSTRIP_CLIP_DELAY_BUDGET_NO_VOICE_MS,
  FILMSTRIP_VOICE_RESERVE_BPS,
  FILMSTRIP_PER_SEND_MAX_MS,
  FILMSTRIP_VOICE_SLOW_MS,
  FILMSTRIP_BUSY_TARGET,
  FILMSTRIP_BUSY_CONGESTED,
  FILMSTRIP_BUSY_CLEAN,
  FILMSTRIP_PREFERRED_MIN_FPS,
  FILMSTRIP_CLEAN_WINDOWS_TO_PROBE,
  FILMSTRIP_PROBE_BACKOFF_MAX,
  FILMSTRIP_DELAY_RISE_CONGESTED_MS,
  FILMSTRIP_DELAY_RISE_CLEAN_MS,
  FILMSTRIP_CAPACITY_MAX_AGE_WINDOWS,
  initialRateState,
  clipBytesModel,
  chooseByEstimate,
  windowBusyFraction,
  decideFilmstripRate,
  FILMSTRIP_SIZE_DOWN_FPS,
  FILMSTRIP_SIZE_UP_FPS,
  FILMSTRIP_SIZE_CHANGE_MIN_MS,
  FILMSTRIP_CLIP_BLOCK_MAX_MS,
  FILMSTRIP_CLIP_BLOCK_UP_FRACTION,
  levelBps,
  maxLevelBps,
  chooseEncodeLevel,
  followDemand,
} from './filmstrip-rate-policy.js';
export type {
  TargetDemand,
  EncodeLevelReason,
  SendSample,
  RateWindow,
  LinkEstimate,
  RateState,
  RateDecision,
} from './filmstrip-rate-policy.js';

export {
  FILMSTRIP_FEEDBACK_WINDOW_MS,
  FILMSTRIP_FEEDBACK_WINDOW_MAX_MS,
  FILMSTRIP_DELAY_BASELINE_MS,
  initialRxWindow,
  FILMSTRIP_STALE_DISPLAY_MS,
  clipStaleMs,
  closeIdleWindow,
  recordClipArrival,
  parseRxReport,
  FILMSTRIP_FEEDBACK_STALE_MS,
  feedbackStaleMs,
} from './filmstrip-feedback-policy.js';
export type {
  RxReport,
  RxWindowState,
} from './filmstrip-feedback-policy.js';

export {
  FILMSTRIP_INITIAL_WINDOW_BYTES,
  FILMSTRIP_MAX_WINDOW_BYTES,
  FILMSTRIP_ACK_STALL_MS,
  initialAckLedger,
  recordSent,
  isOlderReport,
  recordReport,
  expireUnacked,
  outstandingBytes,
  FILMSTRIP_QUEUE_BUDGET_MS,
  FILMSTRIP_ACK_LAG_SAMPLES,
  FILMSTRIP_ACK_LAG_MAX_MS,
  FILMSTRIP_MIN_CLIP_INTERVAL_MS,
  ackLagMs,
  queueExists,
  targetWindowBytes,
  initialPacer,
  refillPacer,
  chargePacer,
  decideTargetAdmission,
} from './filmstrip-ack-window.js';
export type {
  AckLedger,
  TargetPacer,
  TargetAdmission,
} from './filmstrip-ack-window.js';

export {
  FILMSTRIP_CUT_FRACTION,
  FILMSTRIP_RX_CAP_FACTOR,
  FILMSTRIP_RX_CLEAN_RATIO,
  FILMSTRIP_RAISE_FAR_FRACTION,
  FILMSTRIP_RAISE_NEAR_FRACTION,
  FILMSTRIP_NEAR_LOW_FRACTION,
  FILMSTRIP_NEAR_HIGH_FRACTION,
  FILMSTRIP_EASE_FRACTION,
  FILMSTRIP_MIN_TARGET_BPS,
  FILMSTRIP_START_BPS,
  DEFAULT_TARGET_LINK_PARAMS,
  targetLinkParamsFor,
  initialTargetLink,
  decideTargetLink,
} from './filmstrip-target-link.js';
export type {
  TargetLinkParams,
  TargetLinkPhase,
  TargetLinkState,
  TargetLinkEvent,
  TargetLinkReason,
  TargetLinkDecision,
} from './filmstrip-target-link.js';

export {
  emptyTargets,
  syncTargets,
  admitClip,
  recordClipSent,
  applyReport,
  tickTargets,
  targetDemand,
  shouldLogTargetChange,
} from './filmstrip-targets.js';
export type {
  TargetState,
  TargetsState,
  TargetChange,
} from './filmstrip-targets.js';

export {
  SEND_TIMINGS_MAX_SAMPLES,
  SendTimings,
  teeSendTimings,
} from './send-timing.js';
export type {
  SendKind,
} from './send-timing.js';
